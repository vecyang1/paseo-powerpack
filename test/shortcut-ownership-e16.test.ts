import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import ts from "typescript";

import {
  TITLE_HOLD_FLAP_MODULE,
  TITLE_HOLD_FLAP_SURFACE,
  TITLE_HOLD_MONITORED_SURFACE,
  TITLE_HOLD_POST_DROP_RESYNC_MS,
  applySessionShortcutEventGuards,
  classifyArchiveWorkspaceResponse,
  classifySessionHostOwnership,
  decideSessionShortcutAction,
  extractOwnServerIdFromStack,
  extractServerIdFromRoutePath,
  extractServerIdFromWorkspaceRef,
  isEventFromSidebarWorkspaceMenu,
  recordTitleHoldRevertAndCheckDrop,
  resolveOwnerHostClientPlan,
  resolvePreKeypressTitleForDoneToggle,
} from "../shared/shortcut-ownership";
import { MONITORED_FLAP_SURFACES } from "../shared/flap-report";
import { getFlapAggregate, resetDomObserverBusForTests } from "../client/dom-observer-bus";
import { registerWindowLeader } from "../client/window-leader";
import * as newWeb from "../client/web";
import { handleArchiveWorkspace } from "../server/handlers";

const PLUGIN_ROOT = path.resolve(import.meta.dirname, "..");

function resolveLegacy900Dir(): string | null {
  const candidates = [
    process.env.PASEO_LEGACY_900C50C_DIR,
    path.resolve(PLUGIN_ROOT, "..", "legacy-900c50c"),
  ].filter((p): p is string => Boolean(p));
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "client", "web.ts"))) {
      return dir;
    }
  }
  return null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Self-contained zero-dependency DOM fake with real capture/bubble dispatch,
// frozen composedPath(), preventDefault / stopPropagation /
// stopImmediatePropagation, MutationObserver, requestAnimationFrame, and
// Metro useSessionStore hook.
// ---------------------------------------------------------------------------

interface ListenerRec {
  fn: (ev: FakeEvent) => void;
  capture: boolean;
}

class FakeEvent {
  type: string;
  bubbles: boolean;
  cancelable: boolean;
  defaultPrevented = false;
  target: FakeNode | FakeWindow | null = null;
  currentTarget: FakeNode | FakeWindow | null = null;
  _stopped = false;
  _immediateStopped = false;
  _composedPath: Array<FakeNode | FakeDocument | FakeWindow> = [];
  key = "";
  code = "";
  keyCode = 0;
  which = 0;
  metaKey = false;
  ctrlKey = false;
  shiftKey = false;
  altKey = false;
  repeat = false;
  isComposing = false;
  button = 0;
  clientX = 0;
  clientY = 0;

  constructor(type: string, init: Record<string, unknown> = {}) {
    this.type = type;
    this.bubbles = Boolean(init.bubbles);
    this.cancelable = init.cancelable !== false;
    Object.assign(this, init);
  }

  preventDefault(): void {
    if (this.cancelable) this.defaultPrevented = true;
  }
  stopPropagation(): void {
    this._stopped = true;
  }
  stopImmediatePropagation(): void {
    this._stopped = true;
    this._immediateStopped = true;
  }
  composedPath(): Array<FakeNode | FakeDocument | FakeWindow> {
    return this._composedPath.slice();
  }
}

interface FakeMutationRec {
  type: "childList" | "attributes" | "characterData";
  target: FakeNode;
  addedNodes: FakeNode[];
  removedNodes: FakeNode[];
  attributeName: string | null;
}

interface FakeObserverEntry {
  observer: FakeMutationObserver;
  target: FakeNode;
  opts: Record<string, unknown>;
}

class FakeNode {
  tagName: string;
  nodeType = 1;
  attrs = new Map<string, string>();
  children: FakeNode[] = [];
  parentElement: FakeNode | null = null;
  ownerDocument: FakeDocument;
  style: Record<string, string> = {};
  value = "";
  readOnly = false;
  listeners = new Map<string, ListenerRec[]>();
  private _text = "";

  constructor(tag: string, doc: FakeDocument) {
    this.tagName = tag.toUpperCase();
    this.ownerDocument = doc;
  }

  get parentNode(): FakeNode | null {
    return this.parentElement;
  }

  get childNodes(): FakeNode[] {
    return this.children;
  }

  get isConnected(): boolean {
    let cur: FakeNode | null = this;
    while (cur) {
      if (
        cur === this.ownerDocument.documentElement ||
        cur === this.ownerDocument.body ||
        cur === this.ownerDocument.head
      ) {
        return true;
      }
      cur = cur.parentElement;
    }
    return false;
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

  get textContent(): string {
    if (this.children.length === 0) return this._text;
    return this.children.map((c) => c.textContent).join("");
  }
  set textContent(v: string) {
    const next = String(v ?? "");
    const removed = this.children.slice();
    for (const c of removed) c.parentElement = null;
    this.children = [];
    this._text = next;
    this.ownerDocument._notifyMutation({
      type: "childList",
      target: this,
      addedNodes: [],
      removedNodes: removed,
      attributeName: null,
    });
  }

  get innerHTML(): string {
    return this.textContent;
  }
  set innerHTML(v: string) {
    this.textContent = v;
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value));
    this.ownerDocument._notifyMutation({
      type: "attributes",
      target: this,
      addedNodes: [],
      removedNodes: [],
      attributeName: name,
    });
  }
  getAttribute(name: string): string | null {
    return this.attrs.has(name) ? (this.attrs.get(name) ?? null) : null;
  }
  removeAttribute(name: string): void {
    this.attrs.delete(name);
    this.ownerDocument._notifyMutation({
      type: "attributes",
      target: this,
      addedNodes: [],
      removedNodes: [],
      attributeName: name,
    });
  }
  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }

  appendChild(child: FakeNode): FakeNode {
    if (child.parentElement) child.remove();
    child.parentElement = this;
    this.children.push(child);
    this.ownerDocument._notifyMutation({
      type: "childList",
      target: this,
      addedNodes: [child],
      removedNodes: [],
      attributeName: null,
    });
    return child;
  }

  insertBefore(child: FakeNode, ref: FakeNode | null): FakeNode {
    if (child.parentElement) child.remove();
    child.parentElement = this;
    const idx = ref ? this.children.indexOf(ref) : -1;
    if (idx >= 0) this.children.splice(idx, 0, child);
    else this.children.push(child);
    this.ownerDocument._notifyMutation({
      type: "childList",
      target: this,
      addedNodes: [child],
      removedNodes: [],
      attributeName: null,
    });
    return child;
  }

  removeChild(child: FakeNode): FakeNode {
    const idx = this.children.indexOf(child);
    if (idx >= 0) {
      this.children.splice(idx, 1);
      child.parentElement = null;
      this.ownerDocument._notifyMutation({
        type: "childList",
        target: this,
        addedNodes: [],
        removedNodes: [child],
        attributeName: null,
      });
    }
    return child;
  }

  remove(): void {
    const wasFocused = this.ownerDocument.activeElement === this;
    this.parentElement?.removeChild(this);
    if (wasFocused) {
      this.ownerDocument.activeElement = this.ownerDocument.body;
      this.dispatchEvent(new FakeEvent("blur", { bubbles: false, cancelable: false }));
    }
  }

  contains(other: unknown): boolean {
    let cur = other as FakeNode | null;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentElement ?? null;
    }
    return false;
  }

  matches(selector: string): boolean {
    return matchesSelectorList(this, selector);
  }

  closest(selector: string): FakeNode | null {
    let cur: FakeNode | null = this;
    while (cur) {
      if (matchesSelectorList(cur, selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  querySelectorAll(selector: string): FakeNode[] {
    const out: FakeNode[] = [];
    const walk = (n: FakeNode) => {
      for (const c of n.children) {
        if (matchesSelectorList(c, selector)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }

  querySelector(selector: string): FakeNode | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  getBoundingClientRect() {
    if (this.style.display === "none") {
      return { width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, x: 0, y: 0 };
    }
    return { width: 200, height: 24, top: 10, left: 10, right: 210, bottom: 34, x: 10, y: 10 };
  }

  getClientRects() {
    const r = this.getBoundingClientRect();
    return r.width > 0 ? [r] : [];
  }

  focus(): void {
    this.ownerDocument.activeElement = this;
  }
  blur(): void {
    if (this.ownerDocument.activeElement === this) {
      this.ownerDocument.activeElement = this.ownerDocument.body;
      this.dispatchEvent(new FakeEvent("blur", { bubbles: false, cancelable: false }));
    }
  }
  select(): void {}
  setSelectionRange(): void {}
  scrollIntoView(): void {}
  click(): void {
    this.dispatchEvent(new FakeEvent("click", { bubbles: true, cancelable: true }));
  }

  addEventListener(
    type: string,
    fn: (ev: FakeEvent) => void,
    opts?: boolean | { capture?: boolean },
  ): void {
    const capture = typeof opts === "boolean" ? opts : Boolean(opts?.capture);
    const list = this.listeners.get(type) ?? [];
    list.push({ fn, capture });
    this.listeners.set(type, list);
  }

  removeEventListener(
    type: string,
    fn: (ev: FakeEvent) => void,
    opts?: boolean | { capture?: boolean },
  ): void {
    const capture = typeof opts === "boolean" ? opts : Boolean(opts?.capture);
    const list = this.listeners.get(type);
    if (!list) return;
    this.listeners.set(
      type,
      list.filter((r) => !(r.fn === fn && r.capture === capture)),
    );
  }

  dispatchEvent(ev: FakeEvent): boolean {
    ev.target = this;
    const connected = this.isConnected;
    const chain: Array<FakeWindow | FakeDocument | FakeNode> = [];
    let cur: FakeNode | null = this;
    while (cur) {
      chain.unshift(cur);
      cur = cur.parentElement;
    }
    if (connected) {
      chain.unshift(this.ownerDocument);
      chain.unshift(this.ownerDocument.defaultView);
    }
    // Freeze composedPath() at dispatch time (matches DOM spec & Chromium K4 behavior).
    ev._composedPath = chain.slice().reverse();

    // Capture phase
    for (let i = 0; i < chain.length - 1; i += 1) {
      if (ev._stopped) break;
      invokeListeners(chain[i], ev, true);
    }
    // Target phase
    if (!ev._stopped) {
      invokeListeners(this, ev, true);
      if (!ev._immediateStopped) invokeListeners(this, ev, false);
    }
    // Bubble phase
    if (ev.bubbles && !ev._stopped) {
      for (let i = chain.length - 2; i >= 0; i -= 1) {
        if (ev._stopped) break;
        invokeListeners(chain[i], ev, false);
      }
    }
    return !ev.defaultPrevented;
  }
}

function invokeListeners(
  target: FakeWindow | FakeDocument | FakeNode,
  ev: FakeEvent,
  capture: boolean,
): void {
  const list = (target.listeners.get(ev.type) ?? []).slice();
  ev.currentTarget = target as FakeNode | FakeWindow;
  for (const rec of list) {
    if (rec.capture !== capture) continue;
    rec.fn(ev);
    if (ev._immediateStopped) break;
  }
}

function matchesSimpleSelector(node: FakeNode, sel: string): boolean {
  const s = sel.trim();
  if (!s) return false;
  if (s === "*") return true;
  let rest = s;
  const notRe = /:not\(([^)]+)\)/g;
  let notMatch: RegExpExecArray | null;
  while ((notMatch = notRe.exec(s)) !== null) {
    if (matchesSimpleSelector(node, notMatch[1])) return false;
  }
  rest = rest.replace(notRe, "");

  const attrRe = /\[([a-zA-Z0-9_-]+)(?:(\^=|\*=|=)"([^"]*)")?\]/g;
  let m: RegExpExecArray | null;
  while ((m = attrRe.exec(rest)) !== null) {
    const [, attrName, op, expected] = m;
    const actual = node.getAttribute(attrName);
    if (!op) {
      if (actual === null) return false;
    } else if (op === "=") {
      if (actual !== expected) return false;
    } else if (op === "^=") {
      if (!actual || !actual.startsWith(expected)) return false;
    } else if (op === "*=") {
      if (!actual || !actual.includes(expected)) return false;
    }
  }
  rest = rest.replace(attrRe, "");

  const idMatch = rest.match(/#([a-zA-Z0-9_-]+)/);
  if (idMatch) {
    if (node.id !== idMatch[1]) return false;
    rest = rest.replace(idMatch[0], "");
  }
  const classMatches = rest.match(/\.[a-zA-Z0-9_-]+/g) ?? [];
  for (const cm of classMatches) {
    const cls = cm.slice(1);
    const classes = node.className.split(/\s+/).filter(Boolean);
    if (!classes.includes(cls)) return false;
    rest = rest.replace(cm, "");
  }
  const tag = rest.trim();
  if (tag && node.tagName.toLowerCase() !== tag.toLowerCase()) {
    return false;
  }
  return true;
}

function matchesSelectorList(node: FakeNode, selectorList: string): boolean {
  const selectors = selectorList
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  for (const sel of selectors) {
    const parts = sel.split(/\s+/).filter(Boolean);
    if (parts.length === 1) {
      if (matchesSimpleSelector(node, parts[0])) return true;
    } else {
      if (!matchesSimpleSelector(node, parts[parts.length - 1])) continue;
      let cur = node.parentElement;
      let idx = parts.length - 2;
      while (cur && idx >= 0) {
        if (matchesSimpleSelector(cur, parts[idx])) idx -= 1;
        cur = cur.parentElement;
      }
      if (idx < 0) return true;
    }
  }
  return false;
}

class FakeMutationObserver {
  private cb: (records: FakeMutationRec[]) => void;
  private queue: FakeMutationRec[] = [];
  private scheduled = false;
  private docs = new Set<FakeDocument>();

  constructor(cb: (records: FakeMutationRec[]) => void) {
    this.cb = cb;
  }

  observe(target: FakeNode, opts: Record<string, unknown>): void {
    const doc = target.ownerDocument;
    doc._observers.push({ observer: this, target, opts });
    this.docs.add(doc);
  }

  disconnect(): void {
    for (const doc of this.docs) {
      doc._observers = doc._observers.filter((e) => e.observer !== this);
    }
    this.docs.clear();
    this.queue = [];
  }

  takeRecords(): FakeMutationRec[] {
    const out = this.queue.slice();
    this.queue = [];
    return out;
  }

  _enqueue(rec: FakeMutationRec): void {
    this.queue.push(rec);
    if (!this.scheduled) {
      this.scheduled = true;
      queueMicrotask(() => {
        this.scheduled = false;
        const batch = this.takeRecords();
        if (batch.length > 0) {
          this.cb(batch);
        }
      });
    }
  }
}

class FakeDocument {
  defaultView: FakeWindow;
  documentElement: FakeNode;
  head: FakeNode;
  body: FakeNode;
  activeElement: FakeNode | null = null;
  visibilityState = "visible";
  listeners = new Map<string, ListenerRec[]>();
  _observers: FakeObserverEntry[] = [];

  constructor(win: FakeWindow) {
    this.defaultView = win;
    this.documentElement = new FakeNode("html", this);
    this.head = new FakeNode("head", this);
    this.body = new FakeNode("body", this);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
    this.activeElement = this.body;
  }

  createElement(tag: string): FakeNode {
    return new FakeNode(tag, this);
  }

  getElementById(id: string): FakeNode | null {
    const all = this.documentElement.querySelectorAll("*");
    return all.find((n) => n.id === id) ?? null;
  }

  querySelector(selector: string): FakeNode | null {
    return this.documentElement.querySelector(selector);
  }

  querySelectorAll(selector: string): FakeNode[] {
    return this.documentElement.querySelectorAll(selector);
  }

  addEventListener(
    type: string,
    fn: (ev: FakeEvent) => void,
    opts?: boolean | { capture?: boolean },
  ): void {
    const capture = typeof opts === "boolean" ? opts : Boolean(opts?.capture);
    const list = this.listeners.get(type) ?? [];
    list.push({ fn, capture });
    this.listeners.set(type, list);
  }

  removeEventListener(
    type: string,
    fn: (ev: FakeEvent) => void,
    opts?: boolean | { capture?: boolean },
  ): void {
    const capture = typeof opts === "boolean" ? opts : Boolean(opts?.capture);
    const list = this.listeners.get(type);
    if (!list) return;
    this.listeners.set(
      type,
      list.filter((r) => !(r.fn === fn && r.capture === capture)),
    );
  }

  dispatchEvent(ev: FakeEvent): boolean {
    ev.target = this.body;
    ev._composedPath = [this.body, this.documentElement, this, this.defaultView];
    invokeListeners(this.defaultView, ev, true);
    if (!ev._stopped) invokeListeners(this, ev, true);
    if (!ev._stopped) invokeListeners(this, ev, false);
    if (ev.bubbles && !ev._stopped) invokeListeners(this.defaultView, ev, false);
    return !ev.defaultPrevented;
  }

  _notifyMutation(rec: FakeMutationRec): void {
    for (const entry of this._observers) {
      const wantsType =
        (rec.type === "childList" && entry.opts.childList) ||
        (rec.type === "attributes" && entry.opts.attributes) ||
        (rec.type === "characterData" && entry.opts.characterData);
      if (!wantsType) continue;
      const inTarget =
        rec.target === entry.target || (entry.opts.subtree && entry.target.contains(rec.target));
      if (!inTarget) continue;
      entry.observer._enqueue(rec);
    }
  }
}

class FakeWindow {
  document: FakeDocument;
  location: { pathname: string; search: string };
  navigator = { language: "en-US", platform: "MacIntel", userAgent: "Mozilla/5.0 (Macintosh)" };
  innerWidth = 1280;
  innerHeight = 800;
  listeners = new Map<string, ListenerRec[]>();
  localStorage: {
    _data: Map<string, string>;
    getItem(k: string): string | null;
    setItem(k: string, v: string): void;
    removeItem(k: string): void;
  };
  MutationObserver = FakeMutationObserver;
  KeyboardEvent = FakeEvent;
  MouseEvent = FakeEvent;
  CustomEvent = FakeEvent;
  __c?: Map<number, { isInitialized: boolean; publicModule: { exports: Record<string, unknown> } }>;
  __paseoHostRuntimeStore?: unknown;
  private rafTimers = new Map<number, ReturnType<typeof setTimeout>>();
  private rafSeq = 0;
  private intervals = new Set<ReturnType<typeof setInterval>>();
  private timeouts = new Set<ReturnType<typeof setTimeout>>();

  setTimeout(fn: (...args: unknown[]) => void, ms?: number): ReturnType<typeof setTimeout> {
    const id = setTimeout(() => {
      this.timeouts.delete(id);
      fn();
    }, ms);
    this.timeouts.add(id);
    return id;
  }

  clearTimeout(id: ReturnType<typeof setTimeout>): void {
    this.timeouts.delete(id);
    clearTimeout(id);
  }

  setInterval(fn: (...args: unknown[]) => void, ms?: number): ReturnType<typeof setInterval> {
    const id = setInterval(fn, ms);
    this.intervals.add(id);
    return id;
  }

  clearInterval(id: ReturnType<typeof setInterval>): void {
    this.intervals.delete(id);
    clearInterval(id);
  }

  constructor(pathname: string) {
    this.location = { pathname, search: "" };
    const data = new Map<string, string>();
    this.localStorage = {
      _data: data,
      getItem: (k: string) => (data.has(k) ? data.get(k)! : null),
      setItem: (k: string, v: string) => {
        data.set(k, String(v));
      },
      removeItem: (k: string) => {
        data.delete(k);
      },
    };
    this.document = new FakeDocument(this);
  }

  getComputedStyle(el: FakeNode) {
    return {
      color: el.style.color || "#111111",
      backgroundColor: el.style.backgroundColor || "#ffffff",
      fontSize: el.style.fontSize || "14px",
      fontWeight: el.style.fontWeight || "500",
      fontFamily: "system-ui",
      display: el.style.display || "block",
      visibility: el.style.visibility || "visible",
      opacity: el.style.opacity || "1",
    };
  }

  requestAnimationFrame(cb: (t: number) => void): number {
    const id = ++this.rafSeq;
    const t = setTimeout(() => {
      this.rafTimers.delete(id);
      cb(Date.now());
    }, 8);
    this.rafTimers.set(id, t);
    return id;
  }

  cancelAnimationFrame(id: number): void {
    const t = this.rafTimers.get(id);
    if (t) {
      clearTimeout(t);
      this.rafTimers.delete(id);
    }
  }

  addEventListener(
    type: string,
    fn: (ev: FakeEvent) => void,
    opts?: boolean | { capture?: boolean },
  ): void {
    const capture = typeof opts === "boolean" ? opts : Boolean(opts?.capture);
    const list = this.listeners.get(type) ?? [];
    list.push({ fn, capture });
    this.listeners.set(type, list);
  }

  removeEventListener(
    type: string,
    fn: (ev: FakeEvent) => void,
    opts?: boolean | { capture?: boolean },
  ): void {
    const capture = typeof opts === "boolean" ? opts : Boolean(opts?.capture);
    const list = this.listeners.get(type);
    if (!list) return;
    this.listeners.set(
      type,
      list.filter((r) => !(r.fn === fn && r.capture === capture)),
    );
  }

  dispatchEvent(ev: FakeEvent): boolean {
    if (!ev.target) ev.target = this;
    if (ev._composedPath.length === 0) ev._composedPath = [this];
    invokeListeners(this, ev, true);
    if (!ev._stopped) invokeListeners(this, ev, false);
    return !ev.defaultPrevented;
  }

  teardown(): void {
    for (const t of this.rafTimers.values()) clearTimeout(t);
    this.rafTimers.clear();
    for (const t of this.timeouts) clearTimeout(t);
    this.timeouts.clear();
    for (const iv of this.intervals) clearInterval(iv);
    this.intervals.clear();
  }
}

function createFakeEnv(options: {
  pathname: string;
  rowTestId: string;
  titleTestId: string;
  initialTitle: string;
  sessions?: Record<
    string,
    {
      isLocal?: boolean;
      workspaces?: Record<string, { id: string; title: string; pinnedAt?: string | null }>;
    }
  >;
  extraSetup?: (doc: FakeDocument, win: FakeWindow) => void;
}) {
  const win = new FakeWindow(options.pathname);
  const doc = win.document;

  const row = doc.createElement("div");
  row.setAttribute("data-testid", options.rowTestId);
  row.setAttribute("aria-selected", "true");
  row.setAttribute("tabindex", "0");

  const titleEl = doc.createElement("div");
  titleEl.setAttribute("data-testid", options.titleTestId);
  titleEl.textContent = options.initialTitle;
  row.appendChild(titleEl);
  doc.body.appendChild(row);

  const headerEl = doc.createElement("div");
  headerEl.setAttribute("data-testid", "workspace-header-title");
  headerEl.textContent = options.initialTitle;
  doc.body.appendChild(headerEl);

  if (options.sessions) {
    const sessionsObj = options.sessions;
    win.__c = new Map([
      [
        1,
        {
          isInitialized: true,
          publicModule: {
            exports: {
              useSessionStore: {
                getState: () => ({ sessions: sessionsObj }),
              },
            },
          },
        },
      ],
    ]);
  }

  options.extraSetup?.(doc, win);

  const prevGlobals = {
    window: (globalThis as Record<string, unknown>).window,
    document: (globalThis as Record<string, unknown>).document,
    MutationObserver: (globalThis as Record<string, unknown>).MutationObserver,
    requestAnimationFrame: (globalThis as Record<string, unknown>).requestAnimationFrame,
    cancelAnimationFrame: (globalThis as Record<string, unknown>).cancelAnimationFrame,
    getComputedStyle: (globalThis as Record<string, unknown>).getComputedStyle,
    KeyboardEvent: (globalThis as Record<string, unknown>).KeyboardEvent,
  };
  (globalThis as Record<string, unknown>).window = win;
  (globalThis as Record<string, unknown>).document = doc;
  (globalThis as Record<string, unknown>).MutationObserver = FakeMutationObserver;
  (globalThis as Record<string, unknown>).requestAnimationFrame = win.requestAnimationFrame.bind(win);
  (globalThis as Record<string, unknown>).cancelAnimationFrame = win.cancelAnimationFrame.bind(win);
  (globalThis as Record<string, unknown>).getComputedStyle = win.getComputedStyle.bind(win);
  (globalThis as Record<string, unknown>).KeyboardEvent = FakeEvent;

  const restoreGlobals = () => {
    win.teardown();
    for (const [k, v] of Object.entries(prevGlobals)) {
      if (v === undefined) delete (globalThis as Record<string, unknown>)[k];
      else (globalThis as Record<string, unknown>)[k] = v;
    }
  };

  return { win, doc, row, titleEl, headerEl, restoreGlobals };
}

// ===========================================================================
// 1. Pure unit tests for shared/shortcut-ownership.ts (E16 rev 2 Rules 1-5)
// ===========================================================================

test("E16 rev 2 pure helper: host routing plan, Rule 2/4 decision matrix, K2 & K10", () => {
  assert.equal(
    extractOwnServerIdFromStack(
      "Error\n    at eval (paseo-plugin://srv_hostA/file-inspector-finder/index.client.js:12:4)",
    ),
    "srv_hostA",
  );
  assert.equal(extractOwnServerIdFromStack("Error\n    at foo (/tmp/bundle.js:1:1)"), null);
  assert.equal(extractServerIdFromWorkspaceRef("srv_hostB:wks_99"), "srv_hostB");
  assert.equal(extractServerIdFromWorkspaceRef("sidebar-workspace-row-local:wks_01"), "local");
  assert.equal(extractServerIdFromWorkspaceRef("wks_bare"), null);
  assert.deepEqual(extractServerIdFromRoutePath("/h/srv_hostB/workspace/wks_99"), {
    serverId: "srv_hostB",
    workspaceId: "wks_99",
  });

  // Ownership classification
  assert.equal(
    classifySessionHostOwnership({ ownServerId: "srv_hostA", targetServerId: "srv_hostA" }),
    "ours",
  );
  assert.equal(
    classifySessionHostOwnership({
      ownServerId: "srv_hostA",
      targetServerId: "local",
      localServerId: "srv_hostA",
    }),
    "ours",
  );
  assert.equal(
    classifySessionHostOwnership({ ownServerId: "srv_hostA", targetServerId: "srv_hostB" }),
    "other",
  );

  // Rule 1 owner host client plan
  assert.deepEqual(
    resolveOwnerHostClientPlan({ ownServerId: "srv_hostA", targetServerId: "srv_hostA" }),
    {
      ownership: "ours",
      ownerServerId: "srv_hostA",
      useGetPaseoClient: false,
      allowOwnPluginRpcFallback: true,
    },
  );
  assert.deepEqual(
    resolveOwnerHostClientPlan({ ownServerId: "srv_hostA", targetServerId: "srv_hostB" }),
    {
      ownership: "other",
      ownerServerId: "srv_hostB",
      useGetPaseoClient: true,
      allowOwnPluginRpcFallback: false,
    },
  );
  // Even if own host ID is unreadable (K9), known target serverId still routes to getPaseoClient(owner)
  // without falling back to own plugin RPC.
  assert.deepEqual(
    resolveOwnerHostClientPlan({ ownServerId: null, targetServerId: "srv_hostB" }),
    {
      ownership: "unknown",
      ownerServerId: "srv_hostB",
      useGetPaseoClient: true,
      allowOwnPluginRpcFallback: false,
    },
  );
  assert.deepEqual(resolveOwnerHostClientPlan({ ownServerId: "srv_hostA", targetServerId: null }), {
    ownership: "unknown",
    ownerServerId: null,
    useGetPaseoClient: false,
    allowOwnPluginRpcFallback: true,
  });

  // Rule 2 (direct-owner-save): always act & stopImmediatePropagation regardless of owner
  for (const ownership of ["ours", "other", "unknown"] as const) {
    const dNoLegacyPrevented = decideSessionShortcutAction({
      ownership,
      actionKind: "direct-owner-save",
      legacyCopyPresent: false,
      defaultPrevented: true,
    });
    assert.equal(dNoLegacyPrevented.shouldAct, true);
    assert.equal(dNoLegacyPrevented.shouldStopImmediatePropagation, true);
    // K10: defaultPrevented without legacy evidence is NOT otherCopyRanFirst
    assert.equal(dNoLegacyPrevented.otherCopyRanFirst, false);

    const dLegacyPrevented = decideSessionShortcutAction({
      ownership,
      actionKind: "direct-owner-save",
      legacyCopyPresent: true,
      defaultPrevented: true,
    });
    assert.equal(dLegacyPrevented.shouldAct, true);
    assert.equal(dLegacyPrevented.shouldStopImmediatePropagation, true);
    assert.equal(dLegacyPrevented.otherCopyRanFirst, true);
  }

  // Rule 4 (owner-plugin-server): ours acts; other yields ONLY when legacy is present (K2);
  // unknown yields ONLY when defaultPrevented && legacyCopyPresent (K10).
  const r4OtherLegacy = decideSessionShortcutAction({
    ownership: "other",
    actionKind: "owner-plugin-server",
    legacyCopyPresent: true,
    defaultPrevented: false,
  });
  assert.equal(r4OtherLegacy.shouldAct, false);
  assert.equal(r4OtherLegacy.shouldPreventDefault, false);

  // K2: standby new copy (no legacy) -> acts normally on other host!
  const r4OtherStandbyOnly = decideSessionShortcutAction({
    ownership: "other",
    actionKind: "owner-plugin-server",
    legacyCopyPresent: false,
    defaultPrevented: false,
  });
  assert.equal(r4OtherStandbyOnly.shouldAct, true);
  assert.equal(r4OtherStandbyOnly.shouldStopImmediatePropagation, true);

  // K10: unknown + defaultPrevented WITHOUT legacy -> still acts!
  const r4UnknownPreventedNoLegacy = decideSessionShortcutAction({
    ownership: "unknown",
    actionKind: "owner-plugin-server",
    legacyCopyPresent: false,
    defaultPrevented: true,
  });
  assert.equal(r4UnknownPreventedNoLegacy.shouldAct, true);
  assert.equal(r4UnknownPreventedNoLegacy.otherCopyRanFirst, false);

  const r4UnknownPreventedWithLegacy = decideSessionShortcutAction({
    ownership: "unknown",
    actionKind: "owner-plugin-server",
    legacyCopyPresent: true,
    defaultPrevented: true,
  });
  assert.equal(r4UnknownPreventedWithLegacy.shouldAct, false);
  assert.equal(r4UnknownPreventedWithLegacy.otherCopyRanFirst, true);

  // Event guard helper
  const calls: string[] = [];
  applySessionShortcutEventGuards(
    {
      preventDefault: () => calls.push("prevent"),
      stopPropagation: () => calls.push("stop"),
      stopImmediatePropagation: () => calls.push("stopImm"),
    },
    r4OtherStandbyOnly,
  );
  assert.deepEqual(calls, ["prevent", "stop", "stopImm"]);
});

test("E16 rev 2 Rule 3 (review §3 points 1-5 + test #59): store-lag pre-keypress title matrix", () => {
  // Row 1: Two quick presses, normal (!otherCopyRanFirst) -> page already has "d Alpha" -> returns "d Alpha"
  const row1 = resolvePreKeypressTitleForDoneToggle({
    hold: { title: "d Alpha", storeBefore: "Alpha", ours: ["d Alpha"], confirmedByStore: false },
    storeTitle: "Alpha",
    sidebarTitle: "d Alpha",
    headerTitle: "d Alpha",
    otherCopyRanFirst: false,
  });
  assert.equal(row1.title, "d Alpha");

  // Row 2: Two quick presses, Paseo re-rendered old title "Alpha" in between -> store lags & page === storeBefore -> hold wins!
  const row2 = resolvePreKeypressTitleForDoneToggle({
    hold: { title: "d Alpha", storeBefore: "Alpha", ours: ["d Alpha"], confirmedByStore: false },
    storeTitle: "Alpha",
    sidebarTitle: "Alpha",
    headerTitle: "Alpha",
    otherCopyRanFirst: false,
  });
  assert.equal(row2.title, "d Alpha");
  assert.equal(row2.source, "pending-sync");

  // Row 3: Two quick presses, sidebar row absent (and header absent) -> lagging store must NOT outrank hold!
  const row3 = resolvePreKeypressTitleForDoneToggle({
    hold: { title: "d Alpha", storeBefore: "Alpha", ours: ["d Alpha"], confirmedByStore: false },
    storeTitle: "Alpha",
    sidebarTitle: "",
    headerTitle: "",
    otherCopyRanFirst: false,
  });
  assert.equal(row3.title, "d Alpha");
  assert.equal(row3.source, "pending-sync");

  // Row 4: Press once (d Alpha), externally renamed to "Beta Y", press again (both orders) -> hold invalidated, use "Beta Y"!
  for (const otherCopyRanFirst of [false, true]) {
    const row4 = resolvePreKeypressTitleForDoneToggle({
      hold: { title: "d Alpha", storeBefore: "Alpha", ours: ["d Alpha"], confirmedByStore: false },
      storeTitle: "Beta Y",
      sidebarTitle: otherCopyRanFirst ? "d Beta Y" : "Beta Y",
      headerTitle: "Beta Y",
      otherCopyRanFirst,
    });
    assert.equal(row4.title, "Beta Y", `otherCopyRanFirst=${otherCopyRanFirst}`);
    assert.equal(row4.source, "session-store");
    assert.equal(row4.invalidatedHold, true);
  }

  // Point 5: Store ALREADY confirmed "d Alpha" (confirmedByStore=true), then externally reverted back to "Alpha" ->
  // store decides ("Alpha"), NOT misclassified as lagging!
  for (const otherCopyRanFirst of [false, true]) {
    const point5 = resolvePreKeypressTitleForDoneToggle({
      hold: { title: "d Alpha", storeBefore: "Alpha", ours: ["d Alpha"], confirmedByStore: true },
      storeTitle: "Alpha",
      sidebarTitle: otherCopyRanFirst ? "d Alpha" : "Alpha",
      headerTitle: "Alpha",
      otherCopyRanFirst,
    });
    assert.equal(point5.title, "Alpha", `point5 otherCopyRanFirst=${otherCopyRanFirst}`);
    assert.equal(point5.source, "session-store");
    assert.equal(point5.invalidatedHold, true);
  }

  // Row 5: After 3.5s hold expires (hold=null), store never updated ("Alpha"), single copy or new-first ->
  // page ("d Alpha") wins!
  const row5 = resolvePreKeypressTitleForDoneToggle({
    hold: null,
    storeTitle: "Alpha",
    sidebarTitle: "d Alpha",
    headerTitle: "d Alpha",
    otherCopyRanFirst: false,
  });
  assert.equal(row5.title, "d Alpha");
  assert.equal(row5.source, "page");

  // test/plugin.test.ts #59 regression: no store, corrupted monogram row "d A", header has real title -> recovers header!
  const test59 = resolvePreKeypressTitleForDoneToggle({
    hold: { title: "d Real Title", storeBefore: null, ours: ["d Real Title"], confirmedByStore: false },
    storeTitle: null,
    sidebarTitle: "d A",
    headerTitle: "Real Title",
    otherCopyRanFirst: false,
  });
  assert.equal(test59.title, "Real Title");
  assert.equal(test59.source, "page");

  // K4 composedPath helper
  const menuEvent = {
    composedPath: () => [
      { getAttribute: (k: string) => (k === "data-testid" ? "sidebar-workspace-menu-pin-srv_a:wks_c" : null) },
    ],
  };
  const nonMenuEvent = {
    composedPath: () => [
      { getAttribute: (k: string) => (k === "data-testid" ? "sidebar-workspace-row-srv_a:wks_a" : null) },
    ],
  };
  assert.equal(isEventFromSidebarWorkspaceMenu(menuEvent), true);
  assert.equal(isEventFromSidebarWorkspaceMenu(nonMenuEvent), false);
});

test("E16 Rule 5 + K12 pure helper: 3 reverts within 1 s drops hold and schedules 3.5 s post-drop resync", () => {
  assert.equal(TITLE_HOLD_MONITORED_SURFACE, `${TITLE_HOLD_FLAP_MODULE}:${TITLE_HOLD_FLAP_SURFACE}`);
  assert.equal(TITLE_HOLD_POST_DROP_RESYNC_MS, 3500);
  assert.ok(
    MONITORED_FLAP_SURFACES.includes(TITLE_HOLD_MONITORED_SURFACE),
    "shared/flap-report.ts must register web:title-hold",
  );
  const v1 = recordTitleHoldRevertAndCheckDrop([], 1000);
  assert.equal(v1.shouldDrop, false);
  const v2 = recordTitleHoldRevertAndCheckDrop(v1.prunedTimestamps, 1300);
  assert.equal(v2.shouldDrop, false);
  const v3 = recordTitleHoldRevertAndCheckDrop(v2.prunedTimestamps, 1600);
  assert.equal(v3.shouldDrop, true);
  assert.equal(v3.revertCountInWindow, 3);
});

// ===========================================================================
// 2. Real dual-copy & single-copy tests (K1, K2, K4, K5, K8, K10, K12, E17)
// ===========================================================================

test("E16 rev 2 K1 (F2): detached Escape settles legacy without bubbling to window; remote Option+D & Delete keep working", async () => {
  const legacyDir = resolveLegacy900Dir();
  if (!legacyDir) return;
  const legacyWeb = (await import(pathToFileURL(path.join(legacyDir, "client", "web.ts")).href)) as typeof newWeb;

  newWeb.resetExplicitTitleSyncForTesting();
  const env = createFakeEnv({
    pathname: "/h/srv_hostA/workspace/wks_a",
    rowTestId: "sidebar-workspace-row-srv_hostA:wks_a",
    titleTestId: "sidebar-workspace-title-srv_hostA:wks_a",
    initialTitle: "Alpha One",
    sessions: {
      srv_hostA: { isLocal: true, workspaces: { wks_a: { id: "wks_a", title: "Alpha One" } } },
      srv_hostB: { workspaces: { wks_b: { id: "wks_b", title: "Beta Two" } } },
    },
    extraSetup: (doc) => {
      const remRow = doc.createElement("div");
      remRow.setAttribute("data-testid", "sidebar-workspace-row-srv_hostB:wks_b");
      remRow.setAttribute("tabindex", "0");
      const remTitle = doc.createElement("div");
      remTitle.setAttribute("data-testid", "sidebar-workspace-title-srv_hostB:wks_b");
      remTitle.textContent = "Beta Two";
      remRow.appendChild(remTitle);
      doc.body.appendChild(remRow);

      const legacyStyle = doc.createElement("style");
      legacyStyle.id = "paseo-finder-sidebar-child-sessions-style";
      legacyStyle.textContent = "[data-x]{}";
      doc.head.appendChild(legacyStyle);
    },
  });

  let windowEscapeCount = 0;
  env.win.addEventListener(
    "keydown",
    (ev) => {
      if (ev.key === "Escape") windowEscapeCount += 1;
    },
    true,
  );

  const legSaves: Array<{ ws?: string; title: string | null }> = [];
  const newSaves: Array<{ ws?: string; title: string | null }> = [];

  // Legacy registered first (normal order after local plugin reload)
  const disposeLegacy = legacyWeb.installDesktopRevealHelpers(
    {
      isEnabled: () => true,
      getFallbackWorkspaceId: () => undefined,
      onOpenTarget: async () => {},
      onCopyPath: async () => {},
      onRenameThread: async (title, opts) => {
        legSaves.push({ ws: opts?.workspaceId, title });
      },
    },
    env.doc as never,
    env.win as never,
  );
  const disposeNew = newWeb.installDesktopRevealHelpers(
    {
      isEnabled: () => true,
      getOwnServerId: () => "srv_hostA",
      isOtherCopyPresent: () => true,
      getFallbackWorkspaceId: () => undefined,
      onOpenTarget: async () => {},
      onCopyPath: async () => {},
      onRenameThread: async (title, opts) => {
        newSaves.push({ ws: opts?.workspaceId, title });
      },
    },
    env.doc as never,
    env.win as never,
  );

  try {
    // 1. Press F2 on local session (legacy runs first, mounts its input; new removes it & dispatches detached Escape)
    env.win.dispatchEvent(
      new FakeEvent("keydown", { key: "F2", code: "F2", keyCode: 113, bubbles: true, cancelable: true }),
    );
    await sleep(30);

    // Exactly ONE inline rename input (ours), and window saw ZERO Escape events!
    const inputs = env.doc.querySelectorAll('[data-testid="paseo-finder-inline-rename-input"]');
    assert.equal(inputs.length, 1, "Must keep exactly one inline rename input");
    assert.equal(windowEscapeCount, 0, "Detached Escape must NEVER reach window listeners (Paseo interrupt agent)");

    // Cancel our input cleanly with Escape directly on our input
    inputs[0].dispatchEvent(new FakeEvent("keydown", { key: "Escape", cancelable: true }));
    await sleep(20);
    assert.equal(env.doc.querySelectorAll('[data-testid="paseo-finder-inline-rename-input"]').length, 0);

    // 2. Switch to remote session and test legacy copy is NOT wedged: dispose new temporarily to inspect legacy directly,
    // or press Option+D and confirm legacy responds normally without skipping due to stale activeInlineSession!
    env.win.location.pathname = "/h/srv_hostB/workspace/wks_b";
    env.row.setAttribute("aria-selected", "false");
    const remRow = env.doc.querySelector('[data-testid="sidebar-workspace-row-srv_hostB:wks_b"]')!;
    remRow.setAttribute("aria-selected", "true");
    env.headerEl.textContent = "Beta Two";

    // Press Option+D on remote session: legacy runs first (proving activeInlineSession was settled!),
    // and new ALSO acts (Rule 2) via owner-routed callback.
    env.win.dispatchEvent(
      new FakeEvent("keydown", { key: "d", code: "KeyD", altKey: true, bubbles: true, cancelable: true }),
    );
    await sleep(40);
    assert.equal(
      legSaves.length,
      1,
      "Legacy copy must NOT be stuck after F2 cleanup — its Option+D listener must still execute",
    );
    assert.equal(newSaves.length, 1, "New copy must also persist via owner-routed callback (Rule 2)");
    assert.equal(newSaves[0]?.title, "d Beta Two");
  } finally {
    disposeLegacy?.();
    disposeNew?.();
    env.restoreGlobals();
  }
});

test("E16 rev 2 K2: two copies of new version (leader + standby) keep all shortcuts working on both hosts", async () => {
  newWeb.resetExplicitTitleSyncForTesting();
  const env = createFakeEnv({
    pathname: "/h/srv_hostB/workspace/wks_b",
    rowTestId: "sidebar-workspace-row-srv_hostB:wks_b",
    titleTestId: "sidebar-workspace-title-srv_hostB:wks_b",
    initialTitle: "Remote Work",
    sessions: {
      srv_hostA: { isLocal: true, workspaces: { wks_a: { id: "wks_a", title: "Local Work", pinnedAt: null } } },
      srv_hostB: { workspaces: { wks_b: { id: "wks_b", title: "Remote Work", pinnedAt: null } } },
    },
  });

  // Register TWO new-version (>= 1.9.8) copies in window-leader: hostA is leader, hostB is standby (no legacy!)
  const regA = registerWindowLeader({
    win: env.win as unknown as Window,
    version: "1.9.9",
    buildId: "build-002",
    onRoleChange: () => {},
  });
  const regB = registerWindowLeader({
    win: env.win as unknown as Window,
    version: "1.9.9",
    buildId: "build-001",
    onRoleChange: () => {},
  });

  const savedTitles: string[] = [];
  const savedPins: Array<{ ws?: string; pinned?: boolean }> = [];
  let jumpListCalls = 0;

  const dispose = newWeb.installDesktopRevealHelpers(
    {
      isEnabled: () => true,
      getOwnServerId: () => "srv_hostA",
      getFallbackWorkspaceId: () => "wks_b",
      onOpenTarget: async () => {},
      onCopyPath: async () => {},
      onRenameThread: async (title) => {
        savedTitles.push(title ?? "");
      },
      onToggleWorkspacePin: async (ws, pinned) => {
        savedPins.push({ ws, pinned });
        return { ok: true, workspaceId: ws, pinned };
      },
      onListJumpProjects: async () => {
        jumpListCalls += 1;
        return [];
      },
      onExecuteQuickJump: async () => null,
    },
    env.doc as never,
    env.win as never,
  );

  try {
    // All 3 shortcuts must execute on srv_hostB session even though status.registered.length === 2!
    env.win.dispatchEvent(
      new FakeEvent("keydown", { key: "d", code: "KeyD", altKey: true, bubbles: true, cancelable: true }),
    );
    env.win.dispatchEvent(
      new FakeEvent("keydown", { key: "p", code: "KeyP", metaKey: true, altKey: true, bubbles: true, cancelable: true }),
    );
    env.win.dispatchEvent(
      new FakeEvent("keydown", { key: "j", code: "KeyJ", metaKey: true, bubbles: true, cancelable: true }),
    );
    await sleep(60);

    assert.deepEqual(savedTitles, ["d Remote Work"], "Option+D must work when standby new copy exists");
    assert.equal(savedPins.length, 1, "Cmd+Option+P must work when standby new copy exists");
    assert.equal(savedPins[0]?.pinned, true);
    assert.equal(jumpListCalls, 1, "Cmd+J must work when standby new copy exists (K2)");
  } finally {
    dispose?.();
    regA.dispose();
    regB.dispose();
    env.restoreGlobals();
  }
});

test("E16 rev 2 K4: Delete on menu closed in microtask by legacy does NOT archive previously-clicked session A", async () => {
  newWeb.resetExplicitTitleSyncForTesting();
  const env = createFakeEnv({
    pathname: "/h/srv_hostA/workspace/wks_a",
    rowTestId: "sidebar-workspace-row-srv_hostA:wks_a",
    titleTestId: "sidebar-workspace-title-srv_hostA:wks_a",
    initialTitle: "Session A",
    sessions: {
      srv_hostA: {
        isLocal: true,
        workspaces: {
          wks_a: { id: "wks_a", title: "Session A" },
          wks_c: { id: "wks_c", title: "Session C" },
        },
      },
    },
  });

  const archivedByNew: string[] = [];
  const archivedByNativeMenu: string[] = [];

  // Simulate legacy running first: prevents default, clicks menu Archive, removes menu synchronously before new runs
  const legacyListener = (ev: FakeEvent) => {
    if (ev.key !== "Delete") return;
    const btn = env.doc.querySelector('[data-testid^="sidebar-workspace-menu-archive-"]');
    if (btn) {
      ev.preventDefault();
      btn.click();
    }
  };
  env.win.addEventListener("keydown", legacyListener, true);

  const disposeNew = newWeb.installDesktopRevealHelpers(
    {
      isEnabled: () => true,
      getOwnServerId: () => "srv_hostA",
      isOtherCopyPresent: () => true,
      getFallbackWorkspaceId: () => "wks_a",
      onOpenTarget: async () => {},
      onCopyPath: async () => {},
      onArchiveWorkspace: async (wsId) => {
        archivedByNew.push(String(wsId));
        return { ok: true };
      },
    },
    env.doc as never,
    env.win as never,
  );

  try {
    // 1. User previously clicked session A (within 30s)
    env.row.click();
    await sleep(10);

    // 2. User opens C's menu via keyboard (so lastSidebarDirectClickWsId is still wks_a)
    const menu = env.doc.createElement("div");
    menu.setAttribute("role", "menu");
    const pinItem = env.doc.createElement("div");
    pinItem.setAttribute("data-testid", "sidebar-workspace-menu-pin-srv_hostA:wks_c");
    const archiveItem = env.doc.createElement("div");
    archiveItem.setAttribute("data-testid", "sidebar-workspace-menu-archive-srv_hostA:wks_c");
    archiveItem.addEventListener("click", () => {
      archivedByNativeMenu.push("wks_c");
      menu.remove(); // Menu disappears before new copy executes!
    });
    menu.appendChild(pinItem);
    menu.appendChild(archiveItem);
    env.doc.body.appendChild(menu);
    pinItem.focus();

    // 3. Press Delete while focus is on menu item
    pinItem.dispatchEvent(
      new FakeEvent("keydown", { key: "Delete", code: "Delete", bubbles: true, cancelable: true }),
    );
    await sleep(30);

    assert.deepEqual(archivedByNativeMenu, ["wks_c"], "Native menu archives C once");
    assert.deepEqual(
      archivedByNew,
      [],
      "K4: New copy MUST see menu node in composedPath() and MUST NOT archive previously-clicked session A",
    );

    // 4. Without a menu, clicking A and pressing Delete still archives A normally!
    env.row.click();
    env.row.focus();
    env.row.dispatchEvent(
      new FakeEvent("keydown", { key: "Delete", code: "Delete", bubbles: true, cancelable: true }),
    );
    await sleep(30);
    assert.deepEqual(archivedByNew, ["wks_a"], "Direct click A + Delete must still archive A once");
  } finally {
    env.win.removeEventListener("keydown", legacyListener, true);
    disposeNew?.();
    env.restoreGlobals();
  }
});

test("E16 rev 2 K5, K8, K10 & disconnected host errors: pin store-confirm/fail, Cmd+J takeover, no false success", async () => {
  newWeb.resetExplicitTitleSyncForTesting();
  const sessionsState: Record<
    string,
    { isLocal?: boolean; workspaces: Record<string, { id: string; title: string; pinnedAt: string | null }> }
  > = {
    srv_hostA: {
      isLocal: true,
      workspaces: { wks_a: { id: "wks_a", title: "Local Alpha", pinnedAt: null } },
    },
    srv_hostB: {
      workspaces: { wks_b: { id: "wks_b", title: "Remote Beta", pinnedAt: null } },
    },
  };
  const env = createFakeEnv({
    pathname: "/h/srv_hostA/workspace/wks_a",
    rowTestId: "sidebar-workspace-row-srv_hostA:wks_a",
    titleTestId: "sidebar-workspace-title-srv_hostA:wks_a",
    initialTitle: "Local Alpha",
    sessions: sessionsState,
  });

  // --- K10: unrelated preventDefault() WITHOUT legacy must NOT block Pin or Cmd+J ---
  let unrelatedPreventActive = true;
  const unrelatedPrevent = (ev: FakeEvent) => {
    if (unrelatedPreventActive && (ev.code === "KeyP" || ev.code === "KeyJ")) {
      ev.preventDefault();
    }
  };
  env.win.addEventListener("keydown", unrelatedPrevent, true);

  const pinCalls: Array<{ ws?: string; pinned?: boolean }> = [];
  let failNextPin = false;
  let failNextRename = false;
  let failNextArchive = false;
  let ownJumpCalls = 0;

  const dispose = newWeb.installDesktopRevealHelpers(
    {
      isEnabled: () => true,
      getOwnServerId: () => "srv_hostA",
      isOtherCopyPresent: () => false,
      getFallbackWorkspaceId: () => "wks_a",
      onOpenTarget: async () => {},
      onCopyPath: async () => {},
      onRenameThread: async () => {
        if (failNextRename) throw new Error("Paseo host is disconnected: srv_hostB");
      },
      onToggleWorkspacePin: async (ws, pinned) => {
        pinCalls.push({ ws, pinned });
        if (failNextPin) {
          return { ok: false, workspaceId: ws, pinned: false, message: "Paseo host is disconnected: srv_hostB" };
        }
        return { ok: true, workspaceId: ws, pinned };
      },
      onArchiveWorkspace: async () => {
        if (failNextArchive) {
          return { ok: false, error: "Paseo host is disconnected: srv_hostB" } as unknown as { ok: boolean };
        }
        return { ok: true };
      },
      onListJumpProjects: async () => {
        ownJumpCalls += 1;
        return [
          {
            projectId: "p1",
            projectKey: "own-proj",
            projectName: "Own Project",
            projectRootPath: "/mock/own-proj",
            shortPath: "mock/own-proj",
            primaryWorkspaceTitle: "Local Alpha",
            workspaces: [],
          } as never,
        ];
      },
      onExecuteQuickJump: async () => null,
    },
    env.doc as never,
    env.win as never,
  );

  try {
    // K10: Pin and Quick Jump still fire even though an unrelated listener called preventDefault()
    env.win.dispatchEvent(
      new FakeEvent("keydown", { key: "p", code: "KeyP", metaKey: true, altKey: true, bubbles: true, cancelable: true }),
    );
    await sleep(30);
    assert.equal(pinCalls.length, 1, "K10: Pin must still run without legacy present");
    assert.equal(pinCalls[0]?.pinned, true);

    // K5: Store confirms pinned=true, then externally unpinned (pinnedAt=null) within 1s -> next press sends pinned=true (not false!)
    sessionsState.srv_hostA.workspaces.wks_a.pinnedAt = "2026-12-15T00:00:00Z";
    // Wait past dom-observer-bus 120ms throttle window and trigger a childList mutation (as Paseo does when moving row to Pinned)
    await sleep(140);
    const pinMarker = env.doc.createElement("div");
    env.doc.body.appendChild(pinMarker);
    pinMarker.remove();
    // Allow dom-observer-bus throttle + rAF callback to run even under heavy parallel npm test load
    await sleep(180);
    // Now externally unpinned
    sessionsState.srv_hostA.workspaces.wks_a.pinnedAt = null;
    env.win.dispatchEvent(
      new FakeEvent("keydown", { key: "p", code: "KeyP", metaKey: true, altKey: true, bubbles: true, cancelable: true }),
    );
    await sleep(30);
    assert.equal(pinCalls.length, 2);
    assert.equal(pinCalls[1]?.pinned, true, "K5: After store confirmation + external unpin, next toggle must pin=true");

    // K5 + Rule 1: Failed pin clears pending state and shows error (never success)
    newWeb.resetExplicitTitleSyncForTesting();
    sessionsState.srv_hostA.workspaces.wks_a.pinnedAt = null;
    failNextPin = true;
    env.win.dispatchEvent(
      new FakeEvent("keydown", { key: "p", code: "KeyP", metaKey: true, altKey: true, bubbles: true, cancelable: true }),
    );
    await sleep(30);
    assert.equal(pinCalls.length, 3);
    assert.equal(pinCalls[2]?.pinned, true);
    const toastAfterFailPin = env.doc.querySelector('[data-testid="paseo-finder-folder-drop-toast"]');
    assert.match(toastAfterFailPin?.textContent ?? "", /disconnected/i, "Failed pin must show error toast");
    // Retry immediately: because failed pin cleared pending, next press STILL tries pinned=true (not flipped to false!)
    failNextPin = false;
    env.win.dispatchEvent(
      new FakeEvent("keydown", { key: "p", code: "KeyP", metaKey: true, altKey: true, bubbles: true, cancelable: true }),
    );
    await sleep(30);
    assert.equal(pinCalls[3]?.pinned, true, "Failed pin must clear pending state so retry sends pinned=true");

    // Rule 1: Failed Option+D rolls back DOM and shows error toast (never success)
    failNextRename = true;
    env.win.dispatchEvent(
      new FakeEvent("keydown", { key: "d", code: "KeyD", altKey: true, bubbles: true, cancelable: true }),
    );
    await sleep(40);
    assert.equal(env.titleEl.textContent, "Local Alpha", "Failed Option+D must roll back title");
    const noticeAfterFailRename = env.doc.querySelector('[data-testid="paseo-finder-notice-toast"]');
    assert.match(noticeAfterFailRename?.textContent ?? "", /disconnected/i, "Failed Option+D must show error toast");
    failNextRename = false;

    // Rule 1: Failed Archive shows error toast (never "Session archived")
    failNextArchive = true;
    const archiveRes = await newWeb.archiveCurrentSidebarSession({
      doc: env.doc as never,
      win: env.win as never,
      lastClickedWsId: "wks_a",
      onArchiveWorkspace: async () => ({ ok: false, error: "Paseo host is disconnected: srv_hostB" }),
    });
    assert.equal(archiveRes.ok, false);
    const noticeAfterFailArchive = env.doc.querySelector('[data-testid="paseo-finder-notice-toast"]');
    assert.match(noticeAfterFailArchive?.textContent ?? "", /disconnected/i, "Failed archive must show error toast");
    assert.doesNotMatch(noticeAfterFailArchive?.textContent ?? "", /archived/i);

    // K10: Cmd+J runs even with unrelated preventDefault
    env.win.dispatchEvent(
      new FakeEvent("keydown", { key: "j", code: "KeyJ", metaKey: true, bubbles: true, cancelable: true }),
    );
    await sleep(40);
    assert.equal(ownJumpCalls, 1, "K10: Cmd+J must still open without legacy present");
  } finally {
    unrelatedPreventActive = false;
    env.win.removeEventListener("keydown", unrelatedPrevent, true);
    dispose?.();
    env.restoreGlobals();
  }
});

test("E16 rev 2 K8 (Cmd+J): legacy-first on our session closes legacy modal and opens ours", async () => {
  newWeb.resetExplicitTitleSyncForTesting();
  const env = createFakeEnv({
    pathname: "/h/srv_hostA/workspace/wks_a",
    rowTestId: "sidebar-workspace-row-srv_hostA:wks_a",
    titleTestId: "sidebar-workspace-title-srv_hostA:wks_a",
    initialTitle: "Local Alpha",
    sessions: {
      srv_hostA: { isLocal: true, workspaces: { wks_a: { id: "wks_a", title: "Local Alpha" } } },
    },
  });

  // Simulate legacy mounting its own Quick Jump modal on Cmd+J before our copy runs
  const legacyListener = (ev: FakeEvent) => {
    if (ev.metaKey && ev.key.toLowerCase() === "j") {
      ev.preventDefault();
      const legModal = env.doc.createElement("div");
      legModal.setAttribute("data-testid", "paseo-finder-quick-jump-modal");
      legModal.setAttribute("data-origin", "legacy-remote");
      env.doc.body.appendChild(legModal);
    }
  };
  env.win.addEventListener("keydown", legacyListener, true);

  let ownJumpCalls = 0;
  const dispose = newWeb.installDesktopRevealHelpers(
    {
      isEnabled: () => true,
      getOwnServerId: () => "srv_hostA",
      isOtherCopyPresent: () => true,
      getFallbackWorkspaceId: () => "wks_a",
      onOpenTarget: async () => {},
      onCopyPath: async () => {},
      onListJumpProjects: async () => {
        ownJumpCalls += 1;
        return [
          {
            projectId: "proj_own",
            projectKey: "own-project",
            projectName: "Own Host Project",
            projectRootPath: "/mock/own-project",
            shortPath: "mock/own-project",
            primaryWorkspaceTitle: "Local Alpha",
            workspaces: [],
          } as never,
        ];
      },
      onExecuteQuickJump: async () => null,
    },
    env.doc as never,
    env.win as never,
  );

  try {
    env.win.dispatchEvent(
      new FakeEvent("keydown", { key: "j", code: "KeyJ", metaKey: true, bubbles: true, cancelable: true }),
    );
    await sleep(60);

    assert.equal(ownJumpCalls, 1, "K8: Must fetch our own host's project list");
    const modals = env.doc.querySelectorAll('[data-testid="paseo-finder-quick-jump-modal"]');
    assert.equal(modals.length, 1, "K8: Must leave exactly 1 Quick Jump modal on screen");
    assert.notEqual(
      modals[0].getAttribute("data-origin"),
      "legacy-remote",
      "K8: Remaining modal must be ours, not legacy's remote modal",
    );
  } finally {
    env.win.removeEventListener("keydown", legacyListener, true);
    dispose?.();
    env.restoreGlobals();
  }
});

test("E16 rev 2 E17 (double-click rename): legacy-first leaves single new-owned input, settles legacy, saves to owner", async () => {
  const legacyDir = resolveLegacy900Dir();
  if (!legacyDir) return;
  const legacyWeb = (await import(pathToFileURL(path.join(legacyDir, "client", "web.ts")).href)) as typeof newWeb;

  newWeb.resetExplicitTitleSyncForTesting();
  const env = createFakeEnv({
    pathname: "/h/srv_hostA/workspace/wks_a",
    rowTestId: "sidebar-workspace-row-srv_hostA:wks_a",
    titleTestId: "sidebar-workspace-title-srv_hostA:wks_a",
    initialTitle: "Alpha One",
    sessions: {
      srv_hostA: { isLocal: true, workspaces: { wks_a: { id: "wks_a", title: "Alpha One" } } },
    },
  });

  const legSaves: string[] = [];
  const newSaves: string[] = [];

  // Legacy registered first
  const disposeLegacy = legacyWeb.installDesktopRevealHelpers(
    {
      isEnabled: () => true,
      getFallbackWorkspaceId: () => undefined,
      onOpenTarget: async () => {},
      onCopyPath: async () => {},
      onRenameThread: async (title) => {
        legSaves.push(title ?? "");
      },
    },
    env.doc as never,
    env.win as never,
  );
  const disposeNew = newWeb.installDesktopRevealHelpers(
    {
      isEnabled: () => true,
      getOwnServerId: () => "srv_hostA",
      isOtherCopyPresent: () => true,
      getFallbackWorkspaceId: () => undefined,
      onOpenTarget: async () => {},
      onCopyPath: async () => {},
      onRenameThread: async (title) => {
        newSaves.push(title ?? "");
      },
    },
    env.doc as never,
    env.win as never,
  );

  try {
    // Simulate real browser double-click sequence: click#1 -> click#2 (rapid 2nd click) -> dblclick
    env.titleEl.dispatchEvent(new FakeEvent("click", { button: 0, clientX: 20, clientY: 16, bubbles: true, cancelable: true }));
    await sleep(40);
    env.titleEl.dispatchEvent(new FakeEvent("click", { button: 0, clientX: 20, clientY: 16, bubbles: true, cancelable: true }));
    env.titleEl.dispatchEvent(new FakeEvent("dblclick", { button: 0, clientX: 20, clientY: 16, bubbles: true, cancelable: true }));
    await sleep(30);

    const inputs = env.doc.querySelectorAll('[data-testid="paseo-finder-inline-rename-input"]');
    assert.equal(inputs.length, 1, "E17: Double-click must mount exactly ONE inline rename input");

    // Type new name and press Enter
    inputs[0].value = "Alpha Renamed";
    inputs[0].dispatchEvent(new FakeEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await sleep(60);

    assert.deepEqual(newSaves, ["Alpha Renamed"], "E17: New copy must save renamed title to owner");
    assert.deepEqual(legSaves, [], "E17: Legacy copy must NOT save after being cleaned up & settled");
  } finally {
    disposeLegacy?.();
    disposeNew?.();
    env.restoreGlobals();
  }
});

test("E16 Rule 5 + K12 runtime: >2 reverts in 1s drops hold, records web:title-hold flap, and resyncs store title after 3.5s", async () => {
  newWeb.resetExplicitTitleSyncForTesting();
  resetDomObserverBusForTests();

  const env = createFakeEnv({
    pathname: "/h/srv_hostA/workspace/wks_hold",
    rowTestId: "sidebar-workspace-row-srv_hostA:wks_hold",
    titleTestId: "sidebar-workspace-title-srv_hostA:wks_hold",
    initialTitle: "Original Hold Title",
    sessions: {
      srv_hostA: {
        isLocal: true,
        workspaces: { wks_hold: { id: "wks_hold", title: "Original Hold Title" } },
      },
    },
  });

  const dispose = newWeb.installDesktopRevealHelpers(
    {
      isEnabled: () => true,
      getOwnServerId: () => "srv_hostA",
      getFallbackWorkspaceId: () => "wks_hold",
      onOpenTarget: async () => {},
      onCopyPath: async () => {},
    },
    env.doc as never,
    env.win as never,
  );

  try {
    newWeb.synchronizeWorkspaceTitleDom(env.doc as never, env.win as never, "wks_hold", "d Original Hold Title");
    assert.ok(newWeb.getActiveExplicitTitleSync(env.win as never));

    // Three spaced reverts within 1s (>120ms apart for dom-observer-bus throttle)
    for (let i = 0; i < 3; i += 1) {
      env.titleEl.textContent = "Stuck Legacy Title";
      await sleep(160);
    }

    assert.equal(newWeb.getActiveExplicitTitleSync(env.win as never), null, "Title hold must drop after 3rd revert");
    const snap = getFlapAggregate(env.win as unknown as Window);
    assert.ok(
      (snap.last10mBySurface[TITLE_HOLD_MONITORED_SURFACE] ?? 0) >= 1,
      `Expected >= 1 flap recorded on ${TITLE_HOLD_MONITORED_SURFACE}`,
    );

    // K12: After 3.5s, DOM must be resynced once from useSessionStore ("Original Hold Title") without reopening hold!
    assert.equal(env.titleEl.textContent, "Stuck Legacy Title");
    await sleep(TITLE_HOLD_POST_DROP_RESYNC_MS + 150);
    assert.equal(
      env.titleEl.textContent,
      "Original Hold Title",
      "K12: DOM must resync from store once after 3.5s",
    );
    assert.equal(
      newWeb.getActiveExplicitTitleSync(env.win as never),
      null,
      "K12: Post-drop resync must NOT restart activeExplicitTitleSync",
    );
  } finally {
    dispose?.();
    env.restoreGlobals();
  }
});

// ===========================================================================
// 3. E16 Rule 6 + Rule 1 static invariants (K9 Settings row & index.client.tsx)
// ===========================================================================

test("E16 rev 2 Rule 1 & Rule 6 (K9): Settings displays own-host ID with statusDanger fallback; index.client.tsx uses ownerSaver everywhere", () => {
  // K9: Settings Window stability row
  const settingsSrc = fs.readFileSync(path.join(PLUGIN_ROOT, "client", "settings-screen.tsx"), "utf8");
  assert.ok(
    settingsSrc.includes('testID="window-stability-own-host-id"'),
    "K9: Settings Window stability must render window-stability-own-host-id row",
  );
  assert.ok(
    settingsSrc.includes("getOwnHostServerId()") && settingsSrc.includes("theme.colors.statusDanger"),
    "K9: Settings row must read getOwnHostServerId() and style unreadable state with theme.colors.statusDanger",
  );
  assert.ok(
    settingsSrc.includes("not readable") && settingsSrc.includes("不可读"),
    "K9: Settings row must expose clear unreadable state in EN and ZH",
  );

  // Rule 1: Verify index.client.tsx does NOT bypass ownerSaver with bare client.paseo.workspaces.ref(...).setTitle/archive
  const indexSrc = fs.readFileSync(path.join(PLUGIN_ROOT, "index.client.tsx"), "utf8");
  const sf = ts.createSourceFile("index.client.tsx", indexSrc, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const directBypasses: string[] = [];
  let insideOwnerSaverFn = 0;

  const visit = (node: ts.Node) => {
    const isSaver =
      ts.isFunctionDeclaration(node) && node.name?.text === "createOwnerWorkspaceSaver";
    if (isSaver) insideOwnerSaverFn += 1;

    if (insideOwnerSaverFn === 0 && ts.isCallExpression(node)) {
      const exprText = node.expression.getText(sf);
      if (
        /\bclient\.paseo\.workspaces\.ref\([^)]*\)\.(setTitle|setPinned|archive)\b/.test(exprText) ||
        /\bgetPaseoClient\([^)]*\)\.workspaces\.ref\([^)]*\)\.(setTitle|setPinned|archive)\b/.test(exprText)
      ) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        directBypasses.push(`index.client.tsx:${line}: ${exprText}`);
      }
    }
    ts.forEachChild(node, visit);
    if (isSaver) insideOwnerSaverFn -= 1;
  };
  visit(sf);

  assert.deepEqual(
    directBypasses,
    [],
    `Rule 1 violation: title/pin/archive mutations outside createOwnerWorkspaceSaver:\n${directBypasses.join("\n")}`,
  );
  assert.ok(
    indexSrc.includes("getPaseoClient(serverId)") && indexSrc.includes("plan.useGetPaseoClient"),
    "Rule 1: index.client.tsx must route remote-owned sessions via getPaseoClient(owner)",
  );
});

// ===========================================================================
// 4. E16 Rule 7 Gate (TypeScript Compiler AST):
//    - Scans ALL addEventListener / addEventListener?. calls for keydown & keyup
//      (any target variable name, multi-line, inline handlers).
//    - Reports unresolved targets and unresolved dynamic event names.
//    - Audits every session-acting branch inside client/web.ts onKeyDownCapture
//      to ensure it calls the shared ownership helper, checks shouldAct, and
//      applies event guards before acting.
//    - Includes dedicated negative tests for all 7 evasion forms from review §5.
// ===========================================================================

interface KeyboardListenerAuditEntry {
  file: string;
  eventType: "keydown" | "keyup";
  handler: string;
  actsOnSession: boolean;
  usesHelper: boolean;
  reason: string;
}

const GLOBAL_KEYBOARD_AUDIT_REGISTRY: readonly KeyboardListenerAuditEntry[] = [
  {
    file: "client/web.ts",
    eventType: "keydown",
    handler: "onKeyDownCapture",
    actsOnSession: true,
    usesHelper: true,
    reason: "Uses shared resolveSessionShortcutOwnership + decideSessionShortcutAction + applySessionShortcutEventGuards on every session branch.",
  },
  {
    file: "client/web.ts",
    eventType: "keydown",
    handler: "onBarKeyDown",
    actsOnSession: true,
    usesHelper: false,
    reason: "Transient digit shortcut listener mounted only while our own Quick Labels Bar is open (already gated by Cmd+L ownership) and calls stopImmediatePropagation().",
  },
  {
    file: "client/web.ts",
    eventType: "keydown",
    handler: "<inline>",
    actsOnSession: false,
    usesHelper: false,
    reason: "Passive read-only `/` key observer on window (`targetObj`) triggering stale-while-revalidate slash catalog refresh; does not mutate sessions or stop propagation.",
  },
  {
    file: "client/swarm-workflow-web.ts",
    eventType: "keydown",
    handler: "onDocumentKeyDownCapture",
    actsOnSession: false,
    usesHelper: false,
    reason: "Intercepts bare /swarm-board Enter in composer textarea to open local Swarm UI panel; no host mutation RPC.",
  },
  {
    file: "client/smart-copy-web.ts",
    eventType: "keydown",
    handler: "onKeyDownCapture",
    actsOnSession: false,
    usesHelper: false,
    reason: "Read-only clipboard copy of chat selection/message; both copies copy the same selection with no host mutation.",
  },
  {
    file: "client/sidebar-child-sessions-web.ts",
    eventType: "keydown",
    handler: "onKey",
    actsOnSession: false,
    usesHelper: false,
    reason: "Transient Escape-only dismiss handler while own context menu popup is mounted.",
  },
  {
    file: "client/sidebar-main-session-click-web.ts",
    eventType: "keydown",
    handler: "onKeyDown",
    actsOnSession: false,
    usesHelper: false,
    reason: "Capture-phase Enter/Space handler scoped strictly to sidebar-workspace-row-* to focus the main session tab in local useWorkspaceLayoutStore before Paseo navigates; deduplicated across copies via Symbol.for event guard with zero host mutation RPC.",
  },
  {
    file: "client/thread-search-web.ts",
    eventType: "keydown",
    handler: "onEsc",
    actsOnSession: false,
    usesHelper: false,
    reason: "Transient Escape-only dismiss handler while past-thread preview drawer is mounted.",
  },
  {
    file: "client/thread-search-web.ts",
    eventType: "keydown",
    handler: "onKey",
    actsOnSession: false,
    usesHelper: false,
    reason: "Transient Escape-only dismiss handler while past-thread search modal is mounted.",
  },
  {
    file: "client/move-thread-web.ts",
    eventType: "keydown",
    handler: "onModalWinKeydown",
    actsOnSession: false,
    usesHelper: false,
    reason: "Transient modal navigation handler active only while Move Thread dialog is open.",
  },
  {
    file: "client/move-thread-web.ts",
    eventType: "keydown",
    handler: "onKeyDown",
    actsOnSession: true,
    usesHelper: false,
    reason: "Option+M Move Thread modal is absent in legacy 900c50c, calls stopImmediatePropagation(), and runs on elected window leader only.",
  },
  {
    file: "client/commit-origin-web.ts",
    eventType: "keydown",
    handler: "handleDocumentPillEvent",
    actsOnSession: false,
    usesHelper: false,
    reason: "E10-isolated Enter/Space handler scoped strictly to own BOUND_ATTR pill with stopImmediatePropagation(); read-only navigation.",
  },
  {
    file: "client/image-zoom-web.ts",
    eventType: "keydown",
    handler: "onKeyDown",
    actsOnSession: false,
    usesHelper: false,
    reason: "Read-only image viewport zoom keys (=/-/0/1) active only when image viewport is hovered or focused.",
  },
  {
    file: "client/multi-model-race-web.ts",
    eventType: "keydown",
    handler: "onKeyDown#1",
    actsOnSession: false,
    usesHelper: false,
    reason: "Transient Escape-only dismiss handler while Multi-Model Race modal is open.",
  },
  {
    file: "client/multi-model-race-web.ts",
    eventType: "keydown",
    handler: "onKeyDown#2",
    actsOnSession: true,
    usesHelper: false,
    reason: "Cmd+Shift+M launcher modal exists in legacy 900c50c; outside E16 scope and tracked as follow-up in docs/t-196-e16-shortcuts.md.",
  },
  {
    file: "client/quote-reply-web.ts",
    eventType: "keydown",
    handler: "onKeyDownCapture",
    actsOnSession: true,
    usesHelper: false,
    reason: "Folds quote-reply tray into composer on Enter without duplicating: writes a versioned in-flight backup (saveInFlight) and removes the quotes from shared tray storage (takeFromTray) before any later listener runs, skips folding when composerAlreadyHasQuotePrefix detects another copy already folded them (holding them out of quick follow-up sends and clearing the tray once sent), and restores quotes only on failed/dropped sends or orphaned backups.",
  },
  {
    file: "client/quote-reply-web.ts",
    eventType: "keydown",
    handler: "onKeyDownEscape",
    actsOnSession: false,
    usesHelper: false,
    reason: "Escape-only dismiss handler for floating quote-reply toolbar.",
  },
  {
    file: "client/quote-reply-web.ts",
    eventType: "keyup",
    handler: "onKeyUp",
    actsOnSession: false,
    usesHelper: false,
    reason: "Read-only keyup selection check that shows/hides the floating quote-reply toolbar; does not mutate session state.",
  },
  {
    file: "client/model-quick-switch-web.ts",
    eventType: "keydown",
    handler: "onKeyDown",
    actsOnSession: false,
    usesHelper: false,
    reason: "Opens native model selector popover and maps digit choice with stopImmediatePropagation(); pure native UI picker.",
  },
  {
    file: "client/sidebar-grouping-shortcut-web.ts",
    eventType: "keydown",
    handler: "onKeyDown",
    actsOnSession: false,
    usesHelper: false,
    reason: "Window-wide sidebar grouping layout toggle with stopImmediatePropagation(); does not act on a session.",
  },
  {
    file: "client/doc-preview-web.ts",
    eventType: "keydown",
    handler: "onKeyDown",
    actsOnSession: false,
    usesHelper: false,
    reason: "Read-only Spacebar pan toggle inside Document Inspector pane.",
  },
  {
    file: "client/doc-preview-web.ts",
    eventType: "keyup",
    handler: "onKeyUp",
    actsOnSession: false,
    usesHelper: false,
    reason: "Read-only Spacebar keyup release for Document Inspector pan mode; does not mutate session state.",
  },
  {
    file: "client/schedule-runs-web.ts",
    eventType: "keydown",
    handler: "onKeyDown",
    actsOnSession: false,
    usesHelper: false,
    reason: "Transient Escape-only dismiss handler while Schedule Runs drawer is open.",
  },
  {
    file: "client/schedule-runs-web.ts",
    eventType: "keydown",
    handler: "onGlobalShortcut",
    actsOnSession: false,
    usesHelper: false,
    reason: "Window-wide Cmd+Shift+H drawer toggle and / or Cmd+F filter focus on Schedules page; when coexisting with legacy 900c50c both copies toggle the drawer once, without mutating session data.",
  },
  {
    file: "client/project-picker-shortcut-web.ts",
    eventType: "keydown",
    handler: "onKeyDown",
    actsOnSession: false,
    usesHelper: false,
    reason: "Opens native project picker popover and maps digit pick; pure UI picker, does not mutate a session.",
  },
  {
    file: "client/markdown-link-web.ts",
    eventType: "keydown",
    handler: "cancelRecenter",
    actsOnSession: false,
    usesHelper: false,
    reason: "Passive read-only listener canceling post-layout preview scroll recentering on any keypress.",
  },
  {
    file: "client/dictation-guard-web.ts",
    eventType: "keydown",
    handler: "onKeyDown",
    actsOnSession: false,
    usesHelper: false,
    reason: "Local dictation overlay stop-key guard with stopImmediatePropagation(); clicks native Insert button only.",
  },
  {
    file: "client/subagents-tree-web.ts",
    eventType: "keydown",
    handler: "onKeyDown",
    actsOnSession: false,
    usesHelper: false,
    reason: "Escape drawer close and Cmd+Shift+B read-only Subagents drawer toggle; when coexisting with legacy 900c50c both copies execute the UI toggle once, without mutating session data.",
  },
  {
    file: "client/session-lineage-web.ts",
    eventType: "keydown",
    handler: "onPromptModalKeyDown",
    actsOnSession: false,
    usesHelper: false,
    reason: "Transient Escape-only dismiss handler while System Prompt modal is open.",
  },
  {
    file: "client/session-lineage-web.ts",
    eventType: "keydown",
    handler: "onKeyDown",
    actsOnSession: false,
    usesHelper: false,
    reason: "Cmd+[ / Cmd+Shift+Up read-only parent/breadcrumb navigation; when legacy runs first both copies may jump once (two levels) without mutating session data.",
  },
  {
    file: "client/media-player-web.ts",
    eventType: "keydown",
    handler: "onKeyDown",
    actsOnSession: false,
    usesHelper: false,
    reason: "Read-only playback controls (Space/k/j/l/m/Arrows) scoped to focused media player element.",
  },
  {
    file: "client/intake-decisions-web.ts",
    eventType: "keydown",
    handler: "onModalKeyDown",
    actsOnSession: false,
    usesHelper: false,
    reason: "Transient modal selection navigation active only while Intake Decisions drawer is open (no submit).",
  },
  {
    file: "client/intake-decisions-web.ts",
    eventType: "keydown",
    handler: "onKeyDown",
    actsOnSession: false,
    usesHelper: false,
    reason: "Window-wide Intake Decisions drawer toggle; when coexisting with legacy 900c50c both copies execute the UI toggle once, without mutating session data.",
  },
  {
    file: "client/new-workspace-dedupe-web.ts",
    eventType: "keydown",
    handler: "onKeyDownCapture",
    actsOnSession: false,
    usesHelper: false,
    reason: "Enter double-submit guard active only on /new composer; deduplication guard itself.",
  },
  {
    file: "client/entity-link-web.ts",
    eventType: "keydown",
    handler: "onKeyDown",
    actsOnSession: false,
    usesHelper: false,
    reason: "Escape menu dismiss and E10-isolated Enter/Space navigation on own entity pill with stopImmediatePropagation().",
  },
  {
    file: "client/settings-search-web.ts",
    eventType: "keydown",
    handler: "onKeyDown",
    actsOnSession: false,
    usesHelper: false,
    reason: "Read-only Cmd+F focus shortcut for Settings sidebar search input.",
  },
  {
    file: "client/model-routing-web.ts",
    eventType: "keydown",
    handler: "onKeyDown",
    actsOnSession: false,
    usesHelper: false,
    reason: "Transient Escape-only dismiss handler while Model Routing modal is open.",
  },
  {
    file: "client/settings-screen.tsx",
    eventType: "keydown",
    handler: "onCapture#1",
    actsOnSession: false,
    usesHelper: false,
    reason: "Settings UI keybinding recorder active only while recording a custom shortcut chord.",
  },
  {
    file: "client/settings-screen.tsx",
    eventType: "keydown",
    handler: "onCapture#2",
    actsOnSession: false,
    usesHelper: false,
    reason: "Settings UI keybinding recorder active only while recording a custom shortcut chord.",
  },
  {
    file: "client/settings-screen.tsx",
    eventType: "keydown",
    handler: "onCapture#3",
    actsOnSession: false,
    usesHelper: false,
    reason: "Settings UI keybinding recorder active only while recording a custom shortcut chord.",
  },
  {
    file: "client/move-thread-settings-section.tsx",
    eventType: "keydown",
    handler: "onCapture",
    actsOnSession: false,
    usesHelper: false,
    reason: "Settings UI keybinding recorder active only while recording a custom Move Thread shortcut chord.",
  },
];

interface ScannedKeyboardSite {
  file: string;
  line: number;
  eventType: "keydown" | "keyup";
  receiver: string;
  handler: string;
  /** Session-acting call names found inside this listener's handler body (R9 #4). */
  sessionCalls: string[];
}

interface UnresolvedKeyboardSite {
  file: string;
  line: number;
  reason: "unresolved-target" | "unresolved-event-name";
  detail: string;
}

interface AstKeyboardScanResult {
  globals: ScannedKeyboardSite[];
  localElementCount: number;
  unresolved: UnresolvedKeyboardSite[];
}

function unwrapTsExpr(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (true) {
    if (
      ts.isParenthesizedExpression(cur) ||
      ts.isAsExpression(cur) ||
      ts.isNonNullExpression(cur) ||
      ts.isTypeAssertionExpression(cur)
    ) {
      cur = cur.expression;
    } else {
      return cur;
    }
  }
}

const KNOWN_NON_KEY_LOOP_EVENTS = new Set([
  "click",
  "dblclick",
  "mousedown",
  "mouseup",
  "mousemove",
  "pointerdown",
  "pointerup",
  "pointermove",
  "wheel",
  "scroll",
  "touchstart",
  "touchmove",
  "touchend",
  "dragenter",
  "dragover",
  "dragleave",
  "dragend",
  "drop",
]);

const SESSION_ACTING_CALL_NAMES = new Set([
  "triggerRunScheduleNow",
  "onOpenTarget",
  "toggleActiveWorkspacePin",
  "startInlineRename",
  "showQuickThreadMetadataBar",
  "toggleCurrentSessionDone",
  "archiveCurrentSidebarSession",
  "openQuickWorkspaceSwitcherModal",
  "onArchiveWorkspace",
  "onRenameThread",
  "onToggleWorkspacePin",
  "onToggleLabel",
  "onDeleteLabel",
  "onExecuteQuickJump",
  "onListJumpProjects",
]);

const NON_HELPER_FORBIDDEN_SESSION_CALLS = new Set([
  ...SESSION_ACTING_CALL_NAMES,
  "setTitle",
  "setPinned",
  "archive",
  "archiveWorkspace",
  "setWorkspacePinned",
]);

const ROOT_ELEMENT_SELECTOR_RE =
  /\b(?:getElementById\s*\(\s*["'`](?:root|app|__next|main)["'`]\s*\)|querySelector\s*(?:<[^>]*>)?\s*\(\s*["'`](?:#root|#app|#__next|#main|body|html|\[data-app-root\])["'`]\s*\))/;

/**
 * R9 #1: Recursively lists all `.ts` / `.tsx` files under `subdir` (POSIX-normalized relative paths).
 */
function listTsFilesRecursive(rootDir: string, subdir: string): string[] {
  const fullStart = path.join(rootDir, subdir);
  if (!fs.existsSync(fullStart)) return [];
  const results: string[] = [];
  const walk = (absDir: string, relPrefix: string) => {
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const absPath = path.join(absDir, entry.name);
      const relPath = `${relPrefix}/${entry.name}`;
      if (entry.isDirectory()) {
        walk(absPath, relPath);
      } else if (entry.isFile() && (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx"))) {
        results.push(relPath);
      }
    }
  };
  walk(fullStart, subdir);
  return results;
}

function collectStringConstants(rootDir: string): Map<string, string> {
  const map = new Map<string, string>();
  const aliases: Array<[string, string]> = [];
  const files: string[] = [
    ...listTsFilesRecursive(rootDir, "client"),
    ...listTsFilesRecursive(rootDir, "shared"),
  ];
  for (const relPath of files) {
    const filePath = path.join(rootDir, relPath);
    const src = fs.readFileSync(filePath, "utf8");
    const sf = ts.createSourceFile(
      filePath,
      src,
      ts.ScriptTarget.Latest,
      true,
      filePath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    const visit = (n: ts.Node) => {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
        const init = unwrapTsExpr(n.initializer);
        if (ts.isStringLiteral(init) || ts.isNoSubstitutionTemplateLiteral(init)) {
          map.set(n.name.text, init.text);
        } else if (ts.isIdentifier(init)) {
          aliases.push([n.name.text, init.text]);
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  // Resolve identifier-to-identifier constant re-exports (e.g. `const A = B`)
  for (let pass = 0; pass < 3; pass += 1) {
    for (const [alias, target] of aliases) {
      if (!map.has(alias) && map.has(target)) {
        map.set(alias, map.get(target)!);
      }
    }
  }
  return map;
}

function collectSessionCallsInNode(root: ts.Node | null | undefined, forbidden: ReadonlySet<string>): string[] {
  if (!root) return [];
  const found = new Set<string>();
  const walk = (n: ts.Node) => {
    if (ts.isCallExpression(n)) {
      const callee = unwrapTsExpr(n.expression);
      const name = ts.isIdentifier(callee)
        ? callee.text
        : ts.isPropertyAccessExpression(callee)
          ? callee.name.text
          : "";
      if (name && forbidden.has(name)) {
        found.add(name);
      }
    }
    ts.forEachChild(n, walk);
  };
  walk(root);
  return Array.from(found).sort();
}

function findHandlerBodyForListenerArg(
  sf: ts.SourceFile,
  callNode: ts.Node,
  arg1: ts.Expression | undefined,
): ts.Node | null {
  if (!arg1) return null;
  const unwrapped = unwrapTsExpr(arg1);
  if (ts.isArrowFunction(unwrapped) || ts.isFunctionExpression(unwrapped)) {
    return unwrapped.body;
  }
  if (!ts.isIdentifier(unwrapped)) return null;
  const targetName = unwrapped.text;
  const callPos = callNode.getStart(sf);

  // Collect all declarations / assignments to `targetName` that resolve to a function body,
  // preferring the closest one preceding `callNode` inside the nearest enclosing lexical scope.
  const searchInScope = (scopeRoot: ts.Node): ts.Node | null => {
    let bestBefore: { pos: number; body: ts.Node } | null = null;
    let bestAny: { pos: number; body: ts.Node } | null = null;
    const visit = (n: ts.Node) => {
      let body: ts.Node | null = null;
      let pos = n.getStart(sf);
      if (ts.isFunctionDeclaration(n) && n.name?.text === targetName && n.body) {
        body = n.body;
      } else if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === targetName && n.initializer) {
        const init = unwrapTsExpr(n.initializer);
        if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
          body = init.body;
        }
      } else if (
        ts.isBinaryExpression(n) &&
        n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isIdentifier(n.left) &&
        n.left.text === targetName
      ) {
        const rhs = unwrapTsExpr(n.right);
        if (ts.isArrowFunction(rhs) || ts.isFunctionExpression(rhs)) {
          body = rhs.body;
        }
      }
      if (body) {
        if (pos <= callPos && (!bestBefore || pos > bestBefore.pos)) {
          bestBefore = { pos, body };
        }
        if (!bestAny || Math.abs(pos - callPos) < Math.abs(bestAny.pos - callPos)) {
          bestAny = { pos, body };
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(scopeRoot);
    const resolvedBefore = bestBefore as { pos: number; body: ts.Node } | null;
    const resolvedAny = bestAny as { pos: number; body: ts.Node } | null;
    return resolvedBefore?.body ?? resolvedAny?.body ?? null;
  };

  let cur: ts.Node | undefined = callNode.parent;
  while (cur) {
    if (ts.isBlock(cur) || ts.isSourceFile(cur)) {
      const found = searchInScope(cur);
      if (found) return found;
    }
    cur = cur.parent;
  }
  return searchInScope(sf);
}

function scanKeyboardListenersInSource(
  relPath: string,
  src: string,
  knownStringConstants: ReadonlyMap<string, string> = new Map(),
): AstKeyboardScanResult {
  const sf = ts.createSourceFile(
    relPath,
    src,
    ts.ScriptTarget.Latest,
    true,
    relPath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );

  // Collect AST-verified local DOM elements vs global Window/Document/Root bindings.
  // Never guess local vs global by arbitrary variable naming so renamed window vars (`hostWin`)
  // are surfaced as `unresolved-target` instead of silently ignored!
  const verifiedLocalEls = new Set<string>();
  const verifiedGlobals = new Set<string>(["window", "document", "globalThis"]);
  const localElementArrayVars = new Set<string>();
  const localStringConsts = new Map<string, string>(knownStringConstants);

  // Detect helper wrappers like `function listenDom(target, type, handler) { target.addEventListener(type, ...); }`
  // and resolve all call sites to those wrappers so dynamic wrapper params never hide keyboard listeners!
  const wrapperFns = new Map<string, { targetParamIdx: number; typeParamIdx: number; handlerParamIdx: number }>();

  // R9 #2: `document.body`, `document.documentElement`, and app root elements (`#root`, `#app`, etc.)
  // are global keyboard targets — never classify them as local elements!
  const isRootOrBodyInit = (initText: string): boolean =>
    /(?:\b(?:document|doc)\s*\.\s*(?:body|documentElement)\b|\.(?:body|documentElement)\b)/.test(initText) ||
    ROOT_ELEMENT_SELECTOR_RE.test(initText);

  const isElementInit = (initText: string): boolean =>
    !isRootOrBodyInit(initText) &&
    /\b(createElement|querySelector|getElementById|closest)\s*(?:<[^>]*>)?\s*\(/.test(initText);

  const isGlobalInit = (initText: string): boolean =>
    isRootOrBodyInit(initText) ||
    /\b(getWebWindow|resolveExplicitWebWindow)\s*\(/.test(initText) ||
    /\b(window|document|globalThis)\b/.test(initText) ||
    /\.(defaultView|ownerDocument|document)\b/.test(initText);

  const isElementType = (typeText: string): boolean =>
    /\b(MinimalElement|HTMLElement|HTMLInputElement|HTMLTextAreaElement|HTMLButtonElement|HTMLDivElement|HTMLSpanElement|HTMLAnchorElement|SVGElement|Element)\b/.test(
      typeText,
    ) && !/\b(Window|Document|MinimalWindow|MinimalDocument)\b/.test(typeText);

  const isGlobalType = (typeText: string): boolean =>
    /\b(Window|Document|MinimalWindow|MinimalDocument|ThreadHistoryWindow|ThreadHistoryDocument)\b/.test(
      typeText,
    );

  // Pass 1: collect variable/parameter declarations, import aliases, string literals, and addEventListener wrappers
  const collectBindings = (node: ts.Node) => {
    if (ts.isImportSpecifier(node) && node.propertyName) {
      const origName = node.propertyName.text;
      const localName = node.name.text;
      if (localStringConsts.has(origName)) {
        localStringConsts.set(localName, localStringConsts.get(origName)!);
      }
    }
    if (ts.isFunctionDeclaration(node) && node.name && node.body) {
      const paramNames = node.parameters.map((p) => (ts.isIdentifier(p.name) ? p.name.text : ""));
      const findWrappedCall = (inner: ts.Node) => {
        if (ts.isCallExpression(inner)) {
          const callee = unwrapTsExpr(inner.expression);
          if (ts.isPropertyAccessExpression(callee) && callee.name.text === "addEventListener") {
            const recv = unwrapTsExpr(callee.expression);
            const a0 = inner.arguments[0];
            const a1 = inner.arguments[1];
            if (ts.isIdentifier(recv) && a0 && ts.isIdentifier(a0)) {
              const targetParamIdx = paramNames.indexOf(recv.text);
              const typeParamIdx = paramNames.indexOf(a0.text);
              const handlerParamIdx = a1 && ts.isIdentifier(a1) ? paramNames.indexOf(a1.text) : -1;
              if (targetParamIdx >= 0 && typeParamIdx >= 0) {
                wrapperFns.set(node.name!.text, { targetParamIdx, typeParamIdx, handlerParamIdx });
              }
            }
          }
        }
        ts.forEachChild(inner, findWrappedCall);
      };
      findWrappedCall(node.body);
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      const name = node.name.text;
      const typeText = node.type ? node.type.getText(sf) : "";
      const initText = node.initializer ? node.initializer.getText(sf) : "";
      if (node.initializer) {
        const unwrappedInit = unwrapTsExpr(node.initializer);
        if (ts.isStringLiteral(unwrappedInit) || ts.isNoSubstitutionTemplateLiteral(unwrappedInit)) {
          localStringConsts.set(name, unwrappedInit.text);
        }
      }
      if (isRootOrBodyInit(initText)) {
        verifiedGlobals.add(name);
        verifiedLocalEls.delete(name);
      } else if (isElementType(typeText)) {
        verifiedLocalEls.add(name);
      } else if (isGlobalType(typeText)) {
        verifiedGlobals.add(name);
      } else if (/\bquerySelectorAll\s*(?:<[^>]*>)?\s*\(/.test(initText)) {
        localElementArrayVars.add(name);
      } else if (isElementInit(initText)) {
        verifiedLocalEls.add(name);
      } else if (isGlobalInit(initText)) {
        verifiedGlobals.add(name);
      } else if (node.initializer && ts.isIdentifier(node.initializer)) {
        if (verifiedGlobals.has(node.initializer.text)) {
          verifiedGlobals.add(name);
          verifiedLocalEls.delete(name);
        } else if (verifiedLocalEls.has(node.initializer.text)) {
          verifiedLocalEls.add(name);
        }
      }
    }
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(node.left)
    ) {
      const name = node.left.text;
      const rhsText = node.right.getText(sf);
      if (isRootOrBodyInit(rhsText)) {
        verifiedGlobals.add(name);
        verifiedLocalEls.delete(name);
      } else if (isElementInit(rhsText)) {
        verifiedLocalEls.add(name);
      }
    }
    if (ts.isParameter(node) && ts.isIdentifier(node.name) && node.type) {
      const name = node.name.text;
      const typeText = node.type.getText(sf);
      if (isElementType(typeText)) verifiedLocalEls.add(name);
      else if (isGlobalType(typeText)) verifiedGlobals.add(name);
    }
    if (ts.isForOfStatement(node) && ts.isVariableDeclarationList(node.initializer)) {
      const decl = node.initializer.declarations[0];
      const iterText = node.expression.getText(sf);
      if (
        decl &&
        ts.isIdentifier(decl.name) &&
        (/\bquerySelectorAll\b/.test(iterText) ||
          Array.from(localElementArrayVars).some((v) => new RegExp(`\\b${v}\\b`).test(iterText)))
      ) {
        verifiedLocalEls.add(decl.name.text);
      }
    }
    ts.forEachChild(node, collectBindings);
  };
  // Run two quick passes so `const existing = doc.getElementById(...); let tray = existing;` resolves cleanly
  collectBindings(sf);
  collectBindings(sf);

  const rawGlobals: Array<Omit<ScannedKeyboardSite, "handler"> & { rawHandler: string }> = [];
  const unresolved: UnresolvedKeyboardSite[] = [];
  let localElementCount = 0;

  const isSafeNonKeyLoopVar = (ident: ts.Identifier): boolean => {
    let cur: ts.Node | undefined = ident.parent;
    while (cur) {
      if (ts.isForOfStatement(cur) && ts.isVariableDeclarationList(cur.initializer)) {
        const decl = cur.initializer.declarations[0];
        if (decl && ts.isIdentifier(decl.name) && decl.name.text === ident.text) {
          const expr = unwrapTsExpr(cur.expression);
          if (ts.isArrayLiteralExpression(expr)) {
            return expr.elements.every(
              (el) => ts.isStringLiteral(el) && KNOWN_NON_KEY_LOOP_EVENTS.has(el.text),
            );
          }
        }
      }
      cur = cur.parent;
    }
    return false;
  };

  const resolveStaticEventName = (arg: ts.Expression | undefined): string | null => {
    if (!arg) return null;
    const e = unwrapTsExpr(arg);
    if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) {
      return e.text;
    }
    if (ts.isIdentifier(e) && localStringConsts.has(e.text)) {
      return localStringConsts.get(e.text)!;
    }
    return null;
  };

  const classifySite = (
    callNode: ts.Node,
    line: number,
    recv: ts.Expression,
    arg0: ts.Expression | undefined,
    arg1: ts.Expression | undefined,
  ) => {
    const recvText = recv.getText(sf);
    const resolvedName = resolveStaticEventName(arg0);
    if (resolvedName !== null) {
      if (resolvedName !== "keydown" && resolvedName !== "keyup") {
        return;
      }
      const eventType: "keydown" | "keyup" = resolvedName;
      const isDirectRootOrBody =
        (ts.isPropertyAccessExpression(recv) &&
          ["body", "documentElement"].includes(recv.name.text)) ||
        (ts.isCallExpression(recv) && ROOT_ELEMENT_SELECTOR_RE.test(recvText));
      const isGlobalVar = ts.isIdentifier(recv) && verifiedGlobals.has(recv.text);
      const isLocal = !isDirectRootOrBody && !isGlobalVar && ts.isIdentifier(recv) && verifiedLocalEls.has(recv.text);
      const isGlobal =
        !isLocal &&
        (isDirectRootOrBody ||
          isGlobalVar ||
          (ts.isPropertyAccessExpression(recv) &&
            ["document", "defaultView", "ownerDocument", "window"].includes(recv.name.text)));

      const rawHandler = !arg1
        ? "<missing>"
        : ts.isIdentifier(arg1)
          ? arg1.text
          : ts.isArrowFunction(arg1) || ts.isFunctionExpression(arg1)
            ? "<inline>"
            : arg1.getText(sf).replace(/\s+/g, " ").slice(0, 40);

      if (isLocal) {
        localElementCount += 1;
      } else if (isGlobal) {
        const handlerBody = findHandlerBodyForListenerArg(sf, callNode, arg1);
        const sessionCalls = collectSessionCallsInNode(handlerBody, NON_HELPER_FORBIDDEN_SESSION_CALLS);
        rawGlobals.push({ file: relPath, line, eventType, receiver: recvText, rawHandler, sessionCalls });
      } else {
        unresolved.push({
          file: relPath,
          line,
          reason: "unresolved-target",
          detail: `${recvText}.addEventListener("${eventType}", ${rawHandler})`,
        });
      }
      return;
    }

    if (arg0) {
      if (ts.isIdentifier(arg0) && isSafeNonKeyLoopVar(arg0)) {
        return;
      }
      const isLocal = ts.isIdentifier(recv) && verifiedLocalEls.has(recv.text);
      if (!isLocal) {
        unresolved.push({
          file: relPath,
          line,
          reason: "unresolved-event-name",
          detail: `${recvText}.addEventListener(${arg0.getText(sf)}, ...)`,
        });
      }
    }
  };

  const isInsideWrapperDecl = (node: ts.Node): boolean => {
    let cur: ts.Node | undefined = node.parent;
    while (cur) {
      if (ts.isFunctionDeclaration(cur) && cur.name && wrapperFns.has(cur.name.text)) {
        return true;
      }
      cur = cur.parent;
    }
    return false;
  };

  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const callee = unwrapTsExpr(node.expression);
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      if (ts.isPropertyAccessExpression(callee) && callee.name.text === "addEventListener") {
        if (!isInsideWrapperDecl(node)) {
          classifySite(node, line, unwrapTsExpr(callee.expression), node.arguments[0], node.arguments[1]);
        }
      } else if (ts.isIdentifier(callee) && wrapperFns.has(callee.text)) {
        const spec = wrapperFns.get(callee.text)!;
        const tArg = node.arguments[spec.targetParamIdx];
        const eArg = node.arguments[spec.typeParamIdx];
        const hArg = spec.handlerParamIdx >= 0 ? node.arguments[spec.handlerParamIdx] : undefined;
        if (tArg) {
          classifySite(node, line, unwrapTsExpr(tArg), eArg, hArg);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  // Disambiguate duplicate (eventType, rawHandler) pairs within the same file using #1, #2...
  const counts = new Map<string, number>();
  for (const item of rawGlobals) {
    const k = `${item.eventType}::${item.rawHandler}`;
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const seen = new Map<string, number>();
  const globals: ScannedKeyboardSite[] = rawGlobals.map((item) => {
    const k = `${item.eventType}::${item.rawHandler}`;
    const total = counts.get(k) ?? 1;
    let handler = item.rawHandler;
    if (total > 1) {
      const idx = (seen.get(k) ?? 0) + 1;
      seen.set(k, idx);
      handler = `${item.rawHandler}#${idx}`;
    }
    return {
      file: item.file,
      line: item.line,
      eventType: item.eventType,
      receiver: item.receiver,
      handler,
      sessionCalls: item.sessionCalls,
    };
  });

  return { globals, localElementCount, unresolved };
}

function scanClientKeyboardListenersAst(rootDir: string): AstKeyboardScanResult {
  const stringConstants = collectStringConstants(rootDir);
  const files: string[] = listTsFilesRecursive(rootDir, "client");
  if (fs.existsSync(path.join(rootDir, "index.client.tsx"))) {
    files.push("index.client.tsx");
  }
  const allGlobals: ScannedKeyboardSite[] = [];
  const allUnresolved: UnresolvedKeyboardSite[] = [];
  let totalLocal = 0;

  for (const rel of files) {
    const src = fs.readFileSync(path.join(rootDir, rel), "utf8");
    const res = scanKeyboardListenersInSource(rel, src, stringConstants);
    allGlobals.push(...res.globals);
    allUnresolved.push(...res.unresolved);
    totalLocal += res.localElementCount;
  }
  return { globals: allGlobals, localElementCount: totalLocal, unresolved: allUnresolved };
}

/**
 * R9 #4: Audits scanned global keyboard listeners against a registry.
 * Any listener with `usesHelper: false` whose handler body invokes a session-acting function
 * fails with `[non-helper-session-action]` — a registry reason alone cannot exempt it.
 */
function auditKeyboardSitesAgainstRegistry(
  scan: AstKeyboardScanResult,
  registry: readonly KeyboardListenerAuditEntry[],
  resolveSourceText?: (relFile: string) => string | null,
): { violations: string[]; usingHelperCount: number; reasonedCount: number } {
  const registryMap = new Map<string, KeyboardListenerAuditEntry>();
  for (const entry of registry) {
    registryMap.set(`${entry.file}::${entry.eventType}::${entry.handler}`, entry);
  }

  const violations: string[] = [];
  let usingHelperCount = 0;
  let reasonedCount = 0;

  for (const u of scan.unresolved) {
    violations.push(`[${u.reason}] ${u.file}:${u.line} ${u.detail}`);
  }

  for (const site of scan.globals) {
    const key = `${site.file}::${site.eventType}::${site.handler}`;
    const rec = registryMap.get(key);
    if (!rec) {
      violations.push(
        `[unregistered-global-keyboard] ${site.file}:${site.line} (${site.eventType}, ${site.receiver}, ${site.handler}) is not registered in E16 Rule 7 AST gate`,
      );
      continue;
    }
    if (rec.usesHelper) {
      usingHelperCount += 1;
      const src = resolveSourceText ? resolveSourceText(site.file) : null;
      if (src !== null && (!src.includes("decideSessionShortcutAction") || !src.includes("applySessionShortcutEventGuards"))) {
        violations.push(
          `[helper-missing] ${site.file}:${site.line} claims usesHelper=true but lacks helper references`,
        );
      }
    } else {
      reasonedCount += 1;
      if (!rec.reason || rec.reason.trim().length < 20) {
        violations.push(
          `[missing-reason] ${site.file}:${site.line} (${site.handler}) must carry a concrete recorded reason`,
        );
      }
      if (site.sessionCalls.length > 0) {
        violations.push(
          `[non-helper-session-action] ${site.file}:${site.line} (${site.handler}) calls session-acting function(s) [${site.sessionCalls.join(", ")}] without usesHelper=true; a registry reason alone cannot exempt session-acting listeners`,
        );
      }
    }
  }

  const scannedKeys = new Set(scan.globals.map((s) => `${s.file}::${s.eventType}::${s.handler}`));
  for (const entry of registry) {
    const key = `${entry.file}::${entry.eventType}::${entry.handler}`;
    if (!scannedKeys.has(key)) {
      violations.push(`[stale-registry-entry] ${key} no longer exists in client source`);
    }
  }

  return { violations, usingHelperCount, reasonedCount };
}

/**
 * R9 #3: Walks the ENTIRE `onKeyDownCapture` body inside `client/web.ts` using the TypeScript AST
 * (not just top-level `if` statements — catches `&&`, `||`, `switch`/`case`, ternaries, bare calls)
 * and verifies that EVERY session-acting call is dominated along its enclosing Block/CaseClause chain by:
 *   1. A bound `resolveSessionShortcutOwnership` or `decideSessionShortcutAction` declaration;
 *   2. An `if (!<decision>.shouldAct ...) return` early-return guard;
 *   3. An `applySessionShortcutEventGuards(ke, <decision>)` call.
 */
function auditMainKeydownBranchesAst(webTsSrc: string): {
  branchesAudited: number;
  violations: string[];
} {
  const sf = ts.createSourceFile("client/web.ts", webTsSrc, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let mainFnBody: ts.Block | null = null;

  const findMain = (node: ts.Node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === "onKeyDownCapture" &&
      node.initializer &&
      (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer)) &&
      ts.isBlock(node.initializer.body)
    ) {
      mainFnBody = node.initializer.body;
    }
    ts.forEachChild(node, findMain);
  };
  findMain(sf);

  if (!mainFnBody) {
    return { branchesAudited: 0, violations: ["[main-listener-missing] Could not locate onKeyDownCapture body"] };
  }

  const actionCalls: Array<{ node: ts.CallExpression; name: string; line: number }> = [];
  const collectActionCalls = (n: ts.Node) => {
    if (ts.isCallExpression(n)) {
      const callee = unwrapTsExpr(n.expression);
      const callName = ts.isIdentifier(callee)
        ? callee.text
        : ts.isPropertyAccessExpression(callee)
          ? callee.name.text
          : "";
      if (SESSION_ACTING_CALL_NAMES.has(callName)) {
        const line = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
        actionCalls.push({ node: n, name: callName, line });
      }
    }
    ts.forEachChild(n, collectActionCalls);
  };
  collectActionCalls(mainFnBody);

  const violations: string[] = [];
  const auditedScopes = new Set<string>();

  for (const call of actionCalls) {
    // Collect strictly preceding DIRECT statements in every enclosing Block / CaseClause / DefaultClause
    // up to and including mainFnBody (never descending into unrelated sibling `if`/`switch` bodies).
    const precedingStmts: ts.Statement[] = [];
    let child: ts.Node = call.node;
    let cur: ts.Node | undefined = call.node.parent;
    let nearestBranchScopeKey = `${call.line}:${call.name}`;
    let pickedScopeKey = false;

    while (cur) {
      if (ts.isBlock(cur) || ts.isCaseClause(cur) || ts.isDefaultClause(cur)) {
        if (!pickedScopeKey) {
          nearestBranchScopeKey = `${cur.getStart(sf)}:${cur.getEnd()}`;
          pickedScopeKey = true;
        }
        for (const st of cur.statements) {
          if (st === child || (st.getStart(sf) <= child.getStart(sf) && child.getEnd() <= st.getEnd())) {
            break;
          }
          precedingStmts.push(st);
        }
      }
      if (cur === mainFnBody) break;
      child = cur;
      cur = cur.parent;
    }

    auditedScopes.add(nearestBranchScopeKey);

    let helperBoundVar: string | null = null;
    let hasShouldActReturn = false;
    let hasApplyGuards = false;

    for (const st of precedingStmts) {
      // 1. Direct variable statement: `const { decision } = resolveSessionShortcutOwnership(...)`
      if (ts.isVariableStatement(st)) {
        for (const decl of st.declarationList.declarations) {
          if (!decl.initializer) continue;
          const init = unwrapTsExpr(decl.initializer);
          if (!ts.isCallExpression(init)) continue;
          const callee = unwrapTsExpr(init.expression);
          const cname = ts.isIdentifier(callee) ? callee.text : "";
          if (cname === "resolveSessionShortcutOwnership" || cname === "decideSessionShortcutAction") {
            if (ts.isObjectBindingPattern(decl.name)) {
              for (const el of decl.name.elements) {
                const prop = el.propertyName ? el.propertyName.getText(sf) : el.name.getText(sf);
                if (prop === "decision") {
                  helperBoundVar = el.name.getText(sf);
                }
              }
            } else if (ts.isIdentifier(decl.name)) {
              helperBoundVar = decl.name.text;
            }
          }
        }
      }
      // 2. Direct `if (!<decision>.shouldAct) return;`
      if (ts.isIfStatement(st)) {
        const condText = st.expression.getText(sf);
        const thenText = st.thenStatement.getText(sf);
        if (/!\s*[A-Za-z0-9_$]+\.shouldAct\b/.test(condText) && /\breturn\b/.test(thenText)) {
          hasShouldActReturn = true;
        }
      }
      // 3. Direct `applySessionShortcutEventGuards(ke, decision);`
      if (ts.isExpressionStatement(st)) {
        const expr = unwrapTsExpr(st.expression);
        if (ts.isCallExpression(expr)) {
          const callee = unwrapTsExpr(expr.expression);
          if (ts.isIdentifier(callee) && callee.text === "applySessionShortcutEventGuards") {
            hasApplyGuards = true;
          }
        }
      }
    }

    if (!helperBoundVar) {
      violations.push(
        `[unguarded-branch] client/web.ts:${call.line} calls ${call.name}() without a dominating bound resolveSessionShortcutOwnership/decideSessionShortcutAction`,
      );
      continue;
    }
    if (!hasShouldActReturn) {
      violations.push(
        `[ignored-decision-shouldAct] client/web.ts:${call.line} calls ${call.name}() without checking !${helperBoundVar}.shouldAct before acting`,
      );
    }
    if (!hasApplyGuards) {
      violations.push(
        `[missing-event-guards] client/web.ts:${call.line} calls ${call.name}() without calling applySessionShortcutEventGuards() before acting`,
      );
    }
  }

  return { branchesAudited: auditedScopes.size, violations };
}

test("E16 rev 3 Rule 7 + R9 AST gate: recursive client scan, body/root global classification, whole-body onKeyDownCapture audit, and non-helper session-call rejection", () => {
  const scan = scanClientKeyboardListenersAst(PLUGIN_ROOT);
  assert.ok(scan.globals.length > 0, "Empty sample: AST scanner found 0 global keyboard listeners");

  const { violations, usingHelperCount, reasonedCount } = auditKeyboardSitesAgainstRegistry(
    scan,
    GLOBAL_KEYBOARD_AUDIT_REGISTRY,
    (relFile) => fs.readFileSync(path.join(PLUGIN_ROOT, relFile), "utf8"),
  );

  // Audit EVERY session-acting call inside client/web.ts onKeyDownCapture (including &&, switch, nested)
  const webSrc = fs.readFileSync(path.join(PLUGIN_ROOT, "client", "web.ts"), "utf8");
  const branchAudit = auditMainKeydownBranchesAst(webSrc);
  assert.ok(
    branchAudit.branchesAudited >= 8,
    `Expected >= 8 session-acting scopes audited in onKeyDownCapture, got ${branchAudit.branchesAudited}`,
  );
  violations.push(...branchAudit.violations);

  console.log(
    `E16 Rule 7 + R9 AST gate: graded ${scan.globals.length} global keyboard listeners (${usingHelperCount} helper, ${reasonedCount} reasoned), ${scan.localElementCount} confirmed local-element listeners, ${scan.unresolved.length} unresolved, ${branchAudit.branchesAudited} main-listener session scopes`,
  );
  assert.deepEqual(violations, [], `Rule 7 + R9 AST gate violations:\n${violations.join("\n")}`);
});

test("E16 rev 2 Rule 7 AST gate catches all 7 evasion forms from review §5", () => {
  // Evasion 1: optional chaining `win.addEventListener?.("keydown", fn, true)`
  const ev1 = scanKeyboardListenersInSource(
    "client/evasion1.ts",
    `function f(win: Window) { const fn = () => {}; win.addEventListener?.("keydown", fn, true); }`,
  );
  assert.equal(ev1.globals.length, 1, "Evasion 1 (optional call ?.) must be caught");
  assert.equal(ev1.globals[0]?.handler, "fn");

  // Evasion 2: multi-line arguments
  const ev2 = scanKeyboardListenersInSource(
    "client/evasion2.ts",
    `function f(win: Window) {\n  const fn = () => {};\n  win.addEventListener(\n    "keydown",\n    fn,\n    true,\n  );\n}`,
  );
  assert.equal(ev2.globals.length, 1, "Evasion 2 (multi-line args) must be caught");

  // Evasion 3: inline arrow handler
  const ev3 = scanKeyboardListenersInSource(
    "client/evasion3.ts",
    `function f(win: Window) { win.addEventListener("keydown", (e) => { console.log(e); }, true); }`,
  );
  assert.equal(ev3.globals.length, 1, "Evasion 3 (inline handler) must be caught");
  assert.equal(ev3.globals[0]?.handler, "<inline>");

  // Evasion 4: renamed target variable `hostWin` (not in allowlist -> unresolved-target fails gate!)
  const ev4 = scanKeyboardListenersInSource(
    "client/evasion4.ts",
    `function f(hostWin: any) { const fn = () => {}; hostWin.addEventListener("keydown", fn, true); }`,
  );
  assert.equal(
    ev4.globals.length + ev4.unresolved.length,
    1,
    "Evasion 4 (renamed var hostWin) must be flagged (global or unresolved-target)",
  );
  assert.equal(ev4.unresolved[0]?.reason, "unresolved-target");

  // Evasion 5: `keyup` instead of `keydown`
  const ev5 = scanKeyboardListenersInSource(
    "client/evasion5.ts",
    `function f(win: Window) { const fn = () => {}; win.addEventListener("keyup", fn, true); }`,
  );
  assert.equal(ev5.globals.length, 1, "Evasion 5 (keyup) must be caught");
  assert.equal(ev5.globals[0]?.eventType, "keyup");

  // Evasion 6: new archive shortcut branch inside onKeyDownCapture without helper
  const ev6 = auditMainKeydownBranchesAst(`
    const onKeyDownCapture = (ev: unknown) => {
      const ke = ev as any;
      if (ke.key === "X") {
        void archiveCurrentSidebarSession({ doc, win });
        return;
      }
    };
  `);
  assert.equal(ev6.branchesAudited, 1);
  assert.ok(
    ev6.violations.some((v) => v.includes("[unguarded-branch]")),
    `Evasion 6 (unguarded archive branch) must fail audit: ${ev6.violations.join("; ")}`,
  );

  // Evasion 7: calling the helper while ignoring its return value (no shouldAct check & no applySessionShortcutEventGuards)
  const ev7 = auditMainKeydownBranchesAst(`
    const onKeyDownCapture = (ev: unknown) => {
      const ke = ev as any;
      if (ke.key === "X") {
        resolveSessionShortcutOwnership(ke, "wks_a", "direct-owner-save");
        void archiveCurrentSidebarSession({ doc, win });
        return;
      }
    };
  `);
  assert.equal(ev7.branchesAudited, 1);
  assert.ok(
    ev7.violations.length >= 1,
    "Evasion 7a (unbound/ignored helper return value) must fail audit",
  );

  const ev7b = auditMainKeydownBranchesAst(`
    const onKeyDownCapture = (ev: unknown) => {
      const ke = ev as any;
      if (ke.key === "X") {
        const { decision } = resolveSessionShortcutOwnership(ke, "wks_a", "direct-owner-save");
        void archiveCurrentSidebarSession({ doc, win });
        return;
      }
    };
  `);
  assert.equal(ev7b.branchesAudited, 1);
  assert.ok(
    ev7b.violations.some((v) => v.includes("[ignored-decision-shouldAct]")) &&
      ev7b.violations.some((v) => v.includes("[missing-event-guards]")),
    `Evasion 7b (bound but unchecked decision) must fail audit: ${ev7b.violations.join("; ")}`,
  );
});

// ===========================================================================
// 5. E16 Revision 3: R9 (4 planted negative tests), R1 (4 rollback scenarios),
//    R2 (client + server archive response), R3 (duplicate workspaceId across
//    two hosts), R5 (immediate sidebar highlight), R6 (post-failure resync)
// ===========================================================================

test("E16 rev 3 R9: catches all 4 review §7 listener bypass patterns with planted negative tests", () => {
  // R9 Negative 1: listener placed inside a nested subdirectory under client/
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "e16-r9-subdir-"));
  try {
    fs.mkdirSync(path.join(tmpRoot, "client", "nested", "sub"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpRoot, "client", "nested", "sub", "stealth-shortcut.ts"),
      `export function install(win: Window) {\n  const onStealthKey = () => {};\n  win.addEventListener("keydown", onStealthKey, true);\n}\n`,
    );
    const subScan = scanClientKeyboardListenersAst(tmpRoot);
    assert.equal(subScan.globals.length, 1, "R9 #1: recursive client/ scan must detect nested subdirectory listeners");
    assert.equal(subScan.globals[0]?.file, "client/nested/sub/stealth-shortcut.ts");
    assert.equal(subScan.globals[0]?.handler, "onStealthKey");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  // R9 Negative 2: document.body, documentElement, and app root (#root/#app) treated as GLOBAL (never local)
  const bodyAndRootSrc = `
    export function install(doc: Document) {
      const b: HTMLElement = document.body;
      b.addEventListener("keydown", function onBodyVar() {}, true);
      document.body.addEventListener("keydown", function onDirectBody() {}, true);
      doc.documentElement.addEventListener("keydown", function onDocEl() {}, true);
      const appRoot: HTMLElement | null = document.getElementById("root");
      appRoot?.addEventListener("keydown", function onRootById() {}, true);
      const appSel = document.querySelector("#app");
      appSel?.addEventListener("keydown", function onAppQuery() {}, true);
      document.getElementById("root")?.addEventListener("keydown", function onDirectRootCall() {}, true);
    }
  `;
  const r9BodyRoot = scanKeyboardListenersInSource("client/r9-body-root.ts", bodyAndRootSrc);
  assert.equal(
    r9BodyRoot.localElementCount,
    0,
    "R9 #2: document.body / documentElement / #root / #app must NEVER be classified as local elements",
  );
  assert.equal(
    r9BodyRoot.globals.length,
    6,
    `R9 #2: all 6 body/root listeners must be flagged as global (got ${JSON.stringify(r9BodyRoot.globals)})`,
  );

  // R9 Negative 3: `&&` short-circuit AND `switch` inside onKeyDownCapture (even after a sibling guarded `if`)
  const r9AndAnd = auditMainKeydownBranchesAst(`
    const onKeyDownCapture = (ev: unknown) => {
      const ke = ev as any;
      if (ke.key === "P") {
        const { decision } = resolveSessionShortcutOwnership(ke, "wks_a", "direct-owner-save");
        if (!decision.shouldAct) return;
        applySessionShortcutEventGuards(ke, decision);
        void toggleActiveWorkspacePin();
        return;
      }
      ke.key === "X" && archiveCurrentSidebarSession({ doc, win });
    };
  `);
  assert.ok(
    r9AndAnd.violations.some((v) => v.includes("[unguarded-branch]") && v.includes("archiveCurrentSidebarSession")),
    `R9 #3a (&& short-circuit) must fail audit: ${r9AndAnd.violations.join("; ")}`,
  );

  const r9Switch = auditMainKeydownBranchesAst(`
    const onKeyDownCapture = (ev: unknown) => {
      const ke = ev as any;
      switch (ke.key) {
        case "X":
          void archiveCurrentSidebarSession({ doc, win });
          break;
      }
    };
  `);
  assert.ok(
    r9Switch.violations.some((v) => v.includes("[unguarded-branch]") && v.includes("archiveCurrentSidebarSession")),
    `R9 #3b (switch/case) must fail audit: ${r9Switch.violations.join("; ")}`,
  );

  // R9 Negative 4: already-registered non-helper listener (`usesHelper: false` + long reason) calling session action
  const r9SneakyNonHelperSrc = `
    export function install(win: Window, doc: Document) {
      const onKeyDownCapture = (ev: KeyboardEvent) => {
        if (ev.key === "Delete") {
          void archiveCurrentSidebarSession({ doc, win });
        }
      };
      win.addEventListener("keydown", onKeyDownCapture, true);
    }
  `;
  const sneakyScan = scanKeyboardListenersInSource("client/smart-copy-web.ts", r9SneakyNonHelperSrc);
  assert.equal(sneakyScan.globals.length, 1);
  assert.deepEqual(sneakyScan.globals[0]?.sessionCalls, ["archiveCurrentSidebarSession"]);
  const sneakyAudit = auditKeyboardSitesAgainstRegistry(sneakyScan, [
    {
      file: "client/smart-copy-web.ts",
      eventType: "keydown",
      handler: "onKeyDownCapture",
      actsOnSession: false,
      usesHelper: false,
      reason: "Registered read-only clipboard handler attempting to sneak in a session archive call.",
    },
  ]);
  assert.ok(
    sneakyAudit.violations.some(
      (v) => v.includes("[non-helper-session-action]") && v.includes("archiveCurrentSidebarSession"),
    ),
    `R9 #4: registered non-helper listener calling session action must fail even with a recorded reason: ${sneakyAudit.violations.join("; ")}`,
  );
});

test("E16 rev 3 R1 (all 4 required scenarios): failed save restores store title only, never clobbers another session, external rename, confirmed store, or newer press", async () => {
  // Scenario 1: Switch session A -> B while A's Option+D and inline rename are in flight, then A fails.
  // B's header MUST remain untouched ("Beta Two"); A's sidebar row restores to A's store title ("Alpha One").
  {
    newWeb.resetExplicitTitleSyncForTesting();
    const sessions = {
      srv_aaa: {
        isLocal: true,
        workspaces: {
          wks_a: { id: "wks_a", title: "Alpha One" },
          wks_b: { id: "wks_b", title: "Beta Two" },
        },
      },
    };
    const env = createFakeEnv({
      pathname: "/h/srv_aaa/workspace/wks_a",
      rowTestId: "sidebar-workspace-row-srv_aaa:wks_a",
      titleTestId: "sidebar-workspace-title-srv_aaa:wks_a",
      initialTitle: "Alpha One",
      sessions,
      extraSetup: (doc) => {
        const rowB = doc.createElement("div");
        rowB.setAttribute("data-testid", "sidebar-workspace-row-srv_aaa:wks_b");
        rowB.setAttribute("aria-selected", "false");
        const titleB = doc.createElement("div");
        titleB.setAttribute("data-testid", "sidebar-workspace-title-srv_aaa:wks_b");
        titleB.textContent = "Beta Two";
        rowB.appendChild(titleB);
        doc.body.appendChild(rowB);
      },
    });
    try {
      let rejectOptD!: (e: Error) => void;
      const optDPromise = newWeb.toggleCurrentSessionDone({
        workspaceId: "wks_a",
        doc: env.doc as unknown as newWeb.MinimalDocument,
        win: env.win as unknown as newWeb.MinimalWindow,
        targetServerId: "srv_aaa",
        callbacks: {
          isEnabled: () => true,
          onOpenTarget: async () => {},
          onCopyPath: async () => {},
          onRenameThread: () =>
            new Promise<void>((_res, rej) => {
              rejectOptD = rej;
            }),
        },
      });
      await sleep(10);
      assert.equal(env.titleEl.textContent, "d Alpha One");
      assert.equal(env.headerEl.textContent, "d Alpha One");

      // User switches to session B before A's request rejects
      env.win.location.pathname = "/h/srv_aaa/workspace/wks_b";
      env.headerEl.textContent = "Beta Two";
      env.row.setAttribute("aria-selected", "false");
      env.doc
        .querySelector('[data-testid="sidebar-workspace-row-srv_aaa:wks_b"]')
        ?.setAttribute("aria-selected", "true");

      rejectOptD(new Error("timeout"));
      const res = await optDPromise;
      assert.equal(res?.ok, false);
      assert.equal(env.headerEl.textContent, "Beta Two", "R1 #1: B's header MUST NOT be overwritten by A's rollback");
      assert.equal(env.titleEl.textContent, "Alpha One", "R1 #1: A's sidebar row restores to A's store title");

      // Also test inline rename (F2 / double-click) with the same A -> B switch before failure
      env.win.location.pathname = "/h/srv_aaa/workspace/wks_a";
      env.headerEl.textContent = "Alpha One";
      let rejectInline!: (e: Error) => void;
      const inlineSess = newWeb.mountInlineTitleInput(
        env.doc as unknown as newWeb.MinimalDocument,
        env.win as unknown as newWeb.MinimalWindow,
        {
          targetKey: "header-title:wks_a",
          surface: "header-title",
          source: "inline-header",
          workspaceId: "wks_a",
          serverId: "srv_aaa",
          titleEl: env.headerEl as unknown as newWeb.MinimalElement,
          initialTitle: "Alpha One",
        },
        () =>
          new Promise<void>((_res, rej) => {
            rejectInline = rej;
          }),
      );
      assert.ok(inlineSess);
      inlineSess.inputEl.value = "Alpha Typed";
      const commitP = inlineSess.commit();
      await sleep(10);
      // Switch to B while inline commit is in flight
      env.win.location.pathname = "/h/srv_aaa/workspace/wks_b";
      env.headerEl.textContent = "Beta Two";
      rejectInline(new Error("inline failed"));
      await commitP;
      assert.equal(env.headerEl.textContent, "Beta Two", "R1 #1 (inline): B's header MUST NOT be overwritten");
      assert.equal(env.titleEl.textContent, "Alpha One", "R1 #1 (inline): A's sidebar row restores to A's store title");
    } finally {
      env.restoreGlobals();
    }
  }

  // Scenario 2: Renamed elsewhere to "Y" in store while waiting, then our save fails.
  // Page shows "Y" (NOT old "X"), and next Option+D saves "d Y".
  {
    newWeb.resetExplicitTitleSyncForTesting();
    const sessions = {
      srv_aaa: {
        isLocal: true,
        workspaces: {
          wks_a: { id: "wks_a", title: "X" },
        },
      },
    };
    const env = createFakeEnv({
      pathname: "/h/srv_aaa/workspace/wks_a",
      rowTestId: "sidebar-workspace-row-srv_aaa:wks_a",
      titleTestId: "sidebar-workspace-title-srv_aaa:wks_a",
      initialTitle: "X",
      sessions,
    });
    try {
      let rejectFirst!: (e: Error) => void;
      const savedTitles: string[] = [];
      let callCount = 0;
      const cb = {
        isEnabled: () => true,
        onOpenTarget: async () => {},
        onCopyPath: async () => {},
        onRenameThread: (t: string | null) => {
          callCount += 1;
          savedTitles.push(String(t ?? ""));
          if (callCount === 1) {
            return new Promise<void>((_res, rej) => {
              rejectFirst = rej;
            });
          }
          sessions.srv_aaa.workspaces.wks_a.title = String(t ?? "");
          return Promise.resolve();
        },
      };

      const p1 = newWeb.toggleCurrentSessionDone({
        workspaceId: "wks_a",
        doc: env.doc as unknown as newWeb.MinimalDocument,
        win: env.win as unknown as newWeb.MinimalWindow,
        targetServerId: "srv_aaa",
        callbacks: cb,
      });
      await sleep(10);
      // External rename happens while request 1 is in flight
      sessions.srv_aaa.workspaces.wks_a.title = "Y";
      rejectFirst(new Error("network drop"));
      await p1;
      assert.equal(env.titleEl.textContent, "Y", "R1 #2: failed save must display store's current title Y, not old X");
      assert.equal(env.headerEl.textContent, "Y", "R1 #2: header must display store's current title Y");

      const p2 = await newWeb.toggleCurrentSessionDone({
        workspaceId: "wks_a",
        doc: env.doc as unknown as newWeb.MinimalDocument,
        win: env.win as unknown as newWeb.MinimalWindow,
        targetServerId: "srv_aaa",
        callbacks: cb,
      });
      assert.equal(p2?.ok, true);
      assert.equal(savedTitles[1], "d Y", "R1 #2: next Option+D must save 'd Y'");
      assert.equal(env.titleEl.textContent, "d Y");
    } finally {
      env.restoreGlobals();
    }
  }

  // Scenario 3: Host actually saved (store already updated to "d Alpha One") before response was lost (promise rejects).
  // Page keeps "d Alpha One" instead of rolling back to stale "Alpha One".
  {
    newWeb.resetExplicitTitleSyncForTesting();
    const sessions = {
      srv_aaa: {
        isLocal: true,
        workspaces: {
          wks_a: { id: "wks_a", title: "Alpha One" },
        },
      },
    };
    const env = createFakeEnv({
      pathname: "/h/srv_aaa/workspace/wks_a",
      rowTestId: "sidebar-workspace-row-srv_aaa:wks_a",
      titleTestId: "sidebar-workspace-title-srv_aaa:wks_a",
      initialTitle: "Alpha One",
      sessions,
    });
    try {
      const res = await newWeb.toggleCurrentSessionDone({
        workspaceId: "wks_a",
        doc: env.doc as unknown as newWeb.MinimalDocument,
        win: env.win as unknown as newWeb.MinimalWindow,
        targetServerId: "srv_aaa",
        callbacks: {
          isEnabled: () => true,
          onOpenTarget: async () => {},
          onCopyPath: async () => {},
          onRenameThread: async (t) => {
            // Host saved & broadcast store update, then WebSocket dropped before response frame arrived
            sessions.srv_aaa.workspaces.wks_a.title = String(t ?? "");
            throw new Error("response lost");
          },
        },
      });
      assert.equal(res?.ok, false);
      assert.equal(env.titleEl.textContent, "d Alpha One", "R1 #3: DOM must keep store's confirmed new title");
      assert.equal(env.headerEl.textContent, "d Alpha One", "R1 #3: header must keep store's confirmed new title");
    } finally {
      env.restoreGlobals();
    }
  }

  // Scenario 4: Pressed twice quickly; 1st request fails after 2nd request has already started/succeeded.
  // 1st failure MUST NOT roll back 2nd's title or clear 2nd's active title hold.
  {
    newWeb.resetExplicitTitleSyncForTesting();
    const sessions = {
      srv_aaa: {
        isLocal: true,
        workspaces: {
          wks_a: { id: "wks_a", title: "Alpha One" },
        },
      },
    };
    const env = createFakeEnv({
      pathname: "/h/srv_aaa/workspace/wks_a",
      rowTestId: "sidebar-workspace-row-srv_aaa:wks_a",
      titleTestId: "sidebar-workspace-title-srv_aaa:wks_a",
      initialTitle: "Alpha One",
      sessions,
    });
    try {
      let rejectFirst!: (e: Error) => void;
      let calls = 0;
      const cb = {
        isEnabled: () => true,
        onOpenTarget: async () => {},
        onCopyPath: async () => {},
        onRenameThread: (t: string | null) => {
          calls += 1;
          if (calls === 1) {
            return new Promise<void>((_res, rej) => {
              rejectFirst = rej;
            });
          }
          sessions.srv_aaa.workspaces.wks_a.title = String(t ?? "");
          return Promise.resolve();
        },
      };

      // 1st press: sets "d Alpha One", hangs
      const p1 = newWeb.toggleCurrentSessionDone({
        workspaceId: "wks_a",
        doc: env.doc as unknown as newWeb.MinimalDocument,
        win: env.win as unknown as newWeb.MinimalWindow,
        targetServerId: "srv_aaa",
        callbacks: cb,
      });
      await sleep(10);
      // 2nd press: sets "Alpha One" (or a fresh inline rename to "Final Title") while 1st is still pending
      const inlineSess = newWeb.mountInlineTitleInput(
        env.doc as unknown as newWeb.MinimalDocument,
        env.win as unknown as newWeb.MinimalWindow,
        {
          targetKey: "sidebar-row:srv_aaa:wks_a",
          surface: "sidebar-row",
          source: "inline-sidebar",
          workspaceId: "wks_a",
          serverId: "srv_aaa",
          rowEl: env.row as unknown as newWeb.MinimalElement,
          titleEl: env.titleEl as unknown as newWeb.MinimalElement,
          initialTitle: "d Alpha One",
        },
        async (nextTitle) => {
          sessions.srv_aaa.workspaces.wks_a.title = String(nextTitle ?? "");
        },
      );
      assert.ok(inlineSess);
      inlineSess.inputEl.value = "Final Second Title";
      await inlineSess.commit();
      assert.equal(env.titleEl.textContent, "Final Second Title");
      assert.equal(newWeb.getActiveExplicitTitleSync(env.win as unknown as newWeb.MinimalWindow)?.title, "Final Second Title");

      // Now simulate stale store briefly before 1st rejects — even if store hasn't caught up yet,
      // 1st failure's actionSeq is superseded and MUST NOT touch DOM or drop 2nd's hold!
      sessions.srv_aaa.workspaces.wks_a.title = "Alpha One";
      rejectFirst(new Error("late 1st failure"));
      await p1;
      assert.equal(env.titleEl.textContent, "Final Second Title", "R1 #4: 1st failure must not overwrite 2nd title");
      assert.equal(
        newWeb.getActiveExplicitTitleSync(env.win as unknown as newWeb.MinimalWindow)?.title,
        "Final Second Title",
        "R1 #4: 1st failure must not clear 2nd title hold",
      );
    } finally {
      env.restoreGlobals();
    }
  }
});

test("E16 rev 3 R2: archive response error/canceled/already-absent handled strictly on both client and server", async () => {
  // Pure classifier
  assert.deepEqual(classifyArchiveWorkspaceResponse({ archivedAt: null, error: "Locked by git" }), {
    status: "failed",
    error: "Locked by git",
  });
  assert.deepEqual(classifyArchiveWorkspaceResponse({ archivedAt: null, canceled: true }), {
    status: "canceled",
  });
  assert.deepEqual(
    classifyArchiveWorkspaceResponse({ archivedAt: null, canceled: true, error: "User canceled" }),
    { status: "canceled", message: "User canceled" },
  );
  assert.deepEqual(classifyArchiveWorkspaceResponse({ ok: false, error: "Permission denied" }), {
    status: "failed",
    error: "Permission denied",
  });
  assert.deepEqual(classifyArchiveWorkspaceResponse({ archivedAt: "2026-12-15T10:00:00Z", error: null }), {
    status: "archived",
    archivedAt: "2026-12-15T10:00:00Z",
  });

  // Client archiveCurrentSidebarSession: error shows error toast, canceled shows NO toast
  {
    const env = createFakeEnv({
      pathname: "/h/srv_aaa/workspace/wks_a",
      rowTestId: "sidebar-workspace-row-srv_aaa:wks_a",
      titleTestId: "sidebar-workspace-title-srv_aaa:wks_a",
      initialTitle: "Alpha One",
    });
    try {
      const errRes = await newWeb.archiveCurrentSidebarSession({
        doc: env.doc as unknown as newWeb.MinimalDocument,
        win: env.win as unknown as newWeb.MinimalWindow,
        target: { workspaceId: "wks_a", serverId: "srv_aaa", source: "clicked-workspace" },
        callbacks: {
          isEnabled: () => true,
          onOpenTarget: async () => {},
          onCopyPath: async () => {},
          onArchiveWorkspace: async () => ({ ok: false, error: "Worktree has uncommitted changes" }),
        },
      });
      assert.equal(errRes.ok, false);
      const errToast = env.doc.querySelector('[data-testid="paseo-finder-notice-toast"]')?.textContent ?? "";
      assert.match(errToast, /Worktree has uncommitted changes/);
      assert.doesNotMatch(errToast, /archived/i);

      // Remove previous toast, then verify canceled produces NO toast at all
      env.doc.querySelector('[data-testid="paseo-finder-notice-toast"]')?.remove();
      const cancelRes = await newWeb.archiveCurrentSidebarSession({
        doc: env.doc as unknown as newWeb.MinimalDocument,
        win: env.win as unknown as newWeb.MinimalWindow,
        target: { workspaceId: "wks_a", serverId: "srv_aaa", source: "clicked-workspace" },
        callbacks: {
          isEnabled: () => true,
          onOpenTarget: async () => {},
          onCopyPath: async () => {},
          onArchiveWorkspace: async () => ({ ok: true, canceled: true }),
        },
      });
      assert.equal(cancelRes.ok, true);
      assert.equal(cancelRes.canceled, true);
      assert.equal(
        env.doc.querySelector('[data-testid="paseo-finder-notice-toast"]'),
        null,
        "R2: canceled archive must show neither error toast nor archived toast",
      );
    } finally {
      env.restoreGlobals();
    }
  }

  // Server handleArchiveWorkspace: error while present -> ok: false; error when already absent -> ok: true; canceled -> ok: true, canceled: true
  const makeServerCtx = (
    listEntries: Array<{ id: string }>,
    archiveImpl: () => Promise<unknown>,
  ) =>
    ({
      paseo: {
        workspaces: {
          list: async () => ({ entries: listEntries }),
          ref: (_id: string) => ({
            current: () => listEntries.find((e) => e.id === _id) ?? null,
            archive: archiveImpl,
          }),
        },
      },
    }) as unknown as Parameters<typeof handleArchiveWorkspace>[1];

  const srvErr = await handleArchiveWorkspace(
    { workspaceId: "wks_a", dryRun: false },
    makeServerCtx([{ id: "wks_a" }], async () => ({ archivedAt: null, error: "Dirty git worktree" })),
  );
  assert.equal(srvErr.ok, false, "R2 server: archive returning error while workspace still present must fail");
  assert.equal(srvErr.error, "Dirty git worktree");

  const srvAlreadyGone = await handleArchiveWorkspace(
    { workspaceId: "wks_a", dryRun: false },
    makeServerCtx([], async () => ({ archivedAt: null, error: "Workspace not found" })),
  );
  assert.equal(srvAlreadyGone.ok, true, "R2 server: archive returning error when workspace is already absent must succeed");

  const srvCanceled = await handleArchiveWorkspace(
    { workspaceId: "wks_a", dryRun: false },
    makeServerCtx([{ id: "wks_a" }], async () => ({ archivedAt: null, canceled: true })),
  );
  assert.equal(srvCanceled.ok, true, "R2 server: canceled archive must return ok: true");
  assert.equal(srvCanceled.canceled, true, "R2 server: canceled archive must propagate canceled: true");

  const srvThrowGone = await handleArchiveWorkspace(
    { workspaceId: "wks_a", dryRun: false },
    makeServerCtx([], async () => {
      throw new Error("Workspace not found: wks_a");
    }),
  );
  assert.equal(srvThrowGone.ok, true, "R2 + S1 server: thrown 'Workspace not found' error must succeed");
});

test("E16 rev 3 R3: threads serverId with workspaceId when two hosts share the same workspaceId", async () => {
  newWeb.resetExplicitTitleSyncForTesting();
  const sessions = {
    srv_host_a: {
      isLocal: true,
      workspaces: {
        wks_dup: { id: "wks_dup", title: "Host A Title", pinnedAt: null },
      },
    },
    srv_host_b: {
      workspaces: {
        wks_dup: { id: "wks_dup", title: "Host B Title", pinnedAt: null },
      },
    },
  };
  const env = createFakeEnv({
    pathname: "/h/srv_host_b/workspace/wks_dup",
    rowTestId: "sidebar-workspace-row-srv_host_a:wks_dup",
    titleTestId: "sidebar-workspace-title-srv_host_a:wks_dup",
    initialTitle: "Host A Title",
    sessions,
    extraSetup: (doc) => {
      const rowB = doc.createElement("div");
      rowB.setAttribute("data-testid", "sidebar-workspace-row-srv_host_b:wks_dup");
      rowB.setAttribute("aria-selected", "true");
      rowB.setAttribute("tabindex", "0");
      const titleB = doc.createElement("div");
      titleB.setAttribute("data-testid", "sidebar-workspace-title-srv_host_b:wks_dup");
      titleB.textContent = "Host B Title";
      rowB.appendChild(titleB);
      doc.body.appendChild(rowB);
    },
  });
  env.row.setAttribute("aria-selected", "false");
  env.headerEl.textContent = "Host B Title";

  const renameCalls: Array<{ title: string | null; wsId?: string; serverId?: string | null }> = [];
  const pinCalls: Array<{ wsId?: string; pinned?: boolean; serverId?: string | null }> = [];
  const archiveCalls: Array<{ wsId?: string; serverId?: string | null }> = [];

  const dispose = newWeb.installDesktopRevealHelpers(
    {
      isEnabled: () => true,
      onOpenTarget: async () => {},
      onCopyPath: async () => {},
      getOwnServerId: () => "srv_host_a",
      onRenameThread: async (title, meta) => {
        renameCalls.push({ title, wsId: meta?.workspaceId, serverId: meta?.serverId });
        if (meta?.serverId === "srv_host_b") {
          sessions.srv_host_b.workspaces.wks_dup.title = String(title ?? "");
        }
      },
      onToggleWorkspacePin: async (wsId, pinned, serverId) => {
        pinCalls.push({ wsId, pinned, serverId });
        return { ok: true, workspaceId: wsId, pinned };
      },
      onArchiveWorkspace: async (wsId, serverId) => {
        archiveCalls.push({ wsId, serverId });
        return { ok: true };
      },
    },
    env.doc as never,
    env.win as never,
  );

  try {
    const titleElB = env.doc.querySelector('[data-testid="sidebar-workspace-title-srv_host_b:wks_dup"]')!;
    const rowElB = env.doc.querySelector('[data-testid="sidebar-workspace-row-srv_host_b:wks_dup"]')!;

    // 1. Option+D on route /h/srv_host_b/workspace/wks_dup must pass serverId="srv_host_b" and leave Host A untouched
    env.doc.dispatchEvent(new FakeEvent("keydown", { key: "d", code: "KeyD", altKey: true, bubbles: true }));
    await sleep(30);
    assert.equal(renameCalls.length, 1);
    assert.equal(renameCalls[0]?.serverId, "srv_host_b", "R3 Option+D must thread serverId='srv_host_b'");
    assert.equal(renameCalls[0]?.title, "d Host B Title", "R3 Option+D must read Host B's store title, not Host A's");
    assert.equal(titleElB.textContent, "d Host B Title", "R3 Option+D must update Host B's row");
    assert.equal(env.titleEl.textContent, "Host A Title", "R3 Option+D must NEVER overwrite Host A's duplicate row");

    // 2. Click Host B's row + Cmd+Option+P -> passes serverId="srv_host_b"
    rowElB.dispatchEvent(new FakeEvent("click", { bubbles: true }));
    env.doc.dispatchEvent(
      new FakeEvent("keydown", { key: "p", code: "KeyP", metaKey: true, altKey: true, bubbles: true }),
    );
    await sleep(30);
    assert.equal(pinCalls.length, 1);
    assert.equal(pinCalls[0]?.serverId, "srv_host_b", "R3 Pin must thread serverId='srv_host_b'");

    // 3. Focus clicked Host B row + Delete -> passes serverId="srv_host_b"
    rowElB.focus();
    const delEv = new FakeEvent("keydown", { key: "Delete", code: "Delete", bubbles: true, cancelable: true });
    rowElB.dispatchEvent(delEv);
    await sleep(30);
    assert.equal(archiveCalls.length, 1, "R3 Delete must invoke onArchiveWorkspace once");
    assert.equal(archiveCalls[0]?.serverId, "srv_host_b", "R3 Delete must thread serverId='srv_host_b'");

    // 4. Double-click Host B title + Enter -> passes serverId="srv_host_b" and leaves Host A untouched
    titleElB.dispatchEvent(new FakeEvent("dblclick", { bubbles: true, cancelable: true }));
    await sleep(20);
    const inlineInput = env.doc.querySelector('[data-testid="paseo-finder-inline-rename-input"]');
    assert.ok(inlineInput, "R3 dblclick must mount inline rename input on Host B");
    inlineInput.value = "Host B Renamed";
    inlineInput.dispatchEvent(new FakeEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true }));
    await sleep(30);
    assert.equal(renameCalls.length, 2);
    assert.equal(renameCalls[1]?.serverId, "srv_host_b", "R3 dblclick must thread serverId='srv_host_b'");
    assert.equal(renameCalls[1]?.title, "Host B Renamed");
    assert.equal(titleElB.textContent, "Host B Renamed");
    assert.equal(env.titleEl.textContent, "Host A Title", "R3 dblclick must NEVER touch Host A's duplicate row");
  } finally {
    dispose();
    env.restoreGlobals();
  }
});

test("E16 rev 3 R5: Option+D flashes sidebar row immediately at key press BEFORE slow save resolves", async () => {
  newWeb.resetExplicitTitleSyncForTesting();
  const env = createFakeEnv({
    pathname: "/h/srv_aaa/workspace/wks_a",
    rowTestId: "sidebar-workspace-row-srv_aaa:wks_a",
    titleTestId: "sidebar-workspace-title-srv_aaa:wks_a",
    initialTitle: "Alpha One",
    sessions: {
      srv_aaa: {
        isLocal: true,
        workspaces: { wks_a: { id: "wks_a", title: "Alpha One" } },
      },
    },
  });
  try {
    let resolveSave!: () => void;
    let saveResolved = false;
    const p = newWeb.toggleCurrentSessionDone({
      workspaceId: "wks_a",
      doc: env.doc as unknown as newWeb.MinimalDocument,
      win: env.win as unknown as newWeb.MinimalWindow,
      targetServerId: "srv_aaa",
      callbacks: {
        isEnabled: () => true,
        onOpenTarget: async () => {},
        onCopyPath: async () => {},
        onRenameThread: () =>
          new Promise<void>((res) => {
            resolveSave = () => {
              saveResolved = true;
              res();
            };
          }),
      },
    });
    // Check immediately while save promise is still pending
    assert.equal(saveResolved, false, "Precondition: save must still be in flight");
    assert.equal(
      env.row.getAttribute("data-paseo-workspace-jump-flash"),
      "true",
      "R5: sidebar row highlight must be active immediately on key press before save finishes",
    );
    resolveSave();
    const res = await p;
    assert.equal(res?.ok, true);
  } finally {
    env.restoreGlobals();
  }
});

test("E16 rev 3 R6: failed Option+D when otherCopyRanFirst schedules 3.5 s post-failure store resync", async () => {
  newWeb.resetExplicitTitleSyncForTesting();
  const sessions = {
    srv_aaa: {
      isLocal: true,
      workspaces: { wks_a: { id: "wks_a", title: "Alpha One" } },
    },
  };
  const env = createFakeEnv({
    pathname: "/h/srv_aaa/workspace/wks_a",
    rowTestId: "sidebar-workspace-row-srv_aaa:wks_a",
    titleTestId: "sidebar-workspace-title-srv_aaa:wks_a",
    initialTitle: "Alpha One",
    sessions,
  });
  const capturedTimers: Array<{ fn: () => void; ms: number }> = [];
  const origSetTimeout = env.win.setTimeout.bind(env.win);
  env.win.setTimeout = ((fn: () => void, ms?: number) => {
    if (ms === TITLE_HOLD_POST_DROP_RESYNC_MS) {
      capturedTimers.push({ fn, ms });
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }
    return origSetTimeout(fn, ms);
  }) as typeof env.win.setTimeout;

  try {
    const res = await newWeb.toggleCurrentSessionDone({
      workspaceId: "wks_a",
      doc: env.doc as unknown as newWeb.MinimalDocument,
      win: env.win as unknown as newWeb.MinimalWindow,
      targetServerId: "srv_aaa",
      otherCopyRanFirst: true,
      callbacks: {
        isEnabled: () => true,
        onOpenTarget: async () => {},
        onCopyPath: async () => {},
        onRenameThread: async () => {
          throw new Error("remote failed");
        },
      },
    });
    assert.equal(res?.ok, false);
    assert.equal(capturedTimers.length, 1, "R6: must schedule one 3.5 s post-failure resync timer when otherCopyRanFirst");
    // Simulate legacy copy's 3.5 s hold rewriting the unsaved title back onto DOM after immediate rollback
    env.titleEl.textContent = "d Alpha One";
    env.headerEl.textContent = "d Alpha One";
    // Fire the 3.5 s resync timer once legacy's hold drops
    capturedTimers[0]!.fn();
    assert.equal(env.titleEl.textContent, "Alpha One", "R6: post-failure resync must restore store title");
    assert.equal(env.headerEl.textContent, "Alpha One", "R6: header must restore store title");
  } finally {
    env.restoreGlobals();
  }
});

// ===========================================================================
// 6. E16 Revision 4 (Round 4, small): S1+S4, S2, S5, S7, and Rename Recent Actions
// ===========================================================================

test("E16 rev 4 S1+S4: archive only treats 'Workspace not found' prefix as already gone, never calls list(), and fails clearly on empty response or missing API", async () => {
  // 1. Shared classifier: empty/null/undefined responses MUST fail (never silently succeed)
  for (const emptyVal of [null, undefined, {}, ""]) {
    const out = classifyArchiveWorkspaceResponse(emptyVal);
    assert.equal(out.status, "failed", `S1+S4: empty archive response (${JSON.stringify(emptyVal)}) must fail`);
    if (out.status === "failed") {
      assert.ok(out.error.length > 0, "S1+S4: empty archive response failure must include a clear error message");
    }
  }

  // 2. Shared classifier: ONLY errors starting with "Workspace not found" count as already gone
  const goneRes = classifyArchiveWorkspaceResponse({
    archivedAt: null,
    error: "Workspace not found: wks_231",
  });
  assert.equal(goneRes.status, "archived", "S1+S4: 'Workspace not found...' error must classify as archived");

  const nonPrefixNotFound = classifyArchiveWorkspaceResponse({
    archivedAt: null,
    error: "Hook failed: Workspace not found inside git worktree",
  });
  assert.equal(
    nonPrefixNotFound.status,
    "failed",
    "S1+S4: error mentioning 'Workspace not found' NOT at the start must still fail",
  );

  // 3. Server handleArchiveWorkspace: NEVER calls workspaces.list() for non-dryRun archive;
  //    session #231 (absent from partial 200-entry list()) failing with another error MUST fail!
  let listCalls = 0;
  const makePartialListCtx = (archiveImpl: (() => Promise<unknown>) | null) =>
    ({
      paseo: {
        workspaces: {
          list: async () => {
            listCalls += 1;
            return { entries: [{ id: "wks_recent_1" }] }; // wks_231 is NOT in newest 200
          },
          ref: archiveImpl
            ? (_id: string) => ({
                current: () => null,
                archive: archiveImpl,
              })
            : (_id: string) => ({ current: () => null }),
        },
      },
    }) as unknown as Parameters<typeof handleArchiveWorkspace>[1];

  const partialFail = await handleArchiveWorkspace(
    { workspaceId: "wks_231", dryRun: false },
    makePartialListCtx(async () => ({ archivedAt: null, error: "Dirty worktree" })),
  );
  assert.equal(partialFail.ok, false, "S1: session outside newest 200 failing archive must return ok: false");
  assert.equal(partialFail.error, "Dirty worktree");
  assert.equal(listCalls, 0, "S1: non-dryRun handleArchiveWorkspace must NOT call workspaces.list()");

  const partialThrow = await handleArchiveWorkspace(
    { workspaceId: "wks_231", dryRun: false },
    makePartialListCtx(async () => {
      throw new Error("Connection reset");
    }),
  );
  assert.equal(partialThrow.ok, false, "S1: non-Workspace-not-found throw on session outside 200 must fail");
  assert.equal(listCalls, 0, "S1: throw handler must NOT call workspaces.list()");

  const notFoundReturn = await handleArchiveWorkspace(
    { workspaceId: "wks_231", dryRun: false },
    makePartialListCtx(async () => ({ archivedAt: null, error: "Workspace not found: wks_231" })),
  );
  assert.equal(notFoundReturn.ok, true, "S1: Workspace not found error return must count as already archived");
  assert.equal(listCalls, 0);

  const notFoundThrow = await handleArchiveWorkspace(
    { workspaceId: "wks_231", dryRun: false },
    makePartialListCtx(async () => {
      throw new Error("Workspace not found");
    }),
  );
  assert.equal(notFoundThrow.ok, true, "S1: Workspace not found throw must count as already archived");
  assert.equal(listCalls, 0);

  // 4. Empty return or missing archive API on server MUST fail with a clear reason
  const emptyRes = await handleArchiveWorkspace(
    { workspaceId: "wks_231", dryRun: false },
    makePartialListCtx(async () => undefined),
  );
  assert.equal(emptyRes.ok, false, "S1+S4: empty archive response must fail");
  assert.ok((emptyRes.error ?? "").length > 0);

  const noApiRes = await handleArchiveWorkspace(
    { workspaceId: "wks_231", dryRun: false },
    makePartialListCtx(null),
  );
  assert.equal(noApiRes.ok, false, "S1+S4: missing archive interface must fail");
  assert.match(noApiRes.error ?? "", /not supported|archive/i);
});

test("E16 rev 4 S2: unprefixed sidebar row passes null host (unknown), never placeholder 'local'", async () => {
  const parsedUnprefixed = newWeb.parseSidebarWorkspaceRowTestId("sidebar-workspace-row-wks_plain");
  assert.ok(parsedUnprefixed);
  assert.equal(parsedUnprefixed.workspaceId, "wks_plain");
  assert.equal(
    parsedUnprefixed.serverId,
    null,
    "S2: unprefixed row must report serverId=null (unknown), never placeholder 'local'",
  );

  // Single host without `isLocal` flag + unprefixed row testId: Pin, dblclick rename, and Delete must never pass 'local'
  newWeb.resetExplicitTitleSyncForTesting();
  const sessions = {
    srv_single: {
      workspaces: {
        wks_plain: { id: "wks_plain", title: "Plain Title", pinnedAt: null },
      },
    },
  };
  const env = createFakeEnv({
    pathname: "/h/srv_single/workspace/wks_plain",
    rowTestId: "sidebar-workspace-row-wks_plain",
    titleTestId: "sidebar-workspace-title-wks_plain",
    initialTitle: "Plain Title",
    sessions,
  });

  const seenRenameHosts: Array<string | null | undefined> = [];
  const seenPinHosts: Array<string | null | undefined> = [];
  const seenArchiveHosts: Array<string | null | undefined> = [];

  const dispose = newWeb.installDesktopRevealHelpers(
    {
      isEnabled: () => true,
      onOpenTarget: async () => {},
      onCopyPath: async () => {},
      getOwnServerId: () => "srv_single",
      onRenameThread: async (_title, meta) => {
        seenRenameHosts.push(meta?.serverId);
      },
      onToggleWorkspacePin: async (wsId, pinned, serverId) => {
        seenPinHosts.push(serverId);
        return { ok: true, workspaceId: wsId, pinned };
      },
      onArchiveWorkspace: async (_wsId, serverId) => {
        seenArchiveHosts.push(serverId);
        return { ok: true };
      },
    },
    env.doc as never,
    env.win as never,
  );

  try {
    // 1. Click unprefixed row + Cmd+Option+P
    env.row.dispatchEvent(new FakeEvent("click", { bubbles: true }));
    env.doc.dispatchEvent(
      new FakeEvent("keydown", { key: "p", code: "KeyP", metaKey: true, altKey: true, bubbles: true }),
    );
    await sleep(30);
    assert.equal(seenPinHosts.length, 1);
    assert.notEqual(seenPinHosts[0], "local", "S2: Pin must never pass placeholder 'local'");

    // 2. Focus unprefixed row + Delete
    env.row.focus();
    env.row.dispatchEvent(new FakeEvent("keydown", { key: "Delete", code: "Delete", bubbles: true, cancelable: true }));
    await sleep(30);
    assert.equal(seenArchiveHosts.length, 1);
    assert.notEqual(seenArchiveHosts[0], "local", "S2: Delete must never pass placeholder 'local'");

    // 3. Double-click unprefixed title + Enter
    env.titleEl.dispatchEvent(new FakeEvent("dblclick", { bubbles: true, cancelable: true }));
    await sleep(20);
    const inp = env.doc.querySelector('[data-testid="paseo-finder-inline-rename-input"]');
    assert.ok(inp);
    inp.value = "Plain Renamed";
    inp.dispatchEvent(new FakeEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true }));
    await sleep(30);
    assert.equal(seenRenameHosts.length, 1);
    assert.notEqual(seenRenameHosts[0], "local", "S2: double-click rename must never pass placeholder 'local'");
  } finally {
    dispose();
    env.restoreGlobals();
  }
});

test("E16 rev 4 S5: clicking Paseo native menuArchiveBtn does NOT show plugin 'Session archived' toast", async () => {
  const env = createFakeEnv({
    pathname: "/h/srv_aaa/workspace/wks_a",
    rowTestId: "sidebar-workspace-row-srv_aaa:wks_a",
    titleTestId: "sidebar-workspace-title-srv_aaa:wks_a",
    initialTitle: "Alpha One",
  });
  try {
    let nativeClicks = 0;
    let completeCalls = 0;
    const menuArchiveBtn = env.doc.createElement("div");
    menuArchiveBtn.setAttribute("data-testid", "sidebar-workspace-menu-archive-srv_aaa:wks_a");
    menuArchiveBtn.addEventListener("click", () => {
      nativeClicks += 1;
    });
    env.doc.body.appendChild(menuArchiveBtn);

    const res = await newWeb.archiveCurrentSidebarSession({
      doc: env.doc as unknown as newWeb.MinimalDocument,
      win: env.win as unknown as newWeb.MinimalWindow,
      target: {
        workspaceId: "wks_a",
        serverId: "srv_aaa",
        source: "context-menu",
        menuArchiveBtn: menuArchiveBtn as unknown as newWeb.MinimalElement,
      },
      onArchiveComplete: () => {
        completeCalls += 1;
      },
    });
    assert.equal(res.ok, true);
    assert.equal(nativeClicks, 1, "S5: must click Paseo's native archive button once");
    assert.equal(completeCalls, 1, "S5: must still run onArchiveComplete cleanup");
    assert.equal(
      env.doc.querySelector('[data-testid="paseo-finder-notice-toast"]'),
      null,
      "S5: must NOT mount our 'Session archived' toast when Paseo's own archive button handles the action",
    );
  } finally {
    env.restoreGlobals();
  }
});

test("E16 rev 4 S7: plugin dispose() clears pending 3.5 s R6 post-failure resync timer", async () => {
  newWeb.resetExplicitTitleSyncForTesting();
  const sessions = {
    srv_aaa: {
      isLocal: true,
      workspaces: { wks_a: { id: "wks_a", title: "Alpha One" } },
    },
  };
  const env = createFakeEnv({
    pathname: "/h/srv_aaa/workspace/wks_a",
    rowTestId: "sidebar-workspace-row-srv_aaa:wks_a",
    titleTestId: "sidebar-workspace-title-srv_aaa:wks_a",
    initialTitle: "Alpha One",
    sessions,
  });

  let nextTimerId = 100;
  const scheduledR6Ids = new Set<number>();
  const clearedIds = new Set<number>();
  const origSetTimeout = env.win.setTimeout.bind(env.win);
  const origClearTimeout = env.win.clearTimeout.bind(env.win);
  env.win.setTimeout = ((fn: () => void, ms?: number) => {
    if (ms === TITLE_HOLD_POST_DROP_RESYNC_MS) {
      const id = ++nextTimerId;
      scheduledR6Ids.add(id);
      return id as unknown as ReturnType<typeof setTimeout>;
    }
    return origSetTimeout(fn, ms);
  }) as typeof env.win.setTimeout;
  env.win.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
    const num = Number(id);
    if (scheduledR6Ids.has(num)) {
      clearedIds.add(num);
      return;
    }
    origClearTimeout(id);
  }) as typeof env.win.clearTimeout;

  // Simulate legacy copy preventing default before our copy runs
  const legacyListener = (ev: FakeEvent) => {
    if (ev.altKey && ev.code === "KeyD") ev.preventDefault();
  };
  env.win.addEventListener("keydown", legacyListener, true);

  const dispose = newWeb.installDesktopRevealHelpers(
    {
      isEnabled: () => true,
      onOpenTarget: async () => {},
      onCopyPath: async () => {},
      getOwnServerId: () => "srv_aaa",
      isOtherCopyPresent: () => true,
      onRenameThread: async () => {
        throw new Error("remote save failed");
      },
    },
    env.doc as never,
    env.win as never,
  );

  try {
    env.doc.dispatchEvent(new FakeEvent("keydown", { key: "d", code: "KeyD", altKey: true, bubbles: true, cancelable: true }));
    await sleep(30);
    assert.equal(scheduledR6Ids.size, 1, "S7 precondition: 3.5 s R6 timer must be scheduled after legacy-first failure");
    dispose();
    const [tid] = Array.from(scheduledR6Ids);
    assert.ok(
      clearedIds.has(tid!),
      `S7: dispose() must clear the pending 3.5 s R6 resync timer (scheduled=${JSON.stringify(Array.from(scheduledR6Ids))}, cleared=${JSON.stringify(Array.from(clearedIds))})`,
    );
  } finally {
    env.win.removeEventListener("keydown", legacyListener, true);
    env.restoreGlobals();
  }
});

test("E16 rev 4 Recent Actions: Settings records client renames (success & failure) via audit-only RPC without a second setTitle", async () => {
  const handlersMod = (await import("../server/handlers")) as Record<string, unknown>;
  const contractsMod = (await import("../shared/contracts")) as Record<string, unknown>;
  const serverIndexSrc = fs.readFileSync(path.join(PLUGIN_ROOT, "index.server.ts"), "utf8");
  const clientIndexSrc = fs.readFileSync(path.join(PLUGIN_ROOT, "index.client.tsx"), "utf8");

  assert.ok(contractsMod.recordActionLogRpc, "Recent Actions: shared/contracts.ts must export recordActionLogRpc");
  assert.equal(
    typeof handlersMod.handleRecordActionLog,
    "function",
    "Recent Actions: server/handlers.ts must export handleRecordActionLog",
  );
  assert.ok(
    serverIndexSrc.includes("recordActionLogRpc") && serverIndexSrc.includes("handleRecordActionLog"),
    "Recent Actions: index.server.ts must register recordActionLogRpc -> handleRecordActionLog",
  );
  assert.ok(
    clientIndexSrc.includes("recordActionLogRpc"),
    "Recent Actions: index.client.tsx saveTitle must record rename success/failure via recordActionLogRpc",
  );

  // 1. handleRecordActionLog writes to getRecentActionLogs() with zero setTitle calls
  const handleRecordActionLog = handlersMod.handleRecordActionLog as (input: {
    target: string;
    resolvedPath: string;
    ok: boolean;
    durationMs?: number;
    message: string;
  }) => Promise<{ ok: boolean; recentActions: Array<{ target: string; resolvedPath: string; ok: boolean; message: string }> }>;
  const getRecentActionLogs = handlersMod.getRecentActionLogs as () => Array<{
    target: string;
    resolvedPath: string;
    ok: boolean;
    message: string;
  }>;

  const okAudit = await handleRecordActionLog({
    target: "workspace-meta",
    resolvedPath: "wks_audit_ok",
    ok: true,
    durationMs: 12,
    message: 'Renamed workspace (wks_audit_ok) to "d Audit Title" [mark-done-shortcut]',
  });
  assert.equal(okAudit.ok, true);
  assert.ok(
    getRecentActionLogs().some((e) => e.resolvedPath === "wks_audit_ok" && e.ok === true && e.message.includes("d Audit Title")),
    "Recent Actions: success rename must appear in Settings recentActions",
  );

  const failAudit = await handleRecordActionLog({
    target: "workspace-meta",
    resolvedPath: "wks_audit_fail",
    ok: false,
    durationMs: 18,
    message: 'Failed to rename workspace (wks_audit_fail) to "d Audit Fail" [mark-done-shortcut]: disconnected',
  });
  assert.equal(failAudit.ok, true);
  assert.ok(
    getRecentActionLogs().some((e) => e.resolvedPath === "wks_audit_fail" && e.ok === false && e.message.includes("disconnected")),
    "Recent Actions: failed rename must appear in Settings recentActions with ok=false",
  );

  // 2. Server handleRenameThread failure path must ALSO record into getRecentActionLogs()
  const handleRenameThread = handlersMod.handleRenameThread as (
    input: { workspaceId: string; title: string; source?: string },
    ctx: unknown,
  ) => Promise<{ ok: boolean }>;
  const failThreadRes = await handleRenameThread(
    { workspaceId: "wks_srv_fail", title: "Boom Title", source: "ui" },
    {
      paseo: {
        workspaces: {
          ref: () => ({
            setTitle: async () => {
              throw new Error("daemon rejected title");
            },
          }),
        },
      },
    },
  );
  assert.equal(failThreadRes.ok, false);
  assert.ok(
    getRecentActionLogs().some(
      (e) => e.resolvedPath === "wks_srv_fail" && e.ok === false && e.message.includes("daemon rejected title"),
    ),
    "Recent Actions: handleRenameThread catch path must also record failure in Settings recentActions",
  );
});
