import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EE_STUB } from '@openvizpilot/ee/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { loadEnv } from '../src/env';
import { openSqliteDatabase } from '../src/memory/sqlite-store';
import { userAccessId } from '../src/memory/store';
import { activated, testLicenseEnv } from './license-helper';

/**
 * Randfälle der lokalen Anmeldung: Sperre unter Last, Zurücksetzen während einer
 * Anmeldung, Datenbankausfall, unlesbare Einstellungen und Löschen eines Kontos.
 */

const PASSWORD = 'sehr-geheimes-passwort';
const admin = { authorization: 'Bearer geheim', 'content-type': 'application/json' };
let tmpDirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
  tmpDirs = [];
});

function config(authMode: 'local' | 'none' = 'local') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openvizpilot-login-'));
  tmpDirs.push(dir);
  return {
    ...loadEnv({
      OVP_LLM_BASE_URL: 'http://127.0.0.1:1', OVP_LLM_API_KEY: 'test', OVP_DEFAULT_MODEL: 'test',
      OVP_ADMIN_TOKEN: 'geheim', OVP_AUTH_MODE: authMode, OVP_DATABASE_PATH: path.join(dir, 'memory.db'), OVP_LOG_LEVEL: 'error',
    }),
    telemetryEndpoint: '',
  };
}

type App = ReturnType<typeof createApp>['app'];
const send = (app: App, method: string, url: string, body?: unknown, headers: Record<string, string> = admin) =>
  app.request(url, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const login = (app: App, username: string, password: string) =>
  send(app, 'POST', '/api/auth/login', { username, password }, { 'content-type': 'application/json' });
const createUser = (app: App, username: string) => send(app, 'POST', '/api/admin/users', { username, password: PASSWORD });

describe('login lockout under load', () => {
  it('rejects the correct password at the end of a parallel burst without revealing the lock', async () => {
    const { app } = createApp(config());
    await createUser(app, 'anna');
    const results = await Promise.all([
      ...Array.from({ length: 20 }, () => login(app, 'anna', 'falsch')),
      login(app, 'anna', PASSWORD),
    ]);
    expect(results.every((r) => r.status === 401)).toBe(true);
    const locked = await login(app, 'anna', PASSWORD);
    expect(locked.status).toBe(401);
    expect(await locked.text()).toBe(await (await login(app, 'gibt-es-nicht', PASSWORD)).text());
  });

  it('runs the same store calls for unknown, disabled, locked and wrong-password logins', async () => {
    const { app, memoryStore } = createApp(config());
    for (const name of ['anna', 'gesperrt', 'deaktiviert']) await createUser(app, name);
    await memoryStore!.setUserDisabled('deaktiviert', true);
    for (let i = 0; i < 5; i += 1) await login(app, 'gesperrt', 'falsch');
    const reserve = vi.spyOn(memoryStore!, 'reserveUserLoginAttempt');
    const read = vi.spyOn(memoryStore!, 'getUserAuth');
    for (const name of ['anna', 'gesperrt', 'deaktiviert', 'gibt-es-nicht']) expect((await login(app, name, 'falsch')).status).toBe(401);
    expect(reserve).toHaveBeenCalledTimes(4);
    expect(read).toHaveBeenCalledTimes(4);
    // Versuche gegen ein deaktiviertes Konto sperren es nicht zusätzlich.
    expect(await memoryStore!.getUserAuth('deaktiviert')).toMatchObject({ failedCount: 0, lockedUntil: null });
  });

  it('never locks a user out through successful logins, and a success clears earlier failures', async () => {
    const { app, memoryStore } = createApp(config());
    await createUser(app, 'anna');
    for (let i = 0; i < 7; i += 1) expect((await login(app, 'anna', PASSWORD)).status).toBe(200);
    for (let i = 0; i < 4; i += 1) expect((await login(app, 'anna', 'falsch')).status).toBe(401);
    expect((await login(app, 'anna', PASSWORD)).status).toBe(200);
    expect(await memoryStore!.getUserAuth('anna')).toMatchObject({ failedCount: 0, lockedUntil: null });
    // Mehrere Fenster melden sich gleichzeitig an — danach ist das Konto weiter offen.
    await Promise.all(Array.from({ length: 5 }, () => login(app, 'anna', PASSWORD)));
    expect((await login(app, 'anna', PASSWORD)).status).toBe(200);
  });
});

describe('login racing with account changes', () => {
  it.each([
    ['password reset', (app: App) => send(app, 'PUT', '/api/admin/users/anna/password', { password: 'neues-langes-passwort' })],
    ['disabling', (app: App) => send(app, 'PUT', '/api/admin/users/anna/disabled', { disabled: true })],
    ['deletion', (app: App) => send(app, 'DELETE', '/api/admin/users/anna')],
  ])('creates no session when %s completes between password check and session', async (_name, change) => {
    const { app, memoryStore } = createApp(config());
    await createUser(app, 'anna');
    const original = memoryStore!.createUserSession.bind(memoryStore!);
    const sessions: string[] = [];
    vi.spyOn(memoryStore!, 'createUserSession').mockImplementationOnce(async (tokenHash, ...rest) => {
      sessions.push(tokenHash);
      expect((await change(app)).status).toBe(200);
      return original(tokenHash, ...rest);
    });
    expect((await login(app, 'anna', PASSWORD)).status).toBe(401);
    expect(sessions).toHaveLength(1);
    expect(await memoryStore!.getUserSession(sessions[0]!, Date.now())).toBeNull();
  });

  it('ends existing sessions and lifts a lock when the password is reset', async () => {
    const { app } = createApp(config());
    await createUser(app, 'anna');
    const { token } = (await (await login(app, 'anna', PASSWORD)).json()) as { token: string };
    for (let i = 0; i < 5; i += 1) await login(app, 'anna', 'falsch');
    expect((await send(app, 'PUT', '/api/admin/users/anna/password', { password: 'neues-langes-passwort' })).status).toBe(200);
    expect((await app.request('/api/session', { headers: { authorization: `Bearer ${token}` } })).status).toBe(401);
    expect((await login(app, 'anna', PASSWORD)).status).toBe(401);
    expect((await login(app, 'anna', 'neues-langes-passwort')).status).toBe(200);
  });
});

describe('database errors', () => {
  const dbError = () => Object.assign(new Error('connect ECONNREFUSED 10.0.0.7:5432 password=geheimwert'), { detail: 'Key (username)=(anna)' });

  it('answers session check and login with 503 JSON and logs only the error class', async () => {
    const { app, memoryStore } = createApp(config());
    await createUser(app, 'anna');
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(memoryStore!, 'getUserSession').mockRejectedValue(dbError());
    const session = await app.request('/api/session', { headers: { authorization: 'Bearer irgendwas' } });
    expect(session.status).toBe(503);
    expect(await session.json()).toMatchObject({ code: 'auth_unavailable' });
    vi.spyOn(memoryStore!, 'getUserAuth').mockRejectedValue(dbError());
    const res = await login(app, 'anna', PASSWORD);
    expect(res.status).toBe(503);
    expect(await res.json()).toHaveProperty('error');
    expect(log).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/ECONNREFUSED|geheimwert|anna/);
  });

  it('turns any unhandled route error into JSON without logging message, stack or path', async () => {
    const { app, memoryStore } = createApp(config());
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(memoryStore!, 'setUserDisabled').mockRejectedValue(dbError());
    const res = await send(app, 'PUT', '/api/admin/users/anna/disabled', { disabled: true });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Interner Serverfehler' });
    expect(log).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(log.mock.calls);
    expect(logged).toContain('/api/admin/users/:username/disabled');
    expect(logged).not.toMatch(/ECONNREFUSED|geheimwert|anna/);
  });

  it('passes HTTP exceptions through unchanged', async () => {
    const { app } = createApp(config());
    const res = await app.request('/api/admin/users', { method: 'POST', headers: admin, body: '{kein json' });
    expect(res.status).toBe(400);
  });
});

describe('unreadable stored sign-in settings', () => {
  async function corrupted() {
    const cfg = config('none');
    const first = createApp(cfg);
    await createUser(first.app, 'anna');
    await first.memoryStore!.close();
    const db = openSqliteDatabase(cfg.memoryDbPath!);
    db.prepare('INSERT OR REPLACE INTO admin_settings (id, settings) VALUES (1, ?)').run(JSON.stringify({ mode: 'kerberos' }));
    db.close();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    return createApp(cfg).app;
  }

  it('keeps the API closed instead of falling back to the open env mode, while the admin UI stays readable', async () => {
    const app = await corrupted();
    expect((await app.request('/api/commands')).status).toBe(503);
    const shown = await send(app, 'GET', '/api/admin/auth-settings');
    expect(shown.status).toBe(200);
    expect(await shown.json()).toMatchObject({ stored: null, storedUnreadable: true, effective: { blockedReason: expect.stringMatching(/nicht lesbar/) } });
    expect((await app.request('/api/admin/auth-settings')).status).toBe(401);
    expect((await app.request('/api/admin/auth-settings', { method: 'DELETE' })).status).toBe(401);
  });

  it('can be replaced by saving again', async () => {
    const app = await corrupted();
    expect((await app.request('/api/commands')).status).toBe(503);
    const saved = await send(app, 'PUT', '/api/admin/auth-settings', { mode: 'local' });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ stored: { mode: 'local' }, storedUnreadable: false, effective: { mode: 'local', blockedReason: null } });
    expect((await app.request('/api/commands')).status).toBe(401);
  });

  it('can be reset to the env defaults', async () => {
    const app = await corrupted();
    expect((await app.request('/api/commands')).status).toBe(503);
    expect((await send(app, 'DELETE', '/api/admin/auth-settings')).status).toBe(200);
    expect((await app.request('/api/commands')).status).toBe(200);
  });
});

// Fakten, Präferenzen und MCP-Bereiche gibt es nur im vollen Baum.
describe.skipIf(EE_STUB)('deleting a local account', () => {
  const dashboardKey = 'dashboard:11111111-1111-4111-8111-111111111111';
  const id = userAccessId({ provider: 'local', issuer: '', subject: 'anna' });

  async function withPersonalData() {
    const cfg = { ...config(), ...testLicenseEnv(['memory', 'savedQueries', 'mcp']) };
    const instance = await activated(createApp(cfg));
    const { app, memoryStore } = instance;
    await memoryStore!.registerDashboard({ dashboardKey, name: 'Umsatz' });
    for (const name of ['anna', 'bob']) await createUser(app, name);
    const db = openSqliteDatabase(cfg.memoryDbPath!);
    for (const name of ['anna', 'bob']) db.prepare('INSERT INTO user_facts (user_id, fact) VALUES (?, ?)').run(name, `Fakt von ${name}`);
    db.close();
    const mcp = await send(app, 'PUT', '/api/admin/mcp', {
      settings: { sites: [{ id: 'sales', name: 'Sales', dashboardKeys: [dashboardKey], members: ['local:anna', 'local:bob'] }], servers: [] }, revision: 0,
    });
    expect(mcp.status).toBe(200);
    return { app, memoryStore: memoryStore! };
  }

  async function signIn(app: App, name: string) {
    await send(app, 'PUT', `/api/admin/user-access/${userAccessId({ provider: 'local', issuer: '', subject: name })}`, { ai: true, tableauApi: false });
    const { token } = (await (await login(app, name, PASSWORD)).json()) as { token: string };
    return { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-dashboard-key': 'D' };
  }

  const members = async (app: App) =>
    ((await (await send(app, 'GET', '/api/admin/mcp')).json()) as { settings: { sites: Array<{ members: string[] }> } }).settings.sites[0]!.members;

  it('removes facts, saved queries and MCP memberships, so a new account of the same name starts empty', async () => {
    const { app } = await withPersonalData();
    const first = await signIn(app, 'anna');
    expect(await (await app.request('/api/memory', { headers: first })).json()).toEqual({ facts: ['Fakt von anna'] });
    expect((await send(app, 'PUT', '/api/memory/prefs', { focus: 'Persönlicher Fokus', questions: [] }, first)).status).toBe(200);

    expect((await send(app, 'DELETE', '/api/admin/users/anna')).status).toBe(200);

    await createUser(app, 'anna');
    const second = await signIn(app, 'anna');
    expect(await (await app.request('/api/memory', { headers: second })).json()).toEqual({ facts: [] });
    expect(await (await app.request('/api/memory/prefs', { headers: second })).json()).toEqual({ prefs: null });
    expect(await members(app)).toEqual(['local:bob']);
    // Andere Personen behalten ihre Daten.
    expect(await (await app.request('/api/memory', { headers: await signIn(app, 'bob') })).json()).toEqual({ facts: ['Fakt von bob'] });
  });

  it('keeps the account disabled and the deletion repeatable when a step fails', async () => {
    const { app, memoryStore } = await withPersonalData();
    const headers = await signIn(app, 'anna');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(memoryStore, 'deleteUser').mockRejectedValueOnce(new Error('connection lost'));
    expect((await send(app, 'DELETE', '/api/admin/users/anna')).status).toBe(503);
    expect((await app.request('/api/session', { headers })).status).toBe(401);
    expect((await login(app, 'anna', PASSWORD)).status).toBe(401);
    expect((await send(app, 'DELETE', '/api/admin/users/anna')).status).toBe(200);
    expect(await memoryStore.getUserAccess(id)).toBeNull();
    expect((await send(app, 'DELETE', '/api/admin/users/anna')).status).toBe(404);
  });
});
