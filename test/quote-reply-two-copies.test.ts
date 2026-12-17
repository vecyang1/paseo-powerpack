import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

const PLUGIN_ROOT = path.resolve(import.meta.dirname, "..");
const CURRENT_MODULE_PATH = path.join(PLUGIN_ROOT, "client", "quote-reply-web.ts");
const SESSION_A_PATH = "/h/srv_demo/ag/11111111-2222-3333-4444-555555555555";
const SESSION_A_KEY = "ag:11111111-2222-3333-4444-555555555555";
const SESSION_B_PATH = "/h/srv_demo/ag/99999999-8888-7777-6666-555555555555";
const IN_FLIGHT_KEY = "paseo:finder-plugin:quote-reply-in-flight";

function resolveLegacy900Dir(): string | null {
  const candidates = [
    process.env.PASEO_LEGACY_900C50C_DIR,
    path.resolve(PLUGIN_ROOT, "..", "legacy-900c50c"),
  ].filter((p): p is string => Boolean(p));
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "client", "quote-reply-web.ts"))) {
      return dir;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Minimal zero-dependency simulated DOM + Storage + capture/bubble Event bus
// ---------------------------------------------------------------------------

class SimEvent {
  readonly type: string;
  readonly bubbles: boolean;
  readonly cancelable: boolean;
  readonly key: string;
  readonly keyCode: number;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly isComposing: boolean;
  target: SimNode | null = null;
  currentTarget: unknown = null;
  defaultPrevented = false;
  propagationStopped = false;
  immediatePropagationStopped = false;

  constructor(
    type: string,
    init: {
      bubbles?: boolean;
      cancelable?: boolean;
      key?: string;
      keyCode?: number;
      metaKey?: boolean;
      ctrlKey?: boolean;
      shiftKey?: boolean;
      altKey?: boolean;
      isComposing?: boolean;
    } = {},
  ) {
    this.type = type;
    this.bubbles = init.bubbles ?? true;
    this.cancelable = init.cancelable ?? true;
    this.key = init.key ?? "";
    this.keyCode = init.keyCode ?? 0;
    this.metaKey = Boolean(init.metaKey);
    this.ctrlKey = Boolean(init.ctrlKey);
    this.shiftKey = Boolean(init.shiftKey);
    this.altKey = Boolean(init.altKey);
    this.isComposing = Boolean(init.isComposing);
  }

  preventDefault(): void {
    this.defaultPrevented = true;
  }
  stopPropagation(): void {
    this.propagationStopped = true;
  }
  stopImmediatePropagation(): void {
    this.propagationStopped = true;
    this.immediatePropagationStopped = true;
  }
}

class SimCustomEvent extends SimEvent {
  readonly detail: unknown;
  constructor(type: string, init?: { detail?: unknown; bubbles?: boolean }) {
    super(type, { bubbles: init?.bubbles ?? false });
    this.detail = init?.detail;
  }
}

interface ListenerRec {
  fn: (ev: SimEvent) => void;
  capture: boolean;
}

class SimNode {
  nodeType = 1;
  parentElement: SimElement | null = null;
  nodeValue: string | null = null;
  get parentNode(): SimElement | null {
    return this.parentElement;
  }
  get isConnected(): boolean {
    let cur: SimNode | null = this;
    while (cur) {
      if (cur instanceof SimElement && cur.tagName === "HTML") return true;
      cur = cur.parentElement;
    }
    return false;
  }
}

class SimElement extends SimNode {
  readonly tagName: string;
  readonly ownerDocument: SimDocument;
  readonly children: SimElement[] = [];
  readonly childNodes: SimNode[] = [];
  readonly attrs = new Map<string, string>();
  readonly listeners = new Map<string, ListenerRec[]>();
  readonly style: Record<string, string> = {};
  visible = true;
  type = "";
  disabled = false;
  readOnly = false;
  title = "";
  placeholder = "";
  private _textContent = "";
  private _innerHTML = "";
  private _value = "";
  selectionStart: number | null = 0;
  selectionEnd: number | null = 0;

  constructor(tagName: string, doc: SimDocument) {
    super();
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = doc;
  }

  get id(): string {
    return this.attrs.get("id") ?? "";
  }
  set id(v: string) {
    this.setAttribute("id", v);
  }
  get className(): string {
    return this.attrs.get("class") ?? "";
  }
  set className(v: string) {
    this.setAttribute("class", v);
  }
  get classList() {
    const el = this;
    return {
      contains(c: string) {
        return (el.attrs.get("class") ?? "").split(/\s+/).filter(Boolean).includes(c);
      },
      add(c: string) {
        const set = new Set((el.attrs.get("class") ?? "").split(/\s+/).filter(Boolean));
        set.add(c);
        el.setAttribute("class", Array.from(set).join(" "));
      },
      remove(c: string) {
        const next = (el.attrs.get("class") ?? "").split(/\s+/).filter((x) => x && x !== c);
        el.setAttribute("class", next.join(" "));
      },
    };
  }
  get firstChild(): SimNode | null {
    return this.childNodes[0] ?? null;
  }
  get value(): string {
    return this._value;
  }
  set value(v: string) {
    this._value = String(v ?? "");
  }
  get textContent(): string {
    if (this.children.length === 0) return this._textContent;
    return this._textContent + this.children.map((c) => c.textContent).join("");
  }
  set textContent(v: string) {
    this._textContent = String(v ?? "");
    this.children.length = 0;
    this.childNodes.length = 0;
  }
  get innerHTML(): string {
    return this._innerHTML;
  }
  set innerHTML(html: string) {
    this._innerHTML = html;
    this._textContent = "";
    this.children.length = 0;
    this.childNodes.length = 0;
    if (!html) return;
    const tagRe = /<(span|button|div|svg)\b([^>]*)>([\s\S]*?)<\/\1>/gi;
    let m: RegExpExecArray | null;
    while ((m = tagRe.exec(html)) !== null) {
      const child = this.ownerDocument.createElement(m[1]!);
      const attrSrc = m[2] ?? "";
      const attrRe = /([a-zA-Z0-9_-]+)="([^"]*)"/g;
      let am: RegExpExecArray | null;
      while ((am = attrRe.exec(attrSrc)) !== null) {
        child.setAttribute(am[1]!, am[2]!);
      }
      child._textContent = (m[3] ?? "").replace(/<[^>]+>/g, "");
      this.appendChild(child);
    }
  }

  get offsetWidth(): number {
    return this.visible ? 120 : 0;
  }
  get offsetHeight(): number {
    return this.visible ? 32 : 0;
  }
  getBoundingClientRect() {
    return this.visible
      ? { top: 20, left: 20, right: 320, bottom: 80, width: 300, height: 60 }
      : { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 };
  }

  setSelectionRange(start: number, end: number): void {
    this.selectionStart = start;
    this.selectionEnd = end;
  }

  focus(): void {
    this.ownerDocument.activeElement = this;
  }

  click(): void {
    const ev = new SimEvent("click", { bubbles: true, cancelable: true });
    this.dispatchEvent(ev);
  }

  setAttribute(name: string, val: string): void {
    this.attrs.set(name, String(val));
  }
  getAttribute(name: string): string | null {
    return this.attrs.has(name) ? this.attrs.get(name)! : null;
  }
  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }
  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }
  toggleAttribute(name: string, force?: boolean): boolean {
    const want = force === undefined ? !this.attrs.has(name) : Boolean(force);
    if (want) this.attrs.set(name, "");
    else this.attrs.delete(name);
    return want;
  }

  appendChild<T extends SimNode>(child: T): T {
    if (child.parentElement) child.parentElement.removeChild(child);
    child.parentElement = this;
    this.childNodes.push(child);
    if (child instanceof SimElement) this.children.push(child);
    return child;
  }

  append(...nodes: SimNode[]): void {
    for (const n of nodes) this.appendChild(n);
  }

  insertBefore<T extends SimNode>(child: T, ref: SimNode | null): T {
    if (!ref) return this.appendChild(child);
    if (child.parentElement) child.parentElement.removeChild(child);
    child.parentElement = this;
    const idx = this.childNodes.indexOf(ref);
    if (idx < 0) {
      this.childNodes.push(child);
      if (child instanceof SimElement) this.children.push(child);
      return child;
    }
    this.childNodes.splice(idx, 0, child);
    if (child instanceof SimElement) {
      const elIdx = this.children.indexOf(ref as SimElement);
      if (elIdx < 0) this.children.unshift(child);
      else this.children.splice(elIdx, 0, child);
    }
    return child;
  }

  removeChild<T extends SimNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) this.childNodes.splice(idx, 1);
    if (child instanceof SimElement) {
      const elIdx = this.children.indexOf(child);
      if (elIdx >= 0) this.children.splice(elIdx, 1);
    }
    child.parentElement = null;
    return child;
  }

  remove(): void {
    this.parentElement?.removeChild(this);
  }

  contains(other: SimNode | null): boolean {
    let cur: SimNode | null = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  matches(selector: string): boolean {
    return selector
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .some((part) => this._matchesCompound(part));
  }

  private _matchesCompound(sel: string): boolean {
    const rest = sel.trim();
    if (!rest) return false;
    if (/\s+/.test(rest)) {
      const tokens = rest.split(/\s+/);
      const last = tokens[tokens.length - 1]!;
      if (!this._matchesSimple(last)) return false;
      let cur = this.parentElement;
      for (let i = tokens.length - 2; i >= 0; i -= 1) {
        let matched = false;
        while (cur) {
          if (cur._matchesSimple(tokens[i]!)) {
            matched = true;
            cur = cur.parentElement;
            break;
          }
          cur = cur.parentElement;
        }
        if (!matched) return false;
      }
      return true;
    }
    return this._matchesSimple(rest);
  }

  private _matchesSimple(sel: string): boolean {
    let rest = sel.trim();
    const tagMatch = /^([a-zA-Z][a-zA-Z0-9-]*)/.exec(rest);
    if (tagMatch) {
      if (this.tagName !== tagMatch[1]!.toUpperCase()) return false;
      rest = rest.slice(tagMatch[0].length);
    }
    while (rest.length > 0) {
      if (rest.startsWith("#")) {
        const m = /^#([a-zA-Z0-9_-]+)/.exec(rest);
        if (!m || this.id !== m[1]) return false;
        rest = rest.slice(m[0].length);
      } else if (rest.startsWith(".")) {
        const m = /^\.([a-zA-Z0-9_-]+)/.exec(rest);
        if (!m || !this.classList.contains(m[1]!)) return false;
        rest = rest.slice(m[0].length);
      } else if (rest.startsWith("[")) {
        const m = /^\[([^\]]+)\]/.exec(rest);
        if (!m) return false;
        const inner = m[1]!;
        const eq = /^([^=^$*]+)=(['"])(.*)\2$/.exec(inner);
        const starts = /^([^=^$*]+)\^=(['"])(.*)\2$/.exec(inner);
        if (eq) {
          if (this.getAttribute(eq[1]!) !== eq[3]!) return false;
        } else if (starts) {
          if (!(this.getAttribute(starts[1]!) ?? "").startsWith(starts[3]!)) return false;
        } else {
          if (!this.hasAttribute(inner)) return false;
        }
        rest = rest.slice(m[0].length);
      } else {
        return false;
      }
    }
    return true;
  }

  closest(selector: string): SimElement | null {
    let cur: SimElement | null = this;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  querySelectorAll(selector: string): SimElement[] {
    const out: SimElement[] = [];
    const walk = (el: SimElement) => {
      for (const child of el.children) {
        if (child.matches(selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }

  querySelector(selector: string): SimElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  addEventListener(type: string, fn: (ev: SimEvent) => void, options?: boolean | { capture?: boolean }): void {
    const capture = typeof options === "boolean" ? options : Boolean(options?.capture);
    const list = this.listeners.get(type) ?? [];
    if (!list.some((r) => r.fn === fn && r.capture === capture)) {
      list.push({ fn, capture });
      this.listeners.set(type, list);
    }
  }

  removeEventListener(type: string, fn: (ev: SimEvent) => void, options?: boolean | { capture?: boolean }): void {
    const capture = typeof options === "boolean" ? options : Boolean(options?.capture);
    const list = this.listeners.get(type);
    if (!list) return;
    this.listeners.set(
      type,
      list.filter((r) => !(r.fn === fn && r.capture === capture)),
    );
  }

  dispatchEvent(ev: SimEvent): boolean {
    ev.target = this;
    const pathNodes: Array<SimWindow | SimDocument | SimElement> = [];
    let cur: SimElement | null = this;
    while (cur) {
      pathNodes.unshift(cur);
      cur = cur.parentElement;
    }
    if (this.isConnected) {
      pathNodes.unshift(this.ownerDocument);
      pathNodes.unshift(this.ownerDocument.defaultView);
    }
    for (let i = 0; i < pathNodes.length - 1; i += 1) {
      if (ev.propagationStopped) break;
      invokeListeners(pathNodes[i]!, ev, true);
    }
    if (!ev.propagationStopped) {
      invokeListeners(this, ev, true);
      if (!ev.immediatePropagationStopped) invokeListeners(this, ev, false);
    }
    if (ev.bubbles && !ev.propagationStopped) {
      for (let i = pathNodes.length - 2; i >= 0; i -= 1) {
        if (ev.propagationStopped) break;
        invokeListeners(pathNodes[i]!, ev, false);
      }
    }
    return !ev.defaultPrevented;
  }
}

class SimTextAreaElement extends SimElement {
  constructor(doc: SimDocument) {
    super("textarea", doc);
  }
}

function invokeListeners(
  target: SimWindow | SimDocument | SimElement,
  ev: SimEvent,
  capture: boolean,
): void {
  const list = [...(target.listeners.get(ev.type) ?? [])];
  for (const rec of list) {
    if (rec.capture !== capture) continue;
    ev.currentTarget = target;
    rec.fn(ev);
    if (ev.immediatePropagationStopped) return;
  }
}

class SimStorage {
  private map = new Map<string, string>();
  failSetItem: ((key: string, value: string) => boolean) | null = null;
  constructor(initial?: Record<string, string>) {
    if (initial) {
      for (const [k, v] of Object.entries(initial)) this.map.set(k, v);
    }
  }
  snapshot(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of this.map.entries()) out[k] = v;
    return out;
  }
  getItem(key: string): string | null {
    return this.map.has(key) ? this.map.get(key)! : null;
  }
  setItem(key: string, value: string): void {
    const str = String(value);
    if (this.failSetItem?.(key, str)) {
      throw new Error(`QuotaExceededError: simulated storage failure for ${key}`);
    }
    this.map.set(key, str);
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  clear(): void {
    this.map.clear();
  }
  key(index: number): string | null {
    return Array.from(this.map.keys())[index] ?? null;
  }
  get length(): number {
    return this.map.size;
  }
}

class SimDocument {
  readonly defaultView: SimWindow;
  readonly documentElement: SimElement;
  readonly head: SimElement;
  readonly body: SimElement;
  readonly listeners = new Map<string, ListenerRec[]>();
  activeElement: SimElement | null = null;
  visibilityState = "visible";

  constructor(win: SimWindow) {
    this.defaultView = win;
    this.documentElement = new SimElement("html", this);
    this.head = new SimElement("head", this);
    this.body = new SimElement("body", this);
    this.documentElement.append(this.head, this.body);
  }

  createElement(tag: string): SimElement {
    if (tag.toLowerCase() === "textarea") return new SimTextAreaElement(this);
    return new SimElement(tag, this);
  }
  getElementById(id: string): SimElement | null {
    return this.documentElement.querySelector(`#${id}`);
  }
  querySelector(sel: string): SimElement | null {
    return this.documentElement.querySelector(sel);
  }
  querySelectorAll(sel: string): SimElement[] {
    return this.documentElement.querySelectorAll(sel);
  }
  addEventListener(type: string, fn: (ev: SimEvent) => void, options?: boolean | { capture?: boolean }): void {
    const capture = typeof options === "boolean" ? options : Boolean(options?.capture);
    const list = this.listeners.get(type) ?? [];
    if (!list.some((r) => r.fn === fn && r.capture === capture)) {
      list.push({ fn, capture });
      this.listeners.set(type, list);
    }
  }
  removeEventListener(type: string, fn: (ev: SimEvent) => void, options?: boolean | { capture?: boolean }): void {
    const capture = typeof options === "boolean" ? options : Boolean(options?.capture);
    const list = this.listeners.get(type);
    if (!list) return;
    this.listeners.set(
      type,
      list.filter((r) => !(r.fn === fn && r.capture === capture)),
    );
  }
  dispatchEvent(ev: SimEvent): boolean {
    invokeListeners(this, ev, true);
    if (!ev.immediatePropagationStopped) invokeListeners(this, ev, false);
    return !ev.defaultPrevented;
  }
}

class SimWindow {
  readonly document: SimDocument;
  readonly localStorage: SimStorage;
  readonly location: { pathname: string };
  readonly navigator = { platform: "MacIntel" };
  readonly listeners = new Map<string, ListenerRec[]>();
  innerWidth = 1280;
  innerHeight = 800;
  private rafSeq = 1;
  private rafQueue = new Map<number, (ts: number) => void>();

  constructor(pathname = SESSION_A_PATH, storage?: SimStorage) {
    this.localStorage = storage ?? new SimStorage();
    this.location = { pathname };
    this.document = new SimDocument(this);
  }

  getSelection() {
    return null;
  }
  requestAnimationFrame(cb: (ts: number) => void): number {
    const id = this.rafSeq++;
    this.rafQueue.set(id, cb);
    return id;
  }
  cancelAnimationFrame(id: number): void {
    this.rafQueue.delete(id);
  }
  flushRaf(): void {
    const entries = Array.from(this.rafQueue.entries());
    this.rafQueue.clear();
    for (const [, cb] of entries) cb(Date.now());
  }
  addEventListener(type: string, fn: (ev: SimEvent) => void, options?: boolean | { capture?: boolean }): void {
    const capture = typeof options === "boolean" ? options : Boolean(options?.capture);
    const list = this.listeners.get(type) ?? [];
    if (!list.some((r) => r.fn === fn && r.capture === capture)) {
      list.push({ fn, capture });
      this.listeners.set(type, list);
    }
  }
  removeEventListener(type: string, fn: (ev: SimEvent) => void, options?: boolean | { capture?: boolean }): void {
    const capture = typeof options === "boolean" ? options : Boolean(options?.capture);
    const list = this.listeners.get(type);
    if (!list) return;
    this.listeners.set(
      type,
      list.filter((r) => !(r.fn === fn && r.capture === capture)),
    );
  }
  dispatchEvent(ev: SimEvent): boolean {
    invokeListeners(this, ev, true);
    if (!ev.immediatePropagationStopped) invokeListeners(this, ev, false);
    return !ev.defaultPrevented;
  }
}

class SimMutationObserver {
  observe(): void {}
  disconnect(): void {}
  takeRecords(): unknown[] {
    return [];
  }
}

(globalThis as unknown as Record<string, unknown>).HTMLTextAreaElement = SimTextAreaElement;
(globalThis as unknown as Record<string, unknown>).Event = SimEvent;
(globalThis as unknown as Record<string, unknown>).CustomEvent = SimCustomEvent;
(globalThis as unknown as Record<string, unknown>).MutationObserver = SimMutationObserver;

interface QuoteModule {
  installQuoteReply: (opts?: {
    getLocale?: () => string | null | undefined;
    doc?: Document;
    notify?: (message: string) => void;
  }) => () => void;
  readQuoteTray: (sessionKey: string) => Array<{
    id: string;
    text: string;
    comment: string;
    source: { kind: string; label?: string };
    createdAt: string;
  }>;
  writeQuoteTray: (
    sessionKey: string,
    quotes: Array<{
      id: string;
      text: string;
      comment: string;
      source: { kind: string; label?: string };
      createdAt: string;
    }>,
  ) => unknown;
  readQuoteReplyReceipts: () => Array<{
    at: string;
    trigger: string;
    sessionKey: string;
    quoteCount: number;
    chars: number;
    ok: boolean;
    outcome: string;
  }>;
  composerAlreadyHasQuotePrefix?: (
    composerValue: string,
    quotes: ReadonlyArray<{ text: string; comment: string; source: { kind: string; label?: string } }>,
  ) => boolean;
}

let moduleSeq = 0;
async function loadCurrentCopy(): Promise<QuoteModule> {
  moduleSeq += 1;
  return (await import(`${pathToFileURL(CURRENT_MODULE_PATH).href}?copy=${moduleSeq}`)) as QuoteModule;
}

async function loadLegacyCopy(): Promise<QuoteModule | null> {
  const dir = resolveLegacy900Dir();
  if (!dir) return null;
  moduleSeq += 1;
  const legacyPath = path.join(dir, "client", "quote-reply-web.ts");
  return (await import(`${pathToFileURL(legacyPath).href}?legacy=${moduleSeq}`)) as QuoteModule;
}

interface HarnessOptions {
  pathname?: string;
  submitOnEnter?: boolean;
  submitOnModEnter?: boolean;
  submitOnSendButton?: boolean;
  echoBubble?: boolean;
  dropQuotesToText?: string | null;
  lockComposerOnSend?: boolean;
  sharedStorage?: SimStorage;
  initialStorage?: Record<string, string>;
}

function createPaseoPage(opts: HarnessOptions = {}) {
  const storage = opts.sharedStorage ?? new SimStorage(opts.initialStorage);
  const win = new SimWindow(opts.pathname ?? SESSION_A_PATH, storage);
  const doc = win.document;
  (globalThis as unknown as Record<string, unknown>).window = win;
  (globalThis as unknown as Record<string, unknown>).document = doc;
  (globalThis as unknown as Record<string, unknown>).localStorage = win.localStorage;

  const screen = doc.createElement("div");
  screen.setAttribute("data-testid", "chat-screen");

  const chatScroll = doc.createElement("div");
  chatScroll.setAttribute("data-testid", "agent-chat-scroll");

  const inputRoot = doc.createElement("div");
  inputRoot.setAttribute("data-testid", "message-input-root");

  const card = doc.createElement("div");
  card.setAttribute("data-testid", "composer-card");

  const composer = doc.createElement("textarea") as SimTextAreaElement;
  composer.setAttribute("data-composer-input", "");

  const attachBtn = doc.createElement("button");
  attachBtn.setAttribute("data-testid", "message-input-attach-button");

  const sendBtn = doc.createElement("button");
  sendBtn.setAttribute("aria-label", "Send message");

  card.append(composer, attachBtn, sendBtn);
  inputRoot.append(card);
  screen.append(chatScroll, inputRoot);
  doc.body.append(screen);

  const sentMessages: string[] = [];
  const config = {
    submitOnEnter: opts.submitOnEnter ?? true,
    submitOnModEnter: opts.submitOnModEnter ?? true,
    submitOnSendButton: opts.submitOnSendButton ?? true,
    echoBubble: opts.echoBubble ?? true,
    dropQuotesToText: opts.dropQuotesToText ?? null,
    lockComposerOnSend: opts.lockComposerOnSend ?? false,
  };

  const addUserBubble = (text: string) => {
    const bubble = doc.createElement("div");
    bubble.setAttribute("data-testid", "user-message");
    bubble.textContent = text;
    chatScroll.appendChild(bubble);
    return bubble;
  };

  const performSubmit = () => {
    const payload = composer.value;
    sentMessages.push(payload);
    if (config.lockComposerOnSend) {
      composer.readOnly = true;
      return;
    }
    composer.value = "";
    if (config.echoBubble) {
      addUserBubble(config.dropQuotesToText !== null ? config.dropQuotesToText : payload);
    }
  };

  composer.addEventListener("keydown", (ev) => {
    if (ev.key !== "Enter" || ev.shiftKey || ev.altKey || ev.isComposing) return;
    const isMod = ev.metaKey || ev.ctrlKey;
    if (isMod ? !config.submitOnModEnter : !config.submitOnEnter) return;
    if (!composer.value.trim()) return;
    performSubmit();
  });

  sendBtn.addEventListener("click", () => {
    if (!config.submitOnSendButton) return;
    if (!composer.value.trim()) return;
    performSubmit();
  });

  const pressEnter = (extra: { metaKey?: boolean; ctrlKey?: boolean } = {}) => {
    composer.focus();
    const ev = new SimEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "Enter",
      metaKey: extra.metaKey,
      ctrlKey: extra.ctrlKey,
    });
    composer.dispatchEvent(ev);
  };

  const clickSendButton = () => {
    const down = new SimEvent("pointerdown", { bubbles: true, cancelable: true });
    sendBtn.dispatchEvent(down);
    sendBtn.click();
  };

  return {
    win,
    doc,
    chatScroll,
    inputRoot,
    card,
    composer,
    sendBtn,
    sentMessages,
    config,
    addUserBubble,
    pressEnter,
    clickSendButton,
  };
}

function makeQuote(id: string, text: string, comment = "") {
  return {
    id,
    text,
    comment,
    source: { kind: "assistant" as const },
    createdAt: "2026-12-15T00:00:00.000Z",
  };
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let idx = 0;
  while ((idx = haystack.indexOf(needle, idx)) !== -1) {
    count += 1;
    idx += needle.length;
  }
  return count;
}

function advanceTimers(t: { mock: { timers: { tick: (ms: number) => void } } }, totalMs: number, stepMs = 200): void {
  let remaining = totalMs;
  while (remaining > 0) {
    const step = Math.min(stepMs, remaining);
    t.mock.timers.tick(step);
    remaining -= step;
  }
}

// ---------------------------------------------------------------------------
// User-observable test suite (Round 3 — simplified in-flight backup design)
// ---------------------------------------------------------------------------

test("E18-1: two copies of new build send the quote once (Enter & send button) and clear the tray", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const page = createPaseoPage();
  const copyA = await loadCurrentCopy();
  const copyB = await loadCurrentCopy();

  const stopA = copyA.installQuoteReply({ doc: page.doc as unknown as Document });
  const stopB = copyB.installQuoteReply({ doc: page.doc as unknown as Document });
  try {
    copyA.writeQuoteTray(SESSION_A_KEY, [makeQuote("q_a1", "Selected alpha line")]);
    page.composer.value = "Follow up";
    page.pressEnter();

    assert.equal(page.sentMessages.length, 1);
    assert.equal(page.sentMessages[0], "> Selected alpha line\n\nFollow up");
    assert.equal(countOccurrences(page.sentMessages[0]!, "> Selected alpha line"), 1);

    advanceTimers(t, 5_000);
    assert.equal(copyA.readQuoteTray(SESSION_A_KEY).length, 0);

    copyA.writeQuoteTray(SESSION_A_KEY, [makeQuote("q_a2", "Button quote line", "note")]);
    page.composer.value = "Second follow up";
    page.clickSendButton();

    assert.equal(page.sentMessages.length, 2);
    assert.equal(page.sentMessages[1], "> Button quote line\n\nnote\n\nSecond follow up");
    assert.equal(countOccurrences(page.sentMessages[1]!, "> Button quote line"), 1);
    advanceTimers(t, 5_000);
    assert.equal(copyA.readQuoteTray(SESSION_A_KEY).length, 0);
  } finally {
    stopA();
    stopB();
  }
});

test("E18-2: real legacy-900c50c coexistence — new registered FIRST, legacy SECOND (Enter & send button)", async (t) => {
  const legacyDir = resolveLegacy900Dir();
  if (!legacyDir) {
    t.skip("legacy-900c50c tree not present on disk");
    return;
  }
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const page = createPaseoPage();
  const current = await loadCurrentCopy();
  const legacy = (await loadLegacyCopy())!;

  const stopNew = current.installQuoteReply({ doc: page.doc as unknown as Document });
  const stopLegacy = legacy.installQuoteReply({ doc: page.doc as unknown as Document });
  try {
    current.writeQuoteTray(SESSION_A_KEY, [makeQuote("q_ord1_a", "Order one alpha quote")]);
    page.composer.value = "Reply one";
    page.pressEnter();

    assert.equal(page.sentMessages.length, 1);
    assert.equal(page.sentMessages[0], "> Order one alpha quote\n\nReply one");
    assert.equal(countOccurrences(page.sentMessages[0]!, "> Order one alpha quote"), 1);

    advanceTimers(t, 5_000);
    assert.equal(current.readQuoteTray(SESSION_A_KEY).length, 0);

    current.writeQuoteTray(SESSION_A_KEY, [makeQuote("q_ord1_b", "Order one button quote", "note here")]);
    page.composer.value = "Reply two";
    page.clickSendButton();

    assert.equal(page.sentMessages.length, 2);
    assert.equal(page.sentMessages[1], "> Order one button quote\n\nnote here\n\nReply two");
    assert.equal(countOccurrences(page.sentMessages[1]!, "> Order one button quote"), 1);
    advanceTimers(t, 5_000);
    assert.equal(current.readQuoteTray(SESSION_A_KEY).length, 0);
  } finally {
    stopNew();
    stopLegacy();
  }
});

test("E18-3: real legacy-900c50c coexistence — legacy registered FIRST, new SECOND (Enter, button, quote-only, comment)", async (t) => {
  const legacyDir = resolveLegacy900Dir();
  if (!legacyDir) {
    t.skip("legacy-900c50c tree not present on disk");
    return;
  }
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const page = createPaseoPage();
  const legacy = (await loadLegacyCopy())!;
  const current = await loadCurrentCopy();

  const stopLegacy = legacy.installQuoteReply({ doc: page.doc as unknown as Document });
  const stopNew = current.installQuoteReply({ doc: page.doc as unknown as Document });
  try {
    current.writeQuoteTray(SESSION_A_KEY, [makeQuote("q_ord2_a", "Order two alpha quote")]);
    page.composer.value = "Reply one";
    page.pressEnter();

    assert.equal(page.sentMessages.length, 1);
    assert.equal(page.sentMessages[0], "> Order two alpha quote\n\nReply one");
    assert.equal(countOccurrences(page.sentMessages[0]!, "> Order two alpha quote"), 1);

    advanceTimers(t, 5_000);
    assert.equal(current.readQuoteTray(SESSION_A_KEY).length, 0);

    current.writeQuoteTray(SESSION_A_KEY, [makeQuote("q_ord2_b", "Order two button quote", "side note")]);
    page.composer.value = "Reply two";
    page.clickSendButton();

    assert.equal(page.sentMessages.length, 2);
    assert.equal(page.sentMessages[1], "> Order two button quote\n\nside note\n\nReply two");
    assert.equal(countOccurrences(page.sentMessages[1]!, "> Order two button quote"), 1);

    advanceTimers(t, 5_000);
    assert.equal(current.readQuoteTray(SESSION_A_KEY).length, 0);

    current.writeQuoteTray(SESSION_A_KEY, [makeQuote("q_ord2_c", "Only quote line")]);
    page.composer.value = "";
    page.pressEnter();

    assert.equal(page.sentMessages.length, 3);
    assert.equal(page.sentMessages[2], "> Only quote line");
    assert.equal(countOccurrences(page.sentMessages[2]!, "> Only quote line"), 1);
    advanceTimers(t, 5_000);
    assert.equal(current.readQuoteTray(SESSION_A_KEY).length, 0);
  } finally {
    stopLegacy();
    stopNew();
  }
});

test("E18-4: composer already starting with the same quote prefix is not folded again; different prefix still folds", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const page = createPaseoPage();
  const current = await loadCurrentCopy();
  const stop = current.installQuoteReply({ doc: page.doc as unknown as Document });
  try {
    current.writeQuoteTray(SESSION_A_KEY, [makeQuote("q_dup_1", "Alpha quote")]);
    page.composer.value = "> Alpha quote\n\nManual body";
    page.pressEnter();

    assert.equal(page.sentMessages.length, 1);
    assert.equal(page.sentMessages[0], "> Alpha quote\n\nManual body");
    assert.equal(countOccurrences(page.sentMessages[0]!, "> Alpha quote"), 1);

    advanceTimers(t, 5_000);

    current.writeQuoteTray(SESSION_A_KEY, [makeQuote("q_dup_2", "Beta")]);
    page.composer.value = "> Beta\n> Gamma";
    page.pressEnter();

    assert.equal(page.sentMessages.length, 2);
    assert.equal(page.sentMessages[1], "> Beta\n\n> Beta\n> Gamma");
  } finally {
    stop();
  }
});

test("E18-5: failed send (not-sent) keeps quotes in tray and restores composer text (single copy & both legacy orders)", async (t) => {
  const legacyDir = resolveLegacy900Dir();
  assert.ok(legacyDir, "legacy-900c50c must be present to verify both orders");

  // (a) Single copy
  {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    const page = createPaseoPage({ submitOnEnter: false });
    const current = await loadCurrentCopy();
    const toasts: string[] = [];
    const stop = current.installQuoteReply({
      doc: page.doc as unknown as Document,
      notify: (m) => toasts.push(m),
    });
    try {
      current.writeQuoteTray(SESSION_A_KEY, [makeQuote("q_fail_1", "Keep me on failure")]);
      page.composer.value = "Draft text";
      page.pressEnter();

      advanceTimers(t, 800);
      assert.equal(page.composer.value, "Draft text");
      assert.deepEqual(
        current.readQuoteTray(SESSION_A_KEY).map((x) => x.id),
        ["q_fail_1"],
      );
      assert.equal(toasts.length, 1);
      page.win.flushRaf();
      assert.ok(page.doc.getElementById("paseo-finder-quote-tray"), "tray must reappear after revert");
    } finally {
      stop();
      t.mock.timers.reset();
    }
  }

  // (b) Order 1: NEW first, LEGACY second
  {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    const page = createPaseoPage({ submitOnEnter: false });
    const current = await loadCurrentCopy();
    const legacy = (await loadLegacyCopy())!;
    const stopNew = current.installQuoteReply({ doc: page.doc as unknown as Document });
    const stopLegacy = legacy.installQuoteReply({ doc: page.doc as unknown as Document });
    try {
      current.writeQuoteTray(SESSION_A_KEY, [makeQuote("q_fail_ord1", "Keep order 1")]);
      page.composer.value = "Draft ord1";
      page.pressEnter();

      assert.equal(countOccurrences(page.composer.value, "> Keep order 1"), 1);
      advanceTimers(t, 800);
      assert.equal(page.composer.value, "Draft ord1");
      assert.deepEqual(
        current.readQuoteTray(SESSION_A_KEY).map((x) => x.id),
        ["q_fail_ord1"],
      );
    } finally {
      stopNew();
      stopLegacy();
      t.mock.timers.reset();
    }
  }

  // (c) Order 2: LEGACY first, NEW second
  {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    const page = createPaseoPage({ submitOnEnter: false });
    const legacy = (await loadLegacyCopy())!;
    const current = await loadCurrentCopy();
    const stopLegacy = legacy.installQuoteReply({ doc: page.doc as unknown as Document });
    const stopNew = current.installQuoteReply({ doc: page.doc as unknown as Document });
    try {
      current.writeQuoteTray(SESSION_A_KEY, [makeQuote("q_fail_ord2", "Keep order 2")]);
      page.composer.value = "Draft ord2";
      page.pressEnter();

      assert.equal(countOccurrences(page.composer.value, "> Keep order 2"), 1);
      advanceTimers(t, 900);
      assert.equal(page.composer.value, "Draft ord2");
      assert.deepEqual(
        current.readQuoteTray(SESSION_A_KEY).map((x) => x.id),
        ["q_fail_ord2"],
      );
      page.win.flushRaf();
      assert.ok(page.doc.getElementById("paseo-finder-quote-tray"), "tray must reappear after legacy revert");
    } finally {
      stopLegacy();
      stopNew();
      t.mock.timers.reset();
    }
  }
});

test("E18-6: plugin reload between folding and confirmation never loses quotes, does not double-send, and stops old timers", async (t) => {
  // (a) Reload while unsent -> quote returns to tray and re-sending sends the quote once
  {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    const page = createPaseoPage({ submitOnEnter: false });
    const copy1 = await loadCurrentCopy();
    const stop1 = copy1.installQuoteReply({ doc: page.doc as unknown as Document });

    copy1.writeQuoteTray(SESSION_A_KEY, [makeQuote("q_reload_fail", "Survive reload unsent")]);
    page.composer.value = "Unsent text";
    page.pressEnter();

    advanceTimers(t, 100, 100);
    stop1();

    const copy2 = await loadCurrentCopy();
    const stop2 = copy2.installQuoteReply({ doc: page.doc as unknown as Document });
    try {
      assert.deepEqual(
        copy2.readQuoteTray(SESSION_A_KEY).map((x) => x.id),
        ["q_reload_fail"],
        "unsent quote must return to tray on plugin reload",
      );
      // User now actually sends: must NOT duplicate the quote even though composer still holds the prefix.
      page.config.submitOnEnter = true;
      page.pressEnter();
      assert.equal(page.sentMessages.length, 1);
      assert.equal(countOccurrences(page.sentMessages[0]!, "> Survive reload unsent"), 1);
    } finally {
      stop2();
      t.mock.timers.reset();
    }
  }

  // (b) Reload after send cleared composer -> must NOT falsely restore quote
  {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    const page = createPaseoPage();
    const copy1 = await loadCurrentCopy();
    const stop1 = copy1.installQuoteReply({ doc: page.doc as unknown as Document });

    copy1.writeQuoteTray(SESSION_A_KEY, [makeQuote("q_reload_ok", "Confirmed quote")]);
    page.composer.value = "All good";
    page.pressEnter();

    advanceTimers(t, 100, 100);
    stop1();
    const copy2 = await loadCurrentCopy();
    const stop2 = copy2.installQuoteReply({ doc: page.doc as unknown as Document });
    try {
      advanceTimers(t, 5_000);
      assert.equal(copy2.readQuoteTray(SESSION_A_KEY).length, 0, "sent quote must stay cleared after reload");
    } finally {
      stop2();
      t.mock.timers.reset();
    }
  }

  // (c) Disposed copy must NOT keep running confirmInBubble timers after dispose()
  {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    const page = createPaseoPage({ dropQuotesToText: "Plain after dispose" });
    const toastsOld: string[] = [];
    const copy1 = await loadCurrentCopy();
    const stop1 = copy1.installQuoteReply({
      doc: page.doc as unknown as Document,
      notify: (m) => toastsOld.push(m),
    });

    copy1.writeQuoteTray(SESSION_A_KEY, [makeQuote("q_disposed_timer", "Old instance timer")]);
    page.composer.value = "Plain after dispose";
    page.pressEnter();

    // Advance past 650ms settle so confirmInBubble starts polling, then dispose copy1.
    advanceTimers(t, 900, 100);
    stop1();

    advanceTimers(t, 6_000);
    assert.equal(toastsOld.length, 0, "disposed copy must not fire confirmInBubble toast after dispose");
    t.mock.timers.reset();
  }
});

test("E18-7: two quick sends within 650ms never drop or duplicate quotes (single copy & both legacy orders)", async (t) => {
  // (a) Single copy: q1 + msg 1 at t=0, add q2 at t=100ms, send msg 2 at t=200ms, add q3 at t=300ms
  {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    const page = createPaseoPage();
    const current = await loadCurrentCopy();
    const stop = current.installQuoteReply({ doc: page.doc as unknown as Document });
    try {
      current.writeQuoteTray(SESSION_A_KEY, [makeQuote("q_fast_1", "First quick quote")]);
      page.composer.value = "First msg";
      page.pressEnter();

      advanceTimers(t, 100, 100);
      current.writeQuoteTray(SESSION_A_KEY, [makeQuote("q_fast_2", "Second quick quote")]);
      page.win.flushRaf();
      assert.ok(page.doc.getElementById("paseo-finder-quote-tray"), "new quote tray must show while send #1 verifies");

      advanceTimers(t, 100, 100);
      page.composer.value = "Second msg";
      page.pressEnter();

      assert.equal(page.sentMessages.length, 2);
      assert.equal(page.sentMessages[0], "> First quick quote\n\nFirst msg");
      assert.equal(page.sentMessages[1], "> Second quick quote\n\nSecond msg");

      advanceTimers(t, 100, 100);
      current.writeQuoteTray(SESSION_A_KEY, [makeQuote("q_fast_3", "Third pending quote")]);
      advanceTimers(t, 5_000);
      assert.deepEqual(
        current.readQuoteTray(SESSION_A_KEY).map((x) => x.id),
        ["q_fast_3"],
        "settling earlier quick sends must never wipe a newly added quote",
      );
    } finally {
      stop();
      t.mock.timers.reset();
    }
  }

  // (b) Single copy: send #1 succeeds, send #2 fails -> only q2 restored
  {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    const page = createPaseoPage();
    const current = await loadCurrentCopy();
    const stop = current.installQuoteReply({ doc: page.doc as unknown as Document });
    try {
      current.writeQuoteTray(SESSION_A_KEY, [makeQuote("q_mix_1", "First succeeds")]);
      page.composer.value = "Msg one";
      page.pressEnter();

      advanceTimers(t, 150, 150);
      page.config.submitOnEnter = false;
      current.writeQuoteTray(SESSION_A_KEY, [makeQuote("q_mix_2", "Second fails")]);
      page.composer.value = "Msg two";
      page.pressEnter();

      advanceTimers(t, 900);
      assert.equal(page.sentMessages.length, 1);
      assert.equal(page.sentMessages[0], "> First succeeds\n\nMsg one");
      assert.equal(page.composer.value, "Msg two");
      assert.deepEqual(
        current.readQuoteTray(SESSION_A_KEY).map((x) => x.id),
        ["q_mix_2"],
      );
    } finally {
      stop();
      t.mock.timers.reset();
    }
  }

  // (c) Order 1 (NEW first, LEGACY second): two quick sends + q3 survives
  const legacyDir = resolveLegacy900Dir();
  if (legacyDir) {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    const page = createPaseoPage();
    const current = await loadCurrentCopy();
    const legacy = (await loadLegacyCopy())!;
    const stopNew = current.installQuoteReply({ doc: page.doc as unknown as Document });
    const stopLegacy = legacy.installQuoteReply({ doc: page.doc as unknown as Document });
    try {
      current.writeQuoteTray(SESSION_A_KEY, [makeQuote("q_o1_f1", "Order1 fast one")]);
      page.composer.value = "Fast 1";
      page.pressEnter();

      advanceTimers(t, 150, 150);
      current.writeQuoteTray(SESSION_A_KEY, [makeQuote("q_o1_f2", "Order1 fast two")]);
      page.composer.value = "Fast 2";
      page.pressEnter();

      assert.equal(page.sentMessages.length, 2);
      assert.equal(page.sentMessages[0], "> Order1 fast one\n\nFast 1");
      assert.equal(page.sentMessages[1], "> Order1 fast two\n\nFast 2");

      advanceTimers(t, 100, 100);
      current.writeQuoteTray(SESSION_A_KEY, [makeQuote("q_o1_f3", "Order1 pending three")]);
      advanceTimers(t, 5_000);
      assert.deepEqual(
        current.readQuoteTray(SESSION_A_KEY).map((x) => x.id),
        ["q_o1_f3"],
      );
    } finally {
      stopNew();
      stopLegacy();
      t.mock.timers.reset();
    }
  }

  // (d) Order 2 (LEGACY first, NEW second): quick second send without quote does NOT leak q1; with q2 sends q2 cleanly
  if (legacyDir) {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    const page = createPaseoPage();
    const legacy = (await loadLegacyCopy())!;
    const current = await loadCurrentCopy();
    const stopLegacy = legacy.installQuoteReply({ doc: page.doc as unknown as Document });
    const stopNew = current.installQuoteReply({ doc: page.doc as unknown as Document });
    try {
      current.writeQuoteTray(SESSION_A_KEY, [makeQuote("q_o2_f1", "Order2 fast one")]);
      page.composer.value = "Fast A";
      page.pressEnter();

      advanceTimers(t, 200, 100);
      page.composer.value = "Plain B";
      page.pressEnter();

      assert.equal(page.sentMessages.length, 2);
      assert.equal(page.sentMessages[0], "> Order2 fast one\n\nFast A");
      assert.equal(page.sentMessages[1], "Plain B", "q1 must not leak into quick second send");

      advanceTimers(t, 5_000);

      current.writeQuoteTray(SESSION_A_KEY, [makeQuote("q_o2_f2", "Order2 fast two")]);
      page.composer.value = "Fast C";
      page.pressEnter();

      advanceTimers(t, 100, 100);
      const q3 = makeQuote("q_o2_f3", "Order2 fast three");
      current.writeQuoteTray(SESSION_A_KEY, [...current.readQuoteTray(SESSION_A_KEY), q3]);
      advanceTimers(t, 100, 100);
      page.composer.value = "Fast D";
      page.pressEnter();

      assert.equal(page.sentMessages.length, 4);
      assert.equal(page.sentMessages[2], "> Order2 fast two\n\nFast C");
      assert.equal(page.sentMessages[3], "> Order2 fast three\n\nFast D");
    } finally {
      stopLegacy();
      stopNew();
      t.mock.timers.reset();
    }
  }
});

test("E18-8: single-copy baseline parity (locked in-flight, autocomplete skip, dropped restore, tray Send, prefix boundaries)", async (t) => {
  // (a) Locked composer stays in-flight and clears cleanly when agent finishes creating
  {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    const page = createPaseoPage({ lockComposerOnSend: true });
    const current = await loadCurrentCopy();
    const stop = current.installQuoteReply({ doc: page.doc as unknown as Document });
    try {
      current.writeQuoteTray(SESSION_A_KEY, [makeQuote("q_lock_1", "Locked quote")]);
      page.composer.value = "Starting agent";
      page.pressEnter();

      assert.equal(page.composer.readOnly, true);
      advanceTimers(t, 1_500);
      assert.equal(page.composer.value, "> Locked quote\n\nStarting agent");

      page.composer.readOnly = false;
      page.composer.value = "";
      page.addUserBubble("> Locked quote\n\nStarting agent");
      advanceTimers(t, 1_000);
      assert.equal(current.readQuoteTray(SESSION_A_KEY).length, 0);
      assert.equal(current.readQuoteReplyReceipts()[0]?.trigger, "send");
    } finally {
      stop();
      t.mock.timers.reset();
    }
  }

  // (b) Autocomplete popover open -> Enter does NOT fold
  {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    const page = createPaseoPage({ submitOnEnter: false });
    const current = await loadCurrentCopy();
    const stop = current.installQuoteReply({ doc: page.doc as unknown as Document });
    try {
      const pop = page.doc.createElement("div");
      pop.setAttribute("data-testid", "composer-autocomplete-popover");
      page.doc.body.appendChild(pop);

      current.writeQuoteTray(SESSION_A_KEY, [makeQuote("q_ac_1", "Autocomplete quote")]);
      page.composer.value = "/help";
      page.pressEnter();

      assert.equal(page.composer.value, "/help");
      assert.equal(current.readQuoteTray(SESSION_A_KEY).length, 1);
    } finally {
      stop();
      t.mock.timers.reset();
    }
  }

  // (c) Dropped quote bubble restores tray and fires toast
  {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    const page = createPaseoPage({ dropQuotesToText: "Only typed" });
    const current = await loadCurrentCopy();
    const toasts: string[] = [];
    const stop = current.installQuoteReply({
      doc: page.doc as unknown as Document,
      notify: (m) => toasts.push(m),
    });
    try {
      current.writeQuoteTray(SESSION_A_KEY, [makeQuote("q_drop_1", "Dropped quote")]);
      page.composer.value = "Only typed";
      page.pressEnter();

      advanceTimers(t, 5_000);
      assert.deepEqual(
        current.readQuoteTray(SESSION_A_KEY).map((x) => x.id),
        ["q_drop_1"],
      );
      assert.equal(toasts.length, 1);
    } finally {
      stop();
      t.mock.timers.reset();
    }
  }

  // (d) Tray's own Send button folds once and sends
  {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    const page = createPaseoPage();
    const current = await loadCurrentCopy();
    const stop = current.installQuoteReply({ doc: page.doc as unknown as Document });
    try {
      current.writeQuoteTray(SESSION_A_KEY, [makeQuote("q_tray_send", "Tray send quote", "tray comment")]);
      page.win.flushRaf();
      const traySendBtn = page.doc.querySelector('[data-testid="quote-reply-send"]');
      assert.ok(traySendBtn, "tray send button must render");
      traySendBtn.click();

      assert.equal(page.sentMessages.length, 1);
      assert.equal(page.sentMessages[0], "> Tray send quote\n\ntray comment");
      advanceTimers(t, 5_000);
      assert.equal(current.readQuoteTray(SESSION_A_KEY).length, 0);
    } finally {
      stop();
      t.mock.timers.reset();
    }
  }

  // (e) Prefix boundary check
  {
    const current = await loadCurrentCopy();
    assert.ok(current.composerAlreadyHasQuotePrefix);
    const check = current.composerAlreadyHasQuotePrefix;
    const q1 = [makeQuote("q_p1", "Alpha line")];
    const qWithComment = [makeQuote("q_p2", "Alpha line", "my comment")];

    assert.equal(check("> Alpha line", q1), true);
    assert.equal(check("> Alpha line   ", q1), true);
    assert.equal(check("> Alpha line\n\nFollow up", q1), true);
    assert.equal(check("  \n> Alpha line\n\nFollow up", q1), true);
    assert.equal(check("> Alpha line\n> Beta line", q1), false);
    assert.equal(check("> Alpha line extra", q1), false);
    assert.equal(check("> Alpha line\n\nmy comment", qWithComment), true);
    assert.equal(check("> Alpha line\n\nmy comment\n\nBody", qWithComment), true);
    assert.equal(check("> Alpha line\n\nmy comment2", qWithComment), false);
  }
});

test("E18-9 (Q1): window closed without dispose() and reopened 2+ minutes later still recovers the quote", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const page1 = createPaseoPage({ submitOnEnter: false });
  const copy1 = await loadCurrentCopy();
  copy1.installQuoteReply({ doc: page1.doc as unknown as Document });

  copy1.writeQuoteTray(SESSION_A_KEY, [makeQuote("q_2min_close", "Survive 2 minute close")]);
  page1.composer.value = "Draft before long close";
  page1.pressEnter();

  // Abrupt window close (NO dispose()); snapshot persisted localStorage.
  const persisted = page1.win.localStorage.snapshot();
  t.mock.timers.reset();

  // Reopen 2 minutes (120,000 ms) later in a brand new window.
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 120_000 });
  const page2 = createPaseoPage({ initialStorage: persisted });
  const copy2 = await loadCurrentCopy();
  const stop2 = copy2.installQuoteReply({ doc: page2.doc as unknown as Document });
  try {
    // Wait past ORPHAN_AFTER_MS (2s) recovery check.
    advanceTimers(t, 2_500);
    assert.deepEqual(
      copy2.readQuoteTray(SESSION_A_KEY).map((x) => x.id),
      ["q_2min_close"],
      "quote must still be recovered 2 minutes after window closed without dispose()",
    );
    page2.win.flushRaf();
    assert.ok(page2.doc.getElementById("paseo-finder-quote-tray"), "tray must render recovered quote");
  } finally {
    stop2();
    t.mock.timers.reset();
  }
});

test("E18-10 (Q2): switching to or reopening on another session with matching bubble text never falsely restores quote", async (t) => {
  // (a) Same window: send in Session A (no echo yet, composer disconnects on navigation to Session B
  //     whose visible chat pane ends with the exact same text "Continue") -> must NOT restore Session A's quote.
  {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    const page = createPaseoPage({ echoBubble: false });
    const current = await loadCurrentCopy();
    const toasts: string[] = [];
    const stop = current.installQuoteReply({
      doc: page.doc as unknown as Document,
      notify: (m) => toasts.push(m),
    });
    try {
      current.writeQuoteTray(SESSION_A_KEY, [makeQuote("q_q2_nav", "Session A quote")]);
      page.composer.value = "Continue";
      page.pressEnter();

      // Navigate to Session B: Session A's screen/composer unmounts and Session B's chat list is the sole visible pane.
      page.win.location.pathname = SESSION_B_PATH;
      page.inputRoot.remove();
      page.chatScroll.remove();
      const paneB = page.doc.createElement("div");
      paneB.setAttribute("data-testid", "agent-chat-scroll");
      const bubbleB = page.doc.createElement("div");
      bubbleB.setAttribute("data-testid", "user-message");
      bubbleB.textContent = "Continue";
      paneB.appendChild(bubbleB);
      page.doc.body.appendChild(paneB);

      advanceTimers(t, 6_000);
      assert.equal(
        current.readQuoteTray(SESSION_A_KEY).length,
        0,
        "another session's matching bubble must never falsely restore Session A's quote",
      );
      assert.equal(toasts.length, 0);
    } finally {
      stop();
      t.mock.timers.reset();
    }
  }

  // (b) Reopen window in Session B after Session A's send already settled -> must NOT restore Session A's quote.
  {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    const page1 = createPaseoPage({ echoBubble: false });
    const copy1 = await loadCurrentCopy();
    copy1.installQuoteReply({ doc: page1.doc as unknown as Document });

    copy1.writeQuoteTray(SESSION_A_KEY, [makeQuote("q_q2_reopen", "Session A sent before reopen")]);
    page1.composer.value = "Continue";
    page1.pressEnter();

    // Advance past 650ms settle so Session A confirmed composer cleared, then close window without dispose().
    advanceTimers(t, 800, 100);
    const persisted = page1.win.localStorage.snapshot();
    t.mock.timers.reset();

    // Reopen on Session B whose chat pane has a bubble "Continue".
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 5_000 });
    const page2 = createPaseoPage({ pathname: SESSION_B_PATH, initialStorage: persisted });
    page2.addUserBubble("Continue");
    const copy2 = await loadCurrentCopy();
    const stop2 = copy2.installQuoteReply({ doc: page2.doc as unknown as Document });
    try {
      advanceTimers(t, 6_000);
      assert.equal(
        copy2.readQuoteTray(SESSION_A_KEY).length,
        0,
        "reopening on Session B must never falsely restore Session A's already-sent quote",
      );
    } finally {
      stop2();
      t.mock.timers.reset();
    }
  }
});

test("E18-11 (Q3): opening a second window while new-session composer is locked does NOT falsely put quote back", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const sharedStorage = new SimStorage();
  const page1 = createPaseoPage({ lockComposerOnSend: true, sharedStorage });
  const copy1 = await loadCurrentCopy();
  const stop1 = copy1.installQuoteReply({ doc: page1.doc as unknown as Document });

  copy1.writeQuoteTray(SESSION_A_KEY, [makeQuote("q_two_win_lock", "Locked in window 1")]);
  page1.composer.value = "Creating new session";
  page1.pressEnter();
  assert.equal(page1.composer.readOnly, true);

  // 200ms later, user opens a second window sharing the same origin localStorage.
  advanceTimers(t, 200, 100);
  const page2 = createPaseoPage({ sharedStorage });
  const copy2 = await loadCurrentCopy();
  const stop2 = copy2.installQuoteReply({ doc: page2.doc as unknown as Document });
  try {
    // Window 1 stays locked for 3 seconds while refreshing its in-flight timestamp;
    // Window 2's 2s orphan check fires during this period and must NOT put the quote back.
    advanceTimers(t, 3_000, 200);
    assert.equal(
      copy1.readQuoteTray(SESSION_A_KEY).length,
      0,
      "Window 2 must not falsely restore a quote still locked and actively refreshed by Window 1",
    );

    // Window 1 finishes creating the agent and clears the composer.
    page1.composer.readOnly = false;
    page1.composer.value = "";
    page1.addUserBubble("> Locked in window 1\n\nCreating new session");
    advanceTimers(t, 2_000, 200);
    assert.equal(copy1.readQuoteTray(SESSION_A_KEY).length, 0);
  } finally {
    stop1();
    stop2();
    t.mock.timers.reset();
  }
});

test("E18-12: full/throwing storage never loses quotes (crash, failure, two copies, and restore write failure)", async (t) => {
  // (a) Backup write throws + send fails or window closes abruptly -> quote stays in tray storage
  {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    const page = createPaseoPage({ submitOnEnter: false });
    page.win.localStorage.failSetItem = (key) => key === IN_FLIGHT_KEY;
    const current = await loadCurrentCopy();
    const stop = current.installQuoteReply({ doc: page.doc as unknown as Document });
    try {
      current.writeQuoteTray(SESSION_A_KEY, [makeQuote("q_full_1", "Never drop when storage full")]);
      page.composer.value = "Full storage draft";
      page.pressEnter();

      assert.equal(page.composer.value, "> Never drop when storage full\n\nFull storage draft");
      assert.deepEqual(
        current.readQuoteTray(SESSION_A_KEY).map((x) => x.id),
        ["q_full_1"],
        "shared tray must keep quotes when backup cannot be written",
      );

      advanceTimers(t, 800);
      assert.equal(page.composer.value, "Full storage draft");
      assert.deepEqual(
        current.readQuoteTray(SESSION_A_KEY).map((x) => x.id),
        ["q_full_1"],
      );
    } finally {
      stop();
      t.mock.timers.reset();
    }
  }

  // (b) Backup write throws + two new copies + send succeeds -> folded once, quick 2nd msg clean, cleaned after settle
  {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    const page = createPaseoPage();
    page.win.localStorage.failSetItem = (key) => key === IN_FLIGHT_KEY;
    const copyA = await loadCurrentCopy();
    const copyB = await loadCurrentCopy();
    const stopA = copyA.installQuoteReply({ doc: page.doc as unknown as Document });
    const stopB = copyB.installQuoteReply({ doc: page.doc as unknown as Document });
    try {
      copyA.writeQuoteTray(SESSION_A_KEY, [makeQuote("q_full_ok", "Full storage send")]);
      page.composer.value = "First full msg";
      page.pressEnter();

      assert.equal(page.sentMessages.length, 1);
      assert.equal(page.sentMessages[0], "> Full storage send\n\nFirst full msg");

      advanceTimers(t, 200, 100);
      page.composer.value = "Second plain msg";
      page.pressEnter();
      assert.equal(page.sentMessages.length, 2);
      assert.equal(page.sentMessages[1], "Second plain msg");

      advanceTimers(t, 800, 200);
      assert.equal(copyA.readQuoteTray(SESSION_A_KEY).length, 0);
    } finally {
      stopA();
      stopB();
      t.mock.timers.reset();
    }
  }

  // (c) If writing back to TRAYS_KEY throws during orphan recovery, backup must NOT be discarded
  {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    const page1 = createPaseoPage({ submitOnEnter: false });
    const copy1 = await loadCurrentCopy();
    copy1.installQuoteReply({ doc: page1.doc as unknown as Document });
    copy1.writeQuoteTray(SESSION_A_KEY, [makeQuote("q_putback_fail", "Keep backup if putBack fails")]);
    page1.composer.value = "Draft";
    page1.pressEnter();
    const persisted = page1.win.localStorage.snapshot();
    t.mock.timers.reset();

    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 10_000 });
    const page2 = createPaseoPage({ initialStorage: persisted });
    page2.win.localStorage.failSetItem = (key) => key === "paseo:finder-plugin:quote-reply-trays";
    const copy2 = await loadCurrentCopy();
    const stop2 = copy2.installQuoteReply({ doc: page2.doc as unknown as Document });
    try {
      advanceTimers(t, 2_500);
      const rawStillThere = page2.win.localStorage.getItem(IN_FLIGHT_KEY);
      assert.ok(
        rawStillThere && rawStillThere.includes("q_putback_fail"),
        "backup must remain intact when putting back into shared tray fails",
      );
    } finally {
      stop2();
      t.mock.timers.reset();
    }
  }
});

test("E18-13: versioned backup preserves unrecognized future versions without error or data loss", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const futureRecord = { v: 99, id: "future_record_1", opaque: { keep: true } };
  const page = createPaseoPage({
    initialStorage: {
      [IN_FLIGHT_KEY]: JSON.stringify([futureRecord]),
    },
  });
  const current = await loadCurrentCopy();
  const stop = current.installQuoteReply({ doc: page.doc as unknown as Document });
  try {
    // Let startup recovery run past ORPHAN_AFTER_MS -> must not throw and must keep future record.
    advanceTimers(t, 2_500);
    const afterBoot = JSON.parse(page.win.localStorage.getItem(IN_FLIGHT_KEY) ?? "[]") as unknown[];
    assert.deepEqual(afterBoot, [futureRecord], "unrecognized version record must not be discarded on recovery");

    // Send a normal quoted message -> writes v:1 record alongside v:99, then cleans only v:1, keeping v:99 intact.
    current.writeQuoteTray(SESSION_A_KEY, [makeQuote("q_ver_1", "Current version quote")]);
    page.composer.value = "Hello v1";
    page.pressEnter();

    const duringFold = JSON.parse(page.win.localStorage.getItem(IN_FLIGHT_KEY) ?? "[]") as Array<{ v?: number; id?: string }>;
    assert.equal(duringFold.length, 2, "both v:99 and v:1 records must coexist during fold");
    assert.equal(duringFold.some((r) => r.v === 99 && r.id === "future_record_1"), true);
    assert.equal(duringFold.some((r) => r.v === 1), true, "current backup record must carry explicit v: 1");

    advanceTimers(t, 1_000);
    const afterSend = JSON.parse(page.win.localStorage.getItem(IN_FLIGHT_KEY) ?? "[]") as unknown[];
    assert.deepEqual(afterSend, [futureRecord], "cleaning v:1 must preserve unrecognized future version records");
  } finally {
    stop();
    t.mock.timers.reset();
  }
});

test("E18-14 (T1): already-prefixed composer clears tray after send so next message is clean, and keeps tray on failure", async (t) => {
  // (a) Single copy: composer already starts with the quote -> first send once, tray cleared, second msg clean
  {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    const page = createPaseoPage();
    const current = await loadCurrentCopy();
    const stop = current.installQuoteReply({ doc: page.doc as unknown as Document });
    try {
      current.writeQuoteTray(SESSION_A_KEY, [makeQuote("q_t1_1", "Pasted quote line")]);
      page.composer.value = "> Pasted quote line\n\nFirst body";
      page.pressEnter();

      assert.equal(page.sentMessages.length, 1);
      assert.equal(page.sentMessages[0], "> Pasted quote line\n\nFirst body");

      advanceTimers(t, 1_000, 100);
      assert.equal(
        current.readQuoteTray(SESSION_A_KEY).length,
        0,
        "tray must be cleared once an already-prefixed message has been sent",
      );

      page.composer.value = "Second body";
      page.pressEnter();
      assert.equal(page.sentMessages.length, 2);
      assert.equal(
        page.sentMessages[1],
        "Second body",
        "next plain message must not carry the already-sent quote again",
      );
    } finally {
      stop();
      t.mock.timers.reset();
    }
  }

  // (b) Single copy: already-prefixed send FAILS (not-sent) -> quote MUST stay in tray
  {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    const page = createPaseoPage({ submitOnEnter: false });
    const current = await loadCurrentCopy();
    const stop = current.installQuoteReply({ doc: page.doc as unknown as Document });
    try {
      current.writeQuoteTray(SESSION_A_KEY, [makeQuote("q_t1_fail", "Keep on failed already-prefixed")]);
      page.composer.value = "> Keep on failed already-prefixed\n\nUnsent body";
      page.pressEnter();

      advanceTimers(t, 1_000, 100);
      assert.deepEqual(
        current.readQuoteTray(SESSION_A_KEY).map((x) => x.id),
        ["q_t1_fail"],
        "failed send must keep quote in tray",
      );
    } finally {
      stop();
      t.mock.timers.reset();
    }
  }

  // (c) Legacy-first: send fails (Legacy reverts composer & writes send-reverted) -> quote MUST stay in tray
  const legacyDir = resolveLegacy900Dir();
  if (legacyDir) {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    const page = createPaseoPage({ submitOnEnter: false });
    const legacy = (await loadLegacyCopy())!;
    const current = await loadCurrentCopy();
    const stopLegacy = legacy.installQuoteReply({ doc: page.doc as unknown as Document });
    const stopNew = current.installQuoteReply({ doc: page.doc as unknown as Document });
    try {
      current.writeQuoteTray(SESSION_A_KEY, [makeQuote("q_t1_leg_fail", "Keep on legacy revert")]);
      page.composer.value = "Unsent legacy";
      page.pressEnter();

      advanceTimers(t, 1_000, 100);
      assert.equal(page.composer.value, "Unsent legacy");
      assert.deepEqual(
        current.readQuoteTray(SESSION_A_KEY).map((x) => x.id),
        ["q_t1_leg_fail"],
        "legacy send-reverted must keep quote in tray after T1 cleanup timer fires",
      );
    } finally {
      stopLegacy();
      stopNew();
      t.mock.timers.reset();
    }
  }
});

test("E18-15 (T2): session check runs before connected composer lookup and single-pane fallback is draft-only", async (t) => {
  // (a) Reused connected composer across session switch: composer stays connected while pathname switches to Session B
  {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    const page = createPaseoPage({ echoBubble: false });
    const current = await loadCurrentCopy();
    const toasts: string[] = [];
    const stop = current.installQuoteReply({
      doc: page.doc as unknown as Document,
      notify: (m) => toasts.push(m),
    });
    try {
      current.writeQuoteTray(SESSION_A_KEY, [makeQuote("q_t2_reuse", "Session A reused composer")]);
      page.composer.value = "Continue";
      page.pressEnter();

      // Switch to Session B while reusing the SAME connected composer & chat scroll container
      page.win.location.pathname = SESSION_B_PATH;
      page.addUserBubble("Continue");

      advanceTimers(t, 6_000);
      assert.equal(
        current.readQuoteTray(SESSION_A_KEY).length,
        0,
        "reused connected composer on Session B must not restore Session A's quote",
      );
      assert.equal(toasts.length, 0);
    } finally {
      stop();
      t.mock.timers.reset();
    }
  }

  // (b) Disconnected composer from a non-draft session (same pathname, e.g. switching tabs in same workspace)
  {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    const page = createPaseoPage({ echoBubble: false });
    const current = await loadCurrentCopy();
    const stop = current.installQuoteReply({ doc: page.doc as unknown as Document });
    try {
      current.writeQuoteTray(SESSION_A_KEY, [makeQuote("q_t2_tab", "Same workspace tab switch")]);
      page.composer.value = "Continue";
      page.pressEnter();

      // Unmount Session A's composer/pane while pathname stays unchanged and another tab's pane is visible
      page.inputRoot.remove();
      page.chatScroll.remove();
      const otherPane = page.doc.createElement("div");
      otherPane.setAttribute("data-testid", "agent-chat-scroll");
      const otherBubble = page.doc.createElement("div");
      otherBubble.setAttribute("data-testid", "user-message");
      otherBubble.textContent = "Continue";
      otherPane.appendChild(otherBubble);
      page.doc.body.appendChild(otherPane);

      advanceTimers(t, 6_000);
      assert.equal(
        current.readQuoteTray(SESSION_A_KEY).length,
        0,
        "disconnected non-draft composer must not fall back to another visible chat pane",
      );
    } finally {
      stop();
      t.mock.timers.reset();
    }
  }

  // (c) Draft new-session screen: disconnected composer DOES still use the single visible chat pane
  {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    const page = createPaseoPage({ pathname: "/open-project", echoBubble: false });
    const current = await loadCurrentCopy();
    const stop = current.installQuoteReply({ doc: page.doc as unknown as Document });
    try {
      current.writeQuoteTray("draft", [makeQuote("q_t2_draft", "Draft screen quote")]);
      page.composer.value = "Continue";
      page.pressEnter();

      // Draft screen navigates into the new chat: old composer unmounts, single new chat pane shows dropped text
      page.inputRoot.remove();
      page.win.location.pathname = SESSION_A_PATH;
      page.addUserBubble("Continue");

      advanceTimers(t, 6_000);
      assert.deepEqual(
        current.readQuoteTray("draft").map((x) => x.id),
        ["q_t2_draft"],
        "draft new-session screen must still detect dropped quote in the single visible pane",
      );
    } finally {
      stop();
      t.mock.timers.reset();
    }
  }
});

test("E18-16 (T3): already-open second window recovers orphaned quote via 800ms poll; empty poll does cheap read only", async (t) => {
  // (a) Both windows are ALREADY open before Window 1 folds & closes -> Window 2 recovers via 800ms poll
  {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    const sharedStorage = new SimStorage();
    const page1 = createPaseoPage({ submitOnEnter: false, sharedStorage });
    const copy1 = await loadCurrentCopy();
    copy1.installQuoteReply({ doc: page1.doc as unknown as Document });

    // Window 2 is ALSO open before any fold happens (startup sees 0 backups).
    const page2 = createPaseoPage({ sharedStorage });
    const copy2 = await loadCurrentCopy();
    const stop2 = copy2.installQuoteReply({ doc: page2.doc as unknown as Document });

    // Window 1 folds a quote, then abruptly closes (NO dispose(); isolate its dead JS by detaching timers/not ticking it:
    // here we fold with submitOnEnter=false in a separate snapshot-copied storage? No, copy1 never clears backup while locked;
    // simulate Window 1 crash by setting its composer locked so copy1 doesn't revert, then stopping only copy1's process via fresh storage).
    copy1.writeQuoteTray(SESSION_A_KEY, [makeQuote("q_t3_win2", "Recover in already-open window 2")]);
    page1.composer.value = "Draft before win1 close";
    page1.pressEnter();

    // Freeze persisted storage at crash instant and drop Window 1's timers by resetting timers for Window 2's live poll?
    // Even simpler: copy1's settle runs at 650ms only if copy1 lives; to model Window 1 closing at t=100ms while Window 2
    // stays open without reinstalling Window 2, install copy1 on a separate timer-less crash?
    // Actually: if we overwrite IN_FLIGHT_KEY directly as Window 1 would have left it (with seenAt = Date.now()) right after
    // Window 2 was ALREADY running for 2 seconds, Window 2's 800ms poll is the ONLY mechanism that can recover it!
    const snapshotAfterCrash = sharedStorage.snapshot();
    stop2();
    t.mock.timers.reset();

    // Clean model: Window 2 starts with EMPTY storage, runs for 1.6s, THEN Window 1's crash leaves backup in sharedStorage.
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    const liveStorage = new SimStorage();
    const win2 = createPaseoPage({ sharedStorage: liveStorage });
    const copyWin2 = await loadCurrentCopy();
    const stopWin2 = copyWin2.installQuoteReply({ doc: win2.doc as unknown as Document });
    try {
      advanceTimers(t, 1_600, 200);
      assert.equal(copyWin2.readQuoteTray(SESSION_A_KEY).length, 0);

      // Window 1 folded at t=1600ms and died immediately without dispose(): backup is left in liveStorage.
      const crashedEntries = JSON.parse(snapshotAfterCrash[IN_FLIGHT_KEY]!) as Array<{ seenAt: number }>;
      crashedEntries[0]!.seenAt = Date.now();
      liveStorage.setItem(IN_FLIGHT_KEY, JSON.stringify(crashedEntries));

      // Within 3.2s, Window 2's existing 800ms poll detects the orphaned backup (>2s old) and puts quote back!
      advanceTimers(t, 3_200, 200);
      assert.deepEqual(
        copyWin2.readQuoteTray(SESSION_A_KEY).map((x) => x.id),
        ["q_t3_win2"],
        "already-open second window must recover orphaned backup via 800ms poll",
      );
      win2.win.flushRaf();
      assert.ok(win2.doc.getElementById("paseo-finder-quote-tray"), "second window must render recovered tray");
    } finally {
      stopWin2();
      t.mock.timers.reset();
    }
  }

  // (b) No backup present -> 800ms poll does only a cheap getItem, zero JSON.parse and zero setItem
  {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    const page = createPaseoPage();
    const current = await loadCurrentCopy();
    const stop = current.installQuoteReply({ doc: page.doc as unknown as Document });
    let parseCalls = 0;
    let writeCalls = 0;
    const origParse = JSON.parse;
    const origSetItem = page.win.localStorage.setItem.bind(page.win.localStorage);
    try {
      // Seed an empty-array string too to ensure even "[]" avoids JSON.parse on every poll tick.
      page.win.localStorage.setItem(IN_FLIGHT_KEY, "[]");
      JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
        parseCalls += 1;
        return origParse(...args);
      }) as typeof JSON.parse;
      page.win.localStorage.setItem = (k: string, v: string) => {
        writeCalls += 1;
        origSetItem(k, v);
      };

      advanceTimers(t, 4_000, 400);
      assert.equal(parseCalls, 0, "empty poll must not call JSON.parse");
      assert.equal(writeCalls, 0, "empty poll must not write to localStorage");
    } finally {
      JSON.parse = origParse;
      page.win.localStorage.setItem = origSetItem;
      stop();
      t.mock.timers.reset();
    }
  }
});

test("E18-17 (T4): disposed copy still recovers a dropped quote to storage without drawing DOM or firing old toast", async (t) => {
  // (a) No new copy mounted after dispose(): quote returns to storage, old copy draws NO tray DOM and fires NO toast
  {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    const page = createPaseoPage({ dropQuotesToText: "Plain after reload" });
    const toastsOld: string[] = [];
    const copy1 = await loadCurrentCopy();
    const stop1 = copy1.installQuoteReply({
      doc: page.doc as unknown as Document,
      notify: (m) => toastsOld.push(m),
    });

    copy1.writeQuoteTray(SESSION_A_KEY, [makeQuote("q_t4_drop", "Dropped right before reload")]);
    page.composer.value = "Plain after reload";
    page.pressEnter();

    // Advance past 650ms settle into confirmInBubble, then dispose copy1.
    advanceTimers(t, 900, 100);
    stop1();

    advanceTimers(t, 5_000, 200);
    assert.deepEqual(
      copy1.readQuoteTray(SESSION_A_KEY).map((x) => x.id),
      ["q_t4_drop"],
      "disposed copy must still restore a dropped quote to shared storage",
    );
    assert.equal(toastsOld.length, 0, "disposed copy must not fire toast");
    assert.equal(
      page.doc.getElementById("paseo-finder-quote-tray"),
      null,
      "disposed copy must not render tray DOM after dispose",
    );
    t.mock.timers.reset();
  }

  // (b) New copy mounted right after dispose(): quote returns to storage AND the new live copy renders the tray
  {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    const page = createPaseoPage({ dropQuotesToText: "Plain after hot reload" });
    const toastsOld: string[] = [];
    const copy1 = await loadCurrentCopy();
    const stop1 = copy1.installQuoteReply({
      doc: page.doc as unknown as Document,
      notify: (m) => toastsOld.push(m),
    });

    copy1.writeQuoteTray(SESSION_A_KEY, [makeQuote("q_t4_live", "Dropped during hot reload")]);
    page.composer.value = "Plain after hot reload";
    page.pressEnter();

    advanceTimers(t, 900, 100);
    stop1();

    const copy2 = await loadCurrentCopy();
    const stop2 = copy2.installQuoteReply({ doc: page.doc as unknown as Document });
    try {
      advanceTimers(t, 5_000, 200);
      assert.deepEqual(
        copy2.readQuoteTray(SESSION_A_KEY).map((x) => x.id),
        ["q_t4_live"],
        "dropped quote must be recovered into tray storage across plugin reload",
      );
      assert.equal(toastsOld.length, 0, "disposed copy must not fire old toast");
      page.win.flushRaf();
      assert.ok(
        page.doc.getElementById("paseo-finder-quote-tray"),
        "newly mounted live copy must render the restored tray via QUOTE_REPLY_EVENT",
      );
    } finally {
      stop2();
      t.mock.timers.reset();
    }
  }
});
