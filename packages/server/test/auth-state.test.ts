import { EE_STUB, encodeLicenseToken, LEASE_FORMAT_VERSION, signLicensePayload, type LeaseRecord, type TelemetryStore } from '@openvizpilot/ee/server';
import { generateKeyPairSync } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAuthStateProvider, LEASE_GRACE_MS, resolveLeaseState } from '../src/auth-state';
import type { AppConfig } from '../src/env';
import { createLogger } from '../src/logger';
import type { StoredAuthSettings } from '../src/memory/store';
import { encryptSecret } from '../src/secret-box';
import { signTestLease, TEST_LICENSE_ID, testLicenseEnv } from './license-helper';

/**
 * Effektive Lizenz = Signatur UND Lease-Zustand (auth-state.ts): pending → Core,
 * erste Lease → active, abgelaufene Lease < 30 Tage → grace (Enterprise an),
 * darüber → expired, Aktivierungslimit ohne gültige Lease → blocked. Alle
 * Zeitvergleiche laufen über die injizierte Uhr — kein Test wartet.
 */

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.parse('2026-09-19T12:00:00Z');

function config(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    litellmBaseUrl: 'http://127.0.0.1:1',
    litellmApiKey: 'sk-test',
    defaultModel: 'test-model',
    modelAllowlist: null,
    port: 0,
    allowedOrigins: [],
    serveStaticDir: null,
    apiAuthToken: null,
    adminToken: null,
    memoryDatabaseUrl: null,
    memoryDbPath: null,
    memoryModel: 'memory-model',
    scopeGuardEnabled: false,
    scopeModel: 'scope-model',
    logLevel: 'error',
    authMode: 'none',
    publicUrl: null,
    oidc: null,
    telemetryEndpoint: '',
    appVersion: 'test',
    environment: 'production',
    licenseEnv: {},
    smtpUrl: null,
    smtpFrom: null,
    watchEnabled: true, shutdownTimeoutMs: 8_000, tableauMcp: null,
    ...overrides,
  };
}

/** Telemetrie-Store im Speicher — nur das, was auth-state liest. */
function fakeTelemetry(record: Partial<LeaseRecord> = {}): TelemetryStore & { record: LeaseRecord } {
  const state: LeaseRecord = { leaseToken: null, leaseState: 'none', leaseMessage: null, activationFirstAttemptAt: null, deactivatedAt: null, ...record };
  return {
    record: state,
    getInstallationId: async () => 'inst-1',
    claimHeartbeat: async () => false,
    recordHeartbeatResult: async () => undefined,
    getHeartbeatState: async () => ({ lastAttemptAt: null, lastOkAt: null, lastDetail: null }),
    getLease: async () => ({ ...state }),
    recordActivationAttempt: async () => undefined,
    saveLease: async () => undefined,
    recordActivationLimit: async () => undefined,
    recordDeactivation: async () => undefined,
  };
}

async function stateAt(telemetry: TelemetryStore | null, nowMs: number, extra: Partial<AppConfig> = {}) {
  const provider = createAuthStateProvider(config({ ...testLicenseEnv(['sso', 'memory'], new Date(T0 + 400 * DAY).toISOString()), ...extra }), null, createLogger('error'), telemetry, () => new Date(nowMs));
  return provider.get();
}

const lease = (leaseUntilMs: number, extra: { offline?: boolean; installationId?: string; licenseId?: string } = {}) =>
  signTestLease({ installationId: extra.installationId ?? 'inst-1', licenseId: extra.licenseId, leaseUntil: new Date(leaseUntilMs).toISOString(), offline: extra.offline });

describe('OIDC client secret from the environment', () => {
  const stored = { provider: 'entra' as const, issuer: 'https://login.microsoftonline.com/t/v2.0', clientId: 'app-1', scopes: 'openid profile email' };
  // Nur getAuthSettings wird gelesen — mehr braucht auth-state vom Store hier nicht.
  const storeWith = (oidc: NonNullable<StoredAuthSettings['oidc']>) => ({ getAuthSettings: async () => ({ mode: 'oidc' as const, oidc }) }) as unknown as Parameters<typeof createAuthStateProvider>[1];
  const secretOf = async (oidc: NonNullable<StoredAuthSettings['oidc']>, extra: Partial<AppConfig>) =>
    (await createAuthStateProvider(config(extra), storeWith(oidc), createLogger('error')).get()).oidcSettings?.clientSecret;
  const key = { OVP_SECRET_KEY: 'k'.repeat(32) };
  afterEach(() => { vi.unstubAllEnvs(); });

  it('decrypts a stored secret and still reads an old plaintext one', async () => {
    vi.stubEnv('OVP_SECRET_KEY', key.OVP_SECRET_KEY);
    expect(await secretOf({ ...stored, clientSecretEncrypted: encryptSecret('from-db', key) }, { oidcClientSecretEnv: 'from-vault' })).toBe('from-db');
    expect(await secretOf({ ...stored, clientSecret: 'plain' }, {})).toBe('plain');
  });

  it.skipIf(EE_STUB)('blocks SSO when the stored secret cannot be decrypted, without falling back to the env secret', async () => {
    const oidc = { ...stored, clientSecretEncrypted: encryptSecret('from-db', key) };
    const extra = { ...testLicenseEnv(['sso']), publicUrl: 'https://chat.example.com', oidcClientSecretEnv: 'from-vault' };
    const telemetry = fakeTelemetry({ leaseToken: signTestLease({ installationId: 'inst-1' }), leaseState: 'active' });
    const read = () => createAuthStateProvider(config(extra), storeWith(oidc), createLogger('error'), telemetry).get();
    // Schlüssel fehlt bzw. wurde getauscht.
    for (const other of ['', 'x'.repeat(32)]) {
      vi.stubEnv('OVP_SECRET_KEY', other);
      const state = await read();
      expect(state.license.status).toBe('valid');
      expect(state.oidc).toBeNull();
      expect(state.ownFactsOidc).toBeNull();
      expect(state.oidcSettings?.clientSecret).toBeUndefined();
      expect(state.blockedReason).toMatch(/Client-Secret ist nicht entschlüsselbar.*OVP_SECRET_KEY/);
    }
    vi.stubEnv('OVP_SECRET_KEY', key.OVP_SECRET_KEY);
    const ready = await read();
    expect(ready.blockedReason).toBeNull();
    expect(ready.oidc?.settings.clientSecret).toBe('from-db');
  });

  it('fills a missing secret of the admin-UI configuration from OVP_OIDC_CLIENT_SECRET (Vault deployments)', async () => {
    expect(await secretOf(stored, { oidcClientSecretEnv: 'from-vault' })).toBe('from-vault');
    // Env mit demselben Client (nur mit abschließendem Schrägstrich im gespeicherten Issuer) zählt als derselbe.
    expect(await secretOf({ ...stored, issuer: stored.issuer + '/' }, { oidcClientSecretEnv: 'from-vault', oidc: { ...stored, clientSecret: 'from-vault' } })).toBe('from-vault');
  });

  it('keeps a secret saved in the admin UI and never sends the env secret to another client', async () => {
    expect(await secretOf({ ...stored, clientSecret: 'from-db' }, { oidcClientSecretEnv: 'from-vault' })).toBe('from-db');
    const otherClient = { ...stored, clientId: 'other-app', clientSecret: 'from-vault' };
    expect(await secretOf(stored, { oidcClientSecretEnv: 'from-vault', oidc: otherClient })).toBeUndefined();
    expect(await secretOf(stored, {})).toBeUndefined();
  });
});

// Testet die reale Lizenz-/Lease-Verifikation (verifyLicense/verifyLease) —
// im Core-Export (EE_STUB) ist jede Lizenz 'none'/'invalid', diese Suite
// läuft nur im vollen Baum.
describe.skipIf(EE_STUB)('lease state', () => {
  it('starts an installation that never held a lease in pending — Core functions only', async () => {
    const state = await stateAt(fakeTelemetry(), T0);
    expect(state.verifiedLicense.status).toBe('valid');
    expect(state.lease).toMatchObject({ state: 'pending', leaseUntil: null, graceUntil: null, installationId: 'inst-1', environment: 'production' });
    expect(state.license.status).toBe('inactive');
    if (state.license.status === 'inactive') expect(state.license.reason).toMatch(/noch nicht aktiviert/);
    // Auch ein längst vergangener erster Versuch ändert nichts: ohne Lease keine Enterprise-Funktionen.
    expect((await stateAt(fakeTelemetry({ activationFirstAttemptAt: T0 - 100 * DAY }), T0)).lease.state).toBe('pending');
  });

  it('treats a deactivated installation like pending (Core) with its own message', async () => {
    const state = await stateAt(fakeTelemetry({ leaseState: 'deactivated' }), T0);
    expect(state.lease).toMatchObject({ state: 'pending', serverState: 'deactivated' });
    expect(state.lease.message).toMatch(/stillgelegt.*Jetzt aktualisieren/);
    expect(state.license.status).toBe('inactive');

    // Ein erneuter Heartbeat mit frischer Lease reaktiviert wie gewohnt.
    const reactivated = await stateAt(fakeTelemetry({ leaseToken: lease(T0 + 7 * DAY), leaseState: 'active' }), T0);
    expect(reactivated.lease.state).toBe('active');
  });

  it('becomes active with the first lease (online or offline) and an activation limit does not invalidate a valid lease', async () => {
    const active = await stateAt(fakeTelemetry({ leaseToken: lease(T0 + 7 * DAY), leaseState: 'active' }), T0);
    expect(active.lease).toMatchObject({ state: 'active', offline: false, leaseUntil: new Date(T0 + 7 * DAY).toISOString(), message: null });
    expect(active.license.status).toBe('valid');

    const offline = await stateAt(fakeTelemetry({ leaseToken: lease(T0 + 300 * DAY, { offline: true }), leaseState: 'active' }), T0 + 200 * DAY);
    expect(offline.lease).toMatchObject({ state: 'active', offline: true });
    expect(offline.license.status).toBe('valid');

    const limited = await stateAt(fakeTelemetry({ leaseToken: lease(T0 + 7 * DAY), leaseState: 'activation_limit', leaseMessage: 'Limit' }), T0 + 3 * DAY);
    expect(limited.lease).toMatchObject({ state: 'active', message: 'Limit' });
    expect(limited.license.status).toBe('valid');
  });

  it('keeps Enterprise on for 30 days after a lease expired (grace) and switches to expired afterwards', async () => {
    const telemetry = fakeTelemetry({ leaseToken: lease(T0), leaseState: 'active' });
    const grace = await stateAt(telemetry, T0 + 29 * DAY);
    expect(grace.lease).toMatchObject({ state: 'grace', leaseUntil: new Date(T0).toISOString(), graceUntil: new Date(T0 + LEASE_GRACE_MS).toISOString() });
    expect(grace.license.status).toBe('valid');

    const expired = await stateAt(telemetry, T0 + 31 * DAY);
    expect(expired.lease.state).toBe('expired');
    expect(expired.license.status).toBe('inactive');
    if (expired.license.status === 'inactive') expect(expired.license.reason).toMatch(/abgelaufen/);
  });

  it('is blocked when the server reported an activation limit and no valid lease exists', async () => {
    const never = await stateAt(fakeTelemetry({ leaseState: 'activation_limit', leaseMessage: 'Lizenz erlaubt 1 produktive Installation, 2 aktiv' }), T0);
    expect(never.lease).toMatchObject({ state: 'blocked', message: 'Lizenz erlaubt 1 produktive Installation, 2 aktiv' });
    expect(never.license.status).toBe('inactive');
    if (never.license.status === 'inactive') expect(never.license.reason).toMatch(/blockiert.*2 aktiv.*übertragen/);

    // Frühere Lease abgelaufen + Limit gemeldet: blockiert, nicht Karenz.
    const lapsed = await stateAt(fakeTelemetry({ leaseToken: lease(T0), leaseState: 'activation_limit', leaseMessage: 'Limit' }), T0 + 2 * DAY);
    expect(lapsed.lease).toMatchObject({ state: 'blocked', leaseUntil: new Date(T0).toISOString() });
    expect(lapsed.license.status).toBe('inactive');
  });

  it('ignores leases for another installation, licence or an untrusted key', async () => {
    expect((await stateAt(fakeTelemetry({ leaseToken: lease(T0 + 7 * DAY, { installationId: 'inst-9' }), leaseState: 'active' }), T0)).lease.state).toBe('pending');
    expect((await stateAt(fakeTelemetry({ leaseToken: lease(T0 + 7 * DAY, { licenseId: 'other' }), leaseState: 'active' }), T0)).lease.state).toBe('pending');
    // Lease-Schlüssel kommen nur aus der programmatischen Map: mit dem eingebauten Anker ist der Test-kid unbekannt.
    const untrusted = await stateAt(fakeTelemetry({ leaseToken: lease(T0 + 7 * DAY), leaseState: 'active' }), T0, { leaseTrustedKeys: undefined });
    expect(untrusted.lease.state).toBe('pending');
    expect(untrusted.license.status).toBe('inactive');
  });

  it('does not accept a non-production lease in production, nor an offline lease from before the deactivation', async () => {
    // Eigenes Schlüsselpaar: signTestLease stellt nur produktive Leases aus.
    const pair = generateKeyPairSync('ed25519');
    const leaseTrustedKeys = { own: (pair.publicKey.export({ format: 'jwk' }) as { x: string }).x };
    const sign = (extra: Record<string, unknown>) => {
      const json = JSON.stringify({ formatVersion: LEASE_FORMAT_VERSION, kid: 'own', licenseId: TEST_LICENSE_ID, installationId: 'inst-1', licensee: 'Test GmbH', environment: 'production', issuedAt: new Date(T0 - DAY).toISOString(), leaseUntil: new Date(T0 + 300 * DAY).toISOString(), offline: true, ...extra });
      return encodeLicenseToken(json, signLicensePayload(json, pair.privateKey));
    };
    const development = { leaseToken: sign({ environment: 'development' }), leaseState: 'active' as const };
    const production = await stateAt(fakeTelemetry(development), T0, { leaseTrustedKeys });
    expect(production.lease.state).toBe('pending');
    expect(production.license.status).toBe('inactive');
    if (production.license.status === 'inactive') expect(production.license.reason).toMatch(/nur für Nicht-Produktion \(development\)/);
    expect((await stateAt(fakeTelemetry(development), T0, { leaseTrustedKeys, environment: 'development' })).lease.state).toBe('active');
    expect((await stateAt(fakeTelemetry({ leaseToken: sign({}), leaseState: 'active' }), T0, { leaseTrustedKeys, environment: 'staging' })).lease.state).toBe('active');

    const old = await stateAt(fakeTelemetry({ leaseToken: sign({}), leaseState: 'active', deactivatedAt: T0 }), T0, { leaseTrustedKeys });
    expect(old.lease.state).toBe('pending');
    expect(old.license.status).toBe('inactive');
    expect((await stateAt(fakeTelemetry({ leaseToken: sign({}), leaseState: 'active', deactivatedAt: T0 - 2 * DAY }), T0, { leaseTrustedKeys })).lease.state).toBe('active');
  });

  it('offers the reduced sign-in for the own facts only when nothing but the licence is missing', async () => {
    const sso = { authMode: 'oidc' as const, publicUrl: 'https://chat.example.com', oidc: { provider: 'generic' as const, issuer: 'https://idp.example', clientId: 'c', clientSecret: null, scopes: 'openid' } };
    const active = { leaseToken: lease(T0 + 7 * DAY), leaseState: 'active' as const };
    const ended: Array<[string, Parameters<typeof stateAt>]> = [
      ['none', [null, T0, { ...sso, licenseEnv: {} }]],
      ['expired', [fakeTelemetry(active), T0, { ...sso, ...testLicenseEnv(['sso'], new Date(T0 - 30 * DAY).toISOString()) }]],
      ['inactive', [fakeTelemetry(), T0, sso]],
      // Gültige Lizenz ohne das Feature.
      ['valid', [fakeTelemetry(active), T0, { ...sso, ...testLicenseEnv(['memory'], new Date(T0 + 400 * DAY).toISOString()) }]],
    ];
    for (const [status, args] of ended) {
      const state = await stateAt(...args);
      expect(state.license.status).toBe(status);
      expect(state.oidc, status).toBeNull();
      expect(state.blockedReason, status).toMatch(/Single Sign-On ist deaktiviert/);
      expect(state.ownFactsOidc, status).not.toBeNull();
    }
    for (const broken of [{ oidc: null }, { publicUrl: null }, { oidc: { ...sso.oidc, issuer: 'http://idp.example' } }, { authMode: 'local' as const }]) {
      expect((await stateAt(null, T0, { ...sso, licenseEnv: {}, ...broken })).ownFactsOidc, JSON.stringify(broken)).toBeNull();
    }
    const running = await stateAt(fakeTelemetry(active), T0, sso);
    expect(running.oidc).not.toBeNull();
    expect(running.ownFactsOidc).toBeNull();
  });

  it('never widens the licence: no database means pending, no licence stays none, features come from the licence only', async () => {
    const noDb = await stateAt(null, T0);
    expect(noDb.lease.state).toBe('pending');
    expect(noDb.license.status).toBe('inactive');
    const info = resolveLeaseState({ license: { status: 'none' }, installationId: 'inst-1', record: { leaseToken: lease(T0 + 7 * DAY), leaseState: 'active', leaseMessage: null, activationFirstAttemptAt: null, deactivatedAt: null }, environment: 'test', now: new Date(T0) });
    expect(info.state).toBe('pending');
    const state = await stateAt(fakeTelemetry({ leaseToken: lease(T0 + 7 * DAY), leaseState: 'active' }), T0, { licenseEnv: {}, licenseTrustedKeys: undefined });
    expect(state.license.status).toBe('none');
  });

  it('keeps the last known lease when it cannot be read, but still lets it expire', async () => {
    const telemetry = fakeTelemetry({ leaseToken: lease(T0 + DAY), leaseState: 'active' });
    const real = telemetry.getLease;
    let nowMs = T0;
    let wall = T0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => wall);
    try {
      const provider = createAuthStateProvider(config(testLicenseEnv(['sso'], new Date(T0 + 400 * DAY).toISOString())), null, createLogger('error'), telemetry, () => new Date(nowMs));
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      expect((await provider.get()).lease.state).toBe('active');

      telemetry.getLease = async () => { throw new Error('connection lost'); };
      wall += 60_000; // Cache abgelaufen
      const bridged = await provider.get();
      expect(bridged.lease.state).toBe('active');
      expect(bridged.license.status).toBe('valid');
      // Dauerhafter Lesefehler verlängert nichts: Karenz und Ablauf laufen weiter.
      wall += 60_000;
      nowMs = T0 + 40 * DAY;
      expect((await provider.get()).lease.state).toBe('expired');

      // Nach einer Admin-Änderung zählt der alte Datensatz nicht mehr.
      nowMs = T0;
      provider.invalidate();
      const closed = await provider.get();
      expect(closed.license.status).toBe('inactive');
      expect(closed.lease.message).toMatch(/nicht lesbar/);
      expect(closed.licenseUnknown).toBe(true);
      telemetry.getLease = real;
      wall += 60_000;
      expect((await provider.get()).lease.state).toBe('active');
    } finally {
      clock.mockRestore();
      vi.restoreAllMocks();
    }
  });

  it('tells an unreadable licence from a missing one', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const broken = { getAuthSettings: async () => { throw new Error('unlesbar'); } } as unknown as Parameters<typeof createAuthStateProvider>[1];
    const env = testLicenseEnv(['sso'], new Date(T0 + 400 * DAY).toISOString());
    const unreadable = await createAuthStateProvider(config(env), broken, createLogger('error'), fakeTelemetry(), () => new Date(T0)).get();
    vi.restoreAllMocks();
    expect(unreadable).toMatchObject({ licenseUnknown: true, license: { status: 'none' } });
    expect(await stateAt(fakeTelemetry(), T0, { licenseEnv: { OVP_LICENSE_PATH: '/gibt/es/nicht' } })).toMatchObject({ licenseUnknown: true });
    expect(await stateAt(fakeTelemetry(), T0, { licenseEnv: {}, licenseTrustedKeys: undefined })).toMatchObject({ licenseUnknown: false, license: { status: 'none' } });
    expect(await stateAt(fakeTelemetry(), T0)).toMatchObject({ licenseUnknown: false, license: { status: 'inactive' } });
  });

  it('stays closed with an accurate reason when the lease was never readable', async () => {
    const telemetry = fakeTelemetry({ leaseToken: lease(T0 + DAY), leaseState: 'active' });
    telemetry.getLease = async () => { throw new Error('connection lost'); };
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const sso = { authMode: 'oidc' as const, publicUrl: 'https://chat.example.com', oidc: { provider: 'generic' as const, issuer: 'https://idp.example', clientId: 'c', clientSecret: null, scopes: 'openid' } };
    const state = await stateAt(telemetry, T0, sso);
    vi.restoreAllMocks();
    expect(state.license.status).toBe('inactive');
    expect(state.oidc).toBeNull();
    expect(state.blockedReason).toMatch(/Aktivierungszustand nicht lesbar/);
    expect(state.blockedReason).not.toMatch(/Keine Datenbank|noch nicht aktiviert/);
  });

  it('blocks SSO with the activation reason while pending or after grace', async () => {
    const sso = { authMode: 'oidc' as const, publicUrl: 'https://chat.example.com', oidc: { provider: 'generic' as const, issuer: 'https://idp.example', clientId: 'c', clientSecret: null, scopes: 'openid' } };
    expect((await stateAt(fakeTelemetry(), T0, sso)).blockedReason).toMatch(/noch nicht aktiviert.*Single Sign-On/);
    expect((await stateAt(fakeTelemetry({ leaseToken: lease(T0), leaseState: 'active' }), T0 + 40 * DAY, sso)).blockedReason).toMatch(/abgelaufen.*Single Sign-On/);
    expect((await stateAt(fakeTelemetry({ leaseToken: lease(T0), leaseState: 'active' }), T0 + 10 * DAY, sso)).blockedReason).toBeNull();
  });
});
