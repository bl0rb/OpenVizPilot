import { createHash, generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_LICENSE_KID, EE_STUB, encodeLicenseToken, LICENSE_FORMAT_VERSION, signLicensePayload } from '@openvizpilot/ee/server';
import { createApp } from '../src/app';
import { openSqliteDatabase } from '../src/memory/sqlite-store';
import { userAccessId } from '../src/memory/store';
import type { AppConfig } from '../src/env';
import { activated, TEST_LEASE_TRUSTED_KEYS } from './license-helper';

/**
 * Enterprise-Login Ende-zu-Ende: Lizenz-Gating, Auth-Config, Code-Austausch
 * (BFF) gegen den Mock-IdP, geschützte Routen und die verifizierte Nutzer-ID.
 *
 * Braucht den Enterprise-Mock-IdP (ee/test/, nur im vollen Baum vorhanden) und
 * eine echte Lizenzprüfung — im Core-Export (EE_STUB) nie verfügbar. Die
 * `beforeAll`/`afterAll` hier sind Datei-global (nicht in einem `describe`
 * geschachtelt) und laufen darum IMMER, auch wenn die Suites unten per
 * `describe.skipIf(EE_STUB)` übersprungen werden — deshalb der explizite
 * `EE_STUB`-Guard und der dynamische statt statische Import.
 */

/** Minimale Sicht auf ee/test/mock-oidc-server.ts — das Modul existiert nur im vollen (privaten) Baum. */
interface MockOidc {
  issuer: string;
  mintIdToken(overrides?: Record<string, unknown>): string;
  close(): Promise<void>;
}

let idp: MockOidc;
let licenseEnv: AppConfig['licenseEnv'];
let licenseTrustedKeys: AppConfig['licenseTrustedKeys'];
let tmpDirs: string[] = [];

beforeAll(async () => {
  if (EE_STUB) return;
  // Dynamischer statt statischer Import: ee/test/ existiert nur im vollen
  // (privaten) Baum. Wird dank des Guards oben im Core-Export nie erreicht.
  // @ts-ignore -- nur im vollen Baum vorhanden, siehe Kommentar oben
  const { startMockOidc } = await import('../../../ee/test/mock-oidc-server');
  idp = await startMockOidc({ clientId: 'ovp-ee-test' });
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const payload = JSON.stringify({
    formatVersion: LICENSE_FORMAT_VERSION,
    licenseId: 'test',
    tier: 'enterprise',
    licensee: 'Test GmbH',
    issuedAt: new Date().toISOString(),
    validUntil: new Date(Date.now() + 86_400_000).toISOString(),
    // Ohne features-Liste schaltet das Tier alles frei — inklusive der
    // Präferenzen, über die dieser Test die verifizierte Nutzer-ID prüft.
  });
  licenseEnv = { OVP_LICENSE: encodeLicenseToken(payload, signLicensePayload(payload, privateKey)) };
  licenseTrustedKeys = { [DEFAULT_LICENSE_KID]: (publicKey.export({ format: 'jwk' }) as { x: string }).x };
});
afterAll(async () => {
  if (EE_STUB) return;
  await idp.close();
});
afterEach(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
  tmpDirs = [];
});

function tmpDbPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openvizpilot-oidc-'));
  tmpDirs.push(dir);
  return path.join(dir, 'memory.db');
}

function oidcConfig(overrides: Partial<AppConfig> = {}): AppConfig {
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
    authMode: 'oidc',
    publicUrl: 'https://chat.example.com',
    oidc: { provider: 'generic', issuer: idp.issuer, clientId: 'ovp-ee-test', clientSecret: null, scopes: 'openid profile email' },
    // Tests senden nie nach außen.
    telemetryEndpoint: '',
    appVersion: 'test',
    environment: 'test',
    smtpUrl: null,
    smtpFrom: null,
    watchEnabled: true, shutdownTimeoutMs: 8_000, tableauMcp: null,
    licenseEnv,
    licenseTrustedKeys,
    leaseTrustedKeys: TEST_LEASE_TRUSTED_KEYS,
    ...overrides,
  };
}

describe.skipIf(EE_STUB)('license gating', () => {
  it('keeps the API closed (503, not open) in OIDC mode without a valid license', async () => {
    const { app } = createApp(oidcConfig({ licenseEnv: {} }));
    const res = await app.request('/api/models');
    expect(res.status).toBe(503);
    expect(((await res.json()) as { code: string }).code).toBe('auth_unavailable');
    // Auch der Login bleibt zu, wenn mehr fehlt als die Lizenz (hier: die öffentliche URL).
    const misconfigured = createApp(oidcConfig({ licenseEnv: {}, publicUrl: null }));
    const cfg = await misconfigured.app.request('/api/auth/config');
    expect(cfg.status).toBe(503);
    expect(((await cfg.json()) as { mode: string; error: string }).error).toMatch(/Lizenz/);
    expect((await misconfigured.app.request('/api/auth/exchange', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(503);
    expect((await misconfigured.app.request('/api/memory', { headers: { authorization: `Bearer ${idp.mintIdToken()}` } })).status).toBe(503);
    // Admin-UI bleibt erreichbar, um die Lizenz nachzutragen.
    expect((await app.request('/api/admin/auth-settings', { headers: { authorization: 'Bearer geheim' } })).status).toBe(200);
  });

  it('exposes the license status to admins and reports open core without a token', async () => {
    const { app } = await activated(createApp(oidcConfig()), { licenseId: 'test' });
    const res = await app.request('/api/admin/auth-settings', { headers: { authorization: 'Bearer geheim' } });
    const body = (await res.json()) as { effective: { mode: string; license: { status: string; licensee: string } } };
    expect(body.effective.license.status).toBe('valid');
    expect(body.effective.license.licensee).toBe('Test GmbH');
    expect(body.effective.mode).toBe('oidc');

    const core = createApp(oidcConfig({ authMode: 'none', oidc: null, licenseEnv: {} }));
    const res2 = await core.app.request('/api/admin/auth-settings', { headers: { authorization: 'Bearer geheim' } });
    expect(((await res2.json()) as { effective: { license: { status: string } } }).effective.license.status).toBe('none');
  });
});

describe.skipIf(EE_STUB)('OIDC auth flow', () => {
  it('publishes the login config and protects the API until a verified token is presented', async () => {
    const { app } = await activated(createApp(oidcConfig()), { licenseId: 'test' });

    const cfg = (await (await app.request('/api/auth/config')).json()) as Record<string, string>;
    expect(cfg.mode).toBe('oidc');
    expect(cfg.clientId).toBe('ovp-ee-test');
    expect(cfg.redirectUri).toBe('https://chat.example.com/auth/callback');
    expect(cfg.authorizationEndpoint).toBe(`${idp.issuer}/authorize`);
    expect(cfg.restrictedReason).toBeUndefined();

    // Ohne Token: 401 mit auth_required — für Chat, Modelle, Befehle, Memory.
    for (const p of ['/api/models', '/api/commands', '/api/memory']) {
      const res = await app.request(p, { headers: { 'x-tableau-user': 'u' } });
      expect(res.status, p).toBe(401);
      expect(((await res.json()) as { code: string }).code).toBe('auth_required');
    }
    // Kaputtes Token: ebenfalls 401.
    expect((await app.request('/api/models', { headers: { authorization: 'Bearer kaputt' } })).status).toBe(401);
    // Öffentliche Endpunkte bleiben offen.
    expect((await app.request('/healthz')).status).toBe(200);
    expect((await app.request('/auth/callback')).status).toBe(200);
    expect(await (await app.request('/auth/callback')).text()).toContain('openvizpilot-oidc');
  });

  it('exchanges a PKCE code via the BFF and binds the verified user to memory', async () => {
    const { app } = await activated(createApp(oidcConfig()), { licenseId: 'test' });
    const redirectUri = 'https://chat.example.com/auth/callback';
    const verifier = 'v'.repeat(64);
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const authz = new URL(`${idp.issuer}/authorize`);
    authz.searchParams.set('client_id', 'ovp-ee-test');
    authz.searchParams.set('redirect_uri', redirectUri);
    authz.searchParams.set('code_challenge', challenge);
    authz.searchParams.set('code_challenge_method', 'S256');
    authz.searchParams.set('state', 'st');
    const location = new URL((await fetch(authz, { redirect: 'manual' })).headers.get('location')!);
    const code = location.searchParams.get('code')!;

    // Fremde redirect_uri wird abgelehnt (Code-Injection-Schutz).
    const wrong = await app.request('/api/auth/exchange', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, codeVerifier: verifier, redirectUri: 'https://evil.example/cb' }),
    });
    expect(wrong.status).toBe(400);

    const ok = await app.request('/api/auth/exchange', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, codeVerifier: verifier, redirectUri }),
    });
    expect(ok.status).toBe(200);
    const session = (await ok.json()) as { token: string; expiresAt: number; user: { email?: string } };
    expect(session.user.email).toBe('anna@example.com');

    // Mit dem ID-Token sind die Routen offen …
    const auth = { authorization: `Bearer ${session.token}` };
    expect((await app.request('/api/commands', { headers: auth })).status).toBe(200);
    expect((await app.request('/api/models', { headers: auth })).status).toBe(403);
    const admin = { authorization: 'Bearer geheim', 'content-type': 'application/json' };
    const accessList = await (await app.request('/api/admin/user-access', { headers: admin })).json() as { users: Array<{ id: string }> };
    expect(accessList.users).toHaveLength(1);
    expect((await app.request(`/api/admin/user-access/${accessList.users[0]!.id}`, {
      method: 'PUT', headers: admin, body: JSON.stringify({ ai: true, tableauApi: false }),
    })).status).toBe(200);

    // Delegierter Admin per ID-Token: erst 403 not_admin, nach Vergabe durch den Token-Admin 'delegated'.
    const notAdmin = await app.request('/api/admin/me', { headers: auth });
    expect(notAdmin.status).toBe(403);
    expect(((await notAdmin.json()) as { code: string }).code).toBe('not_admin');
    expect((await app.request(`/api/admin/user-access/${accessList.users[0]!.id}`, {
      method: 'PUT', headers: admin, body: JSON.stringify({ ai: true, tableauApi: false, admin: true }),
    })).status).toBe(200);
    expect(await (await app.request('/api/admin/me', { headers: auth })).json()).toMatchObject({ role: 'delegated', provider: 'oidc' });
    expect((await app.request('/api/admin/user-access', { headers: auth })).status).toBe(200);
    expect((await app.request(`/api/admin/user-access/${accessList.users[0]!.id}`, {
      method: 'PUT', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ ai: true, tableauApi: false, admin: false }),
    })).status).toBe(403);
    expect((await app.request('/api/admin/me', { headers: { authorization: 'Bearer kaputt' } })).status).toBe(401);

    // … und die Nutzer-ID kommt aus dem Token, nicht aus dem client-asserted Header.
    const memAsOther = await app.request('/api/memory/prefs', {
      method: 'PUT',
      headers: { ...auth, 'content-type': 'application/json', 'x-tableau-user': 'jemand-anderes', 'x-dashboard-key': 'D' },
      body: JSON.stringify({ focus: 'Kurzfassung', questions: [] }),
    });
    expect(memAsOther.status).toBe(200);
    const read = await app.request('/api/memory/prefs', { headers: { ...auth, 'x-tableau-user': 'user-42', 'x-dashboard-key': 'D' } });
    expect(((await read.json()) as { prefs: { focus: string } | null }).prefs?.focus).toBe('Kurzfassung');
    const readOther = await app.request('/api/memory/prefs', { headers: { ...auth, 'x-tableau-user': 'jemand-anderes', 'x-dashboard-key': 'D' } });
    // Gleicher Token → gleicher verifizierter Nutzer, Header egal:
    expect(((await readOther.json()) as { prefs: { focus: string } | null }).prefs?.focus).toBe('Kurzfassung');
  });
});

describe.skipIf(EE_STUB)('own facts after the SSO licence ended', () => {
  /** Lizenz ist beendet, Fakten zweier Personen liegen noch in der Datenbank; user-42 hat (oder hat nicht) die Freigabe „KI-Chat“. */
  async function ended(ai = true) {
    const cfg = oidcConfig({ licenseEnv: {} });
    const { app, memoryStore } = createApp(cfg);
    const db = openSqliteDatabase(cfg.memoryDbPath!);
    for (const sub of ['user-42', 'user-7']) db.prepare('INSERT INTO user_facts (user_id, fact) VALUES (?, ?)').run(sub, `Fakt von ${sub}`);
    db.close();
    await memoryStore!.ensureUserAccess({ provider: 'oidc', issuer: idp.issuer, subject: 'user-42', displayName: 'Anna', email: '' });
    await memoryStore!.setUserAccess(userAccessId({ provider: 'oidc', issuer: idp.issuer, subject: 'user-42' }), { ai, tableauApi: true, serverData: true, admin: true });
    const as = (token = idp.mintIdToken()) => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-dashboard-key': 'D' });
    return { app, as };
  }

  it('keeps sign-in, reading and deleting the own facts available', async () => {
    const { app, as } = await ended();
    const cfg = await app.request('/api/auth/config');
    expect(cfg.status).toBe(200);
    // Der Grund steht dabei: Die Admin-UI bietet diese Anmeldung dann nicht an.
    expect(await cfg.json()).toMatchObject({ mode: 'oidc', clientId: 'ovp-ee-test', redirectUri: 'https://chat.example.com/auth/callback', restrictedReason: expect.stringMatching(/Single Sign-On ist deaktiviert/) });

    const verifier = 'v'.repeat(64);
    const redirectUri = 'https://chat.example.com/auth/callback';
    const authz = new URL(`${idp.issuer}/authorize`);
    for (const [name, value] of Object.entries({ client_id: 'ovp-ee-test', redirect_uri: redirectUri, code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', state: 'st' })) authz.searchParams.set(name, value);
    const code = new URL((await fetch(authz, { redirect: 'manual' })).headers.get('location')!).searchParams.get('code')!;
    const json = { 'content-type': 'application/json' };
    // System-Browser-Login (Tableau Desktop): Code ablegen und mit dem Bestätigungscode abholen.
    const state = `browser-${'s'.repeat(40)}`;
    const put = await app.request('/auth/callback/relay', { method: 'POST', headers: json, body: JSON.stringify({ state, code }) });
    expect(put.status).toBe(200);
    const { confirm } = (await put.json()) as { confirm: string };
    const taken = await app.request('/auth/callback/relay/take', { method: 'POST', headers: json, body: JSON.stringify({ state, confirm }) });
    expect(await taken.json()).toEqual({ code });
    const exchanged = await app.request('/api/auth/exchange', { method: 'POST', headers: json, body: JSON.stringify({ code, codeVerifier: verifier, redirectUri }) });
    expect(exchanged.status).toBe(200);
    const headers = as(((await exchanged.json()) as { token: string }).token);

    // Die Person kommt aus dem Token, nie aus dem Header.
    expect(await (await app.request('/api/memory', { headers: { ...headers, 'x-tableau-user': 'user-7' } })).json()).toEqual({ facts: ['Fakt von user-42'] });
    expect(await (await app.request('/api/memory', { method: 'DELETE', headers: { ...headers, 'x-tableau-user': 'user-7' } })).json()).toEqual({ deleted: 1 });
    expect(await (await app.request('/api/memory', { headers })).json()).toEqual({ facts: [] });
    expect(await (await app.request('/api/memory', { headers: as(idp.mintIdToken({ sub: 'user-7' })) })).status).toBe(403);
    expect((await app.request('/api/auth/logout', { method: 'POST', headers })).status).toBe(200);
  });

  it('opens nothing else, whatever the path or method', async () => {
    const { app, as } = await ended();
    const closed: Array<[string, string]> = [
      ...['/api/session', '/api/features', '/api/models', '/api/commands', '/api/metrics', '/api/dashboards', '/api/watch/rules', '/api/tableau-server/search', '/api/desktop/sites',
        '/api/memory/prefs', '/api/memory/', '/api/memoryX', '/api/memory/x', '/api/memory/..%2fmodels', '/api/Memory', '/api//memory', '/api/memory%2f', '/api/memory;x', '/api/memory/../models'].map((path): [string, string] => ['GET', path]),
      ['POST', '/api/chat'], ['POST', '/api/mcp/execute'], ['POST', '/api/desktop/chat'], ['POST', '/api/stats'], ['PUT', '/api/memory/prefs'], ['DELETE', '/api/memory/prefs'], ['DELETE', '/api/memory/'],
      ['POST', '/api/memory'], ['PUT', '/api/memory'], ['PATCH', '/api/memory'], ['HEAD', '/api/memory'], ['OPTIONS', '/api/memory'],
    ];
    for (const [method, path] of closed) {
      const res = await app.request(path, { method, headers: as(), ...(method === 'POST' || method === 'PUT' || method === 'PATCH' ? { body: '{}' } : {}) });
      expect(res.status, `${method} ${path}`).toBe(503);
    }
    // Delegierte Admins kommen über das ID-Token weiterhin nicht in die Administration.
    expect((await app.request('/api/admin/me', { headers: as() })).status).toBe(401);
    expect((await app.request('/api/tableau-mcp', { method: 'POST', headers: as(), body: '{}' })).status).not.toBe(200);
  });

  it('rejects missing, invalid, foreign and expired tokens and keeps the approval check', async () => {
    const { app, as } = await ended();
    const now = Math.floor(Date.now() / 1000);
    const tokens = ['kaputt', idp.mintIdToken({ iss: 'https://fremd.example' }), idp.mintIdToken({ aud: 'andere-app' }), idp.mintIdToken({ exp: now - 3600 }), `${idp.mintIdToken().slice(0, -8)}AAAAAAAA`];
    for (const method of ['GET', 'DELETE']) {
      expect((await app.request('/api/memory', { method, headers: { 'x-tableau-user': 'user-42' } })).status).toBe(401);
      for (const token of tokens) expect((await app.request('/api/memory', { method, headers: as(token) })).status, token.slice(0, 12)).toBe(401);
    }
    expect(await (await app.request('/api/memory', { headers: as() })).json()).toEqual({ facts: ['Fakt von user-42'] });

    // Entzogene Freigabe „KI-Chat“: gilt für die Personalisierung wie mit Lizenz.
    const revoked = await ended(false);
    const res = await revoked.app.request('/api/memory', { headers: revoked.as() });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'approval_required', capability: 'ai' });
  });
});
