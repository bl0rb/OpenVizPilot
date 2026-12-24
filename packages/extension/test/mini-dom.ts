/**
 * Kleinstes DOM, mit dem Preact in Node rendert — nur so viel, dass die
 * Verdrahtung von App.tsx (Sitzung, Abbruch, Verlauf) ohne Browser und ohne
 * zusätzliche Abhängigkeit prüfbar ist. Kein Layout, kein HTML-Parser.
 */
type Listener = (event: unknown) => void;

export class MiniNode {
  parentNode: MiniElement | null = null;
  ownerDocument: unknown = null;
  constructor(readonly nodeType: number, public data = '') {}
  get nextSibling(): MiniNode | null {
    const siblings = this.parentNode?.childNodes ?? [];
    return siblings[siblings.indexOf(this) + 1] ?? null;
  }
  get textContent(): string {
    return this.data;
  }
  remove(): void {
    const siblings = this.parentNode?.childNodes;
    if (siblings) siblings.splice(siblings.indexOf(this), 1);
    this.parentNode = null;
  }
}

export class MiniElement extends MiniNode {
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  childNodes: MiniNode[] = [];
  attributes: Record<string, string> = {};
  style: Record<string, string> = {};
  innerHTML = '';
  value = '';
  disabled = false;
  open = false;
  // Preact setzt Ereignisse nur dann klein geschrieben, wenn die Eigenschaft existiert.
  onclick = null;
  oninput = null;
  onsubmit = null;
  private listeners = new Map<string, Listener>();

  constructor(readonly localName: string) {
    super(1);
  }
  get firstChild(): MiniNode | null {
    return this.childNodes[0] ?? null;
  }
  override get textContent(): string {
    return this.innerHTML + this.childNodes.map((child) => child.textContent).join('');
  }
  insertBefore(node: MiniNode, before: MiniNode | null): MiniNode {
    node.remove();
    const index = before ? this.childNodes.indexOf(before) : this.childNodes.length;
    this.childNodes.splice(index, 0, node);
    node.parentNode = this;
    return node;
  }
  appendChild(node: MiniNode): MiniNode {
    return this.insertBefore(node, null);
  }
  setAttribute(name: string, value: unknown): void {
    this.attributes[name] = String(value);
  }
  removeAttribute(name: string): void {
    delete this.attributes[name];
  }
  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, listener);
  }
  removeEventListener(type: string): void {
    this.listeners.delete(type);
  }
  fire(type: string, extra: Record<string, unknown> = {}): void {
    this.listeners.get(type)?.call(this, { type, target: this, preventDefault: () => undefined, ...extra });
  }
  focus(): void {}
  showModal(): void {
    this.open = true;
  }
  close(): void {
    this.open = false;
  }
  all(match: (element: MiniElement) => boolean): MiniElement[] {
    return this.childNodes.flatMap((child) => (child instanceof MiniElement ? [...(match(child) ? [child] : []), ...child.all(match)] : []));
  }
}

export function miniStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear: () => store.clear(),
    getItem: (key) => store.get(key) ?? null,
    key: (index) => [...store.keys()][index] ?? null,
    removeItem: (key) => void store.delete(key),
    setItem: (key, value) => void store.set(key, value),
  };
}

export function miniDocument() {
  return {
    createElementNS: (namespace: string, name: string) => Object.assign(new MiniElement(name), { namespaceURI: namespace }),
    createTextNode: (text: string) => new MiniNode(3, text),
    getElementById: () => null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    documentElement: new MiniElement('html'),
    visibilityState: 'visible',
  };
}
