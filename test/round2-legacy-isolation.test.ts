import assert from "node:assert/strict";
import { test } from "node:test";
import {
  getFlapAggregate,
  resetDomObserverBusForTests,
} from "../client/dom-observer-bus";
import {
  installQuotaQueueGuard,
} from "../client/quota-queue-guard-web";
import {
  decorateSchedulesDomOnDocument,
  type MinimalScheduleDomDocument,
} from "../client/schedule-runs-web";
import {
  installDesktopSessionLineageEnhancer,
  type SessionLineageWebClient,
} from "../client/session-lineage-web";
import { MONITORED_FLAP_SURFACES } from "../shared/flap-report";
import {
  LEGACY_QUOTA_QUEUE_BANNER_ID,
  LEGACY_SESSION_LINEAGE_BAR_TESTID,
  LEGACY_SIDEBAR_WORKSPACE_CADENCE_BADGE_PREFIX,
  LEGACY_WORKSPACE_HEADER_CADENCE_BADGE_PREFIX,
  QUOTA_QUEUE_BANNER_ID,
  QUOTA_QUEUE_COEXISTENCE_STYLE_ID,
  SCHEDULE_RUNS_COEXISTENCE_STYLE_ID,
  SESSION_LINEAGE_BAR_TESTID,
  SESSION_LINEAGE_COEXISTENCE_STYLE_ID,
  SIDEBAR_WORKSPACE_CADENCE_BADGE_PREFIX,
  WORKSPACE_HEADER_CADENCE_BADGE_PREFIX,
  isStoppedPreWave5QuotaQueueBanner,
} from "../shared/legacy-coexistence-dom";
import type { ScheduleRunsSummary } from "../shared/schedule-runs-contracts";

// ---------------------------------------------------------------------------
// Minimal deterministic DOM fake for Round 2 legacy-900c50c coexistence tests
// ---------------------------------------------------------------------------

class R2Node {
  readonly nodeType: number;
  parentElement: R2Element | null = null;
  nodeValue: string | null = null;

  constructor(nodeType: number, nodeValue: string | null = null) {
    this.nodeType = nodeType;
    this.nodeValue = nodeValue;
  }

  get isConnected(): boolean {
    let cur: R2Node | null = this;
    while (cur) {
      if (cur instanceof R2Element && cur.tagName === "HTML") return true;
      cur = cur.parentElement;
    }
    return false;
  }

  remove(): void {
    if (this.parentElement) {
      this.parentElement.removeChild(this);
    }
  }
}

class R2Element extends R2Node {
  readonly tagName: string;
  readonly ownerDocument: R2Document;
  readonly children: R2Element[] = [];
  readonly childNodes: R2Node[] = [];
  readonly style: Record<string, unknown> & { cssText?: string; setProperty?: (k: string, v: string) => void } = {
    setProperty: (k: string, v: string) => {
      this.style[k] = v;
    },
  };
  readonly attrs = new Map<string, string>();
  readonly listeners = new Map<string, Array<(ev: unknown) => void>>();
  title = "";
  type = "";
  hidden = false;
  removedCount = 0;
  insertedCount = 0;
  onclick: ((ev: unknown) => void) | null = null;
  private _textContent: string | null = null;

  constructor(tagName: string, doc: R2Document) {
    super(1, null);
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = doc;
  }

  get id(): string {
    return this.attrs.get("id") ?? "";
  }
  set id(val: string) {
    if (val) this.attrs.set("id", val);
    else this.attrs.delete("id");
  }

  get className(): string {
    return this.attrs.get("class") ?? "";
  }
  set className(val: string) {
    if (val) this.attrs.set("class", val);
    else this.attrs.delete("class");
  }

  get textContent(): string {
    if (this.childNodes.length === 0) return this._textContent ?? "";
    return this.childNodes
      .map((c) => (c instanceof R2Element ? c.textContent : c.nodeValue ?? ""))
      .join("");
  }
  set textContent(val: string) {
    for (const c of [...this.childNodes]) c.parentElement = null;
    this.childNodes.length = 0;
    this.children.length = 0;
    this._textContent = val;
  }

  get innerHTML(): string {
    return this.textContent;
  }
  set innerHTML(val: string) {
    for (const c of [...this.childNodes]) c.parentElement = null;
    this.childNodes.length = 0;
    this.children.length = 0;
    this._textContent = val;
  }

  get previousElementSibling(): R2Element | null {
    if (!this.parentElement) return null;
    const idx = this.parentElement.children.indexOf(this);
    return idx > 0 ? (this.parentElement.children[idx - 1] ?? null) : null;
  }

  get nextElementSibling(): R2Element | null {
    if (!this.parentElement) return null;
    const idx = this.parentElement.children.indexOf(this);
    return idx >= 0 && idx + 1 < this.parentElement.children.length
      ? (this.parentElement.children[idx + 1] ?? null)
      : null;
  }

  getAttribute(name: string): string | null {
    return this.attrs.has(name) ? this.attrs.get(name)! : null;
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value));
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }

  addEventListener(type: string, fn: (ev: unknown) => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(fn);
    this.listeners.set(type, arr);
  }

  removeEventListener(type: string, fn: (ev: unknown) => void): void {
    const arr = this.listeners.get(type);
    if (!arr) return;
    const idx = arr.indexOf(fn);
    if (idx >= 0) arr.splice(idx, 1);
  }

  getBoundingClientRect() {
    if (this.hidden || this.style.display === "none") {
      return { width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 };
    }
    return { width: 220, height: 28, top: 0, left: 0, right: 220, bottom: 28 };
  }

  append(...nodes: R2Node[]): void {
    for (const n of nodes) this.appendChild(n);
  }

  replaceChildren(...nodes: R2Node[]): void {
    for (const c of [...this.childNodes]) this.removeChild(c);
    for (const n of nodes) this.appendChild(n);
  }

  appendChild<T extends R2Node>(child: T): T {
    if (child.parentElement) child.parentElement.removeChild(child);
    child.parentElement = this;
    this.childNodes.push(child);
    if (child instanceof R2Element) {
      this.children.push(child);
      child.insertedCount += 1;
    }
    return child;
  }

  insertBefore<T extends R2Node>(child: T, ref: R2Node | null): T {
    if (!ref) return this.appendChild(child);
    if (child.parentElement) child.parentElement.removeChild(child);
    const idx = this.childNodes.indexOf(ref);
    if (idx < 0) return this.appendChild(child);
    child.parentElement = this;
    this.childNodes.splice(idx, 0, child);
    if (child instanceof R2Element) {
      const elIdx = ref instanceof R2Element ? this.children.indexOf(ref) : this.children.length;
      this.children.splice(elIdx < 0 ? this.children.length : elIdx, 0, child);
      child.insertedCount += 1;
    }
    return child;
  }

  removeChild<T extends R2Node>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) this.childNodes.splice(idx, 1);
    if (child instanceof R2Element) {
      const eIdx = this.children.indexOf(child);
      if (eIdx >= 0) this.children.splice(eIdx, 1);
      child.removedCount += 1;
    }
    child.parentElement = null;
    return child;
  }

  override remove(): void {
    if (this.parentElement) this.parentElement.removeChild(this);
  }

  contains(other: R2Node | null): boolean {
    let cur: R2Node | null = other;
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
      .some((part) => r2MatchesCompound(this, part));
  }

  closest(selector: string): R2Element | null {
    let cur: R2Element | null = this;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  querySelectorAll(selector: string): R2Element[] {
    const parts = selector
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const out: R2Element[] = [];
    const walk = (el: R2Element) => {
      for (const child of el.children) {
        if (parts.some((p) => r2MatchesPart(child, p))) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }

  querySelector(selector: string): R2Element | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

function r2MatchesCompound(el: R2Element, sel: string): boolean {
  let rest = sel.trim();
  if (!rest) return false;
  const tagMatch = rest.match(/^([a-zA-Z][a-zA-Z0-9-]*)/);
  if (tagMatch) {
    if (el.tagName !== tagMatch[1]!.toUpperCase()) return false;
    rest = rest.slice(tagMatch[0].length);
  }
  while (rest.startsWith("#")) {
    const m = rest.match(/^#([a-zA-Z0-9_-]+)/);
    if (!m || el.id !== m[1]) return false;
    rest = rest.slice(m[0].length);
  }
  while (rest.startsWith(".")) {
    const m = rest.match(/^\.([a-zA-Z0-9_-]+)/);
    if (!m) return false;
    if (!(el.className || "").split(/\s+/).includes(m[1]!)) return false;
    rest = rest.slice(m[0].length);
  }
  const attrRe = /^\[([a-zA-Z0-9_-]+)(?:([\^\$\*]?)=["']([^"']*)["'](?:\s+i)?)?\]/;
  while (rest.length > 0) {
    const m = rest.match(attrRe);
    if (!m) return false;
    const [, attrName, op, expected] = m;
    const actual = el.getAttribute(attrName!);
    if (actual === null) return false;
    const ci = m[0].endsWith(" i]");
    const a = ci ? actual.toLowerCase() : actual;
    const e = ci && expected !== undefined ? expected.toLowerCase() : expected;
    if (op === "") {
      if (a !== e) return false;
    } else if (op === "^") {
      if (!a.startsWith(e!)) return false;
    } else if (op === "$") {
      if (!a.endsWith(e!)) return false;
    } else if (op === "*") {
      if (!a.includes(e!)) return false;
    }
    rest = rest.slice(m[0].length);
  }
  return true;
}

function r2MatchesPart(el: R2Element, part: string): boolean {
  const tokens = part.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return false;
  if (!r2MatchesCompound(el, tokens[tokens.length - 1]!)) return false;
  if (tokens.length === 1) return true;
  let cur = el.parentElement;
  let idx = tokens.length - 2;
  while (cur && idx >= 0) {
    if (r2MatchesCompound(cur, tokens[idx]!)) idx -= 1;
    cur = cur.parentElement;
  }
  return idx < 0;
}

class R2Document {
  readonly documentElement: R2Element;
  readonly head: R2Element;
  readonly body: R2Element;
  visibilityState = "visible";
  hidden = false;
  readonly listeners = new Map<string, Array<(ev: unknown) => void>>();

  constructor() {
    this.documentElement = new R2Element("html", this);
    this.head = new R2Element("head", this);
    this.body = new R2Element("body", this);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
  }

  createElement(tag: string): R2Element {
    return new R2Element(tag, this);
  }
  getElementById(id: string): R2Element | null {
    return this.documentElement.querySelector(`#${id}`);
  }
  querySelector(selector: string): R2Element | null {
    return this.documentElement.querySelector(selector);
  }
  querySelectorAll(selector: string): R2Element[] {
    return this.documentElement.querySelectorAll(selector);
  }
  addEventListener(type: string, fn: (ev: unknown) => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(fn);
    this.listeners.set(type, arr);
  }
  removeEventListener(type: string, fn: (ev: unknown) => void): void {
    const arr = this.listeners.get(type);
    if (!arr) return;
    const idx = arr.indexOf(fn);
    if (idx >= 0) arr.splice(idx, 1);
  }
}

function makeR2Window(doc: R2Document, pathname = "/workspace/ws-alpha/agent/agent-alpha") {
  const storageMap = new Map<string, string>();
  const listeners = new Map<string, Array<(ev: unknown) => void>>();
  const rafQueue: Array<() => void> = [];
  const win: Record<string, unknown> = {
    document: doc,
    navigator: { language: "en-US" },
    location: { pathname, href: `http://localhost${pathname}` },
    localStorage: {
      get length() {
        return storageMap.size;
      },
      clear: () => storageMap.clear(),
      key: (i: number) => Array.from(storageMap.keys())[i] ?? null,
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storageMap.set(k, String(v));
      },
      removeItem: (k: string) => {
        storageMap.delete(k);
      },
    },
    getComputedStyle: (el: R2Element) => ({
      display: el.style.display || "block",
      visibility: el.style.visibility || "visible",
      opacity: el.style.opacity || "1",
      backgroundColor: "rgb(255, 255, 255)",
      color: "rgb(17, 17, 17)",
    }),
    requestAnimationFrame: (cb: () => void) => {
      rafQueue.push(cb);
      return rafQueue.length;
    },
    cancelAnimationFrame: () => {},
    addEventListener: (type: string, fn: (ev: unknown) => void) => {
      const arr = listeners.get(type) ?? [];
      arr.push(fn);
      listeners.set(type, arr);
    },
    removeEventListener: (type: string, fn: (ev: unknown) => void) => {
      const arr = listeners.get(type);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    },
    dispatchEvent: (ev: { type?: string }) => {
      const list = [...(listeners.get(ev?.type ?? "") ?? [])];
      for (const fn of list) fn(ev);
      return true;
    },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  };
  return {
    win: win as unknown as Window & Record<string, unknown>,
    flushRaf: () => {
      while (rafQueue.length > 0) rafQueue.shift()?.();
    },
  };
}

function withR2Dom<T>(
  doc: R2Document,
  win: Window & Record<string, unknown>,
  fn: () => Promise<T> | T,
): Promise<T> {
  const prevWin = (globalThis as Record<string, unknown>).window;
  const prevDoc = (globalThis as Record<string, unknown>).document;
  (globalThis as Record<string, unknown>).window = win;
  (globalThis as Record<string, unknown>).document = doc;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      resetDomObserverBusForTests();
      if (prevWin === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = prevWin;
      if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document;
      else (globalThis as Record<string, unknown>).document = prevDoc;
    });
}

async function flushMs(ms = 160): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

// ===========================================================================
// RED 1: paseo-finder-session-lineage-bar
// ===========================================================================

test("R2-RED-1: legacy 900c50c session-lineage cleanup must not remove or move new session lineage bar", async () => {
  const doc = new R2Document();
  const { win, flushRaf } = makeR2Window(doc, "/workspaces/ws-alpha/agents/agent-alpha");

  const activeTab = doc.createElement("div");
  activeTab.setAttribute("data-testid", "workspace-tab-agent_agent-alpha");
  activeTab.setAttribute("aria-selected", "true");
  doc.body.appendChild(activeTab);

  const chatHost = doc.createElement("div");
  const composer = doc.createElement("div");
  composer.setAttribute("data-testid", "agent-composer");
  chatHost.appendChild(composer);
  doc.body.appendChild(chatHost);

  const client: SessionLineageWebClient = {
    getLocale: () => "en",
    call: (async () => ({
      ok: true,
      current: {
        agentId: "agent-alpha",
        shortId: "agalpha",
        workspaceId: "ws-alpha",
        workspaceTitle: "Alpha Thread",
        agentTitle: "Alpha Thread",
        provider: "antigravity",
        model: "test-model",
        status: "running",
        briefPath: "/repo/docs/brief.md",
      },
      parent: {
        agentId: "agent-parent",
        shortId: "agparen",
        workspaceId: "ws-parent",
        workspaceTitle: "Parent Thread",
        agentTitle: "Parent Thread",
        provider: "antigravity",
        model: "test-model",
        status: "running",
      },
      children: [],
      colleagues: [],
      siblings: [],
    })) as unknown as SessionLineageWebClient["call"],
  };

  await withR2Dom(doc, win, async () => {
    const dispose = installDesktopSessionLineageEnhancer(client);
    try {
      await flushMs(180);
      flushRaf();
      await flushMs(30);
      flushRaf();

      const mountedBar = chatHost.children.find((el) => el !== composer);
      assert.ok(mountedBar, "new copy must mount session lineage bar above composer");
      const idxBefore = chatHost.children.indexOf(mountedBar);
      const insertsBefore = mountedBar.insertedCount;

      // Exact legacy 900c50c cleanup (legacy-900c50c/client/session-lineage-web.ts:2529-2543)
      for (const b of doc.querySelectorAll('[data-testid="paseo-finder-session-lineage-bar"]')) {
        b.remove();
      }

      assert.equal(mountedBar.isConnected, true, "session lineage bar must NOT be removed by legacy 900c50c");
      assert.equal(mountedBar.removedCount, 0, "session lineage bar must have 0 removals");
      assert.equal(chatHost.children.indexOf(mountedBar), idxBefore, "session lineage bar position must not shift");
      assert.equal(mountedBar.insertedCount, insertsBefore, "session lineage bar must remain exact same DOM object");
    } finally {
      dispose();
    }
  });
});

// ===========================================================================
// RED 2: sidebar-workspace-cadence-badge-
// ===========================================================================

test("R2-RED-2: legacy 900c50c sidebar cadence badge cleanup must not remove or move new sidebar cadence badge", async () => {
  const doc = new R2Document();
  const { win } = makeR2Window(doc, "/workspace/ws-cadence-1");

  const row = doc.createElement("div");
  row.setAttribute("data-testid", "sidebar-workspace-row-local:ws-cadence-1");
  row.setAttribute("aria-selected", "true");
  const titleWrap = doc.createElement("div");
  const titleSpan = doc.createElement("span");
  titleSpan.textContent = "Cadence Job Alpha";
  titleWrap.appendChild(titleSpan);
  row.appendChild(titleWrap);
  doc.body.appendChild(row);

  const sched = {
    id: "sched_alpha_01",
    name: "Cadence Job Alpha",
    source: "paseo",
    status: "active",
    cron: "0 * * * *",
    nextRunAt: "2026-12-15T06:00:00.000Z",
    lastRunAt: "2026-12-15T05:00:00.000Z",
    lastRunStatus: "completed",
    runCount: 3,
    runs: [
      {
        id: "run-1",
        status: "succeeded",
        startedAt: "2026-12-15T05:00:00.000Z",
        workspaceId: "ws-cadence-1",
        workspaceName: "Cadence Job Alpha",
      },
    ],
  } as unknown as ScheduleRunsSummary;

  await withR2Dom(doc, win, () => {
    decorateSchedulesDomOnDocument(doc as unknown as MinimalScheduleDomDocument, {
      schedulesById: new Map([[sched.id, sched]]),
      totals: { totalSchedules: 1, schedulesWithRuns: 1, totalRuns: 3 },
      isZh: false,
      nowMs: Date.parse("2026-12-15T05:05:00.000Z"),
      onOpenDrawer: () => {},
    });

    const mountedBadge = titleWrap.children.find((el) => el !== titleSpan);
    assert.ok(mountedBadge, "new copy must mount sidebar cadence badge before titleSpan");
    const idxBefore = titleWrap.children.indexOf(mountedBadge);
    const insertsBefore = mountedBadge.insertedCount;

    // Exact legacy 900c50c cleanup (legacy-900c50c/client/schedule-runs-web.ts:1821-1830 & 3732)
    const legacyExact = row.querySelector('[data-testid="sidebar-workspace-cadence-badge-ws-cadence-1"]');
    legacyExact?.remove();
    for (const el of doc.querySelectorAll('[data-testid^="sidebar-workspace-cadence-badge-"]')) {
      el.remove();
    }

    assert.equal(mountedBadge.isConnected, true, "sidebar cadence badge must NOT be removed by legacy 900c50c");
    assert.equal(mountedBadge.removedCount, 0, "sidebar cadence badge must have 0 removals");
    assert.equal(titleWrap.children.indexOf(mountedBadge), idxBefore, "sidebar cadence badge position must not shift");
    assert.equal(mountedBadge.insertedCount, insertsBefore, "sidebar cadence badge must remain exact same DOM object");
  });
});

// ===========================================================================
// RED 3: workspace-header-cadence-badge-
// ===========================================================================

test("R2-RED-3: legacy 900c50c header cadence badge prefix cleanup must not remove or move new header cadence badge", async () => {
  const doc = new R2Document();
  const { win } = makeR2Window(doc, "/workspace/ws-cadence-1");

  const headerWrap = doc.createElement("div");
  const headerTitle = doc.createElement("div");
  headerTitle.setAttribute("data-testid", "workspace-header-title");
  headerTitle.textContent = "Cadence Job Alpha";
  headerWrap.appendChild(headerTitle);
  doc.body.appendChild(headerWrap);

  const sched = {
    id: "sched_alpha_01",
    name: "Cadence Job Alpha",
    source: "paseo",
    status: "active",
    cron: "0 * * * *",
    nextRunAt: "2026-12-15T06:00:00.000Z",
    lastRunAt: "2026-12-15T05:00:00.000Z",
    lastRunStatus: "completed",
    runCount: 3,
    runs: [
      {
        id: "run-1",
        status: "succeeded",
        startedAt: "2026-12-15T05:00:00.000Z",
        workspaceId: "ws-cadence-1",
        workspaceName: "Cadence Job Alpha",
      },
    ],
  } as unknown as ScheduleRunsSummary;

  await withR2Dom(doc, win, () => {
    decorateSchedulesDomOnDocument(doc as unknown as MinimalScheduleDomDocument, {
      schedulesById: new Map([[sched.id, sched]]),
      totals: { totalSchedules: 1, schedulesWithRuns: 1, totalRuns: 3 },
      isZh: false,
      nowMs: Date.parse("2026-12-15T05:05:00.000Z"),
      onOpenDrawer: () => {},
    });

    const mountedHeaderBadge = headerWrap.children.find((el) => el !== headerTitle);
    assert.ok(mountedHeaderBadge, "new copy must mount workspace header cadence badge before headerTitle");
    const idxBefore = headerWrap.children.indexOf(mountedHeaderBadge);
    const insertsBefore = mountedHeaderBadge.insertedCount;

    // Exact legacy 900c50c prefix cleanup (legacy-900c50c/client/schedule-runs-web.ts:2035-2043 & 2100)
    for (const el of headerWrap.querySelectorAll('[data-testid^="workspace-header-cadence-badge-"]')) {
      el.remove();
    }

    assert.equal(mountedHeaderBadge.isConnected, true, "header cadence badge must NOT be removed by legacy 900c50c");
    assert.equal(mountedHeaderBadge.removedCount, 0, "header cadence badge must have 0 removals");
    assert.equal(headerWrap.children.indexOf(mountedHeaderBadge), idxBefore, "header cadence badge position must not shift");
    assert.equal(mountedHeaderBadge.insertedCount, insertsBefore, "header cadence badge must remain exact same DOM object");
  });
});

// ===========================================================================
// RED 4: paseo-finder-quota-queue-banner
// ===========================================================================

test("R2-RED-4: legacy 900c50c quota-queue banner cleanup must not remove or move new hold banner", async () => {
  const doc = new R2Document();
  const { win } = makeR2Window(doc, "/workspace/local:ws-hold-1/agents/agent-hold-1");

  const outer = doc.createElement("div");
  const l3 = doc.createElement("div");
  const l2 = doc.createElement("div");
  const l1 = doc.createElement("div");
  const ta = doc.createElement("textarea");
  l1.appendChild(ta);
  l2.appendChild(l1);
  l3.appendChild(l2);
  outer.appendChild(l3);
  doc.body.appendChild(outer);

  const agentsMap = new Map<string, Record<string, unknown>>([
    [
      "agent-hold-1",
      {
        id: "agent-hold-1",
        provider: "antigravity",
        model: "gemini-4-hydrogen-high",
        status: "error",
        workspaceId: "ws-hold-1",
        lastError: "All accounts rate-limited. Cooldown wait 6343s.",
        turn: { phase: "idle" },
      },
    ],
  ]);
  const queuedMap = new Map<string, Array<{ id: string; text: string; attachments: unknown[] }>>([
    ["agent-hold-1", [{ id: "m1", text: "Queued message 1", attachments: [] }]],
  ]);
  const tailMap = new Map([
    [
      "agent-hold-1",
      [
        { kind: "user_message", text: "Turn 0", timestamp: 1000 },
        {
          kind: "notification",
          sourceType: "error",
          level: "error",
          message: "Error 503, Message: Token error: All accounts rate-limited. Cooldown wait 6343s.",
          timestamp: 2000,
        },
      ],
    ],
  ]);
  const slice = {
    agents: agentsMap,
    queuedMessages: queuedMap,
    initializingAgents: new Map<string, boolean>(),
    pendingPermissions: new Map<string, unknown>(),
    agentStreamTail: tailMap,
    agentStreamHead: new Map(),
    client: {},
  };
  const sessionStore = {
    getState: () => ({
      sessions: { local: slice },
      setQueuedMessages: (
        _sid: string,
        updater: Map<string, unknown[]> | ((p: Map<string, unknown[]>) => Map<string, unknown[]>),
      ) => {
        const next = typeof updater === "function" ? updater(queuedMap) : updater;
        queuedMap.clear();
        for (const [k, v] of next.entries()) queuedMap.set(k, v as { id: string; text: string; attachments: unknown[] }[]);
      },
    }),
    subscribe: () => () => {},
  };
  class FakeHostRuntimeStore {
    drainQueuedAgentMessage(_serverId: string, _agentId: string) {}
  }
  const runtimeInstance = new FakeHostRuntimeStore();
  win.__c = new Map([
    [1, { isInitialized: true, publicModule: { exports: { useSessionStore: sessionStore } } }],
    [
      2,
      {
        isInitialized: true,
        publicModule: {
          exports: {
            HostRuntimeStore: FakeHostRuntimeStore,
            getHostRuntimeStore: () => runtimeInstance,
          },
        },
      },
    ],
  ]);

  await withR2Dom(doc, win, async () => {
    const dispose = installQuotaQueueGuard({
      win: win as unknown as Window,
      storage: win.localStorage as unknown as Storage,
      getLocale: () => "en",
      heartbeatMs: 60_000,
      rpcCall: async () => ({
        ok: true,
        readyToDrain: false,
        quotaRefreshed: false,
        previousTurnCompleted: false,
        resumeAtIso: null,
        holdReason: "Quota cooling down",
        entries: [],
      }),
    });
    try {
      // Trigger hold via drain attempt while quota error is active
      runtimeInstance.drainQueuedAgentMessage("local", "agent-hold-1");
      await flushMs(20);

      const mountedBanner = outer.children.find((el) => el !== l3);
      assert.ok(mountedBanner, "new copy must mount quota-queue hold banner above anchorRoot");
      const idxBefore = outer.children.indexOf(mountedBanner);
      const insertsBefore = mountedBanner.insertedCount;

      // Exact legacy 900c50c cleanup (legacy-900c50c/client/quota-queue-guard-web.ts:369-375)
      doc.getElementById("paseo-finder-quota-queue-banner")?.remove();

      assert.equal(mountedBanner.isConnected, true, "quota-queue hold banner must NOT be removed by legacy 900c50c");
      assert.equal(mountedBanner.removedCount, 0, "quota-queue hold banner must have 0 removals");
      assert.equal(outer.children.indexOf(mountedBanner), idxBefore, "quota-queue hold banner position must not shift");
      assert.equal(mountedBanner.insertedCount, insertsBefore, "quota-queue hold banner must remain exact same DOM object");
      assert.equal(getFlapAggregate(win).totalFlaps, 0);
    } finally {
      dispose();
    }
  });
});

// ===========================================================================
// E1 Prefix Safety + MONITORED_FLAP_SURFACES coverage
// ===========================================================================

test("R2-E1/E4: new identifiers stay outside legacy prefixes, preserve paseo-finder-, and register in MONITORED_FLAP_SURFACES", () => {
  const newNames = [
    SESSION_LINEAGE_BAR_TESTID,
    SIDEBAR_WORKSPACE_CADENCE_BADGE_PREFIX,
    WORKSPACE_HEADER_CADENCE_BADGE_PREFIX,
    QUOTA_QUEUE_BANNER_ID,
  ];
  const legacyNames = [
    LEGACY_SESSION_LINEAGE_BAR_TESTID,
    LEGACY_SIDEBAR_WORKSPACE_CADENCE_BADGE_PREFIX,
    LEGACY_WORKSPACE_HEADER_CADENCE_BADGE_PREFIX,
    LEGACY_QUOTA_QUEUE_BANNER_ID,
  ];
  for (const name of newNames) {
    assert.ok(
      name.startsWith("paseo-finder-"),
      `${name} must keep paseo-finder- prefix so 900c50c inline mention scan skips it`,
    );
    assert.equal(name.startsWith("sidebar-"), false, `${name} must not match legacy sidebar-* prefixes`);
    assert.equal(
      name.startsWith("workspace-header-cadence-badge-"),
      false,
      `${name} must not match legacy workspace-header-cadence-badge-* prefix`,
    );
    assert.equal(
      name.startsWith("sidebar-workspace-cadence-badge-"),
      false,
      `${name} must not match legacy sidebar-workspace-cadence-badge-* prefix`,
    );
    assert.equal(legacyNames.includes(name), false, `${name} must not equal any legacy identifier`);
  }

  for (const surface of [
    "session-lineage:lineage-bar",
    "schedule-runs:sidebar-cadence-badge",
    "schedule-runs:header-cadence-badge",
    "quota-queue-guard:hold-banner",
  ]) {
    assert.ok(
      MONITORED_FLAP_SURFACES.includes(surface),
      `MONITORED_FLAP_SURFACES must include ${surface}`,
    );
  }
});

// ===========================================================================
// E3 CSS-only duplicate hiding + E4 foreign-remove vs own-remove flap recording
// ===========================================================================

test("R2-E3/E4: session-lineage hides duplicate legacy bar via CSS without deleting it, and records only foreign removals", async () => {
  const doc = new R2Document();
  const { win } = makeR2Window(doc, "/workspace/local:ws-lin-e3/agents/agent-lin-e3");

  const composerParent = doc.createElement("div");
  const legacyBar = doc.createElement("div");
  legacyBar.setAttribute("data-testid", LEGACY_SESSION_LINEAGE_BAR_TESTID);
  legacyBar.textContent = "legacy-lineage-bar";
  const composer = doc.createElement("div");
  composer.setAttribute("data-testid", "agent-composer");
  composerParent.appendChild(legacyBar);
  composerParent.appendChild(composer);
  doc.body.appendChild(composerParent);

  let returnParent = true;
  const fakeClient: SessionLineageWebClient = {
    call: (async () => ({
      ok: true,
      current: {
        workspaceId: "ws-lin-e3",
        agentId: "agent-lin-e3",
        shortId: "aglin3e",
        workspaceTitle: "Child Task",
        agentTitle: "Child Task",
        provider: "antigravity",
        model: "gemini-4-neon",
        status: "running",
      },
      parent: returnParent
        ? {
            workspaceId: "ws-lin-parent",
            agentId: "agent-lin-parent",
            shortId: "agpar3e",
            workspaceTitle: "Parent Task",
            agentTitle: "Parent Task",
            provider: "claude",
            model: "claude-opus-5-5",
            status: "idle",
          }
        : null,
      routedOrigin: null,
      children: [],
      colleagues: [],
      siblings: [],
      directory: [],
    })) as unknown as SessionLineageWebClient["call"],
  };

  await withR2Dom(doc, win, async () => {
    const dispose = installDesktopSessionLineageEnhancer(fakeClient);
    try {
      await flushMs(200);
      const newBar = doc.querySelector(`[data-testid="${SESSION_LINEAGE_BAR_TESTID}"]`);
      assert.ok(newBar, "new session lineage bar must mount");

      // E3: legacy node untouched in DOM, hidden solely via coexistence stylesheet
      assert.equal(legacyBar.isConnected, true, "legacy bar must NOT be removed");
      assert.equal(legacyBar.removedCount, 0, "legacy bar must have 0 removals");
      assert.equal(legacyBar.textContent, "legacy-lineage-bar", "legacy bar must NOT be mutated");
      const styleEl = doc.getElementById(SESSION_LINEAGE_COEXISTENCE_STYLE_ID);
      assert.ok(styleEl, "coexistence stylesheet must be mounted");
      assert.ok(
        (styleEl.textContent ?? "").includes(`[data-testid="${LEGACY_SESSION_LINEAGE_BAR_TESTID}"]{display:none !important;}`),
        "coexistence stylesheet must hide legacy lineage bar",
      );
      assert.equal(getFlapAggregate(win).totalFlaps, 0);

      // E4: external removal of our Wave-5 bar records exactly 1 foreign remove flap on next sync
      newBar.remove();
      win.dispatchEvent(new Event("popstate"));
      await flushMs(60);
      const afterForeign = getFlapAggregate(win);
      assert.equal(afterForeign.counts["session-lineage|lineage-bar|remove|foreign"], 1);
      assert.equal(afterForeign.totalFlaps, 1);

      // Own removal when lineage disappears must NOT add any flap
      returnParent = false;
      win.dispatchEvent(new Event("popstate"));
      await flushMs(60);
      assert.equal(doc.querySelector(`[data-testid="${SESSION_LINEAGE_BAR_TESTID}"]`), null);
      assert.equal(doc.getElementById(SESSION_LINEAGE_COEXISTENCE_STYLE_ID), null);
      assert.equal(getFlapAggregate(win).counts["session-lineage|lineage-bar|remove|foreign"], 1);
      assert.equal(getFlapAggregate(win).totalFlaps, 1);
      assert.equal(legacyBar.isConnected, true, "legacy bar still untouched after own bar unmounts");
    } finally {
      dispose();
    }
  });
});

test("R2-E3/E4: schedule-runs hides only decorated legacy cadence badges via CSS and records only foreign removals", async () => {
  const doc = new R2Document();
  const { win } = makeR2Window(doc, "/workspace/local:ws-cad-a");

  // Row A: decorated by Wave-5 + has legacy 900c50c badge
  const rowA = doc.createElement("div");
  rowA.setAttribute("data-testid", "sidebar-workspace-row-local:ws-cad-a");
  rowA.setAttribute("aria-selected", "true");
  const wrapA = doc.createElement("div");
  const legacyBadgeA = doc.createElement("span");
  legacyBadgeA.setAttribute("data-testid", `${LEGACY_SIDEBAR_WORKSPACE_CADENCE_BADGE_PREFIX}ws-cad-a`);
  const titleA = doc.createElement("span");
  titleA.textContent = "Cadence A";
  wrapA.appendChild(legacyBadgeA);
  wrapA.appendChild(titleA);
  rowA.appendChild(wrapA);
  doc.body.appendChild(rowA);

  // Row B: NOT decorated by Wave-5, has legacy 900c50c badge (must stay visible)
  const rowB = doc.createElement("div");
  rowB.setAttribute("data-testid", "sidebar-workspace-row-local:ws-cad-b");
  const wrapB = doc.createElement("div");
  const legacyBadgeB = doc.createElement("span");
  legacyBadgeB.setAttribute("data-testid", `${LEGACY_SIDEBAR_WORKSPACE_CADENCE_BADGE_PREFIX}ws-cad-b`);
  const titleB = doc.createElement("span");
  titleB.textContent = "Other Workspace";
  wrapB.appendChild(legacyBadgeB);
  wrapB.appendChild(titleB);
  rowB.appendChild(wrapB);
  doc.body.appendChild(rowB);

  // Workspace header with legacy header badge
  const headerWrap = doc.createElement("div");
  const legacyHeaderBadge = doc.createElement("span");
  legacyHeaderBadge.setAttribute("data-testid", `${LEGACY_WORKSPACE_HEADER_CADENCE_BADGE_PREFIX}sched_a`);
  const headerTitle = doc.createElement("div");
  headerTitle.setAttribute("data-testid", "workspace-header-title");
  headerTitle.textContent = "Cadence A";
  headerWrap.appendChild(legacyHeaderBadge);
  headerWrap.appendChild(headerTitle);
  doc.body.appendChild(headerWrap);

  const schedA = {
    id: "sched_a",
    name: "Cadence A",
    source: "paseo",
    status: "active",
    cron: "0 * * * *",
    nextRunAt: "2026-12-15T06:00:00.000Z",
    lastRunAt: "2026-12-15T05:00:00.000Z",
    lastRunStatus: "completed",
    runCount: 2,
    runs: [
      {
        id: "run-a-1",
        status: "succeeded",
        startedAt: "2026-12-15T05:00:00.000Z",
        workspaceId: "ws-cad-a",
        workspaceName: "Cadence A",
      },
    ],
  } as unknown as ScheduleRunsSummary;

  await withR2Dom(doc, win, () => {
    const runPass = (withSched: boolean) =>
      decorateSchedulesDomOnDocument(doc as unknown as MinimalScheduleDomDocument, {
        schedulesById: new Map(),
        totals: { totalSchedules: withSched ? 1 : 0, schedulesWithRuns: withSched ? 1 : 0, totalRuns: withSched ? 2 : 0 },
        isZh: false,
        win: win as unknown as Window,
        nowMs: Date.parse("2026-12-15T05:05:00.000Z"),
        onOpenDrawer: () => {},
        findCadenceForWorkspace: (wsId) => (withSched && wsId === "ws-cad-a" ? schedA : null),
      });

    runPass(true);
    const newSidebarBadge = rowA.querySelector(`[data-testid="${SIDEBAR_WORKSPACE_CADENCE_BADGE_PREFIX}ws-cad-a"]`);
    const newHeaderBadge = headerWrap.querySelector(`[data-testid="${WORKSPACE_HEADER_CADENCE_BADGE_PREFIX}sched_a"]`);
    assert.ok(newSidebarBadge);
    assert.ok(newHeaderBadge);

    // E3: legacy badges untouched in DOM; CSS hides only ws-cad-a and header, NOT ws-cad-b
    assert.equal(legacyBadgeA.isConnected, true);
    assert.equal(legacyBadgeB.isConnected, true);
    assert.equal(legacyHeaderBadge.isConnected, true);
    const styleEl = doc.getElementById(SCHEDULE_RUNS_COEXISTENCE_STYLE_ID);
    assert.ok(styleEl);
    const css = styleEl.textContent ?? "";
    assert.ok(css.includes(`[data-testid="${LEGACY_SIDEBAR_WORKSPACE_CADENCE_BADGE_PREFIX}ws-cad-a"]{display:none !important;}`));
    assert.equal(css.includes("ws-cad-b"), false, "undecorated row B legacy badge must NOT be hidden");
    assert.ok(css.includes(`[data-testid^="${LEGACY_WORKSPACE_HEADER_CADENCE_BADGE_PREFIX}"]{display:none !important;}`));
    assert.equal(getFlapAggregate(win).totalFlaps, 0);

    // E4: foreign removal of both Wave-5 badges records exactly 1 flap each
    newSidebarBadge.remove();
    newHeaderBadge.remove();
    runPass(true);
    const afterForeign = getFlapAggregate(win);
    assert.equal(afterForeign.counts["schedule-runs|sidebar-cadence-badge|remove|foreign"], 1);
    assert.equal(afterForeign.counts["schedule-runs|header-cadence-badge|remove|foreign"], 1);
    assert.equal(afterForeign.totalFlaps, 2);

    // Own removal when schedule disappears must NOT increment flaps; per E13/F6, sticky hide rules
    // stay for legacy badges previously observed on Wave-5-decorated surfaces (preventing orphaned
    // 51dd19be badges from reappearing), while undecorated row B stays unhidden.
    runPass(false);
    const afterOwn = getFlapAggregate(win);
    assert.equal(afterOwn.counts["schedule-runs|sidebar-cadence-badge|remove|foreign"], 1);
    assert.equal(afterOwn.counts["schedule-runs|header-cadence-badge|remove|foreign"], 1);
    assert.equal(afterOwn.totalFlaps, 2);
    const stickyStyle = doc.getElementById(SCHEDULE_RUNS_COEXISTENCE_STYLE_ID);
    assert.ok(stickyStyle, "F6: sticky hide stylesheet must remain for observed legacy badges until reload");
    assert.ok((stickyStyle.textContent ?? "").includes("ws-cad-a"));
    assert.equal((stickyStyle.textContent ?? "").includes("ws-cad-b"), false);
    assert.equal(legacyBadgeA.isConnected, true, "legacy sidebar badge never deleted by Wave-5");
    assert.equal(legacyHeaderBadge.isConnected, true, "legacy header badge never deleted by Wave-5");
  });
});

test("R2-E3/E4/E8: quota-queue sweeps only crashed 51dd19be banner (preserving 900c50c), hides 900c50c via CSS, and records only foreign removals", async () => {
  // E8 pure detector verification: 51dd19be vs 900c50c
  const docProbe = new R2Document();
  const crashed51 = docProbe.createElement("div");
  crashed51.id = LEGACY_QUOTA_QUEUE_BANNER_ID;
  crashed51.setAttribute("data-paseo-banner-sig", "agent-1|quota|1|1|text|reason");
  const actions51 = docProbe.createElement("div");
  actions51.setAttribute("data-role", "actions");
  crashed51.appendChild(actions51);
  assert.equal(isStoppedPreWave5QuotaQueueBanner(crashed51), true, "51dd19be banner must be detected");

  const live900 = docProbe.createElement("div");
  live900.id = LEGACY_QUOTA_QUEUE_BANNER_ID;
  const status900 = docProbe.createElement("span");
  status900.setAttribute("data-role", "status");
  const check900 = docProbe.createElement("button");
  check900.setAttribute("data-role", "check");
  live900.appendChild(status900);
  live900.appendChild(check900);
  assert.equal(isStoppedPreWave5QuotaQueueBanner(live900), false, "live 900c50c banner must NEVER match 51dd19be sweep");

  // Case A: crashed 51dd19be banner is swept once at startup
  const docA = new R2Document();
  const { win: winA } = makeR2Window(docA, "/workspace/local:ws-e8-a/agents/agent-e8-a");
  const stale51 = docA.createElement("div");
  stale51.id = LEGACY_QUOTA_QUEUE_BANNER_ID;
  stale51.setAttribute("data-paseo-banner-sig", "agent-e8-a|quota|1|1|text|reason");
  docA.body.appendChild(stale51);
  await withR2Dom(docA, winA, () => {
    const dispose = installQuotaQueueGuard({
      win: winA as unknown as Window,
      storage: winA.localStorage as unknown as Storage,
      heartbeatMs: 60_000,
    });
    try {
      assert.equal(stale51.isConnected, false, "crashed 51dd19be banner must be removed at startup");
    } finally {
      dispose();
    }
  });

  // Case B: live 900c50c banner is preserved at startup, hidden via CSS while Wave-5 banner mounts,
  // and foreign removal of Wave-5 banner records exactly 1 flap (own dispose records 0).
  const doc = new R2Document();
  const { win } = makeR2Window(doc, "/workspace/local:ws-e8-b/agents/agent-e8-b");
  const outer = doc.createElement("div");
  const legacy900Banner = doc.createElement("div");
  legacy900Banner.id = LEGACY_QUOTA_QUEUE_BANNER_ID;
  const sSpan = doc.createElement("span");
  sSpan.setAttribute("data-role", "status");
  const cBtn = doc.createElement("button");
  cBtn.setAttribute("data-role", "check");
  legacy900Banner.appendChild(sSpan);
  legacy900Banner.appendChild(cBtn);
  const l3 = doc.createElement("div");
  const l2 = doc.createElement("div");
  const l1 = doc.createElement("div");
  const ta = doc.createElement("textarea");
  l1.appendChild(ta);
  l2.appendChild(l1);
  l3.appendChild(l2);
  outer.appendChild(legacy900Banner);
  outer.appendChild(l3);
  doc.body.appendChild(outer);

  const agentsMap = new Map<string, Record<string, unknown>>([
    [
      "agent-e8-b",
      {
        id: "agent-e8-b",
        provider: "antigravity",
        model: "gemini-4-hydrogen-high",
        status: "error",
        workspaceId: "ws-e8-b",
        lastError: "All accounts rate-limited. Cooldown wait 6343s.",
        turn: { phase: "idle" },
      },
    ],
  ]);
  const queuedMap = new Map<string, Array<{ id: string; text: string; attachments: unknown[] }>>([
    ["agent-e8-b", [{ id: "m1", text: "Queued 1", attachments: [] }]],
  ]);
  const tailMap = new Map([
    [
      "agent-e8-b",
      [
        { kind: "user_message", text: "Turn 0", timestamp: 1000 },
        {
          kind: "notification",
          sourceType: "error",
          level: "error",
          message: "Error 503, Message: Token error: All accounts rate-limited. Cooldown wait 6343s.",
          timestamp: 2000,
        },
      ],
    ],
  ]);
  const sessionStore = {
    getState: () => ({
      sessions: {
        local: {
          agents: agentsMap,
          queuedMessages: queuedMap,
          initializingAgents: new Map<string, boolean>(),
          pendingPermissions: new Map<string, unknown>(),
          agentStreamTail: tailMap,
          agentStreamHead: new Map(),
          client: {},
        },
      },
      setQueuedMessages: (
        _sid: string,
        updater: Map<string, unknown[]> | ((p: Map<string, unknown[]>) => Map<string, unknown[]>),
      ) => {
        const next = typeof updater === "function" ? updater(queuedMap) : updater;
        queuedMap.clear();
        for (const [k, v] of next.entries()) queuedMap.set(k, v as { id: string; text: string; attachments: unknown[] }[]);
      },
    }),
    subscribe: () => () => {},
  };
  class FakeHostRuntimeStore {
    drainQueuedAgentMessage(_serverId: string, _agentId: string) {}
  }
  const runtimeInstance = new FakeHostRuntimeStore();
  win.__c = new Map([
    [1, { isInitialized: true, publicModule: { exports: { useSessionStore: sessionStore } } }],
    [2, { isInitialized: true, publicModule: { exports: { HostRuntimeStore: FakeHostRuntimeStore, getHostRuntimeStore: () => runtimeInstance } } }],
  ]);

  await withR2Dom(doc, win, async () => {
    const dispose = installQuotaQueueGuard({
      win: win as unknown as Window,
      storage: win.localStorage as unknown as Storage,
      getLocale: () => "en",
      heartbeatMs: 60_000,
      rpcCall: async () => ({
        ok: true,
        readyToDrain: false,
        quotaRefreshed: false,
        previousTurnCompleted: false,
        resumeAtIso: null,
        holdReason: "Quota cooling down",
        entries: [],
      }),
    });
    try {
      // Live 900c50c banner must NOT be removed at startup
      assert.equal(legacy900Banner.isConnected, true, "live 900c50c banner must survive startup");

      runtimeInstance.drainQueuedAgentMessage("local", "agent-e8-b");
      await flushMs(20);

      const newBanner = doc.getElementById(QUOTA_QUEUE_BANNER_ID);
      assert.ok(newBanner, "Wave-5 hold banner must mount");
      assert.equal(legacy900Banner.isConnected, true, "live 900c50c banner untouched during coexistence");
      const styleEl = doc.getElementById(QUOTA_QUEUE_COEXISTENCE_STYLE_ID);
      assert.ok(styleEl);
      assert.ok(
        (styleEl.textContent ?? "").includes(`#${LEGACY_QUOTA_QUEUE_BANNER_ID}{display:none !important;}`),
        "coexistence stylesheet must hide legacy quota banner",
      );
      assert.equal(getFlapAggregate(win).totalFlaps, 0);

      // E4: foreign removal of Wave-5 banner records exactly 1 flap on next route/focus reconcile
      newBanner.remove();
      win.dispatchEvent(new Event("focus"));
      await flushMs(20);
      assert.equal(getFlapAggregate(win).counts["quota-queue-guard|hold-banner|remove|foreign"], 1);
      assert.equal(getFlapAggregate(win).totalFlaps, 1);
    } finally {
      dispose();
    }
    // Own dispose removes Wave-5 banner & stylesheet with 0 extra flaps and leaves 900c50c banner untouched
    assert.equal(doc.getElementById(QUOTA_QUEUE_BANNER_ID), null);
    assert.equal(doc.getElementById(QUOTA_QUEUE_COEXISTENCE_STYLE_ID), null);
    assert.equal(legacy900Banner.isConnected, true);
    assert.equal(getFlapAggregate(win).counts["quota-queue-guard|hold-banner|remove|foreign"], 1);
    assert.equal(getFlapAggregate(win).totalFlaps, 1);
  });
});
