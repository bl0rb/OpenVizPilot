import { t, type AuthConfigResponse, type AuthSession } from '@openvizpilot/shared';

/**
 * Anmeldung der Extension an der Middleware (Open Core: lokale Benutzer;
 * Enterprise: OIDC-Popup aus ee/). Die Sitzung (Bearer-Token) liegt nur im
 * sessionStorage des Tableau-iframes — nie im Workbook.
 *
 * Der sessionStorage gilt je Extension-Origin und Tab, also für alle Workbooks
 * gemeinsam; die Backend-URL setzt dagegen der Workbook-Autor. Deshalb steckt
 * der Origin des ausstellenden Backends im Schlüssel: Ein anderes Backend
 * findet die Sitzung nicht und bekommt das Token nie zu sehen.
 */

const SESSION_KEY = 'openvizpilot.session';

/** Schlüssel der Sitzung für das aufgelöste Backend ('' = eigener Origin der Extension). */
function sessionKey(baseUrl: string): string {
  return `${SESSION_KEY}:${new URL(baseUrl || window.location.href).origin}`;
}

/** `user`: vom Server geprüfte Identität dieser Sitzung; null ohne persönliche Anmeldung. */
export interface UserAccess { ai: boolean; tableauApi: boolean; user: string | null }

export async function fetchUserAccess(baseUrl: string, token: string, signal?: AbortSignal): Promise<UserAccess> {
  const res = await fetch(`${baseUrl}/api/session`, {
    headers: token ? { authorization: `Bearer ${token}` } : {}, signal, cache: 'no-store',
  });
  if (!res.ok) {
    // Gesperrte Anmeldung (z. B. Lizenz abgelaufen): den Grund des Servers zeigen, nicht nur den Status.
    const failure = (await res.json().catch(() => null)) as { code?: unknown; error?: unknown } | null;
    if (failure?.code === 'auth_unavailable' && typeof failure.error === 'string') throw new Error(failure.error);
    throw new Error(t('app.access.statusUnavailableHttp', undefined, { status: res.status }));
  }
  const body = await res.json();
  if (typeof body?.access?.ai !== 'boolean' || typeof body?.access?.tableauApi !== 'boolean') {
    throw new Error(t('app.access.statusUnavailable'));
  }
  return { ai: body.access.ai, tableauApi: body.access.tableauApi, user: typeof body.user === 'string' ? body.user : null };
}

export async function fetchAuthConfig(baseUrl: string): Promise<AuthConfigResponse> {
  try {
    const res = await fetch(`${baseUrl}/api/auth/config`);
    const data = (await res.json()) as AuthConfigResponse;
    if (data && ['none', 'token', 'local', 'oidc'].includes(data.mode)) return data;
    return { mode: 'none' };
  } catch {
    // Middleware nicht erreichbar: kein Gate — der Chat meldet den Fehler selbst.
    return { mode: 'none' };
  }
}

export function loadSession(baseUrl: string): AuthSession | null {
  try {
    // Sitzung einer älteren Version ohne Backend-Bezug: Aussteller unbekannt, also verwerfen.
    sessionStorage.removeItem(SESSION_KEY);
    const key = sessionKey(baseUrl);
    const raw = sessionStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as AuthSession;
    if (!parsed.token || typeof parsed.expiresAt !== 'number') return null;
    if (parsed.expiresAt <= Date.now()) {
      sessionStorage.removeItem(key);
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function saveSession(baseUrl: string, session: AuthSession): void {
  try {
    sessionStorage.setItem(sessionKey(baseUrl), JSON.stringify(session));
  } catch {
    /* privater Modus o. ä. — Session gilt dann nur im Speicher */
  }
}

export function clearSession(baseUrl: string): void {
  try {
    sessionStorage.removeItem(sessionKey(baseUrl));
  } catch {
    /* ignorieren */
  }
}

/** Open-Core-Login mit Benutzername/Passwort (Konten aus der Admin-UI). */
export async function loginLocal(baseUrl: string, username: string, password: string): Promise<AuthSession> {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  const body = (await res.json().catch(() => ({}))) as Partial<AuthSession> & { error?: string };
  if (!res.ok || !body.token || typeof body.expiresAt !== 'number') {
    throw new Error(body.error ?? t('login.failed', undefined, { reason: `HTTP ${res.status}` }));
  }
  return { token: body.token, expiresAt: body.expiresAt, user: body.user ?? {} };
}

/**
 * Prüft beim Start, ob eine gespeicherte Sitzung serverseitig noch gilt
 * (Moduswechsel in der Admin-UI, Ablauf, Sperre). Nur ein klares 401 gilt
 * als "ungültig" — Netzwerkfehler lassen die Sitzung bestehen.
 */
export async function validateSession(baseUrl: string, token: string): Promise<boolean> {
  try {
    const res = await fetch(`${baseUrl}/api/session`, { headers: { authorization: `Bearer ${token}` } });
    return res.status !== 401;
  } catch {
    return true;
  }
}

/** Meldet die Sitzung serverseitig ab (fire-and-forget). */
export function logoutRemote(baseUrl: string, token: string): void {
  void fetch(`${baseUrl}/api/auth/logout`, { method: 'POST', headers: { authorization: `Bearer ${token}` } }).catch(
    () => undefined,
  );
}

/** Erkennt eine abgelaufene/ungültige Anmeldung anhand der Middleware-Antwort. */
export function isAuthRequiredError(message: string): boolean {
  return /HTTP 401/.test(message);
}
