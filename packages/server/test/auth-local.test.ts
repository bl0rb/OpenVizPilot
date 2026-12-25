import { createHash, generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_LICENSE_KID, EE_STUB, encodeLicenseToken, LICENSE_FORMAT_VERSION, signLicensePayload } from '@openvizpilot/ee/server';
import { createApp } from '../src/app';
import type { AppConfig } from '../src/env';
import { openSqliteDatabase } from '../src/memory/sqlite-store';
import { userAccessId } from '../src/memory/store';
import { activated, testLicenseEnv } from './license-helper';

/**
 * Open-Core-Anmeldung (Benutzerkonten aus der Admin-UI) und die Laufzeit-
 * Umschaltung des Anmeldemodus über /api/admin/auth-settings.
 */

let tmpDirs: string[] = [];
afterEach(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
  tmpDirs = [];
});

function tmpDbPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openvizpilot-local-'));
  tmpDirs.push(dir);
  return path.join(dir, 'memory.db');
}

function localConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    litellmBaseUrl: 'http://127.0.0.1:1',
    litellmApiKey: 'sk-test',
    defaultModel: 'test-model',
    modelAllowlist: null,
    port: 0,
    allowedOrigins: [],
    serveStaticDir: null,
    apiAuthToken: null,
    adminToken: 'geheim',
    memoryDatabaseUrl: null,
    memoryDbPath: tmpDbPath(),
    memoryModel: 'memory-model',
    scopeGuardEnabled: false,
    scopeModel: 'scope-model',
    logLevel: 'error',
    authMode: 'local',
    publicUrl: null,
    oidc: null,
    // Die Sitzungsbindung wird über die (lizenzpflichtigen) Präferenzen geprüft.
    // Tests senden nie nach außen.
    telemetryEndpoint: '',
    appVersion: 'test',
    environment: 'test',
    smtpUrl: null,
    smtpFrom: null,
    watchEnabled: true, shutdownTimeoutMs: 8_000, tableauMcp: null,
    ...testLicenseEnv(['savedQueries']),
    ...overrides,
  };
}

const admin = { authorization: 'Bearer geheim', 'content-type': 'application/json' };

async function login(app: ReturnType<typeof createApp>['app'], username: string, password: string) {
  return app.request('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, password }) });
}

// Braucht eine echte Lizenz (testLicenseEnv(['savedQueries'])/activated) für die
// Präferenzen-Endpunkte — im Core-Export (EE_STUB) ist jede Lizenz 'none',
// diese Suite läuft nur im vollen Baum.
describe.skipIf(EE_STUB)('local user login (open core)', () => {
  it('admin creates users; the extension logs in and the session binds the verified user', async () => {
    // Präferenzen sind lizenzpflichtig — die Installation muss aktiviert sein.
    const { app } = await activated(createApp(localConfig()));
    // Ohne Sitzung: 401 auth_required, Config meldet Modus local.
    expect(((await (await app.request('/api/auth/config')).json()) as { mode: string }).mode).toBe('local');
    const closed = await app.request('/api/models');
    expect(closed.status).toBe(401);
    expect(((await closed.json()) as { code: string }).code).toBe('auth_required');

    // Anlegen (Validierung: kurzes Passwort → 400, doppelt → 409).
    const short = await app.request('/api/admin/users', { method: 'POST', headers: admin, body: JSON.stringify({ username: 'anna', password: 'kurz' }) });
    expect(short.status).toBe(400);
    const created = await app.request('/api/admin/users', {
      method: 'POST',
      headers: admin,
      body: JSON.stringify({ username: 'anna', displayName: 'Anna Beispiel', password: 'sehr-geheimes-passwort' }),
    });
    expect(created.status).toBe(201);
    const dup = await app.request('/api/admin/users', { method: 'POST', headers: admin, body: JSON.stringify({ username: 'anna', password: 'sehr-geheimes-passwort' }) });
    expect(dup.status).toBe(409);
    const list = (await (await app.request('/api/admin/users', { headers: admin })).json()) as { users: Array<{ username: string; displayName: string }> };
    expect(list.users).toEqual([expect.objectContaining({ username: 'anna', displayName: 'Anna Beispiel', disabled: false })]);

    // Login
    expect((await login(app, 'anna', 'falsch')).status).toBe(401);
    expect((await login(app, 'niemand', 'sehr-geheimes-passwort')).status).toBe(401);
    const ok = await login(app, 'anna', 'sehr-geheimes-passwort');
    expect(ok.status).toBe(200);
    const session = (await ok.json()) as { token: string; expiresAt: number; user: { name: string } };
    expect(session.user.name).toBe('Anna Beispiel');
    expect(session.expiresAt).toBeGreaterThan(Date.now());

    const auth = { authorization: `Bearer ${session.token}` };
    expect((await app.request('/api/commands', { headers: auth })).status).toBe(200);
    expect((await app.request('/api/models', { headers: auth })).status).toBe(403);
    const accessList = await (await app.request('/api/admin/user-access', { headers: admin })).json() as { users: Array<{ id: string; ai: boolean; tableauApi: boolean }> };
    expect(accessList.users[0]).toMatchObject({ ai: false, tableauApi: false });
    // Gültiges Benutzer-Token ohne Admin-Rolle: 403 not_admin (kein 401 — das Konto ist bekannt, nur nicht Admin).
    const notAdmin = await app.request('/api/admin/user-access', { headers: auth });
    expect(notAdmin.status).toBe(403);
    expect(((await notAdmin.json()) as { code: string }).code).toBe('not_admin');
    expect((await app.request(`/api/admin/user-access/${accessList.users[0]!.id}`, {
      method: 'PUT', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ ai: true, tableauApi: true }),
    })).status).toBe(403);
    expect((await app.request(`/api/admin/user-access/${accessList.users[0]!.id}`, {
      method: 'PUT', headers: admin, body: JSON.stringify({ ai: true, tableauApi: false, role: 'admin' }),
    })).status).toBe(400);
    expect((await app.request(`/api/admin/user-access/${accessList.users[0]!.id}`, {
      method: 'PUT', headers: admin, body: JSON.stringify({ ai: true, tableauApi: false }),
    })).status).toBe(200);
    // Nutzer-ID kommt aus der Sitzung, nicht aus dem Header.
    const put = await app.request('/api/memory/prefs', {
      method: 'PUT',
      headers: { ...auth, 'content-type': 'application/json', 'x-tableau-user': 'jemand-anderes', 'x-dashboard-key': 'D' },
      body: JSON.stringify({ focus: 'Kurzfassung', questions: [] }),
    });
    expect(put.status).toBe(200);
    const read = await app.request('/api/memory/prefs', { headers: { ...auth, 'x-tableau-user': 'anna', 'x-dashboard-key': 'D' } });
    expect(((await read.json()) as { prefs: { focus: string } | null }).prefs?.focus).toBe('Kurzfassung');
    expect((await app.request('/api/tableau-server/metadata/search', { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: '{}' })).status).toBe(403);
    await app.request(`/api/admin/user-access/${accessList.users[0]!.id}`, {
      method: 'PUT', headers: admin, body: JSON.stringify({ ai: false, tableauApi: false }),
    });
    expect((await app.request('/api/memory/prefs', { headers: auth })).status).toBe(403);
    const pending = await (await app.request('/api/session', { headers: auth })).json();
    expect(pending).toMatchObject({ user: 'anna', access: { ai: false, tableauApi: false } });

    // Logout beendet die Sitzung serverseitig.
    expect((await app.request('/api/auth/logout', { method: 'POST', headers: auth })).status).toBe(200);
    expect((await app.request('/api/commands', { headers: auth })).status).toBe(401);
  });

  it('lets a user with the admin role administer and grant or revoke the role for others, but never revoke their own', async () => {
    const instance = createApp(localConfig());
    const { app } = instance;
    const idOf = (username: string) => userAccessId({ provider: 'local', issuer: '', subject: username });
    await app.request('/api/admin/users', { method: 'POST', headers: admin, body: JSON.stringify({ username: 'anna', displayName: 'Anna Beispiel', password: 'sehr-geheimes-passwort' }) });
    await app.request('/api/admin/users', { method: 'POST', headers: admin, body: JSON.stringify({ username: 'bob', displayName: 'Bob', password: 'sehr-geheimes-passwort' }) });
    const session = (await (await login(app, 'anna', 'sehr-geheimes-passwort')).json()) as { token: string };
    const asAnna = { authorization: `Bearer ${session.token}`, 'content-type': 'application/json' };
    const put = (headers: Record<string, string>, id: string, body: unknown) =>
      app.request(`/api/admin/user-access/${id}`, { method: 'PUT', headers, body: JSON.stringify(body) });

    expect((await app.request('/api/admin/me', { headers: asAnna })).status).toBe(403);
    // Token-Admin (initial) vergibt die Rolle.
    expect((await put(admin, idOf('anna'), { ai: false, tableauApi: false, admin: true })).status).toBe(200);
    const me = await app.request('/api/admin/me', { headers: asAnna });
    expect(me.status).toBe(200);
    expect(await me.json()).toEqual({ role: 'delegated', name: 'Anna Beispiel', provider: 'local' });
    expect((await app.request('/api/admin/commands', { headers: asAnna })).status).toBe(200);
    const list = (await (await app.request('/api/admin/user-access', { headers: asAnna })).json()) as { users: Array<{ id: string; admin: boolean }> };
    expect(list.users.find((u) => u.id === idOf('anna'))?.admin).toBe(true);

    // Delegierter Admin: vergibt Freigaben und ernennt bzw. entzieht selbst Admins — nur nicht sich selbst.
    const selfRevoke = await put(asAnna, idOf('anna'), { ai: false, tableauApi: false, admin: false });
    expect(selfRevoke.status).toBe(403);
    expect(((await selfRevoke.json()) as { code: string }).code).toBe('self_revoke');
    expect((await put(asAnna, idOf('anna'), { ai: true, tableauApi: false, admin: true })).status).toBe(200);
    expect(await instance.memoryStore!.getUserAccess(idOf('anna'))).toMatchObject({ ai: true, admin: true });
    expect((await put(asAnna, idOf('bob'), { ai: true, tableauApi: false, admin: true })).status).toBe(200);
    expect(await instance.memoryStore!.getUserAccess(idOf('bob'))).toMatchObject({ ai: true, admin: true });
    expect((await put(asAnna, idOf('bob'), { ai: true, tableauApi: false, admin: false })).status).toBe(200);
    expect((await put(asAnna, idOf('bob'), { ai: true, tableauApi: true })).status).toBe(200);
    expect(await instance.memoryStore!.getUserAccess(idOf('bob'))).toMatchObject({ ai: true, tableauApi: true, admin: false });
    expect(await instance.memoryStore!.getUserAccess(idOf('anna'))).toMatchObject({ admin: true });

    // Gesperrtes Konto kommt nicht durch, auch mit noch vorhandener Sitzung.
    await instance.memoryStore!.setUserDisabled('anna', true);
    expect((await app.request('/api/admin/me', { headers: asAnna })).status).toBe(401);
    await instance.memoryStore!.setUserDisabled('anna', false);
    expect((await app.request('/api/admin/me', { headers: asAnna })).status).toBe(200);
    // Rolle entzogen: 403 not_admin, das Token selbst bleibt für die API gültig.
    expect((await put(admin, idOf('anna'), { ai: false, tableauApi: false, admin: false })).status).toBe(200);
    expect((await app.request('/api/admin/me', { headers: asAnna })).status).toBe(403);
    expect((await app.request('/api/session', { headers: asAnna })).status).toBe(200);
  });

  it('locks an account after repeated failures, and disabling/password reset ends sessions', async () => {
    const { app } = createApp(localConfig());
    await app.request('/api/admin/users', { method: 'POST', headers: admin, body: JSON.stringify({ username: 'bob', password: 'sehr-geheimes-passwort' }) });
    for (let i = 0; i < 5; i++) expect((await login(app, 'bob', 'falsch')).status).toBe(401);
    // Gesperrt: auch das richtige Passwort wird abgelehnt — mit derselben
    // 401-Antwort wie bei unbekanntem Benutzer (kein Enumeration-Orakel).
    const locked = await login(app, 'bob', 'sehr-geheimes-passwort');
    expect(locked.status).toBe(401);
    expect(await locked.text()).toBe(await (await login(app, 'gibt-es-nicht', 'sehr-geheimes-passwort')).text());

    // Passwort neu setzen hebt die Sperre auf.
    const reset = await app.request('/api/admin/users/bob/password', { method: 'PUT', headers: admin, body: JSON.stringify({ password: 'neues-langes-passwort' }) });
    expect(reset.status).toBe(200);
    const ok = await login(app, 'bob', 'neues-langes-passwort');
    expect(ok.status).toBe(200);
    const { token } = (await ok.json()) as { token: string };

    // Sperren beendet die laufende Sitzung.
    expect((await app.request('/api/admin/users/bob/disabled', { method: 'PUT', headers: admin, body: JSON.stringify({ disabled: true }) })).status).toBe(200);
    expect((await app.request('/api/commands', { headers: { authorization: `Bearer ${token}` } })).status).toBe(401);
    expect((await login(app, 'bob', 'neues-langes-passwort')).status).toBe(401);

    expect((await app.request('/api/admin/users/bob', { method: 'DELETE', headers: admin })).status).toBe(200);
    expect((await app.request('/api/admin/users/bob', { method: 'DELETE', headers: admin })).status).toBe(404);
    expect((await app.request('/api/admin/users/..%2Fx', { method: 'DELETE', headers: admin })).status).toBe(400);
  });
});

// Braucht den Enterprise-Mock-IdP (ee/test/, nur im vollen Baum vorhanden) und
// eine echte Lizenzprüfung für den OIDC-Modus — im Core-Export (EE_STUB) nie
// verfügbar, diese Suite läuft nur im vollen Baum.
describe.skipIf(EE_STUB)('runtime auth settings (admin UI)', () => {
  // Ein neues Client-Secret wird nur verschlüsselt gespeichert.
  beforeEach(() => { vi.stubEnv('OVP_SECRET_KEY', 'k'.repeat(32)); });
  afterEach(() => { vi.unstubAllEnvs(); });

  /** Minimale Sicht auf ee/test/mock-oidc-server.ts — das Modul existiert nur im vollen (privaten) Baum. */
  interface MockOidc {
    issuer: string;
    close(): Promise<void>;
  }
  let idp: MockOidc;
  let licenseToken: string;
  let publicKeyB64url: string;
  beforeAll(async () => {
    // Dynamischer statt statischer Import: ee/test/ existiert nur im vollen
    // (privaten) Baum. Diese Zeile wird im Core-Export nie ausgeführt (siehe
    // describe.skipIf(EE_STUB) oben) — @ts-ignore, weil dort auch der Typ
    // nicht auflösbar ist.
    // @ts-ignore -- nur im vollen Baum vorhanden, siehe Kommentar oben
    const { startMockOidc } = await import('../../../ee/test/mock-oidc-server');
    idp = await startMockOidc({ clientId: 'ovp-admin-test' });
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    publicKeyB64url = (publicKey.export({ format: 'jwk' }) as { x: string }).x;
    const payload = JSON.stringify({
      formatVersion: LICENSE_FORMAT_VERSION,
      licenseId: 'admin-test',
      tier: 'enterprise',
      licensee: 'Admin GmbH',
      issuedAt: new Date().toISOString(),
      validUntil: new Date(Date.now() + 86_400_000).toISOString(),
    });
    licenseToken = encodeLicenseToken(payload, signLicensePayload(payload, privateKey));
  });
  afterAll(async () => {
    await idp.close();
  });

  it('switches from open to local to SSO without restart, validating license and OIDC first', async () => {
    const instance = createApp(localConfig({ authMode: 'none', licenseTrustedKeys: { [DEFAULT_LICENSE_KID]: publicKeyB64url } }));
    const { app } = instance;
    expect((await app.request('/api/models')).status).not.toBe(401);

    // SSO ohne Lizenz → abgelehnt, nichts gespeichert.
    const noLicense = await app.request('/api/admin/auth-settings', {
      method: 'PUT',
      headers: admin,
      body: JSON.stringify({ mode: 'oidc', oidc: { provider: 'generic', issuer: idp.issuer, clientId: 'ovp-admin-test', scopes: 'openid' } }),
    });
    expect(noLicense.status).toBe(400);
    expect(((await noLicense.json()) as { error: string }).error).toMatch(/Lizenz/);
    expect((await app.request('/api/models')).status).not.toBe(401);

    // Lizenz mit falscher Signatur → abgelehnt.
    const badLicense = await app.request('/api/admin/auth-settings', {
      method: 'PUT',
      headers: admin,
      body: JSON.stringify({ mode: 'local', license: `${licenseToken.slice(0, -4)}AAAA` }),
    });
    expect(badLicense.status).toBe(400);

    // Benutzerkonten ohne ein einziges Konto → abgelehnt (sonst Aussperrung).
    const noUsers = await app.request('/api/admin/auth-settings', { method: 'PUT', headers: admin, body: JSON.stringify({ mode: 'local' }) });
    expect(noUsers.status).toBe(400);
    expect(((await noUsers.json()) as { error: string }).error).toMatch(/Benutzerkonto/);
    await app.request('/api/admin/users', { method: 'POST', headers: admin, body: JSON.stringify({ username: 'carla', password: 'sehr-geheimes-passwort' }) });

    // Benutzerkonten aktivieren → API zu.
    const local = await app.request('/api/admin/auth-settings', { method: 'PUT', headers: admin, body: JSON.stringify({ mode: 'local' }) });
    expect(local.status).toBe(200);
    expect((await app.request('/api/models')).status).toBe(401);
    expect(((await (await app.request('/api/auth/config')).json()) as { mode: string }).mode).toBe('local');

    // SSO ohne öffentliche URL → abgelehnt (Redirect-URI nie aus dem Host-Header).
    const noUrl = await app.request('/api/admin/auth-settings', {
      method: 'PUT',
      headers: admin,
      body: JSON.stringify({ mode: 'oidc', license: licenseToken, oidc: { provider: 'keycloak', issuer: idp.issuer, clientId: 'ovp-admin-test', scopes: 'openid' } }),
    });
    expect(noUrl.status).toBe(400);
    expect(((await noUrl.json()) as { error: string }).error).toMatch(/öffentliche URL/);

    // Offline-Lease für die neue Lizenz liegt schon vor (ohne Endpunkt läuft kein Heartbeat):
    // sobald der Schlüssel gespeichert ist, ist die Installation aktiviert.
    await activated(instance, { licenseId: 'admin-test' });

    // Lizenz + OIDC + URL → SSO aktiv, Secret bleibt beim nächsten Speichern erhalten.
    const sso = await app.request('/api/admin/auth-settings', {
      method: 'PUT',
      headers: admin,
      body: JSON.stringify({
        mode: 'oidc',
        license: licenseToken,
        publicUrl: 'http://localhost/',
        oidc: { provider: 'keycloak', issuer: idp.issuer, clientId: 'ovp-admin-test', clientSecret: 'shh', scopes: 'openid profile email' },
      }),
    });
    expect(sso.status).toBe(200);
    const described = (await sso.json()) as {
      effective: { mode: string; source: string; license: { status: string }; redirectUri: string };
      stored: { hasClientSecret: boolean; hasLicense: boolean };
    };
    expect(described.effective).toMatchObject({ mode: 'oidc', source: 'db', redirectUri: 'http://localhost/auth/callback' });
    expect(described.effective.license.status).toBe('valid');
    expect(described.stored).toMatchObject({ hasClientSecret: true, hasLicense: true });
    expect(JSON.stringify(described)).not.toContain('shh');
    expect(JSON.stringify(described)).not.toContain(licenseToken);

    const cfg = (await (await app.request('/api/auth/config')).json()) as { mode: string; providerLabel: string; authorizationEndpoint: string };
    expect(cfg.mode).toBe('oidc');
    expect(cfg.providerLabel).toBe('Keycloak');
    expect(cfg.authorizationEndpoint).toBe(`${idp.issuer}/authorize`);
    const closed = await app.request('/api/models');
    expect(closed.status).toBe(401);

    // Vollständiger Login gegen den Mock-IdP funktioniert mit den DB-Einstellungen.
    const verifier = 'w'.repeat(64);
    const authz = new URL(`${idp.issuer}/authorize`);
    authz.searchParams.set('client_id', 'ovp-admin-test');
    authz.searchParams.set('redirect_uri', 'http://localhost/auth/callback');
    authz.searchParams.set('code_challenge', createHash('sha256').update(verifier).digest('base64url'));
    authz.searchParams.set('code_challenge_method', 'S256');
    authz.searchParams.set('state', 's');
    const code = new URL((await fetch(authz, { redirect: 'manual' })).headers.get('location')!).searchParams.get('code')!;
    const exchanged = await app.request('/api/auth/exchange', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, codeVerifier: verifier, redirectUri: 'http://localhost/auth/callback' }),
    });
    expect(exchanged.status).toBe(200);
    const { token } = (await exchanged.json()) as { token: string };
    expect((await app.request('/api/models', { headers: { authorization: `Bearer ${token}` } })).status).not.toBe(401);

    // Zurück auf Env-Defaults → offen.
    expect((await app.request('/api/admin/auth-settings', { method: 'DELETE', headers: admin })).status).toBe(200);
    expect((await app.request('/api/models')).status).not.toBe(401);
  });

  it('keeps a stored client secret only for the same issuer and client, and rejects plain-http issuers', async () => {
    const instance = createApp(localConfig({ authMode: 'none', licenseTrustedKeys: { [DEFAULT_LICENSE_KID]: publicKeyB64url } }));
    await activated(instance, { licenseId: 'admin-test' });
    const put = (oidc: Record<string, unknown>) => instance.app.request('/api/admin/auth-settings', {
      method: 'PUT',
      headers: admin,
      body: JSON.stringify({ mode: 'oidc', license: licenseToken, publicUrl: 'http://localhost/', oidc: { provider: 'keycloak', scopes: 'openid', ...oidc } }),
    });
    const hasSecret = async (res: Response) => ((await res.json()) as { stored: { hasClientSecret: boolean } }).stored.hasClientSecret;
    expect(await hasSecret(await put({ issuer: idp.issuer, clientId: 'ovp-admin-test', clientSecret: 'shh' }))).toBe(true);
    expect(await hasSecret(await put({ issuer: idp.issuer, clientId: 'ovp-admin-test' }))).toBe(true);
    expect(await hasSecret(await put({ issuer: idp.issuer, clientId: 'other-client' }))).toBe(false);
    const insecure = await put({ issuer: 'http://idp.example/realms/x', clientId: 'ovp-admin-test' });
    expect(insecure.status).toBe(400);
  });

  it('refuses to switch to SSO while the stored license is not activated', async () => {
    const { app } = createApp(localConfig({ authMode: 'none', licenseTrustedKeys: { [DEFAULT_LICENSE_KID]: publicKeyB64url } }));
    expect((await app.request('/api/admin/auth-settings', { method: 'PUT', headers: admin, body: JSON.stringify({ mode: 'none', license: licenseToken }) })).status).toBe(200);
    const sso = await app.request('/api/admin/auth-settings', {
      method: 'PUT',
      headers: admin,
      body: JSON.stringify({ mode: 'oidc', publicUrl: 'http://localhost/', oidc: { provider: 'keycloak', issuer: idp.issuer, clientId: 'ovp-admin-test', scopes: 'openid' } }),
    });
    expect(sso.status).toBe(400);
    expect(((await sso.json()) as { error: string }).error).toMatch(/nicht aktiviert/);
    expect((await app.request('/api/models')).status).not.toBe(503);
  });
});

describe.skipIf(EE_STUB)('switching SSO on with an undecryptable client secret', () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it('is refused until the secret is entered again, so the API does not lock itself', async () => {
    const admin = { authorization: 'Bearer geheim', 'content-type': 'application/json' };
    const oidc = { provider: 'generic', issuer: 'https://idp.example', clientId: 'app-1', scopes: 'openid' };
    const { app } = await activated(createApp(localConfig({ authMode: 'none', publicUrl: 'https://chat.example.com', ...testLicenseEnv(['sso']) })));
    const put = (body: unknown) => app.request('/api/admin/auth-settings', { method: 'PUT', headers: admin, body: JSON.stringify(body) });
    vi.stubEnv('OVP_SECRET_KEY', 'k'.repeat(32));
    expect((await put({ mode: 'none', oidc: { ...oidc, clientSecret: 'geheimes-secret' } })).status).toBe(200);
    vi.stubEnv('OVP_SECRET_KEY', 'x'.repeat(32));
    const refused = await put({ mode: 'oidc' });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ code: 'client_secret_unreadable' });
    expect((await app.request('/api/session')).status).toBe(200);
    expect((await put({ mode: 'oidc', oidc: { ...oidc, clientSecret: 'geheimes-secret' } })).status).toBe(200);
    expect((await app.request('/api/session')).status).toBe(401);
  });
});

describe('OIDC client secret at rest (admin UI)', () => {
  const SECRET = 'streng-geheimes-client-secret';
  const KEY = 'k'.repeat(32);
  const admin = { authorization: 'Bearer geheim', 'content-type': 'application/json' };
  const oidc = { provider: 'entra', issuer: 'https://login.example/t/v2.0', clientId: 'app-1', scopes: 'openid profile email' };

  // `mode: none` — Speichern und Anzeigen des Secrets brauchen keine Lizenz.
  function setup() {
    const cfg = localConfig({ authMode: 'none' });
    const { app } = createApp(cfg);
    const db = openSqliteDatabase(cfg.memoryDbPath!);
    return {
      put: (body: Record<string, unknown>) => app.request('/api/admin/auth-settings', { method: 'PUT', headers: admin, body: JSON.stringify({ mode: 'none', ...body }) }),
      get: async () => (await (await app.request('/api/admin/auth-settings', { headers: admin })).text()),
      raw: () => (db.prepare('SELECT settings FROM admin_settings WHERE id = 1').all() as Array<{ settings: string }>)[0]?.settings ?? '',
      seed: (settings: unknown) => db.prepare('INSERT OR REPLACE INTO admin_settings (id, settings) VALUES (1, ?)').run(JSON.stringify(settings)),
      close: () => db.close(),
    };
  }
  let t: ReturnType<typeof setup>;
  beforeEach(() => {
    vi.stubEnv('OVP_SECRET_KEY', KEY);
    t = setup();
  });
  afterEach(() => {
    t.close();
    vi.unstubAllEnvs();
  });

  it('stores a new secret encrypted, never returns it and keeps it when the field stays empty', async () => {
    const saved = await t.put({ oidc: { ...oidc, clientSecret: SECRET } });
    expect(saved.status).toBe(200);
    const text = await saved.text();
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain('clientSecretEncrypted');
    expect(JSON.parse(text)).toMatchObject({ secretKeyConfigured: true, stored: { hasClientSecret: true, oidc: { clientSecretUnreadable: false } } });
    expect(t.raw()).not.toContain(SECRET);
    const box = (JSON.parse(t.raw()) as { oidc: { clientSecretEncrypted: unknown } }).oidc.clientSecretEncrypted;
    expect((await t.put({ oidc: { ...oidc, scopes: 'openid' } })).status).toBe(200);
    expect(JSON.parse(t.raw())).toMatchObject({ oidc: { scopes: 'openid', clientSecretEncrypted: box } });
    // Anderer Client: das alte Secret geht nicht mit.
    expect((await t.put({ oidc: { ...oidc, clientId: 'app-2' } })).status).toBe(200);
    expect(t.raw()).not.toContain('clientSecretEncrypted');
  });

  it('refuses a new secret without OVP_SECRET_KEY, names both ways out and changes nothing', async () => {
    vi.stubEnv('OVP_SECRET_KEY', '');
    const refused = await t.put({ oidc: { ...oidc, clientSecret: SECRET } });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({ code: 'secret_key_missing', error: expect.stringMatching(/OVP_SECRET_KEY.*OVP_OIDC_CLIENT_SECRET/) });
    expect(t.raw()).toBe('');
    // Ohne Secret (public client oder Secret aus der Env) bleibt alles speicherbar.
    expect((await t.put({ oidc })).status).toBe(200);
    expect(JSON.parse(await t.get())).toMatchObject({ secretKeyConfigured: false, stored: { hasClientSecret: false } });
  });

  it('keeps an old plaintext secret saveable without the key and converts it on the next save with one', async () => {
    t.seed({ mode: 'none', oidc: { ...oidc, clientSecret: SECRET } });
    vi.stubEnv('OVP_SECRET_KEY', '');
    expect((await t.put({ publicUrl: 'https://chat.example.com' })).status).toBe(200);
    expect(JSON.parse(t.raw())).toMatchObject({ publicUrl: 'https://chat.example.com', oidc: { clientSecret: SECRET } });
    vi.stubEnv('OVP_SECRET_KEY', KEY);
    expect((await t.put({ publicUrl: 'https://chat2.example.com' })).status).toBe(200);
    expect(t.raw()).not.toContain(SECRET);
    expect(JSON.parse(await t.get())).toMatchObject({ stored: { hasClientSecret: true, oidc: { clientSecretUnreadable: false } } });
  });

  it('shows an undecryptable secret, keeps the page usable and accepts a new one — but no encrypted value from outside', async () => {
    expect((await t.put({ oidc: { ...oidc, clientSecret: SECRET } })).status).toBe(200);
    vi.stubEnv('OVP_SECRET_KEY', 'x'.repeat(32));
    expect(JSON.parse(await t.get())).toMatchObject({ storedUnreadable: false, stored: { hasClientSecret: true, oidc: { clientSecretUnreadable: true } } });
    expect((await t.put({ publicUrl: 'https://chat.example.com' })).status).toBe(200);
    const foreign = (JSON.parse(t.raw()) as { oidc: { clientSecretEncrypted: Record<string, unknown> } }).oidc.clientSecretEncrypted;
    expect((await t.put({ oidc: { ...oidc, clientSecret: 'neu-eingegeben' } })).status).toBe(200);
    expect(JSON.parse(await t.get())).toMatchObject({ stored: { hasClientSecret: true, oidc: { clientSecretUnreadable: false } } });
    await t.put({ oidc: { ...oidc, clientId: 'app-3', clientSecretEncrypted: foreign } });
    expect(t.raw()).not.toContain('clientSecretEncrypted');
  });
});
