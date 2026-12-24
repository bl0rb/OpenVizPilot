import {
  authSettingsSchema,
  oidcSettingsSchema,
  type DashboardRegistration,
  type RegisteredDashboard,
  type DashboardPlaybook,
  type Metric,
  type ModelOption,
  type SlashCommand,
} from '@openvizpilot/shared';
import { createHash } from 'node:crypto';
import type { z } from 'zod';
import type { AppConfig } from '../env';
import type { LlmEndpointSettings } from '../llm/endpoint';
import type { Logger } from '../logger';
import { encryptedSecretSchema } from '../secret-box';
import {
  createPgAuthRelayStore,
  createSqliteAuthRelayStore,
  type AuthRelayStore,
  createPgPersonalizationStore,
  createPgTelemetryStore,
  createPgMcpStore,
  createSqliteMcpStore,
  createSqlitePersonalizationStore,
  createSqliteTelemetryStore,
  type PersonalizationStore,
  type TelemetryStore,
  type McpStore,
  createPgTableauStore,
  createSqliteTableauStore,
  type TableauStore,
  createPgServerDataAuditStore,
  createSqliteServerDataAuditStore,
  type ServerDataAuditStore,
  createPgWatchStore,
  createSqliteWatchStore,
  type WatchStore,
} from '@openvizpilot/ee/server';
import { createPgMemoryStore, openPgPool } from './pg-store';
import { createSqliteMemoryStore, openSqliteDatabase } from './sqlite-store';

/**
 * Datenbank der Middleware: Admin-Konto, Anmeldung, Slash-Befehle, Playbooks,
 * Modell-Katalog und anonyme Nutzungsstatistik.
 *
 * Die Personalisierung (User-Memory, gespeicherte eigene Abfragen) liegt NICHT
 * hier, sondern als Enterprise-Funktion in ee/server/src/personalization-store.ts
 * — mit eigenen Tabellen auf derselben Verbindung.
 *
 * Backends:
 * - Postgres (OVP_DATABASE_URL) — Produktionspfad auf EKS, der Helm-Chart
 *   provisioniert dafür optional einen CloudNativePG-Cluster.
 * - SQLite via Node-Builtin node:sqlite (OVP_DATABASE_PATH) — lokale Entwicklung
 *   ohne Infrastruktur.
 */

/** Zustand des (einzigen) Admin-Kontos im Passwort-Modus — siehe admin-auth.ts. */
export interface AdminAccount {
  passwordHash: string;
  failedCount: number;
  /** Epoch-Millisekunden — null = nie fehlgeschlagen. */
  lastFailedAt: number | null;
  /** Epoch-Millisekunden — null = nicht gesperrt. */
  lockedUntil: number | null;
}

/** Lokales Benutzerkonto (Open-Core-Anmeldung), inkl. Lockout-Zustand. */
export interface LocalUser {
  username: string;
  displayName: string;
  createdAt: string;
  disabled: boolean;
}

export interface LocalUserAuth extends LocalUser {
  passwordHash: string;
  failedCount: number;
  lastFailedAt: number | null;
  lockedUntil: number | null;
}

export interface UserAccessIdentity {
  provider: 'local' | 'oidc';
  issuer: string;
  subject: string;
  displayName: string;
  email: string;
}

export interface UserAccess extends UserAccessIdentity {
  id: string;
  ai: boolean;
  tableauApi: boolean;
  /** Delegierter Admin: darf /admin bedienen und die Admin-Rolle vergeben. */
  admin: boolean;
  /**
   * Freigabe „Serverdaten" (W5): erlaubt der Middleware, im Namen dieser
   * Person Summary-Daten von Tableau-Views serverseitig zu lesen — setzt
   * zusätzlich den Site-Schalter und die Einwilligung der Person voraus.
   * Jeder Admin darf dies setzen.
   */
  serverData: boolean;
}

/** Weggelassene Freigaben bleiben unverändert — so überschreiben sich gleichzeitige Änderungen verschiedener Felder nicht. */
export type UserAccessGrants = { ai?: boolean; tableauApi?: boolean; serverData?: boolean; admin?: boolean };

/** Zeile vorhanden, Inhalt aber nicht lesbar (z. B. nach einem Downgrade) — bewusst ohne Inhalt in der Meldung. */
export class StoredSettingsError extends Error {
  override name = 'StoredSettingsError';
}

/**
 * Anmelde- und LLM-Einstellungen: ungültig ist NICHT „nicht gesetzt“ — sonst gälten still die
 * Env-Defaults, obwohl der Admin einen strengeren Modus bzw. anderen Endpunkt gewählt hat.
 */
export function parseStoredSettings<T>(schema: z.ZodType<T>, raw: string): T {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new StoredSettingsError('stored settings are not valid JSON');
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) throw new StoredSettingsError('stored settings do not match the schema');
  return parsed.data;
}

/**
 * Anmelde-Einstellungen, wie sie in der Datenbank liegen: das Client-Secret verschlüsselt
 * (secret-box.ts). `clientSecret` im Klartext ist Altbestand und wird beim nächsten Speichern mit
 * gesetztem OVP_SECRET_KEY umgestellt. Bewusst nicht im geteilten Vertrag — kein Client darf einen
 * verschlüsselten Wert einreichen.
 */
export const storedAuthSettingsSchema = authSettingsSchema.extend({
  oidc: oidcSettingsSchema.extend({ clientSecretEncrypted: encryptedSecretSchema.optional() }).optional(),
});
export type StoredAuthSettings = z.infer<typeof storedAuthSettingsSchema>;

/**
 * Zuwachs eines Nutzungszählers: Default 1 (ein Ereignis), sonst eine nicht negative ganze Zahl
 * (Tokens, Millisekunden) — serverseitig gezählt, nie aus dem Browser (dort entfernt die
 * Metrik-Whitelist in @openvizpilot/shared das Feld).
 */
export function usageIncrement(count: number | undefined): number {
  return count === undefined ? 1 : Number.isFinite(count) && count > 0 ? Math.round(count) : 0;
}

export function userAccessId(identity: Pick<UserAccessIdentity, 'provider' | 'issuer' | 'subject'>): string {
  return createHash('sha256').update(JSON.stringify([identity.provider, identity.issuer, identity.subject])).digest('hex');
}

export interface MemoryStore {
  /** Extension registrations, independent of chat usage or Enterprise personalization. */
  registerDashboard(dashboard: DashboardRegistration): Promise<void>;
  listDashboards(): Promise<RegisteredDashboard[]>;
  /**
   * Liest die zentral (Admin-UI) konfigurierten Slash-Befehle — null, wenn
   * nie konfiguriert (Aufrufer verwendet dann DEFAULT_SLASH_COMMANDS aus
   * @openvizpilot/shared) ODER wenn der gespeicherte Wert nicht mehr dem
   * aktuellen Schema entspricht (wie bei getPrefs: ungültig = "nichts da").
   */
  getSlashCommands(): Promise<SlashCommand[] | null>;
  /**
   * Ersetzt die Slash-Befehle komplett (Singleton-Zeile). `null` setzt auf
   * die eingebauten Defaults zurück (löscht die gespeicherte Zeile) — dafür
   * nutzt die Admin-Route DELETE /api/admin/commands.
   */
  setSlashCommands(commands: SlashCommand[] | null): Promise<void>;
  /**
   * Admin-verwalteter Modell-Katalog (Anzeigenamen für die Extension) — null,
   * wenn nie konfiguriert (dann gilt die Endpunkt-Liste ∩ OVP_MODEL_ALLOWLIST)
   * ODER wenn der gespeicherte Wert nicht mehr dem Schema entspricht.
   */
  getModelCatalog(): Promise<ModelOption[] | null>;
  /** Ersetzt den Modell-Katalog komplett (Singleton-Zeile); null setzt zurück. */
  setModelCatalog(catalog: ModelOption[] | null): Promise<void>;
  /**
   * Admin-verwalteter Kennzahlenkatalog (Trust Layer, siehe
   * @openvizpilot/shared/metrics.ts) — null, wenn nie konfiguriert (dann gilt
   * ein leerer Katalog: kein <metric_catalog>-Block, kein lookup_metric-Tool)
   * ODER wenn der gespeicherte Wert nicht mehr dem Schema entspricht.
   */
  getMetricCatalog(): Promise<Metric[] | null>;
  /** Ersetzt den Kennzahlenkatalog komplett (Singleton-Zeile); null löscht ihn. */
  setMetricCatalog(catalog: Metric[] | null): Promise<void>;
  /** Playbook (Starter + Slash-Befehle) eines Dashboards — null, wenn keins/ungültig. */
  getPlaybook(dashboardKey: string): Promise<DashboardPlaybook | null>;
  /** Ersetzt das Playbook eines Dashboards; null löscht es. */
  setPlaybook(dashboardKey: string, playbook: DashboardPlaybook | null): Promise<void>;
  /** Alle gespeicherten Playbooks (Admin-UI), ungültige übersprungen. */
  listPlaybooks(): Promise<Array<{ dashboardKey: string; playbook: DashboardPlaybook }>>;
  /**
   * Aggregiert ANONYME Nutzungs-Events zu einem Tages-Zähler (Tag · Metrik ·
   * Key → count+1). NIE Frage-/Antwort-Inhalte oder User-IDs entgegennehmen
   * — das erzwingt bereits die Metrik-Whitelist in @openvizpilot/shared
   * (usage.ts) am öffentlichen /api/stats-Endpunkt.
   */
  recordUsage(events: Array<{ metric: string; key: string; count?: number }>): Promise<void>;
  /** Aggregierte Zähler der letzten `days` Tage (inklusive heute), neueste zuerst. */
  getUsageStats(days: number): Promise<Array<{ day: string; metric: string; key: string; count: number }>>;
  /**
   * Geheimer Salt für Nutzungs-Pseudonyme (usage-pseudonym.ts) — wird beim
   * ersten Zugriff race-sicher erzeugt und ist danach für alle Replicas
   * identisch.
   */
  getUsageSalt(): Promise<string>;
  /**
   * Zählt eine Frage für (Tag · Dashboard · Pseudonym) hoch. userToken '' =
   * Anwender unbekannt (keine User-ID im Request) — zählt als Frage, aber
   * nicht als Anwender. NIE Namen, Roh-IDs oder Inhalte.
   */
  recordDashboardUsage(dashboardKey: string, userToken: string): Promise<void>;
  /** Fragen pro (Dashboard · Pseudonym) der letzten `days` Tage, über Tage summiert. */
  getDashboardUsage(days: number): Promise<Array<{ dashboardKey: string; userToken: string; questions: number }>>;
  /** Admin-Konto (Passwort-Modus) — null, wenn die Ersteinrichtung noch aussteht. */
  getAdminAccount(): Promise<AdminAccount | null>;
  /**
   * Legt das Admin-Konto EINMALIG an — false, wenn es schon existiert.
   * Race-sicher über einen bedingten Insert auf die Singleton-Zeile (id=1):
   * Bei zwei gleichzeitigen Ersteinrichtungen gewinnt genau eine.
   */
  createAdminAccount(passwordHash: string): Promise<boolean>;
  /**
   * Reserviert einen Login-Versuch ATOMAR in der DB (ein einzelnes UPDATE mit
   * Sperr-/Fenster-Logik + RETURNING), BEVOR das Passwort geprüft wird. Liefert
   * die Nummer des Versuchs im Fenster oder null, wenn das Konto gesperrt ist —
   * dann darf das Passwort nicht geprüft werden. Der letzte erlaubte Versuch
   * setzt die Sperre gleich mit; ein erfolgreicher Login hebt sie über
   * resetAdminLoginFailures wieder auf. Bewusst KEIN Read-Modify-Write im
   * Prozess: ein Request-Burst sähe sonst durchgehend das ungesperrte Konto —
   * auch über mehrere Replicas hinweg.
   */
  reserveAdminLoginAttempt(nowMs: number, windowMs: number, maxAttempts: number, lockedUntilMs: number): Promise<number | null>;
  /** Setzt Versuchs-/Sperr-Zustand nach erfolgreichem Login zurück. */
  resetAdminLoginFailures(): Promise<void>;
  createAdminSession(tokenHash: string, expiresAtMs: number): Promise<void>;
  /** true, wenn die Session existiert und nicht abgelaufen ist; räumt Abgelaufenes lazy weg. */
  hasAdminSession(tokenHash: string, nowMs: number): Promise<boolean>;
  deleteAdminSession(tokenHash: string): Promise<void>;
  // --- Lokale Benutzer (Open-Core-Anmeldung in der Extension) ---
  listUsers(): Promise<LocalUser[]>;
  getUserAuth(username: string): Promise<LocalUserAuth | null>;
  /** false, wenn der Benutzername schon vergeben ist (race-sicherer Insert). */
  createUser(username: string, displayName: string, passwordHash: string): Promise<boolean>;
  /** Setzt das Passwort, hebt eine Sperre auf und beendet alle Sitzungen — in EINER Transaktion. */
  setUserPassword(username: string, passwordHash: string): Promise<boolean>;
  setUserDisabled(username: string, disabled: boolean): Promise<boolean>;
  deleteUser(username: string): Promise<boolean>;
  /** Wie reserveAdminLoginAttempt — null auch für unbekannte und deaktivierte Konten. */
  reserveUserLoginAttempt(username: string, nowMs: number, windowMs: number, maxAttempts: number, lockedUntilMs: number): Promise<number | null>;
  resetUserLoginFailures(username: string): Promise<void>;
  /**
   * Legt die Sitzung nur für ein vorhandenes, aktives Konto an; der Login übergibt zusätzlich den
   * geprüften Hash. false = Passwort wurde seit der Prüfung geändert (oder Konto deaktiviert) —
   * sonst überlebte eine Anmeldung mit dem alten Passwort das Zurücksetzen.
   */
  createUserSession(tokenHash: string, username: string, expiresAtMs: number, verifiedPasswordHash?: string): Promise<boolean>;
  /** Benutzername der gültigen Session oder null; räumt Abgelaufenes lazy weg. */
  getUserSession(tokenHash: string, nowMs: number): Promise<string | null>;
  deleteUserSession(tokenHash: string): Promise<void>;
  deleteUserSessions(username: string): Promise<void>;
  ensureUserAccess(identity: UserAccessIdentity): Promise<UserAccess>;
  getUserAccess(id: string): Promise<UserAccess | null>;
  listUserAccess(): Promise<UserAccess[]>;
  setUserAccess(id: string, grants: UserAccessGrants): Promise<boolean>;
  /** Zeitpunkt der Einwilligung zur serverseitigen Datenabfrage (W5) — null, wenn nie erteilt oder widerrufen. */
  getServerDataConsent(id: string): Promise<Date | null>;
  /** Speichert die Einwilligung. Widerruf (Freigabe abschalten) läuft über `setUserAccess`, nicht hierüber. */
  setServerDataConsent(id: string, at: Date): Promise<void>;
  // --- Admin-Einstellungen: Anmeldung/OIDC/Lizenz (überschreiben Env) ---
  // Beide Getter: null = nie gesetzt; ungültiger Inhalt wirft StoredSettingsError.
  getAuthSettings(): Promise<StoredAuthSettings | null>;
  setAuthSettings(settings: StoredAuthSettings | null): Promise<void>;
  // --- Admin-Einstellung: LLM-Endpunkt (überschreibt OVP_LLM_*, llm/endpoint.ts) ---
  getLlmEndpointSettings(): Promise<LlmEndpointSettings | null>;
  setLlmEndpointSettings(settings: LlmEndpointSettings | null): Promise<void>;
  /**
   * Schließt die Datenbankverbindung. ACHTUNG: Sie wird mit dem
   * Personalisierungs-Store der Enterprise-Edition geteilt — im laufenden
   * Betrieb `MemoryBackend.close()` verwenden, nicht diese Methode direkt.
   */
  close(): Promise<void>;
}

export interface MemoryBackend {
  tableau: TableauStore;
  mcp: McpStore;
  /** Kern-Store: Admin, Anmeldung, Befehle, Playbooks, Modelle, Statistik. */
  store: MemoryStore;
  /** Enterprise-Personalisierung auf DERSELBEN Verbindung (ee/). */
  personalization: PersonalizationStore;
  /** Zustand des Lizenz-Heartbeats (ee/), ebenfalls auf derselben Verbindung. */
  telemetry: TelemetryStore;
  /** Audit-Log des serverseitigen Datenzugriffs (W5, ee/) — an TableauService (Option `audit`) übergeben. */
  serverDataAudit: ServerDataAuditStore;
  /** Beobachtungsregeln von Watch (W6, ee/), ebenfalls auf derselben Verbindung. */
  watch: WatchStore;
  /** Ablage für den System-Browser-Login aus Tableau Desktop (ee/, siehe auth-routes.ts), ebenfalls auf derselben Verbindung. */
  authRelay: AuthRelayStore;
  /**
   * Schließt die gemeinsame Verbindung — danach sind BEIDE Stores tot. Der
   * einzige richtige Weg, das Backend zu beenden; `store.close()` direkt
   * aufzurufen träfe denselben Handle, ließe aber offen, dass damit auch die
   * Personalisierung endet.
   */
  close(): Promise<void>;
}

/**
 * Öffnet die Datenbank EINMAL und baut beide Sichten darauf: den Kern-Store und
 * den Personalisierungs-Store aus ee/. Zwei Handles auf dieselbe Datei bzw. ein
 * zweiter Pool wären reine Verschwendung — und bei SQLite zusätzlich riskant.
 */
export function createMemoryStore(config: AppConfig, logger: Logger): MemoryBackend | null {
  if (config.memoryDatabaseUrl) {
    const pool = openPgPool(config.memoryDatabaseUrl, logger);
    const store = createPgMemoryStore(pool, logger);
    const telemetry = createPgTelemetryStore(pool, logger);
    return {
      store,
      mcp: createPgMcpStore(pool),
      tableau: createPgTableauStore(pool),
      personalization: createPgPersonalizationStore(pool, logger),
      telemetry,
      // Installations-ID (Pseudonym-Grundlage) kommt vom Telemetry-Store — dieselbe Verbindung.
      serverDataAudit: createPgServerDataAuditStore(pool, telemetry, logger),
      watch: createPgWatchStore(pool, logger),
      authRelay: createPgAuthRelayStore(pool, logger),
      close: () => store.close(),
    };
  }
  if (config.memoryDbPath) {
    const db = openSqliteDatabase(config.memoryDbPath);
    const store = createSqliteMemoryStore(db, logger);
    const telemetry = createSqliteTelemetryStore(db);
    return {
      store,
      mcp: createSqliteMcpStore(db),
      tableau: createSqliteTableauStore(db),
      personalization: createSqlitePersonalizationStore(db),
      telemetry,
      serverDataAudit: createSqliteServerDataAuditStore(db, telemetry),
      watch: createSqliteWatchStore(db),
      authRelay: createSqliteAuthRelayStore(db),
      close: () => store.close(),
    };
  }
  return null;
}
