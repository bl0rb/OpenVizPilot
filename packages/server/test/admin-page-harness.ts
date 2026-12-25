/**
 * Führt das ausgelieferte Skript der Admin-Seite in Node aus — gegen ein kleines, handgeschriebenes
 * DOM und einen fetch-Mock. Deckt genau das ab, was admin-page.ts und die Enterprise-Skripte
 * benutzen (kein allgemeiner Browser-Ersatz: kein Layout, kein CSS, keine Formularvalidierung).
 */
import { mcpAdminScript, tableauAdminScript, watchAdminScript } from '@openvizpilot/ee/server';
import { adminPageHtml } from '../src/admin-page';

type Listener = (this: unknown, event: FakeEvent) => void;

export interface FakeEvent {
  type: string;
  target: FakeNode | null;
  key?: string;
  submitter?: FakeNode;
  returnValue?: unknown;
  defaultPrevented: boolean;
  preventDefault(): void;
  stopPropagation(): void;
}

class ListenerHost {
  private readonly listeners = new Map<string, Listener[]>();
  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  removeEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((entry) => entry !== listener));
  }
  run(event: FakeEvent): void {
    for (const listener of this.listeners.get(event.type) ?? []) listener.call(this, event);
  }
}

const VOID_TAGS = new Set(['META', 'LINK', 'INPUT', 'BR', 'IMG', 'HR']);
const kebab = (name: string) => name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
const decode = (text: string) =>
  text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');

interface Compound { tag: string; attributes: [string, string | null][]; checked: boolean; child: boolean }

/** Unterstützt Tag, #id, .klasse, [attribut(=wert)], :checked, Nachfahr und Kind — alles andere wirft. */
function parseSelector(selector: string): Compound[][] {
  return selector.split(',').map((part) => {
    let child = false;
    const compounds: Compound[] = [];
    for (const token of part.trim().match(/>|(?:\[[^\]]*\]|[^\s>[])+/g) ?? []) {
      if (token === '>') { child = true; continue; }
      const compound: Compound = { tag: '', attributes: [], checked: false, child };
      child = false;
      const rest = token.replace(/^[a-zA-Z][\w-]*|[#.][\w-]+|\[([\w-]+)(?:="?([^"\]]*)"?)?\]|:checked/g, (match, name?: string, value?: string) => {
        if (name) compound.attributes.push([name, value ?? null]);
        else if (match[0] === '#') compound.attributes.push(['id', match.slice(1)]);
        else if (match[0] === '.') compound.attributes.push(['.', match.slice(1)]);
        else if (match === ':checked') compound.checked = true;
        else compound.tag = match.toUpperCase();
        return '';
      });
      if (rest) throw new Error(`Selektor nicht unterstützt: ${selector}`);
      compounds.push(compound);
    }
    return compounds;
  });
}

function matchesCompounds(node: FakeNode | null, compounds: Compound[]): boolean {
  const last = compounds.at(-1);
  if (!last) return true;
  if (!node) return false;
  if (last.tag && node.tagName !== last.tag) return false;
  if (last.checked && !node.checked) return false;
  for (const [name, value] of last.attributes) {
    if (name === '.') { if (!node.classList.contains(value!)) return false; }
    else if (value === null ? !node.hasAttribute(name) : node.getAttribute(name) !== value) return false;
  }
  const rest = compounds.slice(0, -1);
  if (last.child) return matchesCompounds(node.parentElement, rest);
  if (!rest.length) return true;
  for (let parent = node.parentElement; parent; parent = parent.parentElement) if (matchesCompounds(parent, rest)) return true;
  return false;
}

export class FakeNode extends ListenerHost {
  readonly tagName: string;
  readonly style: Record<string, string> = {};
  parentElement: FakeNode | null = null;
  files: unknown[] = [];
  private childNodes: (FakeNode | string)[] = [];
  private readonly attributes = new Map<string, string>();
  private ownValue: string | undefined;
  private ownChecked: boolean | undefined;
  private selectedOption: FakeNode | null | undefined;

  constructor(tag: string, private readonly page: FakeDocument) {
    super();
    this.tagName = tag.toUpperCase();
  }

  // ---- Attribute und gespiegelte Eigenschaften ----
  hasAttribute(name: string): boolean { return this.attributes.has(name); }
  getAttribute(name: string): string | null { return this.attributes.get(name) ?? null; }
  setAttribute(name: string, value: unknown): void { this.attributes.set(name, String(value)); }
  removeAttribute(name: string): void { this.attributes.delete(name); }
  private flag(name: string, value: boolean): void { if (value) this.setAttribute(name, ''); else this.removeAttribute(name); }

  get id(): string { return this.getAttribute('id') ?? ''; }
  set id(value: string) { this.setAttribute('id', value); }
  get className(): string { return this.getAttribute('class') ?? ''; }
  set className(value: string) { this.setAttribute('class', value); }
  get type(): string { return this.getAttribute('type') ?? (this.tagName === 'BUTTON' ? 'submit' : ''); }
  set type(value: string) { this.setAttribute('type', value); }
  get href(): string { return this.getAttribute('href') ?? ''; }
  set href(value: string) { this.setAttribute('href', value); }
  get placeholder(): string { return this.getAttribute('placeholder') ?? ''; }
  set placeholder(value: string) { this.setAttribute('placeholder', value); }
  get hash(): string { return this.href.startsWith('#') ? this.href : ''; }
  get label(): string { return decode(this.getAttribute('label') ?? ''); }
  get hidden(): boolean { return this.hasAttribute('hidden'); }
  set hidden(value: boolean) { this.flag('hidden', value); }
  get disabled(): boolean { return this.hasAttribute('disabled'); }
  set disabled(value: boolean) { this.flag('disabled', value); }
  get open(): boolean { return this.hasAttribute('open'); }
  set open(value: boolean) { this.flag('open', value); }

  readonly classList = {
    contains: (name: string) => this.className.split(/\s+/).includes(name),
    add: (name: string) => { if (!this.classList.contains(name)) this.className = `${this.className} ${name}`.trim(); },
  };

  readonly dataset: Record<string, string | undefined> = new Proxy({}, {
    get: (_target, name) => this.attributes.get(`data-${kebab(String(name))}`),
    set: (_target, name, value) => { this.setAttribute(`data-${kebab(String(name))}`, value); return true; },
    deleteProperty: (_target, name) => { this.removeAttribute(`data-${kebab(String(name))}`); return true; },
  });

  // ---- Baum ----
  get children(): FakeNode[] { return this.childNodes.filter((node): node is FakeNode => typeof node !== 'string'); }
  get textContent(): string { return this.childNodes.map((node) => (typeof node === 'string' ? node : node.textContent)).join(''); }
  set textContent(value: string) { this.replaceChildren(); if (value !== '') this.childNodes = [String(value)]; }
  set innerHTML(html: string) { this.replaceChildren(); parseInto(this, html, this.page); }
  appendText(text: string): void { this.childNodes.push(text); }
  appendChild(node: FakeNode): FakeNode {
    node.remove();
    node.parentElement = this;
    this.childNodes.push(node);
    return node;
  }
  replaceChildren(): void {
    for (const child of this.children) child.parentElement = null;
    this.childNodes = [];
  }
  remove(): void {
    if (this.parentElement) this.parentElement.childNodes = this.parentElement.childNodes.filter((node) => node !== this);
    this.parentElement = null;
  }

  matches(selector: string): boolean { return parseSelector(selector).some((compounds) => matchesCompounds(this, compounds)); }
  closest(selector: string): FakeNode | null {
    if (this.matches(selector)) return this;
    return this.parentElement?.closest(selector) ?? null;
  }
  querySelectorAll(selector: string): FakeNode[] {
    const parsed = parseSelector(selector);
    const found: FakeNode[] = [];
    const visit = (node: FakeNode) => {
      for (const child of node.children) {
        if (parsed.some((compounds) => matchesCompounds(child, compounds))) found.push(child);
        visit(child);
      }
    };
    visit(this);
    return found;
  }
  querySelector(selector: string): FakeNode | null { return this.querySelectorAll(selector)[0] ?? null; }

  // ---- Formularwerte ----
  get options(): FakeNode[] { return this.querySelectorAll('option'); }
  get value(): string {
    if (this.tagName === 'SELECT') {
      const options = this.options;
      const selected = this.selectedOption === undefined || (this.selectedOption && !options.includes(this.selectedOption)) ? options[0] : this.selectedOption;
      return selected?.value ?? '';
    }
    if (this.tagName === 'OPTION') return this.getAttribute('value') ?? this.textContent;
    return this.ownValue ?? this.getAttribute('value') ?? (this.tagName === 'TEXTAREA' ? this.textContent : '');
  }
  set value(value: string) {
    if (this.tagName === 'SELECT') this.selectedOption = this.options.find((option) => option.value === String(value)) ?? null;
    else if (this.tagName === 'OPTION') this.setAttribute('value', value);
    else this.ownValue = String(value);
  }
  get checked(): boolean { return this.ownChecked ?? this.hasAttribute('checked'); }
  set checked(value: boolean) { this.ownChecked = value; }
  reset(): void {
    for (const field of this.querySelectorAll('input, textarea, select')) {
      field.ownValue = undefined;
      field.ownChecked = undefined;
      field.selectedOption = undefined;
    }
  }
  setCustomValidity(): void { /* keine native Validierung */ }
  select(): void { /* keine Textauswahl */ }

  // ---- Ereignisse ----
  dispatch(type: string, init: Partial<FakeEvent> = {}): FakeEvent {
    let stopped = false;
    const event: FakeEvent = {
      type,
      target: this,
      defaultPrevented: false,
      preventDefault() { event.defaultPrevented = true; },
      stopPropagation() { stopped = true; },
      ...init,
    };
    for (let node: FakeNode | null = this; node && !stopped; node = node.parentElement) node.run(event);
    if (!stopped) this.page.run(event);
    return event;
  }
  click(): void {
    if (this.disabled || (this.tagName === 'BUTTON' && this.closest('fieldset[disabled]'))) return;
    if (this.type === 'checkbox') this.checked = !this.checked;
    if (this.dispatch('click').defaultPrevented) return;
    if (this.type === 'checkbox') this.dispatch('change');
    if (this.tagName === 'A' && this.hash) this.page.location.hash = this.hash;
    if (this.tagName === 'BUTTON' && this.type === 'submit') this.closest('form')?.dispatch('submit', { submitter: this });
  }
  /** Tippen: Wert setzen und input melden. */
  enter(value: string): void { this.value = value; this.dispatch('input'); }
  focus(): void { this.page.activeElement = this; this.dispatch('focusin'); }
  blur(): void { this.page.activeElement = null; }
  showModal(): void { this.open = true; }
  /** Wie im Browser: das close-Ereignis folgt erst nach dem laufenden Task. */
  close(): void {
    if (!this.open) return;
    this.open = false;
    setTimeout(() => this.dispatch('close'), 0);
  }
  getBoundingClientRect() { return { top: 0, right: 0, bottom: 0, left: 0 }; }
}

class FakeDocument extends ListenerHost {
  readonly body = new FakeNode('body', this);
  readonly documentElement = { clientWidth: 1280 };
  activeElement: FakeNode | null = null;
  constructor(readonly location: { hash: string; origin: string }) { super(); }
  createElement(tag: string): FakeNode { return new FakeNode(tag, this); }
  querySelectorAll(selector: string): FakeNode[] { return this.body.querySelectorAll(selector); }
  querySelector(selector: string): FakeNode | null { return this.body.querySelector(selector); }
  getElementById(id: string): FakeNode | null { return this.body.querySelector(`#${id}`); }
}

function parseInto(root: FakeNode, html: string, page: FakeDocument): void {
  let current = root;
  for (const [token, closing, tag, attributes] of html.matchAll(/<!--[^]*?-->|<(\/?)([a-zA-Z][\w-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>|[^<]+/g)) {
    if (!tag) { if (!token.startsWith('<')) current.appendText(decode(token)); continue; }
    if (closing) {
      const opened = current.closest(tag);
      if (!opened?.parentElement && opened !== root) throw new Error(`Unerwartetes </${tag}>`);
      current = opened!.parentElement ?? root;
      continue;
    }
    const node = new FakeNode(tag, page);
    for (const [, name, quoted, single] of attributes!.matchAll(/([^\s=/]+)(?:="([^"]*)"|='([^']*)')?/g)) node.setAttribute(name!, decode(quoted ?? single ?? ''));
    current.appendChild(node);
    if (!VOID_TAGS.has(node.tagName) && !attributes!.endsWith('/')) current = node;
  }
}

// ---------- fetch-Mock ----------

export interface AdminCall { method: string; path: string; body: unknown }
/** Antwort: JSON (Status 200), fertige Response oder Funktion; eine geworfene Ausnahme ist ein Netzwerkfehler. */
type Reply = object | ((call: AdminCall) => unknown);

export const jsonReply = (status: number, body: unknown) => () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
export const htmlReply = (status: number) => () => new Response('<html>Bad Gateway</html>', { status, headers: { 'content-type': 'text/html' } });
export const networkError = () => { throw new TypeError('Failed to fetch'); };

export function authSettings(effective: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  return {
    effective: { mode: 'local', source: 'db', publicUrl: 'https://chat.example.com', license: { status: 'none' }, oidc: null, ...effective },
    stored: null,
    envDefaults: { mode: 'none', hasClientSecret: false, hasLicense: false, publicUrl: '' },
    featureLabels: {},
    storedUnreadable: false,
    secretKeyConfigured: true,
    telemetry: null,
    leaseAvailable: false,
    ...extra,
  };
}

/** Pfade relativ zu /api/admin; Abfrageparameter zählen nur, wenn sie im Schlüssel stehen. */
const defaultRoutes: Record<string, Reply> = {
  'GET /me': { role: 'initial', name: 'Admin' },
  'GET /system': { version: '1.0.0', edition: 'core', environment: 'test', database: 'sqlite' },
  'GET /stats': { rows: [], dashboards: [] },
  'POST /llm-endpoint/test': { ok: true, baseUrl: 'http://llm.example/v1', source: 'env', modelCount: 1, latencyMs: 1 },
  'GET /llm-endpoint': {
    effective: { baseUrl: 'http://llm.example/v1', source: 'env', apiKeyHint: 'abcd', blockedReason: null }, stored: null,
    env: { baseUrl: 'http://llm.example/v1', apiKeyHint: 'abcd' }, defaultModel: 'm', modelAllowlist: null, timeoutMs: 60000, maxRetries: 0, canOverride: true, secretKeyConfigured: true,
  },
  'GET /auth-settings': authSettings(),
  'GET /license/installations': { installations: [] },
  'GET /users': { users: [] },
  'GET /user-access': { users: [], storeAvailable: true },
  'GET /commands': { source: 'custom', commands: [{ name: 'vergleich', description: 'Vergleich', template: 'Vergleiche {{args}}' }] },
  'GET /playbooks': { playbooks: [], dashboards: [] },
  'GET /metrics': { source: 'custom', metrics: [{ id: 'umsatz', name: 'Umsatz', synonyms: [], definition: 'Netto' }] },
  'GET /models': { source: 'custom', models: [{ id: 'modell-a', label: 'Modell A' }] },
  'GET /mcp': { settings: { sites: [], servers: [] }, revision: 0, dashboards: [], users: [] },
  'GET /tableau-server': { config: null, revision: 0, licensed: true, oidcReady: true, eas: null, easKeyUnreadable: false, secretKeyConfigured: true },
  'GET /tableau-server/audit': { entries: [], count30d: 0, available: true },
  'GET /tableau-server/diagnostics': { events: [], lastOk: null, since: null },
  'GET /watch': { rules: 0, active: 0, disabled: 0, withErrors: 0, alerts7d: 0, failed7d: 0, smtpConfigured: false, licensed: true },
  'GET /watch/settings': { settings: { enabled: true, webhookHostAllowlist: [], emailEnabled: false, maxRulesPerUser: 20, minIntervalMinutes: 15 }, smtpConfigured: false },
  'GET /watch/rules': { rules: [] },
  'GET /api/admin/auth-status': { mode: 'login' },
  'GET /api/auth/config': { mode: 'none' },
  'HEAD /': {},
};

export interface AdminPage {
  el(id: string): FakeNode;
  all(selector: string): FakeNode[];
  calls: AdminCall[];
  /** Bodies der bisherigen Aufrufe dieser Methode und dieses Pfads. */
  sent(method: string, path: string): unknown[];
  /** Antworten ab jetzt austauschen. */
  reply(routes: Record<string, Reply>): void;
  settle(): Promise<void>;
  click(id: string): Promise<void>;
  open(view: string): Promise<void>;
  /** Text und Klasse eines Banners, z. B. „error: Speichern fehlgeschlagen.“ */
  banner(id: string): string;
  /** true, wenn der Browser beim Schließen des Tabs warnen würde. */
  warnsOnClose(): boolean;
  confirms: string[];
  confirmAnswer: boolean;
  /** So oft hat das Skript die Seite neu geladen (hier nur gezählt, das DOM bleibt stehen). */
  reloads: number;
}

/**
 * Seite angemeldet öffnen. `enterprise: false` führt das Skript ohne die Enterprise-Skripte aus —
 * dieselbe Lage wie im Core-Build, dessen ee-Paket dafür leere Strings liefert.
 */
export async function openAdminPage(options: { enterprise?: boolean; routes?: Record<string, Reply>; hash?: string; signedIn?: boolean } = {}): Promise<AdminPage> {
  let script = adminPageHtml.match(/<script>([^]*)<\/script>/)![1]!;
  if (options.enterprise === false) {
    for (const part of [mcpAdminScript, tableauAdminScript, watchAdminScript]) script = script.replace(part, () => '');
    if (/function load(Mcp|TableauServer|Watch)\b/.test(script)) throw new Error('Enterprise-Skripte nicht vollständig entfernt');
  }

  const windowEvents = new ListenerHost();
  let hash = options.hash ?? '';
  const location = {
    origin: 'http://localhost:18080',
    reload() { page.reloads += 1; },
    get hash() { return hash; },
    set hash(value: string) {
      const next = value.startsWith('#') ? value : `#${value}`;
      if (next === hash) return;
      hash = next;
      setTimeout(() => windowEvents.run(fakeEvent('hashchange')), 0);
    },
  };
  const document = new FakeDocument(location);
  parseInto(document.body, adminPageHtml.match(/<body>([^]*)<script>/)![1]!, document);

  const routes: Record<string, Reply> = { ...defaultRoutes, ...options.routes };
  const calls: AdminCall[] = [];
  const fetchMock = async (url: string, init: { method?: string; body?: string } = {}): Promise<Response> => {
    const path = url.startsWith('/api/admin/') && url !== '/api/admin/auth-status' ? url.slice('/api/admin'.length) : url;
    const call: AdminCall = { method: init.method ?? 'GET', path, body: init.body === undefined ? undefined : JSON.parse(init.body) };
    calls.push(call);
    const route = routes[`${call.method} ${path}`] ?? routes[`${call.method} ${path.split('?')[0]}`];
    if (!route) return jsonReply(404, { error: `Keine Mock-Antwort für ${call.method} ${path}` })();
    const answer = typeof route === 'function' ? await route(call) : route;
    return answer instanceof Response ? answer : jsonReply(200, answer)();
  };

  const page: AdminPage = {
    el(id) {
      const node = document.getElementById(id);
      if (!node) throw new Error(`#${id} fehlt`);
      return node;
    },
    all: (selector) => document.querySelectorAll(selector),
    calls,
    sent: (method, path) => calls.filter((call) => call.method === method && call.path === path).map((call) => call.body),
    reply(next) { Object.assign(routes, next); },
    async settle() { for (let round = 0; round < 12; round += 1) await new Promise((resolve) => setTimeout(resolve, 0)); },
    async click(id) { page.el(id).click(); await page.settle(); },
    async open(view) { location.hash = view; await page.settle(); },
    banner(id) {
      const node = page.el(id);
      return node.textContent ? `${node.className.replace(/^banner ?/, '')}: ${node.textContent}` : '';
    },
    warnsOnClose() {
      const event = fakeEvent('beforeunload');
      windowEvents.run(event);
      return event.defaultPrevented;
    },
    confirms: [],
    confirmAnswer: true,
    reloads: 0,
  };
  const confirm = (message: string) => { page.confirms.push(message); return page.confirmAnswer; };
  const storage = new Map(options.signedIn === false ? [] : [['openvizpilotAdminToken', 'test-token'] as const]) as Map<string, string>;
  const window = {
    location,
    confirm,
    addEventListener: (type: string, listener: Listener) => windowEvents.addEventListener(type, listener),
    removeEventListener: (type: string, listener: Listener) => windowEvents.removeEventListener(type, listener),
    scrollTo() { /* kein Layout */ },
    open: () => null,
  };

  new Function('document', 'window', 'location', 'sessionStorage', 'fetch', 'confirm', 'navigator', 'getComputedStyle', script)(
    document, window, location,
    { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) },
    fetchMock, confirm, {}, () => ({ display: 'none' }),
  );
  await page.settle();
  return page;
}

function fakeEvent(type: string): FakeEvent {
  const event: FakeEvent = { type, target: null, defaultPrevented: false, preventDefault() { event.defaultPrevented = true; }, stopPropagation() { /* endet am Fenster */ } };
  return event;
}
