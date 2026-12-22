import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import * as scsWeb from "../client/sidebar-child-sessions-web";
import {
  getSidebarMainSessionClickStatus,
  installSidebarMainSessionClick,
  resolveMainSessionClickAction,
  resolveWorkspaceAttentionClearAction,
  type WorkspaceLayoutStateLike,
} from "../client/sidebar-main-session-click-web";
import { getCatalogForLocale } from "../client/i18n";
import {
  dismissChildren,
} from "../client/sidebar-tree-primitives-web";
import {
  MAX_SIDEBAR_COLLAPSE_ENTRIES,
  classifyHiddenSubsessionAlert,
  planChildSessions,
  setParentCollapseChoice,
  type ChildSessionAgent,
  type SidebarCollapseStateStore,
} from "../shared/sidebar-child-sessions";
import {
  FlapReportSchema,
  SIDEBAR_TELEMETRY_BLOCKS_ON_SCREEN_KEY,
  SIDEBAR_TELEMETRY_MAIN_CLICKS_CORRECTED_KEY,
  SIDEBAR_TELEMETRY_TOGGLES_ON_SCREEN_KEY,
} from "../shared/flap-report";
import { recordFlapReport } from "../server/flap-report";

const PLUGIN_ROOT = path.resolve(import.meta.dirname, "..");

const LEGACY_NAMES = {
  styleId: "paseo-finder-sidebar-child-sessions-style",
  tabBlockTestId: "paseo-finder-sidebar-child-rows",
  tabRowTestId: "paseo-finder-sidebar-child-row",
  movedBrandBadgeTestId: "paseo-finder-moved-child-brand",
  rowKeyAttr: "data-row-key",
  prefsKey: "paseo:finder-plugin:sidebar-child-sessions",
  eventName: "paseo-finder:sidebar-child-sessions",
};

// ---------------------------------------------------------------------------
// Minimal DOM harness supporting real event propagation, MutationObserver,
// and coexistence with the real legacy 900c50c module.
// ---------------------------------------------------------------------------

class FakeNode {
  tagName: string;
  id = "";
  className = "";
  type = "";
  title = "";
  disabled = false;
  nodeType = 1;
  attrs = new Map<string, string>();
  style: Record<string, string> = {};
  children: FakeNode[] = [];
  parentElement: FakeNode | null = null;
  listeners = new Map<string, Array<{ fn: (ev: any) => void; capture: boolean }>>();
  rect = { top: 0, bottom: 28, left: 0, right: 240, width: 240, height: 28 };
  private _text = "";

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }

  get textContent(): string {
    if (this.children.length === 0) return this._text;
    return this._text + this.children.map((c) => c.textContent).join("");
  }
  set textContent(v: string) {
    this._text = String(v ?? "");
    for (const c of this.children) c.parentElement = null;
    this.children = [];
  }
  get firstElementChild(): FakeNode | null {
    return this.children[0] ?? null;
  }
  getAttribute(name: string): string | null {
    if (name === "id") return this.id || null;
    if (name === "class") return this.className || null;
    return this.attrs.get(name) ?? null;
  }
  hasAttribute(name: string): boolean {
    return this.getAttribute(name) !== null;
  }
  setAttribute(name: string, value: string): void {
    const v = String(value);
    if (name === "id") this.id = v;
    else if (name === "class") this.className = v;
    else this.attrs.set(name, v);
  }
  removeAttribute(name: string): void {
    if (name === "id") this.id = "";
    else if (name === "class") this.className = "";
    else this.attrs.delete(name);
  }
  appendChild(child: FakeNode): FakeNode {
    if (child.parentElement) child.remove();
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
  append(...nodes: FakeNode[]): void {
    for (const n of nodes) this.appendChild(n);
  }
  remove(): void {
    if (!this.parentElement) return;
    const idx = this.parentElement.children.indexOf(this);
    if (idx >= 0) this.parentElement.children.splice(idx, 1);
    this.parentElement = null;
  }
  contains(node: FakeNode | null | undefined): boolean {
    let cur = node ?? null;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentElement;
    }
    return false;
  }
  getBoundingClientRect() {
    return this.rect;
  }
  addEventListener(type: string, fn: (ev: any) => void, capture = false): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push({ fn, capture: Boolean(capture) });
    this.listeners.set(type, arr);
  }
  removeEventListener(type: string, fn: (ev: any) => void, capture = false): void {
    const arr = this.listeners.get(type) ?? [];
    const idx = arr.findIndex((x) => x.fn === fn && x.capture === Boolean(capture));
    if (idx >= 0) arr.splice(idx, 1);
  }
  matches(selector: string): boolean {
    return selector
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .some((part) => matchSimple(this, part));
  }
  closest(selector: string): FakeNode | null {
    let cur: FakeNode | null = this;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  querySelectorAll(selector: string): FakeNode[] {
    const out: FakeNode[] = [];
    const walk = (node: FakeNode) => {
      for (const child of node.children) {
        if (matchDescendant(child, selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector: string): FakeNode | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

function matchSimple(el: FakeNode, sel: string): boolean {
  let rest = sel.trim();
  if (!rest) return false;
  const tagMatch = /^([a-zA-Z0-9_-]+)/.exec(rest);
  if (tagMatch) {
    if (el.tagName !== tagMatch[1]!.toUpperCase()) return false;
    rest = rest.slice(tagMatch[0].length);
  }
  const attrRe = /\[([a-zA-Z0-9_-]+)(?:([\^$*]?)=["']([^"']*)["'])?\]/g;
  let m: RegExpExecArray | null;
  let consumed = "";
  while ((m = attrRe.exec(rest)) !== null) {
    consumed += m[0];
    const attrName = m[1]!;
    const op = m[2] ?? "";
    const expected = m[3];
    const actual = el.getAttribute(attrName);
    if (expected === undefined) {
      if (actual === null) return false;
    } else if (op === "^") {
      if (actual === null || !actual.startsWith(expected)) return false;
    } else if (op === "$") {
      if (actual === null || !actual.endsWith(expected)) return false;
    } else if (op === "*") {
      if (actual === null || !actual.includes(expected)) return false;
    } else if (actual !== expected) {
      return false;
    }
  }
  const rem = rest.replace(attrRe, "");
  if (rem.startsWith(".")) {
    const cls = rem.slice(1);
    return el.className.split(/\s+/).includes(cls);
  }
  if (rem.startsWith("#")) {
    return el.id === rem.slice(1);
  }
  return rem.length === 0 || consumed.length > 0;
}

function matchDescendant(el: FakeNode, selector: string): boolean {
  return selector
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .some((part) => {
      const tokens = part.split(/\s+/).filter(Boolean);
      if (tokens.length === 1) return matchSimple(el, tokens[0]!);
      if (!matchSimple(el, tokens[tokens.length - 1]!)) return false;
      let cur = el.parentElement;
      for (let i = tokens.length - 2; i >= 0; i -= 1) {
        while (cur && !matchSimple(cur, tokens[i]!)) cur = cur.parentElement;
        if (!cur) return false;
        cur = cur.parentElement;
      }
      return true;
    });
}

function createFakeDomEnv(
  opts: {
    initialPath?: string;
    initialStorage?: Record<string, string>;
    locale?: string;
  } = {},
) {
  const storageMap = new Map<string, string>(Object.entries(opts.initialStorage ?? {}));
  const storageWrites: Array<{ key: string; value: string }> = [];
  const docListeners = new Map<string, Array<{ fn: (ev: any) => void; capture: boolean }>>();
  const winListeners = new Map<string, Array<(ev: any) => void>>();
  const observerCallbacks: Array<(records: any[]) => void> = [];
  const pendingTimers = new Map<number, { fn: () => void; ms: number }>();
  const activeIntervals = new Map<number, { fn: () => void; ms: number }>();
  let nextTimerId = 1;

  const root = new FakeNode("html");
  const head = new FakeNode("head");
  const body = new FakeNode("body");
  root.appendChild(head);
  root.appendChild(body);

  const initialPath = opts.initialPath ?? "/workspace/ws-p1/agent/p1";
  const win: any = {
    location: { pathname: initialPath, href: `http://localhost${initialPath}`, search: "", hash: "" },
    navigator: { language: opts.locale ?? "en-US", userAgent: "Electron/35.0.0" },
    innerWidth: 1280,
    innerHeight: 800,
    localStorage: {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storageWrites.push({ key: k, value: String(v) });
        storageMap.set(k, String(v));
      },
      removeItem: (k: string) => {
        storageMap.delete(k);
      },
    },
    setTimeout: (fn: () => void, ms = 0) => {
      const id = nextTimerId++;
      pendingTimers.set(id, { fn, ms });
      return id;
    },
    clearTimeout: (id: number) => {
      pendingTimers.delete(id);
    },
    setInterval: (fn: () => void, ms = 0) => {
      const id = nextTimerId++;
      activeIntervals.set(id, { fn, ms });
      return id;
    },
    clearInterval: (id: number) => {
      activeIntervals.delete(id);
    },
    requestAnimationFrame: (cb: () => void) => {
      cb();
      return 1;
    },
    cancelAnimationFrame: () => {},
    matchMedia: () => ({ matches: false }),
    getComputedStyle: () => ({ visibility: "visible", backgroundColor: "rgb(255, 255, 255)" }),
    addEventListener: (type: string, fn: (ev: any) => void) => {
      const arr = winListeners.get(type) ?? [];
      arr.push(fn);
      winListeners.set(type, arr);
    },
    removeEventListener: (type: string, fn: (ev: any) => void) => {
      const arr = winListeners.get(type) ?? [];
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    },
    dispatchEvent: (ev: any) => {
      for (const fn of [...(winListeners.get(ev.type) ?? [])]) fn(ev);
      return true;
    },
    MutationObserver: class {
      cb: (records: any[]) => void;
      constructor(cb: (records: any[]) => void) {
        this.cb = cb;
      }
      observe() {
        observerCallbacks.push(this.cb);
      }
      disconnect() {
        const idx = observerCallbacks.indexOf(this.cb);
        if (idx >= 0) observerCallbacks.splice(idx, 1);
      }
      takeRecords() {
        return [];
      }
    },
  };

  const doc: any = {
    head,
    body,
    documentElement: root,
    defaultView: win,
    activeElement: body as FakeNode | null,
    visibilityState: "visible",
    hidden: false,
    createElement: (tag: string) => new FakeNode(tag),
    createElementNS: (_ns: string, tag: string) => new FakeNode(tag),
    getElementById: (id: string) => {
      const walk = (n: FakeNode): FakeNode | null => {
        if (n.id === id) return n;
        for (const c of n.children) {
          const hit = walk(c);
          if (hit) return hit;
        }
        return null;
      };
      return walk(root);
    },
    querySelectorAll: (sel: string) => root.querySelectorAll(sel),
    querySelector: (sel: string) => root.querySelector(sel),
    addEventListener: (type: string, fn: (ev: any) => void, capture = false) => {
      const arr = docListeners.get(type) ?? [];
      arr.push({ fn, capture: Boolean(capture) });
      docListeners.set(type, arr);
    },
    removeEventListener: (type: string, fn: (ev: any) => void, capture = false) => {
      const arr = docListeners.get(type) ?? [];
      const idx = arr.findIndex((x) => x.fn === fn && x.capture === Boolean(capture));
      if (idx >= 0) arr.splice(idx, 1);
    },
  };
  win.document = doc;

  // Dispatch a real capture -> target -> bubble event through document and ancestor chain.
  const dispatchEventOn = (target: FakeNode, type: string, extra: Record<string, unknown> = {}) => {
    let stopped = false;
    let defaultPrevented = false;
    const ev: any = {
      type,
      target,
      currentTarget: null,
      button: 0,
      buttons: 1,
      clientX: 40,
      clientY: 14,
      pointerType: "mouse",
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      key: "",
      ...extra,
      get defaultPrevented() {
        return defaultPrevented;
      },
      preventDefault() {
        defaultPrevented = true;
      },
      stopPropagation() {
        stopped = true;
      },
    };
    const pathNodes: FakeNode[] = [];
    let cur: FakeNode | null = target;
    while (cur) {
      pathNodes.unshift(cur);
      cur = cur.parentElement;
    }
    // 1. Document capture listeners
    for (const l of [...(docListeners.get(type) ?? [])].filter((x) => x.capture)) {
      if (stopped) break;
      ev.currentTarget = doc;
      l.fn(ev);
    }
    // 2. Ancestor capture listeners
    for (const node of pathNodes) {
      if (stopped) break;
      for (const l of [...(node.listeners.get(type) ?? [])].filter((x) => x.capture)) {
        if (stopped) break;
        ev.currentTarget = node;
        l.fn(ev);
      }
    }
    // 3. Target & bubble listeners
    for (let i = pathNodes.length - 1; i >= 0; i -= 1) {
      if (stopped) break;
      const node = pathNodes[i]!;
      for (const l of [...(node.listeners.get(type) ?? [])].filter((x) => !x.capture)) {
        if (stopped) break;
        ev.currentTarget = node;
        l.fn(ev);
      }
    }
    // 4. Document bubble listeners
    if (!stopped) {
      for (const l of [...(docListeners.get(type) ?? [])].filter((x) => !x.capture)) {
        if (stopped) break;
        ev.currentTarget = doc;
        l.fn(ev);
      }
    }
    return ev;
  };

  const addPaseo0215Row = (
    list: FakeNode,
    serverId: string,
    workspaceId: string,
    rowOpts: { hasMetaRow?: boolean } = {},
  ) => {
    const item = new FakeNode("div");
    const row = new FakeNode("div");
    row.setAttribute("data-testid", `sidebar-workspace-row-${serverId}:${workspaceId}`);
    row.setAttribute("role", "button");
    const rowContent = new FakeNode("div");
    const rowMain = new FakeNode("div");
    const leadingWrap = new FakeNode("div");
    const projIcon = new FakeNode("div");
    projIcon.setAttribute("data-testid", `sidebar-row-project-icon-${serverId}:${workspaceId}`);
    const iconBox = new FakeNode("div");
    iconBox.rect = { top: 6, left: 10, right: 26, bottom: 22, width: 16, height: 16 };
    projIcon.appendChild(iconBox);
    leadingWrap.appendChild(projIcon);
    const contentCol = new FakeNode("div");
    const titleRow = new FakeNode("div");
    const titleText = new FakeNode("div");
    titleText.setAttribute("data-testid", `sidebar-workspace-title-${serverId}:${workspaceId}`);
    titleText.textContent = `Workspace ${workspaceId}`;
    const titleTrailing = new FakeNode("div");
    titleRow.append(titleText, titleTrailing);
    const metaWrap = new FakeNode("div");
    if (rowOpts.hasMetaRow !== false) {
      const metaLine = new FakeNode("div");
      metaLine.textContent = "main · local";
      metaLine.rect = { top: 20, left: 40, right: 220, bottom: 36, width: 180, height: 16 };
      metaWrap.rect = { top: 20, left: 40, right: 240, bottom: 36, width: 200, height: 16 };
      metaWrap.appendChild(metaLine);
    } else {
      metaWrap.rect = { top: 20, left: 40, right: 240, bottom: 20, width: 200, height: 0 };
    }
    contentCol.append(titleRow, metaWrap);
    rowMain.append(leadingWrap, contentCol);
    rowContent.appendChild(rowMain);
    row.appendChild(rowContent);
    item.appendChild(row);
    list.appendChild(item);
    return { item, row, rowMain, leadingWrap, contentCol, titleRow, titleText, titleTrailing, metaWrap };
  };

  const flushTimers = () => {
    const entries = [...pendingTimers.entries()];
    pendingTimers.clear();
    for (const [, t] of entries) t.fn();
  };

  const runIntervals = () => {
    for (const iv of [...activeIntervals.values()]) iv.fn();
  };

  const emitMutations = (records: any[]) => {
    for (const cb of [...observerCallbacks]) cb(records);
  };

  return {
    win,
    doc,
    head,
    body,
    storageMap,
    storageWrites,
    pendingTimers,
    activeIntervals,
    dispatchEventOn,
    addPaseo0215Row,
    flushTimers,
    runIntervals,
    emitMutations,
  };
}

// ---------------------------------------------------------------------------
// 1. Part C1: Disjoint v2 names + rules/legacy-shared-identifiers.json + ast-grep
// ---------------------------------------------------------------------------

test("C1: new sidebar-child-sessions names are disjoint from legacy 900c50c and locked by rules + ast-grep", () => {
  assert.notEqual(scsWeb.TAB_BLOCK_TESTID, LEGACY_NAMES.tabBlockTestId);
  assert.notEqual(scsWeb.TAB_ROW_TESTID, LEGACY_NAMES.tabRowTestId);
  assert.notEqual(scsWeb.MOVED_BRAND_BADGE_TESTID, LEGACY_NAMES.movedBrandBadgeTestId);
  assert.notEqual(scsWeb.SIDEBAR_CHILD_SESSIONS_STYLE_ID, LEGACY_NAMES.styleId);
  assert.notEqual(scsWeb.ROW_KEY_ATTR, LEGACY_NAMES.rowKeyAttr);
  assert.notEqual(scsWeb.SIDEBAR_CHILD_SESSIONS_PREFS_KEY, LEGACY_NAMES.prefsKey);
  assert.notEqual(scsWeb.SIDEBAR_CHILD_SESSIONS_EVENT, LEGACY_NAMES.eventName);
  assert.ok(scsWeb.COLLAPSE_TOGGLE_TESTID.length > 0);

  const rulesRaw = fs.readFileSync(
    path.join(PLUGIN_ROOT, "rules", "legacy-shared-identifiers.json"),
    "utf8",
  );
  const rules = JSON.parse(rulesRaw) as {
    identifiers: Array<{ name: string; disposition: string; idleVerdict: string }>;
  };
  for (const legacyName of [
    LEGACY_NAMES.styleId,
    LEGACY_NAMES.tabBlockTestId,
    LEGACY_NAMES.movedBrandBadgeTestId,
    LEGACY_NAMES.rowKeyAttr,
  ]) {
    const entry = rules.identifiers.find((e) => e.name === legacyName);
    assert.ok(entry, `rules/legacy-shared-identifiers.json must track ${legacyName}`);
    assert.equal(entry!.disposition, "renamed", `${legacyName} must be disposition=renamed`);
    assert.equal(entry!.idleVerdict, "renamed", `${legacyName} must be idleVerdict=renamed`);
  }

  // Verify the ast-grep rule catches a synthetic regression on a scratch copy outside /tmp.
  const scratchBase = path.join(os.homedir(), ".cache", "paseo-powerpack-stage", "t-205");
  fs.mkdirSync(scratchBase, { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(scratchBase, "ast-grep-check-"));
  try {
    fs.mkdirSync(path.join(tmpDir, "client"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, "rules", "ast-grep"), { recursive: true });
    fs.copyFileSync(path.join(PLUGIN_ROOT, "sgconfig.yml"), path.join(tmpDir, "sgconfig.yml"));
    fs.copyFileSync(
      path.join(PLUGIN_ROOT, "rules", "ast-grep", "ts-no-legacy-sidebar-child-identifiers.yml"),
      path.join(tmpDir, "rules", "ast-grep", "ts-no-legacy-sidebar-child-identifiers.yml"),
    );
    fs.writeFileSync(
      path.join(tmpDir, "client", "sidebar-child-sessions-web.ts"),
      'export function bad(el: any) { el.setAttribute("data-testid", "paseo-finder-sidebar-child-rows"); el.setAttribute("data-row-key", "x"); el.id = "paseo-finder-sidebar-child-sessions-style"; }\n',
    );
    const badScan = spawnSync("ast-grep", ["scan", "--json"], { cwd: tmpDir, encoding: "utf8" });
    const badHits = JSON.parse(badScan.stdout || "[]") as Array<{ ruleId?: string }>;
    assert.equal(
      badHits.filter((h) => h.ruleId === "ts-no-legacy-sidebar-child-identifiers").length,
      3,
      "ast-grep rule must catch all 3 legacy identifier writes (RED proof)",
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2. Part C2 & C5 & Acceptance 5: First-start migration without writing old key
// ---------------------------------------------------------------------------

test("C2 & C5 & Acceptance 5: first start migrates existing enabled:false with backup and never writes old key when no old copy exists", () => {
  const legacyInitialObj = {
    enabled: false,
    tabChildren: true,
    colleagues: false,
    modelIcons: "different",
  };
  const env = createFakeDomEnv({
    initialStorage: {
      [LEGACY_NAMES.prefsKey]: JSON.stringify(legacyInitialObj),
    },
  });

  const prefs = scsWeb.readSidebarChildSessionsPrefs(env.win);
  assert.equal(prefs.enabled, false, "Acceptance 5: existing enabled:false must survive first start");
  assert.equal(prefs.colleagues, false, "C2: existing colleagues:false must survive");
  assert.equal(prefs.modelIcons, "different", "C2: existing modelIcons must survive");
  assert.equal(prefs.defaultState, "collapsed", "A1: defaultState must default to collapsed");
  assert.equal(prefs.mainRowOpensMainSession, true, "B1 / D1: mainRowOpensMainSession must default to true");
  assert.deepEqual(prefs.legacyKeyBackup, legacyInitialObj, "C5: backup of previous old key must be kept");

  const legacyWrites = env.storageWrites.filter((w) => w.key === LEGACY_NAMES.prefsKey);
  assert.equal(legacyWrites.length, 0, "C3: must NOT write old key when no old copy is present");
  assert.ok(env.storageMap.has(scsWeb.SIDEBAR_CHILD_SESSIONS_PREFS_KEY), "C2: must persist migrated prefs to v2 key");
});

// ---------------------------------------------------------------------------
// 3. Part C3, C4 & Acceptance 4: Real legacy 900c50c coexistence (both load orders)
// ---------------------------------------------------------------------------

test("C3, C4 & Acceptance 4: real legacy 900c50c + v1.10.0 coexist in both load orders (0 old rows, 0 v2 removals over 60s, clean reload, max-3 disable cap)", async () => {
  const legacyDir =
    process.env.PASEO_LEGACY_900C50C_DIR ??
    path.join(os.homedir(), ".cache", "paseo-powerpack-stage", "t-196", "legacy-900c50c");
  const legacyFile = path.join(legacyDir, "client", "sidebar-child-sessions-web.ts");
  assert.equal(fs.existsSync(legacyFile), true, `Expected real legacy 900c50c at ${legacyFile}`);
  const legacyMod = (await import(legacyFile)) as {
    installSidebarChildSessions: (doc?: any) => { (): void; renderNow(): void };
  };

  const makeStore = () => ({
    getState: () => ({
      sessions: {
        srv_A: {
          agents: new Map([
            ["p1", { id: "p1", workspaceId: "wks_P", title: "Main P", status: "idle", createdAt: "2026-12-16T00:00:00Z" }],
            ["c1", { id: "c1", workspaceId: "wks_P", parentAgentId: "p1", title: "Child 1", status: "idle", createdAt: "2026-12-16T00:01:00Z" }],
            ["c2", { id: "c2", workspaceId: "wks_P", parentAgentId: "p1", title: "Child 2", status: "idle", createdAt: "2026-12-16T00:02:00Z" }],
          ]),
          workspaces: new Map([["wks_P", { id: "wks_P", title: "Main P", status: "done" }]]),
        },
      },
    }),
  });

  // Helper: wire global window/document + fake Metro registry for legacy 900c50c (which reads globals).
  const withGlobalDom = (env: ReturnType<typeof createFakeDomEnv>, store: any, fn: () => void) => {
    const origWin = Object.getOwnPropertyDescriptor(globalThis, "window");
    const origDoc = Object.getOwnPropertyDescriptor(globalThis, "document");
    const origMO = Object.getOwnPropertyDescriptor(globalThis, "MutationObserver");
    const metroMap = new Map<number, any>([
      [1, { isInitialized: true, publicModule: { exports: { useSessionStore: store } } }],
    ]);
    env.win.__c = metroMap;
    Object.defineProperty(globalThis, "window", { value: env.win, configurable: true, writable: true });
    Object.defineProperty(globalThis, "document", { value: env.doc, configurable: true, writable: true });
    Object.defineProperty(globalThis, "MutationObserver", { value: env.win.MutationObserver, configurable: true, writable: true });
    try {
      fn();
    } finally {
      if (origWin) Object.defineProperty(globalThis, "window", origWin);
      else delete (globalThis as any).window;
      if (origDoc) Object.defineProperty(globalThis, "document", origDoc);
      else delete (globalThis as any).document;
      if (origMO) Object.defineProperty(globalThis, "MutationObserver", origMO);
      else delete (globalThis as any).MutationObserver;
    }
  };

  for (const loadOrder of ["old-first", "new-first"] as const) {
    const env = createFakeDomEnv({
      initialPath: "/workspace/wks_P/agent/p1",
      initialStorage: {
        [LEGACY_NAMES.prefsKey]: JSON.stringify({ enabled: true, tabChildren: true, colleagues: true }),
      },
    });
    const list = new FakeNode("div");
    list.setAttribute("data-testid", "sidebar-workspace-list-proj");
    env.body.appendChild(list);
    env.addPaseo0215Row(list, "srv_A", "wks_P");
    const store = makeStore();

    withGlobalDom(env, store, () => {
      const realNow = Date.now;
      let fakeNow = 1_700_000_000_000;
      Date.now = () => fakeNow;
      let disposeOld: { (): void; renderNow(): void } | null = null;
      let disposeNew: ReturnType<typeof scsWeb.installSidebarChildSessions> | null = null;
      try {
        if (loadOrder === "old-first") {
          disposeOld = legacyMod.installSidebarChildSessions(env.doc);
          disposeOld.renderNow();
          assert.equal(
            env.doc.querySelectorAll(`[data-testid="${LEGACY_NAMES.tabRowTestId}"]`).length,
            2,
            "old-first: legacy copy initially draws 2 legacy rows",
          );
          disposeNew = scsWeb.installSidebarChildSessions(env.doc, {
            win: env.win,
            storeOverride: store as never,
            getLegacyPeerDetected: () => true,
          });
          disposeNew.renderNow();
        } else {
          disposeNew = scsWeb.installSidebarChildSessions(env.doc, {
            win: env.win,
            storeOverride: store as never,
          });
          disposeNew.renderNow();
          assert.equal(
            env.storageWrites.filter((w) => w.key === LEGACY_NAMES.prefsKey).length,
            0,
            "new-first: must not write old key before old copy appears",
          );
          disposeOld = legacyMod.installSidebarChildSessions(env.doc);
          disposeOld.renderNow();
          assert.equal(
            env.doc.querySelectorAll(`[data-testid="${LEGACY_NAMES.tabRowTestId}"]`).length,
            2,
            "new-first: legacy copy draws 2 legacy rows on arrival",
          );
          disposeNew.renderNow();
        }

        // Legacy key was switched off (preserving other fields) and legacy event fired -> flush legacy timer.
        const savedLegacy = JSON.parse(env.storageMap.get(LEGACY_NAMES.prefsKey) ?? "{}");
        assert.equal(savedLegacy.enabled, false, `${loadOrder}: old key must be switched off`);
        assert.equal(savedLegacy.colleagues, true, `${loadOrder}: old key must keep other fields`);
        env.flushTimers();
        disposeOld!.renderNow();

        // Old copy has stopped and cleared its own legacy nodes.
        assert.equal(
          env.doc.querySelectorAll(`[data-testid="${LEGACY_NAMES.tabRowTestId}"]`).length,
          0,
          `${loadOrder}: old copy must draw 0 rows after being switched off`,
        );
        assert.equal(env.doc.getElementById(LEGACY_NAMES.styleId), null);

        // Advance past 5s quiet resume window so new copy takes over cleanly if it stood down.
        fakeNow += 1_000;
        env.runIntervals();
        fakeNow += 6_000;
        env.runIntervals();
        disposeNew!.renderNow();

        // Expand parent to also verify v2 tab blocks survive legacy clear() untouched!
        const toggle = env.doc.querySelector(`[data-testid="${scsWeb.COLLAPSE_TOGGLE_TESTID}"]`);
        assert.ok(toggle, `${loadOrder}: v2 toggle must be mounted after takeover`);
        env.dispatchEventOn(toggle!, "click");

        const v2Style = env.doc.getElementById(scsWeb.SIDEBAR_CHILD_SESSIONS_STYLE_ID);
        const v2Block = env.doc.querySelector(`[data-testid="${scsWeb.TAB_BLOCK_TESTID}"]`);
        assert.ok(v2Style, `${loadOrder}: v2 style must be mounted`);
        assert.ok(v2Block, `${loadOrder}: v2 block must be mounted when expanded`);

        // Simulate 60 seconds of interleaved renders from BOTH old copy (calling clear() every time) and new copy.
        let v2RemovalsOrReadds = 0;
        for (let sec = 1; sec <= 60; sec += 1) {
          fakeNow += 1_000;
          disposeOld!.renderNow();
          disposeNew!.renderNow();
          if (
            env.doc.getElementById(scsWeb.SIDEBAR_CHILD_SESSIONS_STYLE_ID) !== v2Style ||
            env.doc.querySelector(`[data-testid="${scsWeb.TAB_BLOCK_TESTID}"]`) !== v2Block ||
            env.doc.querySelector(`[data-testid="${scsWeb.COLLAPSE_TOGGLE_TESTID}"]`) !== toggle
          ) {
            v2RemovalsOrReadds += 1;
          }
          assert.equal(
            env.doc.querySelectorAll(`[data-testid="${LEGACY_NAMES.tabRowTestId}"]`).length,
            0,
            `${loadOrder}: 0 legacy rows at t+${sec}s`,
          );
        }
        assert.equal(
          v2RemovalsOrReadds,
          0,
          `${loadOrder}: 60s after takeover must have 0 removals/re-additions of v2 nodes`,
        );

        // Simulate reload on the same localStorage: old copy draws 0 rows immediately!
        disposeOld!();
        disposeNew!();
        const disposeOldReload = legacyMod.installSidebarChildSessions(env.doc);
        disposeOldReload.renderNow();
        assert.equal(
          env.doc.querySelectorAll(`[data-testid="${LEGACY_NAMES.tabRowTestId}"]`).length,
          0,
          `${loadOrder}: after reload, old copy must draw 0 rows`,
        );
        const disposeNewReload = scsWeb.installSidebarChildSessions(env.doc, {
          win: env.win,
          storeOverride: store as never,
        });
        disposeNewReload.renderNow();
        assert.ok(env.doc.getElementById(scsWeb.SIDEBAR_CHILD_SESSIONS_STYLE_ID));
        assert.ok(env.doc.querySelector(`[data-testid="${scsWeb.COLLAPSE_TOGGLE_TESTID}"]`));
        disposeOldReload();
        disposeNewReload();
      } finally {
        Date.now = realNow;
        disposeOld?.();
        disposeNew?.();
      }
    });
  }

  // C3 max-3 attempts cap: if legacy key is flipped back on after 3 attempts, stop writing & stand down.
  {
    const env = createFakeDomEnv({
      initialStorage: {
        [LEGACY_NAMES.prefsKey]: JSON.stringify({ enabled: true, tabChildren: true, colleagues: true }),
      },
    });
    const list = new FakeNode("div");
    list.setAttribute("data-testid", "sidebar-workspace-list-proj");
    env.body.appendChild(list);
    env.addPaseo0215Row(list, "srv_A", "wks_P");
    const store = makeStore();
    const dispose = scsWeb.installSidebarChildSessions(env.doc, {
      win: env.win,
      storeOverride: store as never,
      getLegacyPeerDetected: () => true,
    });
    try {
      // Mount persistent legacy style to simulate stubborn old copy.
      const legacyStyle = new FakeNode("style");
      legacyStyle.id = LEGACY_NAMES.styleId;
      legacyStyle.textContent = '[data-testid="paseo-finder-sidebar-child-row"]{height:32px;}';
      env.head.appendChild(legacyStyle);

      // Attempts 1, 2, 3
      for (let i = 1; i <= 3; i += 1) {
        env.storageMap.set(LEGACY_NAMES.prefsKey, JSON.stringify({ enabled: true, tabChildren: true }));
        dispose.renderNow();
        const after = JSON.parse(env.storageMap.get(LEGACY_NAMES.prefsKey) ?? "{}");
        assert.equal(after.enabled, false, `attempt ${i} must switch legacy key off`);
      }
      const writesAfter3 = env.storageWrites.filter((w) => w.key === LEGACY_NAMES.prefsKey).length;
      assert.equal(writesAfter3, 3, "must have written legacy key exactly 3 times");

      // 4th flip back on -> exhausted, must NOT write legacy key a 4th time, and must stand down!
      env.storageMap.set(LEGACY_NAMES.prefsKey, JSON.stringify({ enabled: true, tabChildren: true }));
      dispose.renderNow();
      const writesAfter4 = env.storageWrites.filter((w) => w.key === LEGACY_NAMES.prefsKey).length;
      assert.equal(writesAfter4, 3, "C3: must cap disable attempts at 3 per window load");
      const status = scsWeb.getSidebarChildSessionsStatus();
      assert.equal(status.legacyDisableExhausted, true, "C3: must report legacyDisableExhausted=true");
      assert.equal(status.conflict.mode, "stood-down", "C3: must stand down when exhausted");
    } finally {
      dispose();
    }
  }
});

// ---------------------------------------------------------------------------
// 4. Part A (A1–A8) & Acceptance 1, 2, 6
// ---------------------------------------------------------------------------

test("A1–A8 & Acceptance 1, 2, 6: default collapsed, toggle placement/a11y/keyboard/alert wording, persistence bounded 200, hidden moved rows + exceptions, selected parent look", () => {
  const env = createFakeDomEnv({ initialPath: "/workspace/ws-p1/agent/c1" });
  const list = new FakeNode("div");
  list.setAttribute("data-testid", "sidebar-workspace-list-proj");
  const pinnedList = new FakeNode("div");
  pinnedList.setAttribute("data-testid", "sidebar-pinned-list");
  env.body.append(list, pinnedList);

  const p1Dom = env.addPaseo0215Row(list, "srv_1", "ws-p1");
  const movedNormalDom = env.addPaseo0215Row(list, "srv_1", "ws-c-moved");
  const movedSelectedDom = env.addPaseo0215Row(list, "srv_1", "ws-c-selected");
  movedSelectedDom.row.setAttribute("aria-selected", "true");
  env.addPaseo0215Row(pinnedList, "srv_1", "ws-c-pinned");
  // Parent p2 has >5 tab children + 1 failed child; p3 has only running/finished children.
  const p2Dom = env.addPaseo0215Row(list, "srv_1", "ws-p2");
  const p3Dom = env.addPaseo0215Row(list, "srv_1", "ws-p3");
  // Orphan child whose parent ws-offscreen is NOT on screen (A5: hide nothing).
  env.addPaseo0215Row(list, "srv_1", "ws-c-orphan");

  const agentsMap = new Map<string, any>([
    ["p1", { id: "p1", workspaceId: "ws-p1", title: "Parent 1", status: "idle", createdAt: "2026-12-16T00:00:00Z" }],
    ["c1", { id: "c1", workspaceId: "ws-p1", parentAgentId: "p1", title: "Tab Child 1", status: "idle", createdAt: "2026-12-16T00:01:00Z" }],
    ["c2", { id: "c2", workspaceId: "ws-p1", parentAgentId: "p1", title: "Tab Perm", status: "idle", requiresAttention: true, attentionReason: "permission", pendingPermissions: [{ id: "pm1" }], createdAt: "2026-12-16T00:02:00Z" }],
    ["cm1", { id: "cm1", workspaceId: "ws-c-moved", parentAgentId: "p1", title: "Moved Child", status: "idle", createdAt: "2026-12-16T00:03:00Z" }],
    ["cm2", { id: "cm2", workspaceId: "ws-c-selected", parentAgentId: "p1", title: "Selected Moved Child", status: "idle", createdAt: "2026-12-16T00:04:00Z" }],
    ["cm3", { id: "cm3", workspaceId: "ws-c-pinned", parentAgentId: "p1", title: "Pinned Child", status: "idle", createdAt: "2026-12-16T00:05:00Z" }],

    ["p2", { id: "p2", workspaceId: "ws-p2", title: "Parent 2", status: "idle", createdAt: "2026-12-16T00:00:00Z" }],
    ["p2c1", { id: "p2c1", workspaceId: "ws-p2", parentAgentId: "p2", title: "Sub 1", status: "idle", createdAt: "2026-12-16T00:01:00Z" }],
    ["p2c2", { id: "p2c2", workspaceId: "ws-p2", parentAgentId: "p2", title: "Sub 2", status: "idle", createdAt: "2026-12-16T00:02:00Z" }],
    ["p2c3", { id: "p2c3", workspaceId: "ws-p2", parentAgentId: "p2", title: "Sub 3", status: "idle", createdAt: "2026-12-16T00:03:00Z" }],
    ["p2c4", { id: "p2c4", workspaceId: "ws-p2", parentAgentId: "p2", title: "Sub 4", status: "idle", createdAt: "2026-12-16T00:04:00Z" }],
    ["p2c5", { id: "p2c5", workspaceId: "ws-p2", parentAgentId: "p2", title: "Sub 5", status: "idle", createdAt: "2026-12-16T00:05:00Z" }],
    ["p2c6", { id: "p2c6", workspaceId: "ws-p2", parentAgentId: "p2", title: "Sub Failed", status: "idle", requiresAttention: true, attentionReason: "error", createdAt: "2026-12-16T00:06:00Z" }],

    ["p3", { id: "p3", workspaceId: "ws-p3", title: "Parent 3", status: "idle", createdAt: "2026-12-16T00:00:00Z" }],
    ["p3c1", { id: "p3c1", workspaceId: "ws-p3", parentAgentId: "p3", title: "Running Sub", status: "running", turn: { phase: "open" }, createdAt: "2026-12-16T00:01:00Z" }],
    ["p3c2", { id: "p3c2", workspaceId: "ws-p3", parentAgentId: "p3", title: "Finished Sub", status: "idle", requiresAttention: true, attentionReason: "finished", createdAt: "2026-12-16T00:02:00Z" }],

    ["p-off", { id: "p-off", workspaceId: "ws-offscreen", title: "Offscreen Parent", status: "idle", createdAt: "2026-12-16T00:00:00Z" }],
    ["c-off", { id: "c-off", workspaceId: "ws-c-orphan", parentAgentId: "p-off", title: "Orphan Child", status: "idle", createdAt: "2026-12-16T00:01:00Z" }],
  ]);

  const store = {
    getState: () => ({
      sessions: {
        srv_1: {
          agents: agentsMap,
          workspaces: new Map<string, any>([
            ["ws-p1", { id: "ws-p1", title: "Parent 1", status: "done" }],
            ["ws-c-moved", { id: "ws-c-moved", title: "Moved Child", status: "done" }],
            ["ws-c-selected", { id: "ws-c-selected", title: "Selected Moved", status: "done" }],
            ["ws-c-pinned", { id: "ws-c-pinned", title: "Pinned Child", status: "done", pinnedAt: "2026-12-16T00:00:00Z" }],
            ["ws-p2", { id: "ws-p2", title: "Parent 2", status: "done" }],
            ["ws-p3", { id: "ws-p3", title: "Parent 3", status: "done" }],
            ["ws-offscreen", { id: "ws-offscreen", title: "Offscreen", status: "done" }],
            ["ws-c-orphan", { id: "ws-c-orphan", title: "Orphan", status: "done" }],
          ]),
        },
      },
    }),
  };

  const dispose = scsWeb.installSidebarChildSessions(env.doc, {
    win: env.win,
    storeOverride: store as never,
    getLocale: () => "en",
  });
  try {
    dispose.renderNow();

    // Acceptance 1 / A1: 0 sub-session rows, 0 "N more", 0 restore rows; 3 toggles on screen.
    assert.equal(env.doc.querySelectorAll(`[data-testid="${scsWeb.TAB_BLOCK_TESTID}"]`).length, 0);
    assert.equal(env.doc.querySelectorAll(`[data-testid="${scsWeb.TAB_ROW_TESTID}"]`).length, 0);
    const toggles = env.doc.querySelectorAll(`[data-testid="${scsWeb.COLLAPSE_TOGGLE_TESTID}"]`);
    assert.equal(toggles.length, 3, "exactly 3 parent rows have toggles");

    // A3 / S5 / Acceptance 6: rowMain children stay untouched (titles start at identical x);
    // toggle sits as LAST child of metaWrap (second line, right edge) with >=24x24 target and 0px height delta.
    assert.equal(p1Dom.rowMain.children.length, 2, "React rowMain children untouched");
    assert.equal(p1Dom.rowMain.children[0], p1Dom.leadingWrap, "React child 0 untouched");
    assert.equal(p1Dom.rowMain.children[1], p1Dom.contentCol, "React child 1 untouched");
    const p1Toggle = p1Dom.metaWrap.children[p1Dom.metaWrap.children.length - 1]!;
    assert.equal(p1Toggle.getAttribute("data-testid"), scsWeb.COLLAPSE_TOGGLE_TESTID);
    assert.equal(p1Toggle.tagName, "BUTTON");
    assert.equal(p1Toggle.type, "button");
    assert.equal(p1Toggle.getAttribute("aria-expanded"), "false");
    assert.equal(p1Toggle.getAttribute("data-paseo-finder-owner"), "sidebar-child-sessions:toggle");
    assert.equal(p1Toggle.getAttribute("data-pff-toggle-slot"), "meta");

    const styleText = env.doc.getElementById(scsWeb.SIDEBAR_CHILD_SESSIONS_STYLE_ID)!.textContent;
    assert.match(styleText, /min-width:36px;height:24px;/, "A3/R7: >=24x24 fixed 1-2 digit target");
    assert.match(styleText, /\[data-pff-toggle-slot="meta"\]\{position:absolute;top:0;right:-4px;/, "S5: anchored at right edge of second line");

    // A7: Open session is hidden sub-session `c1` of collapsed `ws-p1`: parent MUST NOT be made transparent!
    assert.equal(
      styleText.includes('background-color:transparent !important'),
      false,
      "A7: collapsed parent must keep its selected look (no transparent background rule)",
    );

    // A5: Moved normal child hidden; moved selected child NOT hidden; pinned child NOT hidden; offscreen-parent orphan NOT hidden.
    assert.match(styleText, /row-srv_1:ws-c-moved"\]\)\{display:none !important;\}/, "A5: collapsed moved child hidden");
    assert.equal(styleText.includes('row-srv_1:ws-c-selected"]){display:none !important;}'), false, "A5: selected moved child stays visible");
    assert.equal(styleText.includes('row-srv_1:ws-c-pinned"]){display:none !important;}'), false, "A5: pinned child stays visible");
    assert.equal(styleText.includes('row-srv_1:ws-c-orphan"]){display:none !important;}'), false, "A5: offscreen parent hides nothing");

    // A6: permission -> warning colour + words; failed -> danger colour + words; running/finished -> none.
    assert.equal(p1Toggle.getAttribute("data-alert"), "permission", "A6: hidden permission alert");
    assert.match(p1Toggle.getAttribute("aria-label") ?? "", /waiting for permission/i);
    assert.match(p1Toggle.textContent, /perm/i);

    const p2Toggle = p2Dom.rowMain.querySelector(`[data-testid="${scsWeb.COLLAPSE_TOGGLE_TESTID}"]`)!;
    assert.equal(p2Toggle.getAttribute("data-alert"), "failed", "A6: hidden failed alert");
    assert.match(p2Toggle.getAttribute("aria-label") ?? "", /failed/i);
    assert.match(p2Toggle.textContent, /failed/i);

    const p3Toggle = p3Dom.rowMain.querySelector(`[data-testid="${scsWeb.COLLAPSE_TOGGLE_TESTID}"]`)!;
    assert.equal(p3Toggle.getAttribute("data-alert"), "none", "A6: running/finished do not trigger alert colour");
    assert.equal(p3Toggle.textContent, "2", "p3 toggle shows exact count 2");

    // A2: Pressing toggle NEVER propagates to parent row (never opens session or starts drag).
    let parentRowReceivedClick = 0;
    let parentRowReceivedPointerDown = 0;
    p2Dom.row.addEventListener("click", () => {
      parentRowReceivedClick += 1;
    });
    p2Dom.row.addEventListener("pointerdown", () => {
      parentRowReceivedPointerDown += 1;
    });
    env.dispatchEventOn(p2Toggle, "pointerdown");
    env.dispatchEventOn(p2Toggle, "click");
    assert.equal(parentRowReceivedClick, 0, "A2: toggle click must not reach parent row");
    assert.equal(parentRowReceivedPointerDown, 0, "A2: toggle pointerdown must not reach parent row");

    // A4: Expanded p2 shows 5 rows + "1 more" line!
    assert.equal(p2Toggle.getAttribute("aria-expanded"), "true");
    assert.equal(p2Toggle.getAttribute("data-alert"), "none", "A6: expanded parent clears hidden alert");
    const p2Rows = env.doc.querySelectorAll(`[data-testid="${scsWeb.TAB_ROW_TESTID}"]`);
    assert.equal(p2Rows.length, 6, "A4: 5 visible rows + 1 'more' row");
    assert.equal(p2Rows[5]!.getAttribute("data-more"), "true");

    // A8 / S4: Keyboard Enter (keydown) and Space (keyup while focused) toggle expand/collapse without reaching parent row.
    env.doc.activeElement = p2Toggle;
    env.dispatchEventOn(p2Toggle, "keydown", { key: "Enter" });
    assert.equal(p2Toggle.getAttribute("aria-expanded"), "false", "A8: Enter collapses");
    assert.equal(env.doc.querySelectorAll(`[data-testid="${scsWeb.TAB_ROW_TESTID}"]`).length, 0);
    env.dispatchEventOn(p2Toggle, "keydown", { key: " " });
    env.dispatchEventOn(p2Toggle, "keyup", { key: " " });
    assert.equal(p2Toggle.getAttribute("aria-expanded"), "true", "A8/S4: Space keyup expands");
    assert.equal(env.doc.querySelectorAll(`[data-testid="${scsWeb.TAB_ROW_TESTID}"]`).length, 6);

    // Acceptance 2: Expand -> reload stays expanded; collapse -> reload stays collapsed.
    dispose();
    const disposeReload1 = scsWeb.installSidebarChildSessions(env.doc, {
      win: env.win,
      storeOverride: store as never,
      getLocale: () => "en",
    });
    disposeReload1.renderNow();
    assert.equal(
      p2Dom.rowMain.querySelector(`[data-testid="${scsWeb.COLLAPSE_TOGGLE_TESTID}"]`)?.getAttribute("aria-expanded"),
      "true",
      "Acceptance 2: expanded state persists across reload",
    );
    // Collapse via toggle, reload -> stays collapsed.
    env.dispatchEventOn(
      p2Dom.rowMain.querySelector(`[data-testid="${scsWeb.COLLAPSE_TOGGLE_TESTID}"]`)!,
      "click",
    );
    disposeReload1();
    const disposeReload2 = scsWeb.installSidebarChildSessions(env.doc, {
      win: env.win,
      storeOverride: store as never,
      getLocale: () => "en",
    });
    disposeReload2.renderNow();
    assert.equal(
      p2Dom.rowMain.querySelector(`[data-testid="${scsWeb.COLLAPSE_TOGGLE_TESTID}"]`)?.getAttribute("aria-expanded"),
      "false",
      "Acceptance 2: collapsed state persists across reload",
    );
    disposeReload2();
  } finally {
    dispose();
  }

  // A4: Per-parent collapse store bounded at 200 entries.
  let cStore: SidebarCollapseStateStore = { version: 1, entries: {} };
  for (let i = 0; i < 250; i += 1) {
    cStore = setParentCollapseChoice(cStore, `srv_1:ws-${i}`, "expanded", 1000 + i);
  }
  assert.equal(Object.keys(cStore.entries).length, MAX_SIDEBAR_COLLAPSE_ENTRIES);
  assert.equal(MAX_SIDEBAR_COLLAPSE_ENTRIES, 200);
  assert.equal(cStore.entries["srv_1:ws-0"], undefined, "oldest entry evicted");
  assert.equal(cStore.entries["srv_1:ws-249"]?.state, "expanded", "newest entry retained");

  // A5 drag-suspend: moved child stays hidden even when list is suspended for drag!
  const plan = planChildSessions(
    [
      { id: "p1", workspaceId: "ws-p1", title: "P1" },
      { id: "cm1", workspaceId: "ws-c-moved", parentAgentId: "p1", title: "Moved" },
    ],
    { serverId: "srv_1" },
  );
  const suspendedLayout = scsWeb.planSidebarLayout(
    env.doc,
    [{ serverId: "srv_1", plan, titles: new Map() }],
    { name: "light", fg: "#111", muted: "#777", extraMuted: "#aaa", border: "#ddd", hover: "#eee", selected: "#ddd", running: "#06f", warning: "#f90" },
    { enabled: true, tabChildren: true, colleagues: true, defaultState: "collapsed" },
    new Set(["sidebar-workspace-list-proj"]),
  );
  assert.match(
    suspendedLayout.css,
    /row-srv_1:ws-c-moved"\]\)\{display:none !important;\}/,
    "A5: collapsed moved child stays hidden during drag suspend",
  );
  void movedNormalDom;
});

// ---------------------------------------------------------------------------
// 5. Part B (B1–B7) & Acceptance 3: Main-row click opens main session
// ---------------------------------------------------------------------------

test("B1–B7 & Acceptance 3: main-row click redirects sub-session to topmost parent before Paseo navigates (0 jump, 1 nav, B2/B3/B5/B6 intact)", () => {
  const env = createFakeDomEnv({ initialPath: "/workspace/ws-1/agent/sub2" });
  const list = new FakeNode("div");
  list.setAttribute("data-testid", "sidebar-workspace-list-proj");
  env.body.appendChild(list);

  const ws1Dom = env.addPaseo0215Row(list, "srv_1", "ws-1");
  const ws2Dom = env.addPaseo0215Row(list, "srv_1", "ws-2");
  const wsArchivedMainDom = env.addPaseo0215Row(list, "srv_1", "ws-arch");

  const agentsMap = new Map<string, any>([
    ["root", { id: "root", workspaceId: "ws-1", title: "Main Session", status: "idle" }],
    ["sub1", { id: "sub1", workspaceId: "ws-1", parentAgentId: "root", title: "Sub 1", status: "idle" }],
    ["sub2", { id: "sub2", workspaceId: "ws-1", parentAgentId: "sub1", title: "Sub 2", status: "idle" }],
    ["other-root", { id: "other-root", workspaceId: "ws-1", title: "Independent Agent", status: "idle" }],
    ["ws2-main", { id: "ws2-main", workspaceId: "ws-2", title: "WS2 Main", status: "idle" }],
    ["ws2-sub", { id: "ws2-sub", workspaceId: "ws-2", parentAgentId: "ws2-main", title: "WS2 Sub", status: "idle" }],
    ["arch-main", { id: "arch-main", workspaceId: "ws-arch", title: "Archived Main", archivedAt: "2026-12-16T00:00:00Z" }],
    ["arch-sub", { id: "arch-sub", workspaceId: "ws-arch", parentAgentId: "arch-main", title: "Child of Archived" }],
  ]);
  const sessionStore = {
    getState: () => ({
      sessions: {
        srv_1: {
          agents: agentsMap,
          workspaces: new Map([
            ["ws-1", { id: "ws-1", title: "WS 1" }],
            ["ws-2", { id: "ws-2", title: "WS 2" }],
            ["ws-arch", { id: "ws-arch", title: "WS Arch" }],
          ]),
        },
      },
    }),
  };

  let selectionMode = false;
  const selectionStore = { getState: () => ({ active: selectionMode }) };

  const ws1Pane = {
    id: "pane-1",
    focusedTabId: "tab-sub2",
    tabs: [
      { tabId: "tab-root", target: { kind: "agent", agentId: "root" } },
      { tabId: "tab-sub2", target: { kind: "agent", agentId: "sub2" } },
      { tabId: "tab-file", target: { kind: "file", path: "README.md" } },
      { tabId: "tab-other", target: { kind: "agent", agentId: "other-root" } },
    ],
  };
  const ws2Pane = {
    id: "pane-2",
    focusedTabId: "tab-ws2-sub",
    tabs: [{ tabId: "tab-ws2-sub", target: { kind: "agent", agentId: "ws2-sub" } }],
  };
  const wsArchPane = {
    id: "pane-3",
    focusedTabId: "tab-arch-sub",
    tabs: [{ tabId: "tab-arch-sub", target: { kind: "agent", agentId: "arch-sub" } }],
  };

  const focusCalls: Array<{ ws: string; tabId: string }> = [];
  const openCalls: Array<{ ws: string; agentId: string }> = [];
  const navLog: Array<{ ws: string; tabSeenByPaseo: string | null }> = [];

  const layoutState: WorkspaceLayoutStateLike = {
    layoutByWorkspace: {
      "srv_1:ws-1": { focusedPaneId: "pane-1", root: { kind: "pane", pane: ws1Pane } },
      "srv_1:ws-2": { focusedPaneId: "pane-2", root: { kind: "pane", pane: ws2Pane } },
      "srv_1:ws-arch": { focusedPaneId: "pane-3", root: { kind: "pane", pane: wsArchPane } },
    },
    getWorkspaceTabs: (k) =>
      k === "srv_1:ws-1" ? ws1Pane.tabs : k === "srv_1:ws-2" ? ws2Pane.tabs : wsArchPane.tabs,
    focusTab: (ws, tabId) => {
      focusCalls.push({ ws, tabId });
      if (ws === "srv_1:ws-1") ws1Pane.focusedTabId = tabId;
      if (ws === "srv_1:ws-2") ws2Pane.focusedTabId = tabId;
    },
    openTab: (input) => {
      openCalls.push({ ws: input.workspaceKey, agentId: input.target.agentId });
      if (input.workspaceKey === "srv_1:ws-2") {
        ws2Pane.tabs.push({ tabId: "tab-ws2-main", target: { kind: "agent", agentId: input.target.agentId } });
        ws2Pane.focusedTabId = "tab-ws2-main";
      }
    },
  };
  const layoutStore = { getState: () => layoutState };

  // Simulate Paseo 0.21.5's own row handler (runs on pointerdown in docked desktop mode, reads focusedTabId).
  ws1Dom.row.addEventListener("pointerdown", () => {
    navLog.push({ ws: "srv_1:ws-1", tabSeenByPaseo: ws1Pane.focusedTabId });
  });
  ws2Dom.row.addEventListener("pointerdown", () => {
    navLog.push({ ws: "srv_1:ws-2", tabSeenByPaseo: ws2Pane.focusedTabId });
  });

  // B6: Install TWO copies in the same window (and WITHOUT sidebar-child-sessions installed, proving stand-down independence).
  const disposeCopy1 = installSidebarMainSessionClick(env.doc, {
    win: env.win,
    layoutStoreOverride: layoutStore,
    sessionStoreOverride: sessionStore as never,
    selectionStoreOverride: selectionStore,
  });
  const disposeCopy2 = installSidebarMainSessionClick(env.doc, {
    win: env.win,
    layoutStoreOverride: layoutStore,
    sessionStoreOverride: sessionStore as never,
    selectionStoreOverride: selectionStore,
  });

  try {
    // 1. B1 + B2 + B4 + B6: plain primary click on ws-1 (already open on sub2) -> switches to root BEFORE Paseo's handler,
    //    exactly 1 focusTab call (even with 2 copies), 1 navigation directly to tab-root, event not cancelled.
    const pdEv = env.dispatchEventOn(ws1Dom.contentCol, "pointerdown", { button: 0 });
    env.dispatchEventOn(ws1Dom.contentCol, "click", { button: 0 });
    assert.equal(pdEv.defaultPrevented, false, "B4: must not cancel Paseo's click");
    assert.equal(focusCalls.length, 1, "B6: strictly one action per click with two copies");
    assert.deepEqual(focusCalls[0], { ws: "srv_1:ws-1", tabId: "tab-root" });
    assert.deepEqual(navLog, [{ ws: "srv_1:ws-1", tabSeenByPaseo: "tab-root" }], "B4: Paseo navigates once directly to main session");

    // 2. Main tab was closed (ws-2) -> calls openTab({ intent: "reveal" }) before Paseo navigates!
    env.dispatchEventOn(ws2Dom.contentCol, "pointerdown", { button: 0 });
    env.dispatchEventOn(ws2Dom.contentCol, "click", { button: 0 });
    assert.equal(openCalls.length, 1);
    assert.deepEqual(openCalls[0], { ws: "srv_1:ws-2", agentId: "ws2-main" });
    assert.equal(navLog[1]?.tabSeenByPaseo, "tab-ws2-main");

    // 3. Keyboard Enter on row redirects before Paseo's handler; Space does not (S4: Paseo opens rows on Enter only).
    ws1Pane.focusedTabId = "tab-sub2";
    env.dispatchEventOn(ws1Dom.row, "keydown", { key: "Enter" });
    assert.equal(ws1Pane.focusedTabId, "tab-root", "B1: Enter switches to main session");
    ws1Pane.focusedTabId = "tab-sub2";
    env.dispatchEventOn(ws1Dom.row, "keydown", { key: " " });
    assert.equal(ws1Pane.focusedTabId, "tab-sub2", "S4: Space on row does NOT switch tab");

    // 4. B1 non-sub-session cases stay untouched (file tab, independent root agent, main session).
    for (const tabId of ["tab-file", "tab-other", "tab-root"]) {
      const beforeCount: number = focusCalls.length;
      ws1Pane.focusedTabId = tabId;
      env.dispatchEventOn(ws1Dom.contentCol, "pointerdown", { button: 0 });
      env.dispatchEventOn(ws1Dom.contentCol, "click", { button: 0 });
      assert.equal(focusCalls.length, beforeCount, `B1: ${tabId} must stay untouched`);
      assert.equal(ws1Pane.focusedTabId, tabId);
    }

    // 5. B3: modifier keys, right-click, middle-click untouched.
    for (const extra of [
      { metaKey: true },
      { ctrlKey: true },
      { altKey: true },
      { shiftKey: true },
      { button: 2 },
      { button: 1 },
    ]) {
      ws1Pane.focusedTabId = "tab-sub2";
      const beforeCount: number = focusCalls.length;
      env.dispatchEventOn(ws1Dom.contentCol, "pointerdown", extra);
      env.dispatchEventOn(ws1Dom.contentCol, "click", extra);
      assert.equal(focusCalls.length, beforeCount, `B3: ${JSON.stringify(extra)} must stay untouched`);
      assert.equal(ws1Pane.focusedTabId, "tab-sub2");
    }

    // 6. B3: touch drag (> 6px movement) leaves click untouched (mouse press-move never rolls back; covered by R1).
    ws1Pane.focusedTabId = "tab-sub2";
    const countBeforeDrag = getSidebarMainSessionClickStatus(env.win).correctedCount;
    env.dispatchEventOn(ws1Dom.contentCol, "pointerdown", { clientX: 40, clientY: 20, pointerType: "touch" });
    env.dispatchEventOn(ws1Dom.contentCol, "pointermove", { clientX: 40, clientY: 45, pointerType: "touch" });
    env.dispatchEventOn(ws1Dom.contentCol, "click", { clientX: 40, clientY: 45 });
    assert.equal(ws1Pane.focusedTabId, "tab-sub2", "B3: touch drag stays untouched");
    assert.equal(getSidebarMainSessionClickStatus(env.win).correctedCount, countBeforeDrag, "B3: touch drag does not increment correctedCount");

    // 7. B3: selection mode untouched.
    selectionMode = true;
    ws1Pane.focusedTabId = "tab-sub2";
    env.dispatchEventOn(ws1Dom.contentCol, "pointerdown", { button: 0 });
    assert.equal(ws1Pane.focusedTabId, "tab-sub2", "B3: selection mode stays untouched");
    selectionMode = false;

    // 8. B3: title editing untouched.
    const editInput = new FakeNode("input");
    ws1Dom.contentCol.appendChild(editInput);
    ws1Pane.focusedTabId = "tab-sub2";
    env.dispatchEventOn(editInput, "pointerdown", { button: 0 });
    assert.equal(ws1Pane.focusedTabId, "tab-sub2", "B3: title editing stays untouched");
    editInput.remove();

    // 9. B3: nested controls (archive button, collapse toggle) untouched.
    const nestedBtn = new FakeNode("button");
    ws1Dom.rowMain.appendChild(nestedBtn);
    ws1Pane.focusedTabId = "tab-sub2";
    env.dispatchEventOn(nestedBtn, "pointerdown", { button: 0 });
    assert.equal(ws1Pane.focusedTabId, "tab-sub2", "B3: nested control click stays untouched");
    nestedBtn.remove();

    // 10. B5: archived main session untouched.
    const beforeArch = focusCalls.length;
    env.dispatchEventOn(wsArchivedMainDom.contentCol, "pointerdown", { button: 0 });
    assert.equal(focusCalls.length, beforeArch, "B5: archived main session untouched");
    assert.equal(wsArchPane.focusedTabId, "tab-arch-sub");

    // Pure function check for unknown parent (B5).
    const pureUnknown = resolveMainSessionClickAction({
      workspaceKey: "srv_1:ws-arch",
      layoutState,
      agents: [{ id: "arch-sub", workspaceId: "ws-arch", parentAgentId: "does-not-exist" }],
    });
    assert.equal(pureUnknown.shouldSwitch, false);

    // D2 status check records last click (would have shown -> showed).
    const clickStatus = getSidebarMainSessionClickStatus(env.win);
    assert.equal(clickStatus.correctedCount, 3);
    assert.equal(clickStatus.lastClick?.wouldHaveShownAgentId, "sub2");
    assert.equal(clickStatus.lastClick?.shownAgentId, "root");
  } finally {
    disposeCopy1();
    disposeCopy2();
  }
});

// ---------------------------------------------------------------------------
// 6. Part D (D1–D4) & Acceptance 7 (Paseo 0.21.5 selector check)
// ---------------------------------------------------------------------------

test("D1–D4 & Acceptance 7: collapseAll, self-check items, numeric ledger counts, zero task numbers in UI/changelog, and Paseo 0.21.5 selectors", async () => {
  const env = createFakeDomEnv({
    initialStorage: {
      [scsWeb.SIDEBAR_CHILD_SESSIONS_PREFS_KEY]: JSON.stringify({
        enabled: true,
        tabChildren: true,
        colleagues: true,
        defaultState: "expanded",
        mainRowOpensMainSession: true,
      }),
    },
  });
  const list = new FakeNode("div");
  list.setAttribute("data-testid", "sidebar-workspace-list-proj");
  env.body.appendChild(list);
  env.addPaseo0215Row(list, "srv_1", "ws-1");
  const store = {
    getState: () => ({
      sessions: {
        srv_1: {
          agents: new Map([
            ["p1", { id: "p1", workspaceId: "ws-1", title: "Parent" }],
            ["c1", { id: "c1", workspaceId: "ws-1", parentAgentId: "p1", title: "Child" }],
          ]),
          workspaces: new Map([["ws-1", { id: "ws-1", title: "Parent" }]]),
        },
      },
    }),
  };

  const dispose = scsWeb.installSidebarChildSessions(env.doc, {
    win: env.win,
    storeOverride: store as never,
  });
  try {
    dispose.renderNow();
    assert.deepEqual(scsWeb.getSidebarChildSessionsTelemetryCounts(env.doc), {
      blocksOnScreen: 1,
      togglesOnScreen: 1,
    });

    // D1: Collapse all collapses even when defaultState is "expanded"!
    const res = scsWeb.collapseAllSidebarChildSessions(env.win);
    assert.equal(res.collapsedCount, 1);
    assert.deepEqual(scsWeb.getSidebarChildSessionsTelemetryCounts(env.doc), {
      blocksOnScreen: 0,
      togglesOnScreen: 1,
    });

    // D2: Self-test covers collapsed/expanded counts, row owner, old switch, and last main-row click.
    const checks = scsWeb.runSidebarChildSessionsSelfTest(env.doc);
    for (const checkName of ["collapse-state", "row-owner", "legacy-switch", "main-row-click"]) {
      const hit = checks.find((c) => c.name === checkName);
      assert.ok(hit, `D2: self-check must include '${checkName}'`);
      assert.ok(hit!.detail.length > 0);
    }
  } finally {
    dispose();
  }

  // D3: Numeric telemetry keys persist cleanly through FlapReportSchema and server/flap-report.ts.
  const report = FlapReportSchema.parse({
    instanceId: "win-v1100",
    role: "leader",
    protocol: 2,
    version: "1.10.0",
    buildId: "1234abcd",
    clientKind: "electron",
    sidebarConflictMode: "active",
    registeredCount: 1,
    legacyPeerDetected: false,
    evidence: [],
    bucketWindowMs: 10_000,
    totalFlaps: 0,
    last10mTotal: 0,
    counts: {},
    last10mCounts: {},
    eventCounts: {
      [SIDEBAR_TELEMETRY_BLOCKS_ON_SCREEN_KEY]: 0,
      [SIDEBAR_TELEMETRY_TOGGLES_ON_SCREEN_KEY]: 3,
      [SIDEBAR_TELEMETRY_MAIN_CLICKS_CORRECTED_KEY]: 2,
    },
    last10mEventCounts: {},
    lastFlapAt: null,
  });
  const scratchBase = path.join(os.homedir(), ".cache", "paseo-powerpack-stage", "t-205");
  fs.mkdirSync(scratchBase, { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(scratchBase, "d3-ledger-"));
  try {
    await recordFlapReport(report, { dir: tmpDir });
    const latest = JSON.parse(fs.readFileSync(path.join(tmpDir, "flaps.json"), "utf8")) as {
      windows: Array<{ eventCounts?: Record<string, number> }>;
    };
    assert.equal(latest.windows.length, 1);
    assert.equal(latest.windows[0]!.eventCounts?.[SIDEBAR_TELEMETRY_BLOCKS_ON_SCREEN_KEY], 0);
    assert.equal(latest.windows[0]!.eventCounts?.[SIDEBAR_TELEMETRY_TOGGLES_ON_SCREEN_KEY], 3);
    assert.equal(latest.windows[0]!.eventCounts?.[SIDEBAR_TELEMETRY_MAIN_CLICKS_CORRECTED_KEY], 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // D4: Plain en/zh-CN strings with zero internal task numbers (`T-###`).
  const newKeys = [
    "sidebarChildDefaultStateLabel",
    "sidebarChildDefaultStateHint",
    "sidebarChildDefaultStateCollapsed",
    "sidebarChildDefaultStateExpanded",
    "sidebarChildMainRowOpensMainLabel",
    "sidebarChildMainRowOpensMainHint",
    "sidebarChildCollapseAllBtn",
    "sidebarChildLegacyExhaustedNotice",
    "sidebarChildRollbackHint",
    "windowStabilityEventKindOnScreen",
    "windowStabilityEventKindCorrected",
  ] as const;
  for (const locale of ["en", "zh-CN"] as const) {
    const settingsBag = getCatalogForLocale(locale).settings as Record<string, string>;
    for (const k of newKeys) {
      assert.ok(settingsBag[k] && settingsBag[k].length > 0, `D4: ${locale}.settings.${k} must be defined`);
      assert.equal(/\bT-\d+\b/.test(settingsBag[k]!), false, `D4: ${locale}.settings.${k} must not contain internal task IDs`);
    }
  }
  const changelogRaw = fs.readFileSync(path.join(PLUGIN_ROOT, "CHANGELOG.md"), "utf8");
  const v1100Section = changelogRaw.split("## 2026-12-15")[0] ?? "";
  assert.ok(v1100Section.includes("v1.10.0"), "CHANGELOG.md must have v1.10.0 entry");
  assert.equal(/\bT-\d+\b/.test(v1100Section), false, "D4: v1.10.0 CHANGELOG section must contain zero internal task IDs");

  // Acceptance 7: Verify Paseo 0.21.5 app bundle selectors when Paseo.app is installed locally.
  const appDistHtml = "/Applications/Paseo.app/Contents/Resources/app-dist/index.html";
  if (fs.existsSync(appDistHtml)) {
    const html = fs.readFileSync(appDistHtml, "utf8");
    const m = /src="([^"]*index-[^"]+\.js)"/.exec(html);
    assert.ok(m, "Paseo 0.21.5 index.html must reference web bundle");
    const bundlePath = path.join("/Applications/Paseo.app/Contents/Resources/app-dist", m![1]!.replace(/^\/+/, ""));
    const src = fs.readFileSync(bundlePath, "utf8");
    for (const token of [
      "sidebar-workspace-row-",
      "sidebar-workspace-list-",
      "sidebar-status-group-rows-",
      "sidebar-pinned-list",
      "sidebar-row-project-icon-",
      "useWorkspaceLayoutStore",
      "useSessionStore",
      "useSidebarSelectionStore",
      "navigateToWorkspace",
      "commitsPressOnPointerDown",
    ]) {
      assert.equal(src.includes(token), true, `Acceptance 7: Paseo 0.21.5 bundle must contain '${token}'`);
    }
  }
});

// ---------------------------------------------------------------------------
// 7. Round 2 Review Fixes (R1–R7)
// ---------------------------------------------------------------------------

test("R1: pressing main row, moving 12 px, and releasing keeps main session in front and preserves correctedCount", () => {
  const env = createFakeDomEnv({ initialPath: "/workspace/ws-r1/agent/sub1" });
  const list = new FakeNode("div");
  list.setAttribute("data-testid", "sidebar-workspace-list-proj");
  env.body.appendChild(list);
  const wsDom = env.addPaseo0215Row(list, "srv_1", "ws-r1");

  const sessionStore = {
    getState: () => ({
      sessions: {
        srv_1: {
          agents: new Map<string, any>([
            ["root", { id: "root", workspaceId: "ws-r1", title: "Main R1", status: "idle" }],
            ["sub1", { id: "sub1", workspaceId: "ws-r1", parentAgentId: "root", title: "Sub R1", status: "idle" }],
          ]),
          workspaces: new Map([["ws-r1", { id: "ws-r1", title: "WS R1" }]]),
        },
      },
    }),
  };

  const pane = {
    id: "pane-r1",
    focusedTabId: "tab-sub1",
    tabs: [
      { tabId: "tab-root", target: { kind: "agent", agentId: "root" } },
      { tabId: "tab-sub1", target: { kind: "agent", agentId: "sub1" } },
    ],
  };
  const layoutStore = {
    getState: (): WorkspaceLayoutStateLike => ({
      layoutByWorkspace: {
        "srv_1:ws-r1": { focusedPaneId: "pane-r1", root: { kind: "pane", pane } },
      },
      getWorkspaceTabs: () => pane.tabs,
      focusTab: (_ws, tabId) => {
        pane.focusedTabId = tabId;
      },
    }),
  };

  const dispose = installSidebarMainSessionClick(env.doc, {
    win: env.win,
    layoutStoreOverride: layoutStore,
    sessionStoreOverride: sessionStore as never,
    selectionStoreOverride: { getState: () => ({ active: false }) },
  });
  try {
    const beforeCount = getSidebarMainSessionClickStatus(env.win).correctedCount;
    env.dispatchEventOn(wsDom.contentCol, "pointerdown", { button: 0, clientX: 40, clientY: 20, pointerType: "mouse" });
    env.dispatchEventOn(wsDom.contentCol, "pointermove", { button: 0, clientX: 40, clientY: 32, pointerType: "mouse" });
    env.dispatchEventOn(wsDom.contentCol, "pointerup", { button: 0, clientX: 40, clientY: 32, pointerType: "mouse" });
    assert.equal(pane.focusedTabId, "tab-root", "R1: main session must stay in front after 12px pointer movement");
    assert.equal(
      getSidebarMainSessionClickStatus(env.win).correctedCount,
      beforeCount + 1,
      "R1: correctedCount must not be decremented after pointer movement",
    );

    // Touch drag (> 6px) still does not trigger correction on click because touch defers to click.
    pane.focusedTabId = "tab-sub1";
    const countBeforeTouchDrag = getSidebarMainSessionClickStatus(env.win).correctedCount;
    env.dispatchEventOn(wsDom.contentCol, "pointerdown", { button: 0, clientX: 40, clientY: 20, pointerType: "touch" });
    env.dispatchEventOn(wsDom.contentCol, "pointermove", { button: 0, clientX: 40, clientY: 36, pointerType: "touch" });
    env.dispatchEventOn(wsDom.contentCol, "click", { button: 0, clientX: 40, clientY: 36 });
    assert.equal(pane.focusedTabId, "tab-sub1", "touch drag stays untouched");
    assert.equal(getSidebarMainSessionClickStatus(env.win).correctedCount, countBeforeTouchDrag);
  } finally {
    dispose();
  }
});

test("R2: resolveTopmostParentInWorkspace walks past archived intermediate parents to the topmost live parent", () => {
  // Case A: live grandparent -> archived middle parent -> live parent -> live child
  const agentsA: ChildSessionAgent[] = [
    { id: "grand", workspaceId: "ws-r2", title: "Grandparent", status: "idle" },
    { id: "mid", workspaceId: "ws-r2", parentAgentId: "grand", title: "Archived Mid", archivedAt: "2026-12-16T00:00:00Z" },
    { id: "parent", workspaceId: "ws-r2", parentAgentId: "mid", title: "Live Parent", status: "idle" },
    { id: "child", workspaceId: "ws-r2", parentAgentId: "parent", title: "Live Child", status: "idle" },
  ];
  const paneA = {
    id: "pane-a",
    focusedTabId: "tab-child",
    tabs: [
      { tabId: "tab-grand", target: { kind: "agent", agentId: "grand" } },
      { tabId: "tab-parent", target: { kind: "agent", agentId: "parent" } },
      { tabId: "tab-child", target: { kind: "agent", agentId: "child" } },
    ],
  };
  const resA = resolveMainSessionClickAction({
    workspaceKey: "srv_1:ws-r2",
    layoutState: {
      layoutByWorkspace: { "srv_1:ws-r2": { focusedPaneId: "pane-a", root: { kind: "pane", pane: paneA } } },
      getWorkspaceTabs: () => paneA.tabs,
    },
    agents: agentsA,
  });
  assert.equal(resA.shouldSwitch, true, "R2: must not give up when middle parent is archived");
  assert.equal(resA.mainAgentId, "grand", "R2: must pick topmost live ancestor above archived middle parent");
  assert.equal(resA.existingMainTabId, "tab-grand");

  // Case B: archived top -> live parent -> live child (no live ancestor above archived top -> take live parent)
  const agentsB: ChildSessionAgent[] = [
    { id: "arch-top", workspaceId: "ws-r2", title: "Archived Top", archivedAt: "2026-12-16T00:00:00Z" },
    { id: "parent", workspaceId: "ws-r2", parentAgentId: "arch-top", title: "Live Parent", status: "idle" },
    { id: "child", workspaceId: "ws-r2", parentAgentId: "parent", title: "Live Child", status: "idle" },
  ];
  const resB = resolveMainSessionClickAction({
    workspaceKey: "srv_1:ws-r2",
    layoutState: {
      layoutByWorkspace: { "srv_1:ws-r2": { focusedPaneId: "pane-a", root: { kind: "pane", pane: paneA } } },
      getWorkspaceTabs: () => paneA.tabs,
    },
    agents: agentsB,
  });
  assert.equal(resB.shouldSwitch, true, "R2: must fall back to topmost live parent when top ancestor is archived");
  assert.equal(resB.mainAgentId, "parent");
});

test("R3: session with only cleared sub-sessions renders zero toggles", () => {
  const env = createFakeDomEnv({ initialPath: "/workspace/ws-r3/agent/p1" });
  const list = new FakeNode("div");
  list.setAttribute("data-testid", "sidebar-workspace-list-proj");
  env.body.appendChild(list);
  env.addPaseo0215Row(list, "srv_1", "ws-r3");

  const plan = planChildSessions(
    [
      { id: "p1", workspaceId: "ws-r3", title: "Parent" },
      { id: "c1", workspaceId: "ws-r3", parentAgentId: "p1", title: "Cleared Child 1" },
      { id: "c2", workspaceId: "ws-r3", parentAgentId: "p1", title: "Cleared Child 2" },
    ],
    { serverId: "srv_1" },
  );
  const layout = scsWeb.planSidebarLayout(
    env.doc,
    [{ serverId: "srv_1", plan, titles: new Map([["ws-r3", "Parent"]]) }],
    { name: "light", fg: "#111", muted: "#777", extraMuted: "#aaa", border: "#ddd", hover: "#eee", selected: "#ddd", running: "#06f", warning: "#f90" },
    { enabled: true, tabChildren: true, colleagues: true, defaultState: "collapsed" },
    new Set(),
    {
      dismissedAgentIds: new Set(["c1", "c2"]),
      dismissedCountByParentWs: new Map([["ws-r3", 2]]),
      dismissedIdsByParentWs: new Map([["ws-r3", ["c1", "c2"]]]),
    },
  );
  assert.equal(layout.toggles.length, 0, "R3: parent with only cleared sub-sessions must not show a toggle");
  assert.equal(layout.tabBlocks.length, 0, "R3: collapsed parent with only cleared sub-sessions renders 0 blocks");
});

test("R4: self-check main-row-click reports ok=false AND status='fail' when Paseo layout store is not found", () => {
  const env = createFakeDomEnv({ initialPath: "/workspace/ws-r4/agent/p1" });
  const list = new FakeNode("div");
  list.setAttribute("data-testid", "sidebar-workspace-list-proj");
  env.body.appendChild(list);
  env.addPaseo0215Row(list, "srv_1", "ws-r4");

  const store = {
    getState: () => ({
      sessions: {
        srv_1: {
          agents: new Map([
            ["p1", { id: "p1", workspaceId: "ws-r4", title: "Parent" }],
            ["c1", { id: "c1", workspaceId: "ws-r4", parentAgentId: "p1", title: "Child" }],
          ]),
          workspaces: new Map([["ws-r4", { id: "ws-r4", title: "Parent" }]]),
        },
      },
    }),
  };

  // Install sidebar-child-sessions WITH session store, while layout store is NOT found on env.win.
  const dispose = scsWeb.installSidebarChildSessions(env.doc, {
    win: env.win,
    storeOverride: store as never,
  });
  try {
    dispose.renderNow();
    const checks = scsWeb.runSidebarChildSessionsSelfTest(env.doc);
    const mainClickCheck = checks.find((c) => c.name === "main-row-click");
    assert.ok(mainClickCheck, "R4: self-check must contain main-row-click");
    assert.equal(mainClickCheck!.ok, false, "R4: ok must be false when layout store is missing");
    assert.equal(mainClickCheck!.status, "fail", "R4: status must match ok ('fail' when ok is false)");
  } finally {
    dispose();
  }
});

test("R5 & R7: rollback copy uses plain Settings switch wording and toggle formats >99 as 99+ with fixed 1-2 digit width", () => {
  const enHint = getCatalogForLocale("en").settings.sidebarChildRollbackHint;
  const zhHint = getCatalogForLocale("zh-CN").settings.sidebarChildRollbackHint;
  assert.equal(/localStorage|legacyKeyBackup/i.test(enHint), false, "R5: en hint must not tell user to edit localStorage");
  assert.equal(/localStorage|legacyKeyBackup/i.test(zhHint), false, "R5: zh hint must not tell user to edit localStorage");
  assert.match(enHint, /List sub-sessions under the session that started them/);
  assert.match(zhHint, /把子会话列在发起它的会话下面/);

  const changelogRaw = fs.readFileSync(path.join(PLUGIN_ROOT, "CHANGELOG.md"), "utf8");
  const v1100Section = changelogRaw.split("## 2026-12-15")[0] ?? "";
  assert.equal(/legacyKeyBackup|localStorage/.test(v1100Section.split("Rolling back")[1] ?? ""), false, "R5: CHANGELOG rollback note must not reference localStorage/legacyKeyBackup");

  // R7: >99 displays as "99+" while keeping exact count in aria-label, and CSS fixes 1-2 digit width.
  const env = createFakeDomEnv({ initialPath: "/workspace/ws-r7/agent/p1" });
  const list = new FakeNode("div");
  list.setAttribute("data-testid", "sidebar-workspace-list-proj");
  env.body.appendChild(list);
  env.addPaseo0215Row(list, "srv_1", "ws-r7");
  const agents = new Map<string, any>([
    ["p1", { id: "p1", workspaceId: "ws-r7", title: "Parent" }],
  ]);
  for (let i = 1; i <= 105; i += 1) {
    agents.set(`c${i}`, { id: `c${i}`, workspaceId: "ws-r7", parentAgentId: "p1", title: `Child ${i}` });
  }
  const store = {
    getState: () => ({
      sessions: {
        srv_1: {
          agents,
          workspaces: new Map([["ws-r7", { id: "ws-r7", title: "Parent" }]]),
        },
      },
    }),
  };
  const dispose = scsWeb.installSidebarChildSessions(env.doc, {
    win: env.win,
    storeOverride: store as never,
    getLocale: () => "en",
  });
  try {
    dispose.renderNow();
    const toggle = env.doc.querySelector(`[data-testid="${scsWeb.COLLAPSE_TOGGLE_TESTID}"]`)!;
    assert.ok(toggle);
    assert.equal(toggle.querySelector(".pff-toggle-count")?.textContent, "99+", "R7: >99 must display as 99+");
    assert.match(toggle.getAttribute("aria-label") ?? "", /105 sub-sessions/, "R7: aria-label retains exact count");
    const styleText = env.doc.getElementById(scsWeb.SIDEBAR_CHILD_SESSIONS_STYLE_ID)!.textContent;
    assert.match(styleText, /\.pff-toggle-count\{[^}]*min-width:2ch/, "R7: count width fixed for 1 and 2 digits");
  } finally {
    dispose();
  }
});

// ---------------------------------------------------------------------------
// Round 3 tests (Review 2: S1, S2, S3, S4, S5)
// ---------------------------------------------------------------------------

test("S1: fresh storage writes v2 key on first read, refuses to disable legacy when v2 write fails, and ignores v2-marked legacy enabled:false", () => {
  // 1a. No old key + one switch-off of legacy copy -> v2 key exists with enabled:true and subsequent read stays enabled:true!
  const envA = createFakeDomEnv({ initialPath: "/workspace/ws-s1/agent/p1" });
  const listA = new FakeNode("div");
  listA.setAttribute("data-testid", "sidebar-workspace-list-proj");
  envA.body.appendChild(listA);
  envA.addPaseo0215Row(listA, "srv_1", "ws-s1");
  const legacyStyleA = new FakeNode("style");
  legacyStyleA.id = LEGACY_NAMES.styleId;
  legacyStyleA.textContent = '[data-testid="paseo-finder-sidebar-child-row"]{height:32px;}';
  envA.head.appendChild(legacyStyleA);
  const storeA = {
    getState: () => ({
      sessions: {
        srv_1: {
          agents: new Map([
            ["p1", { id: "p1", workspaceId: "ws-s1", title: "Parent" }],
            ["c1", { id: "c1", workspaceId: "ws-s1", parentAgentId: "p1", title: "Child" }],
          ]),
          workspaces: new Map([["ws-s1", { id: "ws-s1", title: "Parent" }]]),
        },
      },
    }),
  };
  const disposeA = scsWeb.installSidebarChildSessions(envA.doc, {
    win: envA.win,
    storeOverride: storeA as never,
    getLocale: () => "en",
  });
  try {
    disposeA.renderNow();
    const rawV2 = envA.storageMap.get(scsWeb.SIDEBAR_CHILD_SESSIONS_PREFS_KEY);
    assert.ok(rawV2, "S1a: v2 prefs key must be written on first read before legacy disable");
    assert.equal(JSON.parse(rawV2!).enabled, true, "S1a: v2 key must have enabled:true");
    assert.equal(
      scsWeb.readSidebarChildSessionsPrefs(envA.win).enabled,
      true,
      "S1a: next read must NOT treat our own legacy switch-off as user enabled:false",
    );
    const rawOld = envA.storageMap.get(LEGACY_NAMES.prefsKey);
    assert.ok(rawOld, "S1a: legacy key switched off when legacy peer is present");
    const parsedOld = JSON.parse(rawOld!);
    assert.equal(parsedOld.enabled, false);
    assert.equal(parsedOld.disabledByV2, true, "S1c: legacy write must carry disabledByV2 marker");

    // 1c. Even if v2 key is deleted later, migrating from a v2-marked legacy key must NOT yield enabled:false!
    envA.storageMap.delete(scsWeb.SIDEBAR_CHILD_SESSIONS_PREFS_KEY);
    const afterDeleteV2 = scsWeb.readSidebarChildSessionsPrefs(envA.win);
    assert.equal(
      afterDeleteV2.enabled,
      true,
      "S1c: v2-marked legacy enabled:false must NOT be treated as user choice if v2 key is deleted",
    );
  } finally {
    disposeA();
  }

  // 1b. Storage setItem throws/blocked when writing v2 key -> must NOT write legacy key at all!
  const envB = createFakeDomEnv({ initialPath: "/workspace/ws-s1b/agent/p1" });
  const listB = new FakeNode("div");
  listB.setAttribute("data-testid", "sidebar-workspace-list-proj");
  envB.body.appendChild(listB);
  envB.addPaseo0215Row(listB, "srv_1", "ws-s1b");
  const legacyStyleB = new FakeNode("style");
  legacyStyleB.id = LEGACY_NAMES.styleId;
  legacyStyleB.textContent = '[data-testid="paseo-finder-sidebar-child-row"]{height:32px;}';
  envB.head.appendChild(legacyStyleB);
  const origSetItem = envB.win.localStorage.setItem;
  envB.win.localStorage.setItem = (k: string, v: string) => {
    if (k === scsWeb.SIDEBAR_CHILD_SESSIONS_PREFS_KEY) {
      throw new Error("QuotaExceededError");
    }
    origSetItem(k, v);
  };
  const disposeB = scsWeb.installSidebarChildSessions(envB.doc, {
    win: envB.win,
    storeOverride: storeA as never,
    getLocale: () => "en",
  });
  try {
    disposeB.renderNow();
    assert.equal(
      envB.storageMap.has(LEGACY_NAMES.prefsKey),
      false,
      "S1b: must NOT write legacy key when v2 key cannot be read back",
    );
  } finally {
    disposeB();
  }
});

test("S2: clicking Paseo 0.21.5 web kebab/archive divs (without role=button) or bare click without accepted pointerdown never switches tab", () => {
  const env = createFakeDomEnv({ initialPath: "/workspace/ws-s2/agent/sub1" });
  const list = new FakeNode("div");
  list.setAttribute("data-testid", "sidebar-workspace-list-proj");
  env.body.appendChild(list);
  const wsDom = env.addPaseo0215Row(list, "srv_1", "ws-s2");

  // Real Paseo 0.21.5 web DOM: archive & kebab buttons are plain <div> without role="button"!
  const archiveBtn = new FakeNode("div");
  archiveBtn.setAttribute("data-testid", "sidebar-workspace-archive-button-srv_1:ws-s2");
  const archiveIcon = new FakeNode("svg");
  archiveBtn.appendChild(archiveIcon);
  const kebabBtn = new FakeNode("div");
  kebabBtn.setAttribute("data-testid", "sidebar-workspace-kebab-srv_1:ws-s2");
  const kebabIcon = new FakeNode("svg");
  kebabBtn.appendChild(kebabIcon);
  wsDom.titleTrailing.append(archiveBtn, kebabBtn);

  const pane = {
    id: "pane-s2",
    focusedTabId: "tab-sub1",
    tabs: [
      { tabId: "tab-root", target: { kind: "agent", agentId: "root" } },
      { tabId: "tab-sub1", target: { kind: "agent", agentId: "sub1" } },
    ],
  };
  const focusCalls: Array<{ ws: string; tabId: string }> = [];
  const layoutStore = {
    getState: () => ({
      layoutByWorkspace: { "srv_1:ws-s2": { focusedPaneId: "pane-s2", root: { kind: "pane", pane } } },
      getWorkspaceTabs: () => pane.tabs,
      focusTab: (ws: string, tabId: string) => {
        focusCalls.push({ ws, tabId });
        pane.focusedTabId = tabId;
      },
    }),
  };
  const sessionStore = {
    getState: () => ({
      sessions: {
        srv_1: {
          hasHydratedAgents: true,
          agents: new Map([
            ["root", { id: "root", workspaceId: "ws-s2", title: "Root" }],
            ["sub1", { id: "sub1", workspaceId: "ws-s2", parentAgentId: "root", title: "Sub 1" }],
          ]),
          workspaces: new Map([["ws-s2", { id: "ws-s2", title: "Root" }]]),
        },
      },
    }),
  };
  const dispose = installSidebarMainSessionClick(env.doc, {
    win: env.win,
    layoutStoreOverride: layoutStore,
    sessionStoreOverride: sessionStore as never,
    selectionStoreOverride: { getState: () => ({ active: false }) },
  });
  try {
    // 1. Clicking kebab button (including inner svg, and even if click lands on row after menu opens/re-renders).
    env.dispatchEventOn(kebabIcon, "pointerdown", { button: 0, pointerType: "mouse" });
    env.dispatchEventOn(wsDom.row, "click", { button: 0 });
    assert.equal(focusCalls.length, 0, "S2: kebab press must never switch tab");
    assert.equal(pane.focusedTabId, "tab-sub1");

    // 2. Clicking archive button (plain div without role=button).
    env.dispatchEventOn(archiveIcon, "pointerdown", { button: 0, pointerType: "mouse" });
    env.dispatchEventOn(archiveIcon, "click", { button: 0 });
    assert.equal(focusCalls.length, 0, "S2: archive button press must never switch tab");
    assert.equal(pane.focusedTabId, "tab-sub1");

    // 3. Bare click without a preceding accepted pointerdown on the same row must NOT switch tab!
    env.dispatchEventOn(wsDom.contentCol, "click", { button: 0 });
    assert.equal(focusCalls.length, 0, "S2: click without accepted pointerdown must never switch tab");
    assert.equal(pane.focusedTabId, "tab-sub1");

    // 4. Touch tap (pointerdown accepted on same row -> click on same row) DOES switch tab.
    env.dispatchEventOn(wsDom.contentCol, "pointerdown", { button: 0, pointerType: "touch" });
    env.dispatchEventOn(wsDom.contentCol, "click", { button: 0 });
    assert.equal(focusCalls.length, 1, "S2: accepted touch press + click on same row switches tab");
    assert.equal(pane.focusedTabId, "tab-root");
  } finally {
    dispose();
  }
});

test("S3: main session marked archived in Paseo agentDetails or overlayBases (while agents map has cached copy) or unhydrated store leaves Paseo untouched", () => {
  const env = createFakeDomEnv({ initialPath: "/workspace/ws-s3/agent/sub1" });
  const list = new FakeNode("div");
  list.setAttribute("data-testid", "sidebar-workspace-list-proj");
  env.body.appendChild(list);
  const wsDom = env.addPaseo0215Row(list, "srv_1", "ws-s3");

  const pane = {
    id: "pane-s3",
    focusedTabId: "tab-sub1",
    tabs: [
      { tabId: "tab-root", target: { kind: "agent", agentId: "root" } },
      { tabId: "tab-sub1", target: { kind: "agent", agentId: "sub1" } },
    ],
  };
  const focusCalls: Array<{ ws: string; tabId: string }> = [];
  const openCalls: Array<{ ws: string; agentId: string }> = [];
  const layoutStore = {
    getState: () => ({
      layoutByWorkspace: { "srv_1:ws-s3": { focusedPaneId: "pane-s3", root: { kind: "pane", pane } } },
      getWorkspaceTabs: () => pane.tabs,
      focusTab: (ws: string, tabId: string) => {
        focusCalls.push({ ws, tabId });
        pane.focusedTabId = tabId;
      },
      openTab: (input: { workspaceKey: string; target: { kind: "agent"; agentId: string } }) => {
        openCalls.push({ ws: input.workspaceKey, agentId: input.target.agentId });
      },
    }),
  };

  // Case A: Paseo 0.21.5 fetchAgent wrote archived record into session.agentDetails while session.agents still holds cached unarchived snapshot.
  let sessionState: Record<string, unknown> = {
    hasHydratedAgents: true,
    agents: new Map([
      ["root", { id: "root", workspaceId: "ws-s3", title: "Root", archivedAt: null }],
      ["sub1", { id: "sub1", workspaceId: "ws-s3", parentAgentId: "root", title: "Sub 1", archivedAt: null }],
    ]),
    agentDetails: new Map([
      ["root", { id: "root", workspaceId: "ws-s3", title: "Root", archivedAt: new Date("2026-01-01T00:00:00.000Z") }],
    ]),
    workspaces: new Map([["ws-s3", { id: "ws-s3", title: "Root" }]]),
  };
  const sessionStore = {
    getState: () => ({ sessions: { srv_1: sessionState } }),
  };

  const dispose = installSidebarMainSessionClick(env.doc, {
    win: env.win,
    layoutStoreOverride: layoutStore,
    sessionStoreOverride: sessionStore as never,
    selectionStoreOverride: { getState: () => ({ active: false }) },
  });
  try {
    env.dispatchEventOn(wsDom.contentCol, "pointerdown", { button: 0, pointerType: "mouse" });
    env.dispatchEventOn(wsDom.contentCol, "click", { button: 0 });
    assert.equal(focusCalls.length, 0, "S3: archived in agentDetails must leave Paseo untouched");
    assert.equal(openCalls.length, 0);
    assert.equal(pane.focusedTabId, "tab-sub1");

    // Case B: archived in agentOverlayBases.
    sessionState = {
      hasHydratedAgents: true,
      agents: new Map([
        ["root", { id: "root", workspaceId: "ws-s3", title: "Root", archivedAt: null }],
        ["sub1", { id: "sub1", workspaceId: "ws-s3", parentAgentId: "root", title: "Sub 1", archivedAt: null }],
      ]),
      agentOverlayBases: new Map([
        ["root", { id: "root", workspaceId: "ws-s3", title: "Root", archivedAt: "2026-01-01T00:00:00.000Z" }],
      ]),
      workspaces: new Map([["ws-s3", { id: "ws-s3", title: "Root" }]]),
    };
    env.dispatchEventOn(wsDom.contentCol, "pointerdown", { button: 0, pointerType: "mouse" });
    env.dispatchEventOn(wsDom.contentCol, "click", { button: 0 });
    assert.equal(focusCalls.length, 0, "S3: archived in agentOverlayBases must leave Paseo untouched");

    // Case C: hasHydratedAgents === false (archived state uncertain) -> fail closed.
    sessionState = {
      hasHydratedAgents: false,
      agents: new Map([
        ["root", { id: "root", workspaceId: "ws-s3", title: "Root", archivedAt: null }],
        ["sub1", { id: "sub1", workspaceId: "ws-s3", parentAgentId: "root", title: "Sub 1", archivedAt: null }],
      ]),
      workspaces: new Map([["ws-s3", { id: "ws-s3", title: "Root" }]]),
    };
    env.dispatchEventOn(wsDom.contentCol, "pointerdown", { button: 0, pointerType: "mouse" });
    env.dispatchEventOn(wsDom.contentCol, "click", { button: 0 });
    assert.equal(focusCalls.length, 0, "S3: unhydrated session store must fail closed and leave Paseo untouched");
  } finally {
    dispose();
  }
});

test("S4: Space on toggle works via keyup when Paseo capture swallows keydown, and Space on main row does nothing", () => {
  const env = createFakeDomEnv({ initialPath: "/workspace/ws-s4/agent/sub1" });
  const list = new FakeNode("div");
  list.setAttribute("data-testid", "sidebar-workspace-list-proj");
  env.body.appendChild(list);
  const wsDom = env.addPaseo0215Row(list, "srv_1", "ws-s4");

  const pane = {
    id: "pane-s4",
    focusedTabId: "tab-sub1",
    tabs: [
      { tabId: "tab-root", target: { kind: "agent", agentId: "root" } },
      { tabId: "tab-sub1", target: { kind: "agent", agentId: "sub1" } },
    ],
  };
  const layoutStore = {
    getState: () => ({
      layoutByWorkspace: { "srv_1:ws-s4": { focusedPaneId: "pane-s4", root: { kind: "pane", pane } } },
      getWorkspaceTabs: () => pane.tabs,
      focusTab: (_ws: string, tabId: string) => {
        pane.focusedTabId = tabId;
      },
    }),
  };
  const sessionStore = {
    getState: () => ({
      sessions: {
        srv_1: {
          hasHydratedAgents: true,
          agents: new Map([
            ["root", { id: "root", workspaceId: "ws-s4", title: "Root" }],
            ["sub1", { id: "sub1", workspaceId: "ws-s4", parentAgentId: "root", title: "Sub 1" }],
          ]),
          workspaces: new Map([["ws-s4", { id: "ws-s4", title: "Root" }]]),
        },
      },
    }),
  };

  // Simulate Paseo 0.21.5 global capture listener swallowing Space keydown before reaching the toggle!
  const swallowSpaceKeydown = (ev: any) => {
    if (ev.key === " " || ev.key === "Spacebar") {
      ev.preventDefault();
      ev.stopPropagation();
    }
  };
  env.doc.addEventListener("keydown", swallowSpaceKeydown, true);

  const disposeChild = scsWeb.installSidebarChildSessions(env.doc, {
    win: env.win,
    storeOverride: sessionStore as never,
    getLocale: () => "en",
  });
  const disposeClick = installSidebarMainSessionClick(env.doc, {
    win: env.win,
    layoutStoreOverride: layoutStore,
    sessionStoreOverride: sessionStore as never,
    selectionStoreOverride: { getState: () => ({ active: false }) },
  });
  try {
    disposeChild.renderNow();
    const toggle = env.doc.querySelector(`[data-testid="${scsWeb.COLLAPSE_TOGGLE_TESTID}"]`)!;
    assert.ok(toggle);
    assert.equal(toggle.getAttribute("aria-expanded"), "false");

    // 1. Toggle focused + Paseo swallows Space keydown -> Space keyup expands toggle once!
    env.doc.activeElement = toggle;
    env.dispatchEventOn(toggle, "keydown", { key: " " });
    assert.equal(toggle.getAttribute("aria-expanded"), "false", "S4: Space keydown swallowed; waits for keyup");
    env.dispatchEventOn(toggle, "keyup", { key: " " });
    assert.equal(toggle.getAttribute("aria-expanded"), "true", "S4: Space keyup expands focused toggle");

    // 2. When toggle is NOT focused, Space keyup does nothing.
    env.doc.activeElement = env.body;
    env.dispatchEventOn(toggle, "keyup", { key: " " });
    assert.equal(toggle.getAttribute("aria-expanded"), "true", "S4: unfocused toggle ignores Space keyup");

    // 3. Space keydown on the main row itself does NOT switch tab (Enter still does).
    env.doc.removeEventListener("keydown", swallowSpaceKeydown, true);
    env.dispatchEventOn(wsDom.row, "keydown", { key: " " });
    assert.equal(pane.focusedTabId, "tab-sub1", "S4: Space on workspace row must NOT switch tab");
    env.dispatchEventOn(wsDom.row, "keydown", { key: "Enter" });
    assert.equal(pane.focusedTabId, "tab-root", "S4: Enter on workspace row still switches tab");
  } finally {
    env.doc.removeEventListener("keydown", swallowSpaceKeydown, true);
    disposeClick();
    disposeChild();
  }
});

test("S5: toggle mounts at right edge of second line (meta row) when present and title-line right fallback (clearing hover buttons) when absent", () => {
  const env = createFakeDomEnv({ initialPath: "/workspace/ws-meta/agent/p1" });
  const list = new FakeNode("div");
  list.setAttribute("data-testid", "sidebar-workspace-list-proj");
  env.body.appendChild(list);
  const withMeta = env.addPaseo0215Row(list, "srv_1", "ws-meta", { hasMetaRow: true });
  const withoutMeta = env.addPaseo0215Row(list, "srv_1", "ws-nometa", { hasMetaRow: false });

  const store = {
    getState: () => ({
      sessions: {
        srv_1: {
          agents: new Map([
            ["p1", { id: "p1", workspaceId: "ws-meta", title: "With Meta" }],
            ["c1", { id: "c1", workspaceId: "ws-meta", parentAgentId: "p1", title: "Child 1" }],
            ["p2", { id: "p2", workspaceId: "ws-nometa", title: "No Meta" }],
            ["c2", { id: "c2", workspaceId: "ws-nometa", parentAgentId: "p2", title: "Child 2" }],
          ]),
          workspaces: new Map([
            ["ws-meta", { id: "ws-meta", title: "With Meta" }],
            ["ws-nometa", { id: "ws-nometa", title: "No Meta" }],
          ]),
        },
      },
    }),
  };

  const dispose = scsWeb.installSidebarChildSessions(env.doc, {
    win: env.win,
    storeOverride: store as never,
    getLocale: () => "en",
  });
  try {
    dispose.renderNow();

    // Row WITH second line: rowMain has only React's 2 children (title start x untouched!),
    // toggle sits in metaWrap at the right edge!
    assert.equal(withMeta.rowMain.children.length, 2, "S5: rowMain must stay untouched so all titles align");
    const metaToggle = withMeta.metaWrap.querySelector(`[data-testid="${scsWeb.COLLAPSE_TOGGLE_TESTID}"]`)!;
    assert.ok(metaToggle, "S5: toggle must mount inside second line (metaWrap)");
    assert.equal(metaToggle.parentElement, withMeta.metaWrap);
    assert.equal(metaToggle.getAttribute("data-pff-toggle-slot"), "meta");
    assert.equal(withMeta.metaWrap.getAttribute("data-pff-toggle-host"), "meta");

    // Row WITHOUT second line: rowMain untouched, toggle mounts in titleRow with hover-button clearance!
    assert.equal(withoutMeta.rowMain.children.length, 2, "S5: rowMain untouched on single-line row too");
    const titleToggle = withoutMeta.titleRow.querySelector(`[data-testid="${scsWeb.COLLAPSE_TOGGLE_TESTID}"]`)!;
    assert.ok(titleToggle, "S5: single-line row must mount toggle in titleRow fallback");
    assert.equal(titleToggle.parentElement, withoutMeta.titleRow);
    assert.equal(titleToggle.getAttribute("data-pff-toggle-slot"), "title-fallback");
    assert.equal(withoutMeta.titleRow.getAttribute("data-pff-toggle-host"), "title-fallback");

    // CSS must NOT use order:-1 anymore, and must anchor meta toggle to right edge with >=24px height and 0px height delta.
    const styleText = env.doc.getElementById(scsWeb.SIDEBAR_CHILD_SESSIONS_STYLE_ID)!.textContent;
    assert.equal(styleText.includes("order:-1"), false, "S5: must no longer place toggle on leading edge via order:-1");
    assert.match(styleText, /data-pff-toggle-slot="meta"/, "S5: CSS styles second-line right-edge slot");
    assert.match(styleText, /data-pff-toggle-slot="title-fallback"/, "S5: CSS styles single-line fallback clearing hover buttons");
  } finally {
    dispose();
  }
});

test("S6: collapseAllSidebarChildSessions collapses all store parents when sidebar is absent (Settings page) and defaultState is expanded", () => {
  // No sidebar DOM at all (Settings page view), defaultState="expanded", one parent already collapsed,
  // one parent with only a soft-cleared child, and two truly open parents (1 tab child + 1 child workspace).
  const env = createFakeDomEnv({
    initialPath: "/settings/plugins/file-inspector-finder",
    initialStorage: {
      [scsWeb.SIDEBAR_CHILD_SESSIONS_PREFS_KEY]: JSON.stringify({
        enabled: true,
        tabChildren: true,
        colleagues: true,
        includeRaceContenders: true,
        defaultState: "expanded",
        mainRowOpensMainSession: true,
      }),
      [scsWeb.COLLAPSE_STATE_STORAGE_KEY]: JSON.stringify({
        version: 1,
        entries: {
          "srv_1:ws-c": { state: "collapsed", updatedAt: 1000 },
        },
      }),
    },
  });
  dismissChildren(env.win, [
    {
      id: "c-cleared",
      parentWorkspaceId: "ws-d",
      kind: "paseo-child",
      clearedAtMs: 1000,
      lastActivityAtClearMs: 0,
    },
  ]);

  const store = {
    getState: () => ({
      sessions: {
        srv_1: {
          agents: new Map([
            ["pa", { id: "pa", workspaceId: "ws-a", title: "Parent A (tab child)" }],
            ["ca", { id: "ca", workspaceId: "ws-a", parentAgentId: "pa", title: "Child A" }],
            ["pb", { id: "pb", workspaceId: "ws-b", title: "Parent B (child ws)" }],
            ["cb", { id: "cb", workspaceId: "ws-b-child", parentAgentId: "pb", title: "Child B" }],
            ["pc", { id: "pc", workspaceId: "ws-c", title: "Parent C (already collapsed)" }],
            ["cc", { id: "cc", workspaceId: "ws-c", parentAgentId: "pc", title: "Child C" }],
            ["pd", { id: "pd", workspaceId: "ws-d", title: "Parent D (only cleared child)" }],
            ["c-cleared", { id: "c-cleared", workspaceId: "ws-d", parentAgentId: "pd", title: "Cleared" }],
          ]),
          workspaces: new Map([
            ["ws-a", { id: "ws-a", title: "Parent A" }],
            ["ws-b", { id: "ws-b", title: "Parent B" }],
            ["ws-b-child", { id: "ws-b-child", title: "Child B" }],
            ["ws-c", { id: "ws-c", title: "Parent C" }],
            ["ws-d", { id: "ws-d", title: "Parent D" }],
          ]),
        },
      },
    }),
  };

  const dispose = scsWeb.installSidebarChildSessions(env.doc, {
    win: env.win,
    storeOverride: store as never,
    getLocale: () => "en",
  });
  try {
    // Render while on Settings page (0 sidebar rows in DOM -> lastKnownParentKeys is empty).
    dispose.renderNow();
    const res = scsWeb.collapseAllSidebarChildSessions(env.win);
    assert.equal(
      res.collapsedCount,
      2,
      "S6: must count and collapse the 2 truly expanded parents (ws-a, ws-b) even with no sidebar in DOM",
    );
    const saved = scsWeb.readSidebarCollapseState(env.win);
    assert.equal(saved.entries["srv_1:ws-a"]?.state, "collapsed");
    assert.equal(saved.entries["srv_1:ws-b"]?.state, "collapsed");
    assert.equal(saved.entries["srv_1:ws-c"]?.state, "collapsed");
    assert.equal(scsWeb.readSidebarChildSessionsPrefs(env.win).defaultState, "expanded");

    // Second click immediately afterwards reports 0 because none remain expanded.
    const res2 = scsWeb.collapseAllSidebarChildSessions(env.win);
    assert.equal(res2.collapsedCount, 0, "S6: second Collapse all reports 0 when all are already collapsed");

    // Returning to the sidebar draws all parents collapsed with 0 sub-session rows.
    const list = new FakeNode("div");
    list.setAttribute("data-testid", "sidebar-workspace-list-proj");
    env.body.appendChild(list);
    env.addPaseo0215Row(list, "srv_1", "ws-a");
    env.addPaseo0215Row(list, "srv_1", "ws-b");
    env.addPaseo0215Row(list, "srv_1", "ws-b-child");
    env.addPaseo0215Row(list, "srv_1", "ws-c");
    dispose.renderNow();
    const toggles = env.doc.querySelectorAll(`[data-testid="${scsWeb.COLLAPSE_TOGGLE_TESTID}"]`);
    assert.equal(toggles.length, 3);
    assert.ok(
      toggles.every((t: FakeNode) => t.getAttribute("aria-expanded") === "false"),
      "S6: all toggles stay collapsed after returning from Settings",
    );
    assert.equal(env.doc.querySelectorAll(`[data-testid="${scsWeb.TAB_ROW_TESTID}"]`).length, 0);
  } finally {
    dispose();
  }
});

test("S7: classifyHiddenSubsessionAlert ignores dead status field so looked-at failed sub-sessions stay quiet like Paseo's sidebar light", () => {
  // Dead status branch removed: an already-looked-at failed sub-session (attentionReason=null, status="error"/"failed") stays quiet.
  const lookedAt = classifyHiddenSubsessionAlert([
    { attentionReason: null, pendingPermissionCount: 0, state: "idle", status: "error" } as any,
    { attentionReason: null, pendingPermissionCount: 0, state: "idle", status: "failed" } as any,
  ]);
  assert.deepEqual(
    lookedAt,
    { alertKind: "none", permissionCount: 0, failedCount: 0 },
    "S7: looked-at failed sub-sessions (attentionReason=null) must stay quiet regardless of status field",
  );

  // Unread failed sub-session (attentionReason="error") still alerts.
  const unreadFailed = classifyHiddenSubsessionAlert([
    { attentionReason: "error", pendingPermissionCount: 0, state: "attention" },
  ]);
  assert.deepEqual(unreadFailed, { alertKind: "failed", permissionCount: 0, failedCount: 1 });

  // End-to-end: collapsed parent whose failed child has requiresAttention=false (looked at) renders a quiet toggle.
  const env = createFakeDomEnv({ initialPath: "/workspace/ws-s7/agent/p1" });
  const list = new FakeNode("div");
  list.setAttribute("data-testid", "sidebar-workspace-list-proj");
  env.body.appendChild(list);
  env.addPaseo0215Row(list, "srv_1", "ws-s7");
  const store = {
    getState: () => ({
      sessions: {
        srv_1: {
          agents: new Map([
            ["p1", { id: "p1", workspaceId: "ws-s7", title: "Parent" }],
            [
              "c-seen-err",
              {
                id: "c-seen-err",
                workspaceId: "ws-s7",
                parentAgentId: "p1",
                title: "Seen Failed Child",
                status: "error",
                requiresAttention: false,
                attentionReason: "error",
              },
            ],
          ]),
          workspaces: new Map([["ws-s7", { id: "ws-s7", title: "Parent" }]]),
        },
      },
    }),
  };
  const dispose = scsWeb.installSidebarChildSessions(env.doc, {
    win: env.win,
    storeOverride: store as never,
    getLocale: () => "en",
  });
  try {
    dispose.renderNow();
    const toggle = env.doc.querySelector(`[data-testid="${scsWeb.COLLAPSE_TOGGLE_TESTID}"]`)!;
    assert.ok(toggle);
    assert.equal(toggle.getAttribute("data-alert"), "none", "S7: looked-at failed child stays quiet");
    assert.equal(toggle.textContent, "1");
  } finally {
    dispose();
  }
});

test("S8: resolveWorkspaceAttentionClearAction handles multi-agent, cross-workspace subagents, failed, permission, and running states", () => {
  // Exact shape of wks_1b8111dfe257c831 (main tab read, 2 cross-workspace subagents unread)
  const crossWs = resolveWorkspaceAttentionClearAction({
    workspaceKey: "srv_1:ws-cross",
    session: {
      workspaces: new Map([["ws-cross", { id: "ws-cross", status: "attention" }]]),
      agents: new Map([
        ["main-read", { id: "main-read", workspaceId: "ws-cross", requiresAttention: false, attentionReason: null }],
        ["qa-unread", { id: "qa-unread", workspaceId: "ws-cross", parentAgentId: "other-root", requiresAttention: true, attentionReason: "finished" }],
        ["rev-unread", { id: "rev-unread", workspaceId: "ws-cross", parentAgentId: "other-root", requiresAttention: true, attentionReason: "finished" }],
      ]),
    },
  });
  assert.equal(crossWs.shouldClear, true);
  assert.equal(crossWs.statusBucket, "attention");
  assert.deepEqual(crossWs.clearableAgentIds, ["qa-unread", "rev-unread"]);

  // Exact shape of workspaceActivity fallback when workspace.status is still "done"
  const fromActivity = resolveWorkspaceAttentionClearAction({
    workspaceKey: "srv_1:ws-act",
    session: {
      workspaces: new Map([["ws-act", { id: "ws-act", status: "done" }]]),
      workspaceAgentActivity: new Map([["ws-act", { status: "attention" }]]),
      agents: new Map([
        ["sib-unread", { id: "sib-unread", workspaceId: "ws-act", requiresAttention: true, attentionReason: "finished" }],
      ]),
    },
  });
  assert.equal(fromActivity.shouldClear, true);
  assert.equal(fromActivity.statusBucket, "attention");

  // Failed workspace is clearable (matches Paseo resolveWorkspaceReadStateFlags)
  const failedWs = resolveWorkspaceAttentionClearAction({
    workspaceKey: "srv_1:ws-fail",
    session: {
      workspaces: new Map([["ws-fail", { id: "ws-fail", status: "failed" }]]),
      agents: new Map([
        ["err-root", { id: "err-root", workspaceId: "ws-fail", requiresAttention: true, attentionReason: "error" }],
      ]),
    },
  });
  assert.equal(failedWs.shouldClear, true);
  assert.equal(failedWs.statusBucket, "failed");

  // Active permission prompt MUST NEVER be cleared
  const permWs = resolveWorkspaceAttentionClearAction({
    workspaceKey: "srv_1:ws-perm",
    session: {
      workspaces: new Map([["ws-perm", { id: "ws-perm", status: "attention" }]]),
      agents: new Map([
        ["perm-agent", { id: "perm-agent", workspaceId: "ws-perm", requiresAttention: true, attentionReason: "permission", pendingPermissions: [{ id: "p1" }] }],
      ]),
    },
  });
  assert.equal(permWs.shouldClear, false);
  assert.equal(permWs.reason, "has-pending-permission");

  // Running, waiting, needs_input, done, and archived workspaces must stay untouched
  for (const st of ["running", "waiting", "needs_input", "done"]) {
    const res = resolveWorkspaceAttentionClearAction({
      workspaceKey: "srv_1:ws-st",
      session: {
        workspaces: new Map([["ws-st", { id: "ws-st", status: st }]]),
        agents: new Map([["a1", { id: "a1", workspaceId: "ws-st", requiresAttention: true, attentionReason: "finished" }]]),
      },
    });
    assert.equal(res.shouldClear, false, `S8: status=${st} must not clear`);
  }
  const arch = resolveWorkspaceAttentionClearAction({
    workspaceKey: "srv_1:ws-arch",
    session: {
      workspaces: new Map([["ws-arch", { id: "ws-arch", status: "attention", archivedAt: "2026-12-20T00:00:00Z" }]]),
      agents: new Map(),
    },
  });
  assert.equal(arch.shouldClear, false);
});

test("S9: clicking a Ready-to-review or Failed workspace row clears whole-workspace attention safely and respects drags, nested controls, coexistence, and prefs", async () => {
  const env = createFakeDomEnv({ initialPath: "/workspace/ws-cross/agent/main-read" });
  const list = new FakeNode("div");
  list.setAttribute("data-testid", "sidebar-workspace-list-status");
  env.body.appendChild(list);

  const crossDom = env.addPaseo0215Row(list, "srv_1", "ws-cross");
  const sibDom = env.addPaseo0215Row(list, "srv_1", "ws-sib");
  const permDom = env.addPaseo0215Row(list, "srv_1", "ws-perm");
  const subRedirectDom = env.addPaseo0215Row(list, "srv_1", "ws-redir");

  const clearedCalls: string[] = [];
  let failNext = false;
  const hostRuntimeStore = {
    getClient: (serverId: string) =>
      serverId === "srv_1"
        ? {
            clearWorkspaceAttention: async (workspaceId: string) => {
              clearedCalls.push(workspaceId);
              if (failNext) {
                failNext = false;
                throw new Error("network hiccup");
              }
            },
          }
        : null,
  };

  const sessionStore = {
    getState: () => ({
      sessions: {
        srv_1: {
          hasHydratedAgents: true,
          workspaces: new Map([
            ["ws-cross", { id: "ws-cross", status: "attention" }],
            ["ws-sib", { id: "ws-sib", status: "attention" }],
            ["ws-perm", { id: "ws-perm", status: "attention" }],
            ["ws-redir", { id: "ws-redir", status: "attention" }],
          ]),
          agents: new Map([
            ["main-read", { id: "main-read", workspaceId: "ws-cross", requiresAttention: false, attentionReason: null }],
            ["qa-unread", { id: "qa-unread", workspaceId: "ws-cross", parentAgentId: "ext-parent", requiresAttention: true, attentionReason: "finished" }],
            ["sib-read", { id: "sib-read", workspaceId: "ws-sib", requiresAttention: false, attentionReason: null }],
            ["sib-unread", { id: "sib-unread", workspaceId: "ws-sib", requiresAttention: true, attentionReason: "finished" }],
            ["perm-a", { id: "perm-a", workspaceId: "ws-perm", requiresAttention: true, attentionReason: "permission", pendingPermissions: [{ id: "p1" }] }],
            ["r-main", { id: "r-main", workspaceId: "ws-redir", requiresAttention: false, attentionReason: null }],
            ["r-sub", { id: "r-sub", workspaceId: "ws-redir", parentAgentId: "r-main", requiresAttention: true, attentionReason: "finished" }],
          ]),
        },
      },
    }),
  };

  const redirPane = {
    id: "pane-1",
    tabs: [
      { tabId: "tab-r-main", target: { kind: "agent", agentId: "r-main" } },
      { tabId: "tab-r-sub", target: { kind: "agent", agentId: "r-sub" } },
    ],
    focusedTabId: "tab-r-sub",
  };
  const layoutStore = {
    getState: () => ({
      layoutByWorkspace: {
        "srv_1:ws-redir": { root: { kind: "pane", pane: redirPane }, focusedPaneId: "pane-1" },
      },
      focusTab: (_wsKey: string, tabId: string) => {
        redirPane.focusedTabId = tabId;
      },
    }),
  };

  const d1 = installSidebarMainSessionClick(env.doc, {
    win: env.win,
    layoutStoreOverride: layoutStore,
    sessionStoreOverride: sessionStore as never,
    hostRuntimeStoreOverride: hostRuntimeStore,
  });
  const d2 = installSidebarMainSessionClick(env.doc, {
    win: env.win,
    layoutStoreOverride: layoutStore,
    sessionStoreOverride: sessionStore as never,
    hostRuntimeStoreOverride: hostRuntimeStore,
  });
  const flush = () => new Promise((r) => setTimeout(r, 10));

  try {
    // 1. Clicking ws-cross clears workspace attention exactly once even with 2 copies mounted.
    env.dispatchEventOn(crossDom.contentCol, "pointerdown", { button: 0, clientX: 20, clientY: 20 });
    env.dispatchEventOn(crossDom.contentCol, "click", { button: 0, clientX: 20, clientY: 20 });
    await flush();
    assert.deepEqual(clearedCalls, ["ws-cross"], "S9: single clearWorkspaceAttention call across 2 copies");

    // 2. Immediate repeat click inside cooldown does not spam the RPC.
    env.dispatchEventOn(crossDom.contentCol, "pointerdown", { button: 0, clientX: 20, clientY: 20 });
    env.dispatchEventOn(crossDom.contentCol, "click", { button: 0, clientX: 20, clientY: 20 });
    await flush();
    assert.deepEqual(clearedCalls, ["ws-cross"], "S9: cooldown dedupes immediate double-click");

    // 3. Mouse drag past 6px NEVER clears workspace attention.
    env.dispatchEventOn(sibDom.contentCol, "pointerdown", { button: 0, clientX: 20, clientY: 20 });
    env.dispatchEventOn(sibDom.contentCol, "pointermove", { button: 0, clientX: 20, clientY: 40 });
    env.dispatchEventOn(sibDom.contentCol, "click", { button: 0, clientX: 20, clientY: 40 });
    await flush();
    assert.deepEqual(clearedCalls, ["ws-cross"], "S9: drag must not mark workspace read");

    // 4. Nested kebab / permission-gated row NEVER clears.
    const kebab = new FakeNode("div");
    kebab.setAttribute("data-testid", "sidebar-workspace-kebab-srv_1:ws-sib");
    sibDom.row.appendChild(kebab);
    env.dispatchEventOn(kebab, "pointerdown", { button: 0 });
    env.dispatchEventOn(kebab, "click", { button: 0 });
    env.dispatchEventOn(permDom.contentCol, "pointerdown", { button: 0 });
    env.dispatchEventOn(permDom.contentCol, "click", { button: 0 });
    await flush();
    assert.deepEqual(clearedCalls, ["ws-cross"], "S9: kebab and permission rows must stay untouched");

    // 5. Row whose pointerdown redirected sub-session -> main tab STILL clears workspace attention on click.
    env.dispatchEventOn(subRedirectDom.contentCol, "pointerdown", { button: 0 });
    env.dispatchEventOn(subRedirectDom.contentCol, "click", { button: 0 });
    await flush();
    assert.equal(redirPane.focusedTabId, "tab-r-main", "S9: main-row click still redirects to main tab");
    assert.deepEqual(clearedCalls, ["ws-cross", "ws-redir"], "S9: redirected click still clears unread sub-session");

    // 6. Enter keydown clears workspace attention too; rejected promise records lastClearError and clears cooldown.
    failNext = true;
    env.dispatchEventOn(sibDom.row, "keydown", { key: "Enter" });
    await flush();
    assert.deepEqual(clearedCalls, ["ws-cross", "ws-redir", "ws-sib"]);
    const stAfterErr = getSidebarMainSessionClickStatus(env.win);
    assert.equal(stAfterErr.lastClearError, "network hiccup");
    assert.equal(stAfterErr.clearedWorkspaceCount, 2);

    // Retry immediately succeeds because failure released the cooldown.
    env.dispatchEventOn(sibDom.row, "keydown", { key: "Enter" });
    await flush();
    assert.deepEqual(clearedCalls, ["ws-cross", "ws-redir", "ws-sib", "ws-sib"]);
    assert.equal(getSidebarMainSessionClickStatus(env.win).clearedWorkspaceCount, 3);
    assert.equal(getSidebarMainSessionClickStatus(env.win).lastClearError, null);

    // 7. Turning off clickRowClearsWorkspaceAttention disables clearing independently.
    env.win.localStorage.setItem(
      scsWeb.SIDEBAR_CHILD_SESSIONS_PREFS_KEY,
      JSON.stringify({ enabled: true, mainRowOpensMainSession: true, clickRowClearsWorkspaceAttention: false }),
    );
    const beforeDisabled = clearedCalls.length;
    env.dispatchEventOn(sibDom.row, "keydown", { key: "Enter" });
    await flush();
    assert.equal(clearedCalls.length, beforeDisabled, "S9: pref toggle off stops clearing");
  } finally {
    d1();
    d2();
  }
});
