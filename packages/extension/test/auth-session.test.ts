import { setLocaleOverride } from '@openvizpilot/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearSession, fetchUserAccess, isAuthRequiredError, loadSession, saveSession } from '../src/chat/auth-session';
import { miniStorage } from './mini-dom';

const session = { token: 'tok', expiresAt: Date.now() + 3_600_000, user: { name: 'Alice' } };

beforeEach(() => {
  vi.stubGlobal('sessionStorage', miniStorage());
  vi.stubGlobal('window', { location: { href: 'https://chat.example.com/index.html' } });
});
afterEach(() => {
  vi.unstubAllGlobals();
  setLocaleOverride(null);
});

describe('gespeicherte Sitzung', () => {
  it('gilt nur für den Origin des Backends, das sie ausgestellt hat', () => {
    saveSession('', session);
    expect(loadSession('')).toEqual(session);
    // Dasselbe Backend, nur ausgeschrieben.
    expect(loadSession('https://chat.example.com')).toEqual(session);
    for (const foreign of ['https://attacker.example', 'https://chat.example.com:8443', 'http://chat.example.com', 'https://chat.example.com.attacker.example']) {
      expect(loadSession(foreign), foreign).toBeNull();
    }
  });

  it('lässt die Sitzung eines anderen Backends beim Abmelden unberührt', () => {
    saveSession('', session);
    saveSession('https://other.example', { ...session, token: 'other' });
    clearSession('https://other.example');
    expect(loadSession('https://other.example')).toBeNull();
    expect(loadSession('')?.token).toBe('tok');
  });

  it('verwirft eine Sitzung ohne Backend-Bezug aus einer älteren Version', () => {
    sessionStorage.setItem('openvizpilot.session', JSON.stringify(session));
    expect(loadSession('')).toBeNull();
    expect(loadSession('https://attacker.example')).toBeNull();
    expect(sessionStorage.length).toBe(0);
  });

  it('verwirft eine abgelaufene Sitzung', () => {
    saveSession('', { ...session, expiresAt: Date.now() - 1 });
    expect(loadSession('')).toBeNull();
    expect(sessionStorage.length).toBe(0);
  });
});

describe('fetchUserAccess', () => {
  it('liefert die vom Server geprüfte Identität mit', async () => {
    vi.stubGlobal('fetch', async () => Response.json({ user: 'sub-1', access: { ai: true, tableauApi: false } }));
    expect(await fetchUserAccess('', 'tok')).toEqual({ ai: true, tableauApi: false, user: 'sub-1' });
    vi.stubGlobal('fetch', async () => Response.json({ user: null, access: { ai: true, tableauApi: false } }));
    expect((await fetchUserAccess('', '')).user).toBeNull();
  });

  it('meldet eine fehlende Anmeldung in beiden Sprachen erkennbar', async () => {
    vi.stubGlobal('fetch', async () => new Response('', { status: 401 }));
    for (const [locale, text] of [['de', 'Freigabestatus nicht verfügbar (HTTP 401).'], ['en', 'Approval status unavailable (HTTP 401).']] as const) {
      setLocaleOverride(locale);
      const error = await fetchUserAccess('', 'tok').catch((err: Error) => err.message);
      expect(error).toBe(text);
      expect(isAuthRequiredError(String(error))).toBe(true);
    }
  });

  it('zeigt bei gesperrter Anmeldung den Grund des Servers, bei anderen Fehlern nur den Status', async () => {
    vi.stubGlobal('fetch', async () => Response.json({ error: 'Enterprise-Lizenz abgelaufen.', code: 'auth_unavailable' }, { status: 503 }));
    await expect(fetchUserAccess('', 'tok')).rejects.toThrow('Enterprise-Lizenz abgelaufen.');
    vi.stubGlobal('fetch', async () => Response.json({ error: 'intern' }, { status: 500 }));
    await expect(fetchUserAccess('', 'tok')).rejects.toThrow('HTTP 500');
  });
});
