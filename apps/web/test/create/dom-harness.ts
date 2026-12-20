/**
 * Lightweight deterministic DOM harness for Node-environment Vitest tests of `apps/web/src/create/**`.
 */
export interface MockEvent {
  readonly type: string;
  defaultPrevented: boolean;
  preventDefault(): void;
  readonly key?: string;
  readonly shiftKey?: boolean;
  readonly isComposing?: boolean;
  readonly keyCode?: number;
}

type Listener = (event: MockEvent) => void;

export class MockElement {
  readonly tagName: string;
  readonly ownerDocument: MockDocument;
  readonly childNodes: MockElement[] = [];
  readonly style: Record<string, string> = {};
  parentNode: MockElement | null = null;
  value = "";
  disabled = false;
  private attrs = new Map<string, string>();
  private listeners = new Map<string, Set<Listener>>();
  private rawText = "";

  constructor(tagName: string, ownerDocument: MockDocument) {
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = ownerDocument;
  }

  get firstChild(): MockElement | null {
    return this.childNodes[0] ?? null;
  }

  get textContent(): string {
    if (this.childNodes.length === 0) return this.rawText;
    return this.childNodes.map((child) => child.textContent).join("");
  }

  set textContent(next: string) {
    this.childNodes.length = 0;
    this.rawText = String(next ?? "");
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name.toLowerCase(), String(value));
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name.toLowerCase()) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name.toLowerCase());
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name.toLowerCase());
  }

  appendChild(child: MockElement): MockElement {
    if (child.parentNode) {
      child.parentNode.removeChild(child);
    }
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  removeChild(child: MockElement): MockElement {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  addEventListener(type: string, listener: Listener): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: Listener): void {
    this.listeners.get(type)?.delete(listener);
  }

  dispatchEvent(type: string, init: Partial<MockEvent> = {}): MockEvent {
    const event: MockEvent = {
      type,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      ...init,
    };
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      listener(event);
    }
    return event;
  }

  click(): void {
    if (this.disabled) return;
    this.dispatchEvent("click");
  }

  private matchesSelector(selector: string): boolean {
    const attrMatch = /^([a-z0-9_-]*)\[([a-z0-9_-]+)=["']([^"']+)["']\]$/i.exec(selector.trim());
    if (attrMatch) {
      const [, tag, attr, val] = attrMatch;
      if (tag && this.tagName !== tag.toUpperCase()) return false;
      return this.getAttribute(attr!) === val;
    }
    if (selector.startsWith(".")) {
      const cls = this.getAttribute("class") ?? "";
      return cls.split(/\s+/).includes(selector.slice(1));
    }
    return this.tagName === selector.trim().toUpperCase();
  }

  querySelector(selector: string): MockElement | null {
    for (const child of this.childNodes) {
      if (child.matchesSelector(selector)) return child;
      const nested = child.querySelector(selector);
      if (nested) return nested;
    }
    return null;
  }

  querySelectorAll(selector: string): MockElement[] {
    const matches: MockElement[] = [];
    for (const child of this.childNodes) {
      if (child.matchesSelector(selector)) matches.push(child);
      matches.push(...child.querySelectorAll(selector));
    }
    return matches;
  }
}

export class MockDocument {
  readonly head: MockElement;
  readonly body: MockElement;
  readonly documentElement: { lang: string } = { lang: "en-US" };
  hidden = false;
  private listeners = new Map<string, Set<Listener>>();

  constructor() {
    this.head = new MockElement("head", this);
    this.body = new MockElement("body", this);
  }

  createElement(tagName: string): MockElement {
    return new MockElement(tagName, this);
  }

  addEventListener(type: string, listener: Listener): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: Listener): void {
    this.listeners.get(type)?.delete(listener);
  }

  dispatchEvent(type: string): void {
    const event: MockEvent = {
      type,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
    };
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      listener(event);
    }
  }
}

export function createMockDomEnvironment(): {
  doc: MockDocument;
  root: MockElement;
  asDocument: Document;
  asRoot: HTMLElement;
} {
  const doc = new MockDocument();
  const root = doc.createElement("main");
  doc.body.appendChild(root);
  return {
    doc,
    root,
    asDocument: doc as unknown as Document,
    asRoot: root as unknown as HTMLElement,
  };
}
