import { EE_STUB } from '@openvizpilot/ee/extension';
import { setLocaleOverride, t, type AuthConfigResponse } from '@openvizpilot/shared';
import { h, render } from 'preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockTableau } from '../src/mock/tableau-mock';
import { MiniElement, miniDocument, miniStorage } from './mini-dom';

/**
 * Verdrahtung von App.tsx gegen eine gestellte Middleware: Wem gehört die
 * Sitzung, wem der Verlauf, und was passiert, wenn Freigabe oder Anmeldung
 * mitten in einer Antwort wegfallen?
 */

vi.mock('../src/ui/markdown', () => ({ renderMarkdown: (text: string) => text }));
vi.mock('../src/ui/charts', () => ({ addCharts: () => undefined }));

const FOREIGN = 'https://attacker.example';

interface Recorded {
  url: string;
  authorization: string | null;
  body: { messages?: Array<{ role: string; content: string }>; context?: string } | null;
  signal?: AbortSignal | null;
}

interface Backend {
  config: AuthConfigResponse;
  configFails: boolean;
  /** Antwort von /api/session je Token; Standard: freigegeben, Identität = Token ohne „tok-“. */
  session: (token: string | null) => Response;
  /** Antworttext von /api/chat; 'hang' = der Stream endet erst mit dem Abbruch. */
  answer: string;
  features: Record<string, boolean>;
  featuresFail: boolean;
  /** Gesetzt: Antwort von /api/features zurückhalten. */
  featuresHeld?: Promise<Response>;
  facts: string[];
  prefs: () => Promise<Response>;
}

let calls: Recorded[];
let backend: Backend;
let root: MiniElement;
let mock: ReturnType<typeof createMockTableau>;

const allowed = (token: string | null) =>
  Response.json({ user: token?.replace('tok-', '') ?? null, access: { ai: true, tableauApi: false, serverData: false } });
const denied = (status: number) => Response.json({ error: 'nope' }, { status });

function chatResponse(signal: AbortSignal | null | undefined): Response {
  const event = (name: string, data: unknown) => new TextEncoder().encode(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
  const text = backend.answer;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (text === 'hang') {
        controller.enqueue(event('delta', { content: 'Zwischenstand' }));
        signal?.addEventListener('abort', () => controller.error(new Error('aborted')));
        return;
      }
      controller.enqueue(event('delta', { content: text }));
      controller.enqueue(event('done', { finishReason: 'stop' }));
      controller.close();
    },
  });
  return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
}

async function fakeFetch(input: string, init?: RequestInit): Promise<Response> {
  const authorization = new Headers(init?.headers).get('authorization');
  calls.push({ url: input, authorization, body: typeof init?.body === 'string' ? JSON.parse(init.body) : null, signal: init?.signal });
  const path = input.replace(/^https:\/\/[^/]+/, '').replace(/\?.*$/, '');
  if (path === '/api/auth/config') {
    if (backend.configFails) throw new Error('offline');
    return Response.json(backend.config);
  }
  if (path === '/api/auth/login') {
    const { username } = JSON.parse(String(init?.body)) as { username: string };
    return Response.json({ token: `tok-${username}`, expiresAt: Date.now() + 3_600_000, user: { name: username } });
  }
  if (path === '/api/session') return backend.session(authorization?.replace('Bearer ', '') ?? null);
  if (path === '/api/features' && backend.featuresFail) return denied(503);
  if (path === '/api/features' && backend.featuresHeld) {
    const held = backend.featuresHeld;
    backend.featuresHeld = undefined;
    return held;
  }
  if (path === '/api/memory') return authorization ? Response.json({ facts: backend.facts }) : denied(401);
  if (path === '/api/features') return Response.json({ features: backend.features });
  if (path === '/api/models') return Response.json({ models: [], defaultModel: 'm' });
  if (path === '/api/memory/prefs') return backend.prefs();
  if (path === '/api/chat') return chatResponse(init?.signal);
  return denied(404);
}

const button = (label: string) => root.all((el) => el.localName === 'button' && (el.textContent === label || el.attributes['aria-label'] === label))[0];
async function click(label: string): Promise<void> {
  await vi.waitFor(() => expect(button(label), label).toBeDefined());
  button(label)!.fire('click');
}
const field = (match: (el: MiniElement) => boolean) => root.all((el) => (el.localName === 'input' || el.localName === 'textarea') && match(el))[0];
async function type(match: (el: MiniElement) => boolean, value: string): Promise<void> {
  await vi.waitFor(() => expect(field(match)).toBeDefined());
  const el = field(match)!;
  el.value = value;
  el.fire('input');
}
const composer = (el: MiniElement) => el.localName === 'textarea' && el.attributes['aria-autocomplete'] === 'list';

async function login(username: string): Promise<void> {
  await type((el) => el.attributes.autocomplete === 'username', username);
  await type((el) => el.attributes.autocomplete === 'current-password', 'test-password');
  root.all((el) => el.localName === 'form')[0]!.fire('submit');
  await vi.waitFor(() => expect(field(composer)).toBeDefined());
}
async function ask(question: string): Promise<void> {
  await type(composer, question);
  await vi.waitFor(() => expect(button(t('composer.send'))?.disabled).toBe(false));
  await click(t('composer.send'));
}
const chats = () => calls.filter((c) => c.url.endsWith('/api/chat'));
const text = () => root.textContent;

async function mount(): Promise<void> {
  const { App } = await import('../src/ui/App');
  root = new MiniElement('div');
  render(h(App, { dashboard: mock.api.extensions.dashboardContent!.dashboard }), root as unknown as HTMLElement);
}
const unmount = () => render(null, root as unknown as HTMLElement);

beforeEach(() => {
  // Nur Intervalle stellen: die 30-Sekunden-Prüfung der Freigabe läuft so auf Zuruf.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  calls = [];
  backend = {
    config: { mode: 'local' },
    configFails: false,
    session: (token) => (token?.startsWith('tok-') || backend.config.mode === 'none' ? allowed(token) : denied(401)),
    answer: 'Antwort',
    features: {},
    featuresFail: false,
    facts: [],
    prefs: async () => Response.json({ prefs: null }),
  };
  vi.stubGlobal('document', miniDocument());
  vi.stubGlobal('sessionStorage', miniStorage());
  vi.stubGlobal('localStorage', miniStorage());
  localStorage.setItem('tableauChat.locale', 'en');
  setLocaleOverride('en');
  vi.stubGlobal('window', Object.assign(globalThis, { location: { href: 'https://chat.example.com/', origin: 'https://chat.example.com', hash: '', pathname: '/', search: '' }, history: { replaceState: () => undefined } }));
  vi.stubGlobal('fetch', vi.fn(fakeFetch));
  mock = createMockTableau();
  vi.stubGlobal('tableau', mock.api);
});

afterEach(() => {
  unmount();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  setLocaleOverride(null);
});

describe('Sitzung und Backend', () => {
  it('sendet die Sitzung nicht an ein anderes Backend, das ein Workbook-Autor eingetragen hat', async () => {
    await mount();
    await login('alice');
    expect(calls.some((c) => c.authorization === 'Bearer tok-alice')).toBe(true);
    unmount();

    // Zweites Workbook im selben Tab: gleicher sessionStorage, fremde Backend-URL ohne Anmeldung.
    calls = [];
    backend.config = { mode: 'none' };
    mock.api.extensions.settings.set('tableauChat.backendUrl', FOREIGN);
    await mount();
    await ask('Hallo');
    await vi.waitFor(() => expect(chats()).toHaveLength(1));
    expect(calls.every((c) => c.url.startsWith(FOREIGN))).toBe(true);
    expect(calls.map((c) => c.authorization)).toEqual(calls.map(() => null));
    unmount();

    // Zurück am eigenen Backend gilt die Anmeldung weiter.
    calls = [];
    backend.config = { mode: 'local' };
    mock.api.extensions.settings.set('tableauChat.backendUrl', '');
    await mount();
    await vi.waitFor(() => expect(field(composer)).toBeDefined());
    expect(calls.some((c) => c.authorization === 'Bearer tok-alice')).toBe(true);
  });

  it('bestimmt die Sitzung neu, wenn die Backend-URL im laufenden Betrieb wechselt', async () => {
    await mount();
    await login('alice');
    await click(t('app.header.settingsTitle'));
    await type((el) => el.attributes.placeholder === t('settings.backendUrlPlaceholder'), FOREIGN);
    calls = [];
    await vi.waitFor(() => expect(text()).toContain(t('settings.unsavedChanges')));
    await click(t('settings.saveButton'));
    await vi.waitFor(() => expect(calls.some((c) => c.url === `${FOREIGN}/api/session` || c.url === `${FOREIGN}/api/auth/config`)).toBe(true));
    await click(t('settings.backToChat'));
    await vi.waitFor(() => expect(text()).toContain(t('login.required')));
    expect(calls.filter((c) => c.url.startsWith(FOREIGN) && c.authorization !== null)).toEqual([]);
  });

  it('zeigt die Anmeldung, wenn der Anmeldemodus beim Start nicht abrufbar war', async () => {
    backend.configFails = true;
    await mount();
    await vi.waitFor(() => expect(text()).toContain('HTTP 401'));
    backend.configFails = false;
    await click(t('app.access.refreshButton'));
    await vi.waitFor(() => expect(text()).toContain(t('login.required')));
  });

  it('fragt bei dauerhaftem 401 ohne Anmeldemodus nicht in einer Endlosschleife nach', async () => {
    backend.config = { mode: 'token' };
    await mount();
    await vi.waitFor(() => expect(text()).toContain('HTTP 401'));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(calls.filter((c) => c.url === '/api/session').length).toBeLessThanOrEqual(2);
  });

  it.skipIf(EE_STUB)('behält den Anmeldeknopf, wenn der Identity-Provider beim Ablauf der Sitzung gerade ausfällt', async () => {
    const oidc: AuthConfigResponse = { mode: 'oidc', providerLabel: 'Test-IdP', redirectUri: 'https://chat.example.com/auth/callback' };
    const loginButton = () => button(t('login.oidcButton', undefined, { provider: 'Test-IdP' }));
    sessionStorage.setItem('openvizpilot.session:https://chat.example.com', JSON.stringify({ token: 'tok-alice', expiresAt: Date.now() + 3_600_000, user: {} }));
    backend.config = oidc;
    await mount();
    await vi.waitFor(() => expect(field(composer)).toBeDefined());

    backend.config = { mode: 'oidc', error: 'Identity-Provider nicht erreichbar' };
    backend.session = () => denied(401);
    const before = calls.filter((c) => c.url === '/api/auth/config').length;
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.waitFor(() => expect(calls.filter((c) => c.url === '/api/auth/config').length).toBeGreaterThan(before));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(loginButton()).toBeDefined();
    expect(text()).toContain('Identity-Provider nicht erreichbar');
  });

  it.skipIf(EE_STUB)('zeigt den Fehler eines anderen Backends, statt dessen Vorgänger weiterzuverwenden', async () => {
    backend.config = { mode: 'oidc', providerLabel: 'Test-IdP', redirectUri: 'https://chat.example.com/auth/callback' };
    await mount();
    await vi.waitFor(() => expect(text()).toContain(t('login.required')));
    backend.config = { mode: 'oidc', error: 'Identity-Provider nicht erreichbar' };
    await click(t('app.header.settingsTitle'));
    await type((el) => el.attributes.placeholder === t('settings.backendUrlPlaceholder'), FOREIGN);
    await vi.waitFor(() => expect(text()).toContain(t('settings.unsavedChanges')));
    await click(t('settings.saveButton'));
    await vi.waitFor(() => expect(calls.some((c) => c.url === `${FOREIGN}/api/auth/config`)).toBe(true));
    await click(t('settings.backToChat'));
    await vi.waitFor(() => expect(text()).toContain('Identity-Provider nicht erreichbar'));
  });

  it.skipIf(EE_STUB)('lässt nach einem gescheiterten Same-Window-Login einen neuen Versuch zu', async () => {
    backend.config = { mode: 'oidc', providerLabel: 'Test-IdP', redirectUri: 'https://chat.example.com/auth/callback' };
    window.location.hash = '#openvizpilot-oidc&error=access_denied&state=unbekannt';
    await mount();
    await vi.waitFor(() => expect(text()).toContain(t('login.stateMismatch')));
    expect(button(t('login.oidcButton', undefined, { provider: 'Test-IdP' }))).toBeDefined();
  });
});

describe('Verlauf und Identität', () => {
  it('räumt beim Abmelden Verlauf und laufende Antwort für die nächste Person ab', async () => {
    await mount();
    await login('alice');
    backend.answer = 'Geheimer Umsatz';
    await ask('Frage von Alice');
    await vi.waitFor(() => expect(text()).toContain('Geheimer Umsatz'));
    backend.answer = 'hang';
    await ask('Zweite Frage von Alice');
    await vi.waitFor(() => expect(text()).toContain('Zwischenstand'));
    const running = chats()[1]!;

    await click(t('app.header.logoutTitle'));
    expect(running.signal?.aborted).toBe(true);
    backend.answer = 'Antwort';
    await login('bob');
    expect(text()).not.toMatch(/Alice|Geheimer Umsatz|Zwischenstand/);
    await ask('Frage von Bob');
    await vi.waitFor(() => expect(chats()).toHaveLength(3));
    expect(chats()[2]).toMatchObject({ authorization: 'Bearer tok-bob', body: { messages: [{ role: 'user', content: 'Frage von Bob' }] } });
  });

  async function expireSession(): Promise<void> {
    const before = backend.session;
    backend.session = () => denied(401);
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.waitFor(() => expect(text()).toContain(t('login.required')));
    backend.session = before;
  }

  it.skipIf(EE_STUB)('zeigt nach dem Abmelden in den Einstellungen nichts mehr von der vorigen Person', async () => {
    backend.features = { savedQueries: true, memory: true };
    backend.facts = ['Alice leitet den Vertrieb'];
    backend.prefs = async () => Response.json({ prefs: { focus: 'kurz', questions: ['Standardfrage von Alice'] } });
    await mount();
    await login('alice');
    await click(t('app.header.settingsTitle'));
    await vi.waitFor(() => expect(text()).toContain('Alice leitet den Vertrieb'));
    const shown = () => text() + root.all((el) => el.localName === 'input' || el.localName === 'textarea').map((el) => el.value).join(' ');
    expect(shown()).toContain('Standardfrage von Alice');

    await click(t('app.header.logoutTitle'));
    await vi.waitFor(() => expect(text()).toContain(t('login.required')));
    await click(t('app.header.settingsTitle'));
    await vi.waitFor(() => expect(button(t('settings.backToChat'))).toBeDefined());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(shown()).not.toMatch(/Alice/);
  });

  it.skipIf(EE_STUB)('blendet persönliche Angaben auch aus, wenn die Sitzung bei offenen Einstellungen abläuft', async () => {
    backend.features = { savedQueries: true, memory: true };
    backend.facts = ['Alice leitet den Vertrieb'];
    await mount();
    await login('alice');
    await click(t('app.header.settingsTitle'));
    await vi.waitFor(() => expect(text()).toContain('Alice leitet den Vertrieb'));
    backend.session = () => denied(401);
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.waitFor(() => expect(text()).not.toContain('Alice leitet den Vertrieb'));
  });

  it('bietet das Kopieren des Verlaufs nach Ablauf der Sitzung erst nach erneuter Anmeldung an', async () => {
    await mount();
    await login('alice');
    await ask('Frage von Alice');
    await vi.waitFor(() => expect(button(t('app.header.copyTranscriptTitle'))).toBeDefined());
    await expireSession();
    expect(button(t('app.header.copyTranscriptTitle'))).toBeUndefined();
    await login('alice');
    await vi.waitFor(() => expect(button(t('app.header.copyTranscriptTitle'))).toBeDefined());
  });

  it('merkt sich „Gesamte Umgebung“ über einen kurzen Ausfall, stuft aber ohne Freigabe zurück', async () => {
    const mode = () => localStorage.getItem('openvizpilot.chatMode');
    backend.features = { serverData: true };
    localStorage.setItem('openvizpilot.chatMode', 'investigate-estate');
    await mount();
    await login('alice');
    const recovered = async (outage: () => void, restore: () => void) => {
      outage();
      await vi.advanceTimersByTimeAsync(30_000);
      await new Promise((resolve) => setTimeout(resolve, 20));
      restore();
      await vi.advanceTimersByTimeAsync(30_000);
      await vi.waitFor(() => expect(field(composer)).toBeDefined());
      await new Promise((resolve) => setTimeout(resolve, 20));
    };
    const session = backend.session;
    await recovered(() => { backend.session = () => denied(503); }, () => { backend.session = session; });
    expect(mode()).toBe('investigate-estate');
    // Auch /api/features selbst kann nach dem Ausfall noch fehlen — dann wird weiter gefragt statt zurückgestuft.
    await recovered(() => { backend.session = () => denied(503); backend.featuresFail = true; }, () => { backend.session = session; });
    expect(mode()).toBe('investigate-estate');
    backend.featuresFail = false;
    backend.features = { serverData: false };
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.waitFor(() => expect(mode()).toBe('investigate'));
  });

  it('nimmt freigeschaltete Funktionen nicht zurück, wenn eine ältere Anfrage erst später scheitert', async () => {
    let fail!: () => void;
    backend.featuresHeld = new Promise((resolve) => { fail = () => resolve(denied(504)); });
    backend.features = { serverData: true };
    await mount();
    await login('alice');
    const estate = () => text().includes(t('composer.scope.estate'));
    await vi.waitFor(() => expect(calls.some((c) => c.url === '/api/features')).toBe(true));
    await vi.advanceTimersByTimeAsync(30_000);
    await click(t('composer.mode.investigate'));
    await vi.waitFor(() => expect(estate()).toBe(true));
    fail();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(estate()).toBe(true);
  });

  it('behält den Verlauf nach einem Ablauf nur für dieselbe Identität', async () => {
    await mount();
    await login('alice');
    await ask('Frage von Alice');
    await vi.waitFor(() => expect(text()).toContain('Antwort'));

    await expireSession();
    await login('alice');
    expect(text()).toContain('Frage von Alice');

    await expireSession();
    await login('bob');
    expect(text()).not.toContain('Frage von Alice');
    await ask('Frage von Bob');
    await vi.waitFor(() => expect(chats()).toHaveLength(2));
    expect(chats()[1]!.body!.messages).toEqual([{ role: 'user', content: 'Frage von Bob' }]);
  });

  it('beendet eine laufende Antwort sichtbar und wiederholbar, wenn die Freigabeprüfung scheitert', async () => {
    backend.config = { mode: 'none' };
    backend.answer = 'hang';
    await mount();
    await ask('Lange Untersuchung');
    await vi.waitFor(() => expect(text()).toContain('Zwischenstand'));
    await type(composer, 'Entwurf der nächsten Frage');

    backend.session = () => denied(503);
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.waitFor(() => expect(text()).toContain('HTTP 503'));
    expect(chats()[0]!.signal?.aborted).toBe(true);

    backend.session = allowed;
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.waitFor(() => expect(text()).toContain('Lange Untersuchung'));
    expect(text()).toContain(t('app.chat.accessInterrupted'));
    expect(text()).not.toContain('▌');
    expect(field(composer)!.value).toBe('Entwurf der nächsten Frage');
    backend.answer = 'Vollständige Antwort';
    await click(t('message.retry'));
    await vi.waitFor(() => expect(text()).toContain('Vollständige Antwort'));
    expect(chats()[1]!.body!.messages).toEqual([{ role: 'user', content: 'Lange Untersuchung' }]);
  });
});

describe('Dashboard-Kontext und Präferenzen', () => {
  it('baut den Kontext neu, wenn sich ein Filter während des Lesens geändert hat', async () => {
    backend.config = { mode: 'none' };
    const dashboard = mock.api.extensions.dashboardContent!.dashboard;
    await mount();
    await vi.waitFor(() => expect(field(composer)).toBeDefined());
    const original = dashboard.getParametersAsync.bind(dashboard);
    let release = () => undefined as void;
    dashboard.getParametersAsync = async () => {
      await new Promise<void>((resolve) => { release = resolve; });
      return original();
    };
    await ask('Erste Frage');
    // Das erste Worksheet ist gelesen, der Aufbau hängt noch an den Parametern.
    await new Promise((resolve) => setTimeout(resolve, 50));
    await dashboard.worksheets[0]!.applyFilterAsync!('Region', ['Süd'], 'replace', { isExcludeMode: false });
    await vi.waitFor(() => expect(text()).toContain('Filter “Region” changed'), { timeout: 2000 });
    dashboard.getParametersAsync = original;
    release();
    await vi.waitFor(() => expect(text()).toContain('Antwort'));
    expect(chats()[0]!.body!.context).not.toContain('Region: Süd');
    expect(text()).toContain('Filter “Region” changed');

    await ask('Zweite Frage');
    await vi.waitFor(() => expect(chats()).toHaveLength(2));
    expect(chats()[1]!.body!.context).toContain('Region: Süd');
    await vi.waitFor(() => expect(text()).not.toContain('Filter “Region” changed'));
  });

  it.skipIf(EE_STUB)('bietet den Stern erst an, wenn die gespeicherten Standardfragen geladen sind', async () => {
    backend.config = { mode: 'none' };
    backend.features = { savedQueries: true };
    let answerPrefs = (_response: Response) => undefined as void;
    backend.prefs = () => new Promise<Response>((resolve) => { answerPrefs = resolve; });
    await mount();
    await vi.waitFor(() => expect(calls.some((c) => c.url === '/api/memory/prefs')).toBe(true));
    await ask('Neue Frage');
    await vi.waitFor(() => expect(text()).toContain('Antwort'));
    expect(button(t('message.saveStandardTitle'))).toBeUndefined();
    answerPrefs(Response.json({ prefs: { focus: 'kurz', questions: ['Alte Standardfrage'] } }));
    await click(t('message.saveStandardTitle'));
    await vi.waitFor(() => expect(calls.filter((c) => c.url === '/api/memory/prefs')).toHaveLength(2));
    expect(calls.filter((c) => c.url === '/api/memory/prefs')[1]!.body).toEqual({ focus: 'kurz', questions: ['Alte Standardfrage', 'Neue Frage'] });
  });

  it('bietet nach einer gescheiterten Markieren-Aktion die eigene Auswahl wieder zum Auswerten an', async () => {
    backend.config = { mode: 'none' };
    backend.features = { actions: true };
    backend.answer = `Fazit\n<suggestions>${JSON.stringify({ actions: [{ type: 'select_marks', worksheet: 'Gibt es nicht', field: 'Region', values: ['Nord'], label: 'Nord zeigen' }] })}</suggestions>`;
    await mount();
    await vi.waitFor(() => expect(calls.some((c) => c.url === '/api/features')).toBe(true));
    await ask('Was fällt auf?');
    const chip = () => root.all((el) => el.localName === 'button' && el.textContent.includes('Nord zeigen'))[0];
    await vi.waitFor(() => expect(chip()?.disabled).toBe(false));
    chip()!.fire('click');
    await vi.waitFor(() => expect(text()).toContain('Worksheet "Gibt es nicht" not found'));

    mock.state.emit('mark-selection-changed', 'Umsatz nach Region');
    await vi.waitFor(() => expect(button(t('app.selection.evaluate', undefined, { worksheet: 'Umsatz nach Region' }))).toBeDefined());
  });
});
