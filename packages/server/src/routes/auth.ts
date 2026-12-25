import { handleOidcExchange, oidcConfigResponse, type AuthLog, type AuthVariables, type TableauService } from '@openvizpilot/ee/server';
import { localLoginSchema, type AuthConfigResponse } from '@openvizpilot/shared';
import { Hono, type MiddlewareHandler } from 'hono';
import {
  hashPassword,
  hashSessionToken,
  LOGIN_FAILURE_WINDOW_MS,
  LOGIN_LOCKOUT_MS,
  LOGIN_MAX_FAILED_ATTEMPTS,
  newSessionToken,
  verifyPassword,
} from '../admin-auth';
import type { AuthStateProvider } from '../auth-state';
import type { Logger } from '../logger';
import type { MemoryStore } from '../memory/store';

/**
 * Anmelde-Handshake der Extension (/api/auth/*) — immer erreichbar (exempt
 * vom API-Schutz), der Modus kommt zur Laufzeit aus dem AuthStateProvider:
 *
 * - GET  /config    Modus + (OIDC) Login-Parameter fürs Login-Gate
 * - POST /login     Open Core: Benutzername/Passwort → Sitzungs-Token (DB)
 * - POST /logout    Sitzung serverseitig beenden
 * - POST /exchange  Enterprise: OIDC-Code + PKCE-Verifier → ID-Token (ee/)
 *
 * Endet nur die SSO-Lizenz (`ownFactsOidc`), bleibt der OIDC-Login möglich: Ohne ihn käme niemand
 * mehr an die eigenen gespeicherten Fakten. Alles andere sperrt weiterhin der Guard in app.ts.
 *
 * Lokale Sitzungen: zufälliges Token, nur der SHA-256-Hash liegt in der DB;
 * Lockout pro Konto wie beim Admin-Login (Versuch vor der Prüfung atomar reserviert); nach
 * außen sind unbekannt, gesperrt und falsches Passwort nicht unterscheidbar.
 */

export const USER_SESSION_TTL_MS = 12 * 60 * 60 * 1000;

function bearerOf(header: string | undefined): string {
  return header?.startsWith('Bearer ') ? header.slice(7).trim() : '';
}

/** Middleware für Modus 'local': Bearer-Sitzungstoken → `authUser` = Benutzername. */
export function requireLocalUser(store: MemoryStore, logger: Logger): MiddlewareHandler<AuthVariables> {
  return async (c, next) => {
    const token = bearerOf(c.req.header('authorization'));
    if (!token) return c.json({ error: 'Anmeldung erforderlich', code: 'auth_required' }, 401);
    let username: string | null;
    try {
      username = await store.getUserSession(hashSessionToken(token), Date.now());
    } catch (err) {
      logger.error('user session check failed', { name: err instanceof Error ? err.name : 'unknown' });
      return c.json({ error: 'Datenbank nicht erreichbar', code: 'auth_unavailable' }, 503);
    }
    if (!username) return c.json({ error: 'Anmeldung abgelaufen oder ungültig', code: 'auth_required' }, 401);
    c.set('authUser', username);
    await next();
  };
}

export function createAuthRoutes(deps: { authState: AuthStateProvider; store: MemoryStore | null; logger: Logger; tableau?: TableauService | null }): Hono<AuthVariables> {
  const { authState, store, logger, tableau } = deps;
  const log: AuthLog = (level, msg, data) => logger[level](msg, data);
  const app = new Hono<AuthVariables>();
  // Konstantzeit-Verhalten für unbekannte Konten: immer einen Hash prüfen.
  let dummyHash: Promise<string> | null = null;
  const dummy = () => (dummyHash ??= hashPassword('openvizpilot-dummy-password'));

  app.get('/config', async (c) => {
    const state = await authState.get();
    const oidc = state.oidc ?? state.ownFactsOidc;
    if ((state.blockedReason && !state.ownFactsOidc) || (state.mode === 'oidc' && !oidc)) {
      return c.json({ mode: state.mode, error: state.blockedReason ?? 'Single Sign-On nicht verfügbar' } satisfies AuthConfigResponse, 503);
    }
    if (state.mode !== 'oidc' || !oidc) return c.json({ mode: state.mode } satisfies AuthConfigResponse);
    const result = await oidcConfigResponse(oidc, state.publicUrl, c.req.url, log);
    const restricted = !state.oidc && state.blockedReason && !result.body.error ? { restrictedReason: state.blockedReason } : {};
    return c.json({ ...result.body, ...restricted } satisfies AuthConfigResponse, result.status);
  });

  app.post('/login', async (c) => {
    const state = await authState.get();
    if (state.mode !== 'local' || !store) return c.json({ error: 'Passwort-Anmeldung ist nicht aktiv' }, 404);
    const parsed = localLoginSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Benutzername und Passwort erforderlich' }, 400);
    const { username, password } = parsed.data;
    const now = Date.now();
    try {
      // Für jeden Namen dieselben Abfragen, und den Versuch VOR der Prüfung reservieren: Sonst sähen
      // parallele Anfragen alle noch das ungesperrte Konto.
      const attempt = await store.reserveUserLoginAttempt(username, now, LOGIN_FAILURE_WINDOW_MS, LOGIN_MAX_FAILED_ATTEMPTS, now + LOGIN_LOCKOUT_MS);
      const user = await store.getUserAuth(username);
      if (attempt === null || !user) {
        // Unbekannt, deaktiviert oder gesperrt: gleiche Antwort wie "falsches Passwort"
        // (kein 429), sonst verriete der Statuscode, welche Benutzernamen existieren.
        await verifyPassword(password, await dummy());
        return c.json({ error: 'Benutzername oder Passwort falsch' }, 401);
      }
      if (!(await verifyPassword(password, user.passwordHash))) {
        if (attempt >= LOGIN_MAX_FAILED_ATTEMPTS) logger.warn('user login locked', { attempts: attempt });
        return c.json({ error: 'Benutzername oder Passwort falsch' }, 401);
      }
      const { token, tokenHash } = newSessionToken();
      const expiresAt = now + USER_SESSION_TTL_MS;
      if (!await store.createUserSession(tokenHash, username, expiresAt, user.passwordHash)) {
        return c.json({ error: 'Benutzername oder Passwort falsch' }, 401);
      }
      await store.resetUserLoginFailures(username);
      logger.info('user login');
      return c.json({ token, expiresAt, user: { name: user.displayName || user.username } });
    } catch (err) {
      logger.error('user login failed', { name: err instanceof Error ? err.name : 'unknown' });
      return c.json({ error: 'Datenbank nicht erreichbar' }, 503);
    }
  });

  app.post('/logout', async (c) => {
    const token = bearerOf(c.req.header('authorization'));
    if (token && tableau) {
      const state = await authState.get();
      const oidc = state.oidc ?? state.ownFactsOidc;
      if (state.mode === 'oidc' && oidc) {
        try { await tableau.logout(await oidc.verifyIdToken(token)); }
        catch { logger.warn('tableau logout unavailable'); }
      }
    }
    if (token && store) await store.deleteUserSession(hashSessionToken(token));
    return c.json({ ok: true });
  });

  app.post('/exchange', async (c) => {
    const state = await authState.get();
    if (state.mode !== 'oidc') return c.json({ error: 'Single Sign-On ist nicht aktiv' }, 404);
    const oidc = state.oidc ?? state.ownFactsOidc;
    if (!oidc) return c.json({ error: state.blockedReason ?? 'Single Sign-On nicht verfügbar' }, 503);
    if (!store) return c.json({ error: 'Benutzerfreigaben benötigen einen Memory-Store' }, 503);
    const result = await handleOidcExchange(oidc, await c.req.json().catch(() => null), state.publicUrl, c.req.url, log, async user => {
      await store.ensureUserAccess({ provider: 'oidc', issuer: user.issuer, subject: user.sub, displayName: user.name ?? '', email: user.email ?? '' });
    });
    return c.json(result.body, result.status);
  });

  return app;
}
