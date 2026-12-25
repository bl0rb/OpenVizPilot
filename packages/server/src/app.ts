import { serveStatic } from '@hono/node-server/serve-static';
import {
  createAuthCallbackRoute,
  createPersonalizationRoutes,
  describeLicense,
  sendHeartbeatOnce,
  startHeartbeat,
  USAGE_WINDOW_DAYS,
  EE_FEATURES,
  hasFeature,
  requireOidcUser,
  type AuthVariables,
  type EeFeature,
  type LicenseStatus,
  type HeartbeatAction,
  type HeartbeatResponseInfo,
  type TelemetryStore,
  McpService,
  createMcpRoute,
  TableauService,
  createTableauRoute,
  createTableauEasRoute,
  EAS_PATH,
  WatchEngine,
  createWatchRoute,
  createProtectedResourceRoute,
  createTableauMcpRoute,
  requireMcpAccessToken,
  TABLEAU_MCP_PATH,
} from '@openvizpilot/ee/server';
import { Hono } from 'hono';
import { createHash } from 'node:crypto';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';
import { routePath } from 'hono/route';
import { adminPageHtml } from './admin-page';
import { createAuthStateProvider, type AuthStateProvider } from './auth-state';
import type { AppConfig } from './env';
import { createLlmEndpointProvider } from './llm/endpoint';
import { createLogger, type Logger } from './logger';
import { createMemoryStore, type MemoryStore } from './memory/store';
import { createAdminRoute } from './routes/admin';
import { createAuthRoutes, requireLocalUser } from './routes/auth';
import { createChatRoute } from './routes/chat';
import { createCommandsRoute } from './routes/commands';
import { createDashboardsRoute } from './routes/dashboards';
import { createDesktopRoute } from './routes/desktop';
import { createHealthRoute } from './routes/health';
import { createMetricsRoute } from './routes/metrics';
import { createModelsRoute } from './routes/models';
import { createStatsRoute } from './routes/stats';
import { requireUserAccess } from './user-access';

const MAX_BODY_BYTES = 1024 * 1024;

export function createApp(config: AppConfig): {
  app: Hono<AuthVariables>;
  logger: Logger;
  memoryStore: MemoryStore | null;
  authState: AuthStateProvider;
  /** Lease-Zustand der Installation (Tests aktivieren darüber; sonst nur intern). */
  telemetryStore: TelemetryStore | null;
  /** Hält alles sofort an, ohne auf Laufendes zu warten (Tests). */
  stopHeartbeat: () => void;
  /** Shutdown, Schritt 1: Zeitgeber anhalten. Tableau bleibt für laufende Antworten nutzbar. */
  beginShutdown: () => void;
  /** Shutdown, Schritt 2 (nach der letzten Antwort): laufende Watch-Zustellung und Fakten-Extraktion abwarten, dann Tableau schließen. */
  finishBackgroundWork: () => Promise<void>;
} {
  const logger = createLogger(config.logLevel);
  const backend = createMemoryStore(config, logger);
  const memoryStore = backend?.store ?? null;
  // LLM-Endpunkt: Env-Default, in der Admin-UI überschreibbar (llm/endpoint.ts). `client`
  // folgt dem jeweils wirksamen Endpunkt; ein Request lädt nach Ablauf des Caches neu.
  const llmEndpoint = createLlmEndpointProvider(config, memoryStore, logger);
  const client = llmEndpoint.client;
  void llmEndpoint.refresh();
  // Speicher der Enterprise-Personalisierung (ee/) auf derselben Verbindung.
  const personalizationStore = backend?.personalization ?? null;
  const telemetryStore = backend?.telemetry ?? null;
  if (memoryStore) {
    logger.info('User-Memory aktiv', {
      backend: config.memoryDatabaseUrl ? 'postgres' : 'sqlite',
      model: config.memoryModel,
    });
  }

  // Anmelde-Zustand (Modus, OIDC-Client, Enterprise-Lizenz) — Env-Defaults,
  // zur Laufzeit aus der Admin-UI überschreibbar (auth-state.ts).
  const authState = createAuthStateProvider(config, memoryStore, logger, telemetryStore);
  void authState.get().then((state) => {
    if (state.license.status !== 'none') logger.info('Enterprise-Lizenz', describeLicense(state.license, state.lease));
    logger.info('Anmeldung', { mode: state.mode, source: state.source, ...(state.blockedReason ? { blocked: state.blockedReason } : {}) });
  });
  const authLog = (level: 'info' | 'warn' | 'error', msg: string, data?: Record<string, unknown>) =>
    logger[level](msg, data);
  /** Lizenzprüfung pro Request — ein in der Admin-UI eingetragener Schlüssel wirkt sofort. */
  const licensedFeature = async (feature: EeFeature): Promise<boolean> => hasFeature((await authState.get()).license, feature);
  const mcp = backend ? new McpService(backend.mcp, {
    hasFeature: licensedFeature,
    salt: () => backend.store.getUsageSalt(),
    principal: async (user) => {
      const state = await authState.get();
      return !state.blockedReason && (state.mode === 'local' || state.mode === 'oidc') ? `${state.mode}:${user}` : null;
    },
  }, logger) : null;
  const tableau = backend ? new TableauService(backend.tableau, async () => {
    const state = await authState.get();
    return {
      licensed: hasFeature(state.license, 'tableauServer') && hasFeature(state.license, 'sso'),
      // W5: serverseitiger Datenzugriff braucht zusätzlich das Feature `serverData` — geprüft in TableauService.viewData.
      serverDataLicensed: hasFeature(state.license, 'serverData') && hasFeature(state.license, 'tableauServer') && hasFeature(state.license, 'sso'),
      oidcReady: state.mode === 'oidc' && Boolean(state.oidc) && !state.blockedReason,
      issuer: state.oidcSettings?.issuer ?? null,
      identityRevision: createHash('sha256').update(JSON.stringify([state.mode, state.oidcSettings])).digest('hex'),
      // Grundlage der EAS-Issuer-URL im oauth2-trust-Modus — dieselbe Public URL wie für die SSO-Redirect-URI.
      publicUrl: state.publicUrl,
    };
  }, logger, () => backend.store.getUsageSalt(), { audit: backend.serverDataAudit }) : null;

  /**
   * Watch (W6, ee/): wertet Beobachtungsregeln nach Zeitplan im Namen der jeweiligen
   * Person aus (derselbe Lesepfad wie `tableau.viewData`) und stellt Alerts zu. Läuft
   * nur mit Datenbank UND Tableau-Integration — unabhängig von der Lizenz beim Start,
   * damit eine später in der Admin-UI aktivierte Lizenz ohne Neustart greift. Die Engine
   * selbst prüft Lizenz/Freigabe/Einwilligung bei jedem Lauf. Mit `OVP_WATCH_ENABLED=false`
   * tickt sie nur für die Löschfristen; den Schalter bekommt sie aus der geprüften
   * Konfiguration, damit beide ihn nie verschieden auslegen.
   */
  const watchEngine = backend && tableau
    ? new WatchEngine({
        store: backend.watch, tableau, users: memoryStore!, hasFeature: licensedFeature, logger,
        licenseUnknown: async () => (await authState.get()).licenseUnknown,
        env: { ...process.env, OVP_WATCH_ENABLED: String(config.watchEnabled) },
      })
    : null;
  watchEngine?.start();

  /**
   * Lizenz-Heartbeat (ee/): meldet einmal täglich, dass diese Lizenz läuft, und
   * erneuert die Lease der Installation. Nur mit gültiger Lizenz, nur mit
   * Datenbank — Open Core sendet nie, und ein Fehler der Gegenstelle bleibt
   * folgenlos (siehe ee/server/src/telemetry.ts).
   */
  const heartbeat =
    telemetryStore && memoryStore
      ? {
          endpoint: config.telemetryEndpoint,
          license: async () => {
            const state = await authState.get();
            // Signaturprüfung ohne Lease: Auch eine blockierte Installation meldet sich weiter.
            return { status: state.verifiedLicense, token: state.licenseToken };
          },
          version: config.appVersion,
          environment: config.environment,
          publicUrl: async () => (await authState.get()).publicUrl,
          store: telemetryStore,
          usage: async () => {
            // Nur Zahlen: unterschiedliche Pseudonyme und Anzahl Dashboards.
            const rows = await memoryStore.getDashboardUsage(USAGE_WINDOW_DAYS);
            return {
              activeUsers30d: new Set(rows.map((r) => r.userToken).filter(Boolean)).size,
              dashboards: new Set(rows.map((r) => r.dashboardKey)).size,
            };
          },
          logger,
          leaseTrustedKeys: config.leaseTrustedKeys,
          leaseActive: async () => (await authState.get()).lease.state === 'active',
        }
      : null;
  const stopHeartbeat = heartbeat ? startHeartbeat(heartbeat) : () => undefined;
  /**
   * Sofortiger Heartbeat (neuer Lizenzschlüssel, „Jetzt aktualisieren“, Stilllegen/Übertragen,
   * Installationsliste) — wirft nie.
   */
  const refreshLease = heartbeat
    ? (options: { action?: HeartbeatAction; onResponse?: (info: HeartbeatResponseInfo) => void; reactivate?: boolean } = {}) =>
        sendHeartbeatOnce(heartbeat, Date.now(), { force: true, ...options }).catch(() => 'failed' as const)
    : null;

  /** Laufende Fakten-Extraktionen — der Shutdown wartet auf sie, sonst ginge das Ergebnis der letzten Antwort verloren. */
  const extractions = new Set<Promise<void>>();
  const trackExtraction = (task: Promise<void>): void => {
    extractions.add(task);
    void task.finally(() => extractions.delete(task));
  };
  const beginShutdown = (): void => {
    stopHeartbeat();
    void watchEngine?.stop();
  };

  const app = new Hono<AuthVariables>();

  // Honos Vorgabe schriebe das ganze Fehlerobjekt (bei pg mit Host und Werten) ins Log. Nur die
  // Fehlerklasse und das Routenmuster ausgeben — der konkrete Pfad kann Benutzernamen enthalten.
  app.onError((err, c) => {
    if ('getResponse' in err) {
      const response = err.getResponse();
      return c.newResponse(response.body, response);
    }
    logger.error('request failed', { name: err.name, method: c.req.method, route: routePath(c) });
    return c.json({ error: 'Interner Serverfehler' }, 500);
  });

  app.use(
    '*',
    bodyLimit({
      maxSize: MAX_BODY_BYTES,
      onError: (c) => c.json({ error: 'Request zu groß' }, 413),
    }),
  );

  // Security-Header für ausgelieferte Seiten (Prod-Serving der Extension).
  // img-src ohne externe Hosts blockiert Bild-Beacons als Exfiltrationskanal;
  // KEIN frame-ancestors/X-Frame-Options — die Extension läuft im Tableau-iframe.
  app.use('*', async (c, next) => {
    await next();
    if (c.req.path.startsWith('/api/')) return;
    if (c.req.path === '/admin' || c.req.path === '/auth/callback') {
      // Admin-UI: eigenständige Seite (läuft NICHT im Tableau-iframe), daher
      // zusätzlich frame-ancestors 'none'. Das Template ist ein einziger
      // Template-String mit Inline-<style>/<script> (kein Build-Schritt) —
      // dafür braucht es 'unsafe-inline'.
      c.res.headers.set(
        'Content-Security-Policy',
        "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'" + (c.req.path === '/admin' ? "; font-src 'self' data:" : ''),
      );
      c.res.headers.set('X-Frame-Options', 'DENY');
    } else {
      c.res.headers.set(
        'Content-Security-Policy',
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' https:; object-src 'none'; base-uri 'self'",
      );
    }
    c.res.headers.set('X-Content-Type-Options', 'nosniff');
    c.res.headers.set('Referrer-Policy', 'no-referrer');
  });

  // Dev (Vite-Proxy) und Prod (Same-Origin-Serving) brauchen kein CORS.
  // OVP_ALLOWED_ORIGINS ist der Escape Hatch für getrenntes Hosting.
  if (config.allowedOrigins.length > 0) {
    app.use('/api/*', cors({ origin: config.allowedOrigins }));
  }

  // Öffentliche OIDC-Discovery/JWKS für den Tableau-EAS-Modus (OAuth 2.0 Trust) —
  // Tableau ruft beide URLs unangemeldet auf, siehe eas.ts/eas-routes.ts. Liegt
  // außerhalb von /api/* und damit vor bzw. unabhängig von der API-Auth unten;
  // 404, solange der Modus nicht aktiv ist oder kein Schlüssel existiert.
  app.route(EAS_PATH, createTableauEasRoute(tableau?.store ?? null, async () => (await authState.get()).publicUrl));

  // Zugriffsschutz für /api/* — Modus zur Laufzeit aus authState:
  // - token: Shared-Token gegen Missbrauch als offener LLM-Proxy (OVP_API_AUTH_TOKEN)
  // - local: Open Core — Benutzerkonten aus der Admin-UI, Sitzungs-Token (DB);
  //          `authUser` = Benutzername
  // - oidc:  Enterprise — jeder Request trägt ein verifiziertes ID-Token des
  //          IdP; `authUser` = sub. Ohne gültige SSO-Lizenz/Konfiguration
  //          bleibt die API GESCHLOSSEN (503 mit Begründung), nie offen.
  // - none:  Zugriff MUSS auf Netzwerkebene beschränkt werden (docs/admin-deployment.md).
  // In allen Modi ersetzt `authUser` die client-asserted Tableau-ID (Memory,
  // Präferenzen, Statistik). AUSGENOMMEN: /api/admin/* (eigenes Admin-Regime)
  // und /api/auth/* (Login-Handshake).
  // /api/tableau-mcp prüft sein eigenes Access-Token (Audience der MCP-Ressource, siehe unten).
  // Endet nur die SSO-Lizenz, bleiben genau GET und DELETE /api/memory (eigene Fakten einsehen und
  // löschen) mit verifiziertem ID-Token offen — exakter Pfad, damit nichts daneben mitrutscht.
  const isOwnFacts = (method: string, path: string) => path === '/api/memory' && (method === 'GET' || method === 'DELETE');
  const isExempt = (path: string) => path.startsWith('/api/admin/') || path.startsWith('/api/auth/') || path === TABLEAU_MCP_PATH || path.startsWith(`${TABLEAU_MCP_PATH}/`);
  const tokenExpected = config.apiAuthToken ? `Bearer ${config.apiAuthToken}` : null;
  app.use('/api/*', async (c, next) => {
    if (isExempt(c.req.path)) {
      await next();
      return;
    }
    const state = await authState.get();
    if (state.blockedReason) {
      if (state.ownFactsOidc && isOwnFacts(c.req.method, c.req.path)) return requireOidcUser(state.ownFactsOidc, authLog)(c, next);
      return c.json({ error: state.blockedReason, code: 'auth_unavailable' }, 503);
    }
    switch (state.mode) {
      case 'none':
        await next();
        return;
      case 'token':
        if (!tokenExpected || c.req.header('authorization') !== tokenExpected) {
          return c.json({ error: 'Nicht autorisiert' }, 401);
        }
        await next();
        return;
      case 'local':
        if (!memoryStore) return c.json({ error: 'Passwort-Anmeldung benötigt einen Memory-Store' }, 503);
        return requireLocalUser(memoryStore, logger)(c, next);
      case 'oidc':
        if (!state.oidc) return c.json({ error: 'Single Sign-On nicht verfügbar', code: 'auth_unavailable' }, 503);
        return requireOidcUser(state.oidc, authLog)(c, next);
    }
  });

  // Tableau-MCP (Enterprise): OAuth-Resource-Server für externe Agenten (Weave, VS Code, Claude Code).
  // Access-Token mit der Audience OVP_OIDC_MCP_AUDIENCE → `oidcUser`; Freigabe „Tableau-API“ prüft danach
  // requireUserAccess wie bei /api/tableau-server. Die Discovery-Metadaten liegen öffentlich unter
  // /.well-known/oauth-protected-resource (RFC 9728).
  const mcpAccess = async () => {
    const state = await authState.get();
    return { issuer: state.oidcSettings?.issuer ?? null, publicUrl: state.publicUrl, oidc: state.oidc, ready: state.mode === 'oidc' && Boolean(state.oidc) && !state.blockedReason };
  };
  app.use(`${TABLEAU_MCP_PATH}/*`, requireMcpAccessToken(config.tableauMcp, mcpAccess, authLog));
  app.use(TABLEAU_MCP_PATH, requireMcpAccessToken(config.tableauMcp, mcpAccess, authLog));
  app.route('/.well-known/oauth-protected-resource', createProtectedResourceRoute(config.tableauMcp, mcpAccess));
  app.use('/api/*', requireUserAccess(memoryStore, logger));
  // Admin-UI-Änderungen am LLM-Endpunkt auch auf anderen Replicas übernehmen (Cache 15 s).
  app.use('/api/*', async (_c, next) => {
    await llmEndpoint.refresh();
    await next();
  });
  app.route('/api/auth', createAuthRoutes({ authState, store: memoryStore, logger, tableau }));
  // Relay für den System-Browser-Login aus Tableau Desktop: nur mit Betriebsdatenbank (gemeinsam
  // über alle Replicas) und nur, solange der SSO-Login möglich ist — dieselbe Bedingung wie /api/auth/exchange.
  app.route(
    '/auth/callback',
    createAuthCallbackRoute({
      relay: backend?.authRelay ?? null,
      relayEnabled: async () => {
        const state = await authState.get();
        return state.mode === 'oidc' && Boolean(state.oidc ?? state.ownFactsOidc);
      },
      log: authLog,
    }),
  );

  // Sitzungs-Check der Extension beim Start: läuft durch den Guard oben, liefert
  // also 401, wenn das gespeicherte Token (nach Moduswechsel, Ablauf, Sperre)
  // nicht mehr gilt — die Extension zeigt dann sofort das Login-Gate.
  app.get('/api/session', (c) => {
    // Nur die Freigabe-Flags nach außen — `consent` hält Store-Funktionen, `id` ist intern.
    const access = c.get('userAccess');
    return c.json({
      user: c.get('authUser') ?? null,
      access: { ai: Boolean(access?.ai), tableauApi: Boolean(access?.tableauApi), serverData: Boolean(access?.serverData) },
    });
  });

  // Welche Enterprise-Funktionen die Lizenz gerade freischaltet — die Extension
  // blendet danach Memory- und Abfragen-Bereiche ein oder aus, statt sie
  // anzubieten und beim Speichern zu scheitern.
  app.get('/api/features', async (c) => {
    const { license } = await authState.get();
    return c.json({ features: visibleFeatures(license, c.get('userAccess')) });
  });

  app.route('/healthz', createHealthRoute());
  app.route('/api/models', createModelsRoute(config, logger, client, memoryStore));
  app.route('/api/chat', createChatRoute(config, logger, client, memoryStore, personalizationStore, licensedFeature, mcp, tableau, trackExtraction));
  app.route('/api/mcp', createMcpRoute(mcp, logger, licensedFeature));
  // Desktop-App (clients/desktop, Enterprise): serverseitiger Agenten-Loop über die Tableau-Server-Tools.
  app.route('/api/desktop', createDesktopRoute(config, logger, client, memoryStore, licensedFeature, tableau));
  app.route('/api/tableau-server', createTableauRoute(tableau, {
    isRegisteredDashboard: memoryStore ? async (key) => (await memoryStore.listDashboards()).some((dashboard) => dashboard.dashboardKey === key) : undefined,
  }));
  app.route(TABLEAU_MCP_PATH, createTableauMcpRoute({ tableau, hasFeature: licensedFeature, logger, metricCatalog: async () => (memoryStore ? memoryStore.getMetricCatalog() : null) }));
  app.route('/api/watch', createWatchRoute({ store: backend?.watch ?? null, engine: watchEngine, tableau, hasFeature: licensedFeature, logger }));
  // Personalisierung (User-Memory, eigene Abfragen) liegt in ee/ und ist
  // lizenzpflichtig — der Pfad bleibt /api/memory, damit ältere Extensions
  // weiter funktionieren.
  app.route('/api/memory', createPersonalizationRoutes({ store: personalizationStore, logger, hasFeature: licensedFeature }));
  app.route('/api/commands', createCommandsRoute(memoryStore, logger));
  app.route('/api/metrics', createMetricsRoute(memoryStore, logger));
  app.route('/api/dashboards', createDashboardsRoute(memoryStore, logger));
  app.route('/api/stats', createStatsRoute(memoryStore, logger));
  app.route('/api/admin', createAdminRoute(config, memoryStore, logger, client, authState, telemetryStore, backend?.mcp ?? null, tableau, backend?.watch ?? null, refreshLease, llmEndpoint, personalizationStore));

  // Admin-UI: erreichbar mit statischem OVP_ADMIN_TOKEN ODER — für den
  // Passwort-Modus mit Ersteinrichtung — sobald ein Memory-Store existiert
  // (routes/admin.ts). Ohne beides: 404 wie jede unbekannte Route.
  if (config.adminToken || memoryStore) {
    app.get('/admin', (c) => c.html(adminPageHtml));
  }

  if (config.serveStaticDir) {
    app.use('*', serveStatic({ root: config.serveStaticDir }));
  }

  return {
    app, logger, memoryStore, authState, telemetryStore,
    stopHeartbeat: () => { beginShutdown(); void tableau?.stop(); },
    beginShutdown,
    finishBackgroundWork: async () => {
      await Promise.all([watchEngine?.stop(), ...extractions]);
      await tableau?.stop();
    },
  };
}

/**
 * Was die Extension anbieten darf (GET /api/features). Muss dieselben Hürden abbilden wie die
 * serverseitige Ausführung, sonst zeigt die Oberfläche Funktionen, die der Server dann ablehnt oder
 * still zurückstuft: Serverdaten brauchen wie im Chat (routes/chat.ts) und in Watch (ee/watch/routes.ts)
 * die Lizenzen serverData, tableauServer und sso sowie die Freigaben „Tableau-API“ UND „Serverdaten“;
 * Watch zusätzlich die Lizenz watch. Die Laufzeitverfügbarkeit von Tableau Server (Integration an,
 * Site, Claim) prüft erst der Chat — dafür gibt es dort den sichtbaren Rückstufungshinweis.
 */
export function visibleFeatures(
  license: LicenseStatus,
  access: { ai?: boolean; tableauApi?: boolean; serverData?: boolean } | undefined,
): Record<EeFeature, boolean> {
  const tableauLicensed = hasFeature(license, 'tableauServer') && hasFeature(license, 'sso');
  const serverData = tableauLicensed && hasFeature(license, 'serverData')
    && Boolean(access?.tableauApi) && Boolean(access?.serverData);
  return Object.fromEntries(EE_FEATURES.map((feature) => [feature,
    feature === 'tableauServer' ? hasFeature(license, feature) && Boolean(access?.tableauApi)
      : feature === 'serverData' ? serverData
        : feature === 'watch' ? serverData && hasFeature(license, 'watch')
          : hasFeature(license, feature) && Boolean(access?.ai)])) as Record<EeFeature, boolean>;
}
