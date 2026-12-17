import assert from "node:assert/strict";
import { test } from "node:test";
import {
  getFlapAggregate,
  resetDomObserverBusForTests,
} from "../client/dom-observer-bus";
import {
  installDesktopSubagentsTreeEnhancer,
  type SubagentsTreeWebClient,
} from "../client/subagents-tree-web";
import {
  registerWindowLeader,
  subscribeWindowLeaderChanges,
} from "../client/window-leader";
import type { SubagentAgentTree } from "../shared/contracts";
import { FlapReportSchema, MONITORED_FLAP_SURFACES } from "../shared/flap-report";
import {
  LEGACY_COMPOSER_BAR_TESTID,
  LEGACY_INLINE_CHIP_TESTID,
  LEGACY_LEFT_SIDEBAR_BLOCK_TESTID,
  LEGACY_SUPPRESSED_TRACK_ATTR,
  SUBAGENTS_COMPOSER_BAR_FLAP_SURFACE,
  SUBAGENTS_COMPOSER_BAR_TESTID,
  SUBAGENTS_FLAP_MODULE,
  SUBAGENTS_INLINE_CHIP_TESTID,
  SUBAGENTS_LEFT_SIDEBAR_BLOCK_TESTID,
  SUBAGENTS_LEFT_SIDEBAR_FLAP_SURFACE,
  SUBAGENTS_LEFT_SIDEBAR_WS_ATTR,
  SUBAGENTS_NATIVE_TRACK_SUPPRESS_ATTR,
  SUBAGENTS_TREE_COEXISTENCE_STYLE_ID,
  buildSubagentsCoexistenceCss,
  isLeftSidebarBlockAcceptableAfterRow,
  isStoppedPreWave5ComposerBar,
  isStoppedPreWave5LeftSidebarBlock,
} from "../shared/subagents-tree-dom";

// ---------------------------------------------------------------------------
// Minimal deterministic DOM fake supporting selectors, sibling order, styles,
// and removal/insertion counters for testing legacy-900c50c coexistence.
// ---------------------------------------------------------------------------

class FakeNode {
  readonly nodeType: number;
  parentElement: FakeElement | null = null;
  nodeValue: string | null = null;

  constructor(nodeType: number, nodeValue: string | null = null) {
    this.nodeType = nodeType;
    this.nodeValue = nodeValue;
  }

  get isConnected(): boolean {
    let cur: FakeNode | null = this;
    while (cur) {
      if (cur instanceof FakeElement && cur.tagName === "HTML") return true;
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

class FakeElement extends FakeNode {
  readonly tagName: string;
  readonly ownerDocument: FakeDocument;
  readonly children: FakeElement[] = [];
  readonly childNodes: FakeNode[] = [];
  readonly style: Record<string, string> = {};
  readonly attrs = new Map<string, string>();
  readonly listeners = new Map<string, Array<(ev: unknown) => void>>();
  title = "";
  type = "";
  hidden = false;
  removedCount = 0;
  insertedCount = 0;
  private _textContent: string | null = null;

  constructor(tagName: string, doc: FakeDocument) {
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
      .map((c) => (c instanceof FakeElement ? c.textContent : c.nodeValue ?? ""))
      .join("");
  }
  set textContent(val: string) {
    for (const c of [...this.childNodes]) {
      c.parentElement = null;
    }
    this.childNodes.length = 0;
    this.children.length = 0;
    this._textContent = val;
  }

  get innerHTML(): string {
    return this.textContent;
  }
  set innerHTML(val: string) {
    for (const c of [...this.childNodes]) {
      c.parentElement = null;
    }
    this.childNodes.length = 0;
    this.children.length = 0;
    this._textContent = val;
  }

  get previousElementSibling(): FakeElement | null {
    if (!this.parentElement) return null;
    const idx = this.parentElement.children.indexOf(this);
    return idx > 0 ? this.parentElement.children[idx - 1] ?? null : null;
  }

  get nextElementSibling(): FakeElement | null {
    if (!this.parentElement) return null;
    const idx = this.parentElement.children.indexOf(this);
    return idx >= 0 && idx + 1 < this.parentElement.children.length
      ? this.parentElement.children[idx + 1] ?? null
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

  getBoundingClientRect(): { width: number; height: number; top: number; left: number; right: number; bottom: number } {
    if (this.hidden || this.style.display === "none") {
      return { width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 };
    }
    return { width: 200, height: 28, top: 0, left: 0, right: 200, bottom: 28 };
  }

  appendChild<T extends FakeNode>(child: T): T {
    if (child.parentElement) {
      child.parentElement.removeChild(child);
    }
    child.parentElement = this;
    this.childNodes.push(child);
    if (child instanceof FakeElement) {
      this.children.push(child);
      child.insertedCount += 1;
      this.ownerDocument.totalInserts += 1;
    }
    return child;
  }

  insertBefore<T extends FakeNode>(child: T, ref: FakeNode | null): T {
    if (!ref) return this.appendChild(child);
    if (child.parentElement) {
      child.parentElement.removeChild(child);
    }
    const idx = this.childNodes.indexOf(ref);
    if (idx < 0) return this.appendChild(child);
    child.parentElement = this;
    this.childNodes.splice(idx, 0, child);
    if (child instanceof FakeElement) {
      const elIdx = ref instanceof FakeElement ? this.children.indexOf(ref) : this.children.length;
      this.children.splice(elIdx < 0 ? this.children.length : elIdx, 0, child);
      child.insertedCount += 1;
      this.ownerDocument.totalInserts += 1;
    }
    return child;
  }

  insertAdjacentElement(position: "beforebegin" | "afterend" | "afterbegin" | "beforeend", el: FakeElement): FakeElement | null {
    if (position === "afterend") {
      if (!this.parentElement) return null;
      return this.parentElement.insertBefore(el, this.nextElementSibling);
    }
    if (position === "beforebegin") {
      if (!this.parentElement) return null;
      return this.parentElement.insertBefore(el, this);
    }
    if (position === "afterbegin") {
      return this.insertBefore(el, this.childNodes[0] ?? null);
    }
    return this.appendChild(el);
  }

  removeChild<T extends FakeNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) this.childNodes.splice(idx, 1);
    if (child instanceof FakeElement) {
      const eIdx = this.children.indexOf(child);
      if (eIdx >= 0) this.children.splice(eIdx, 1);
      child.removedCount += 1;
      this.ownerDocument.totalRemovals += 1;
    }
    child.parentElement = null;
    return child;
  }

  override remove(): void {
    if (this.parentElement) {
      this.parentElement.removeChild(this);
    }
  }

  contains(other: FakeNode | null): boolean {
    let cur: FakeNode | null = other;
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
      .some((part) => matchesCompound(this, part));
  }

  closest(selector: string): FakeElement | null {
    let cur: FakeElement | null = this;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  querySelectorAll(selector: string): FakeElement[] {
    const parts = selector
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const out: FakeElement[] = [];
    const walk = (el: FakeElement) => {
      for (const child of el.children) {
        if (parts.some((p) => matchesSelectorPart(child, p))) {
          out.push(child);
        }
        walk(child);
      }
    };
    walk(this);
    return out;
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

function matchesCompound(el: FakeElement, sel: string): boolean {
  const s = sel.trim();
  if (!s) return false;
  let rest = s;

  // Leading tag name
  const tagMatch = rest.match(/^([a-zA-Z][a-zA-Z0-9-]*)/);
  if (tagMatch) {
    if (el.tagName !== tagMatch[1].toUpperCase()) return false;
    rest = rest.slice(tagMatch[0].length);
  }

  // #id tokens
  while (rest.startsWith("#")) {
    const m = rest.match(/^#([a-zA-Z0-9_-]+)/);
    if (!m) return false;
    if (el.id !== m[1]) return false;
    rest = rest.slice(m[0].length);
  }

  // .class tokens
  while (rest.startsWith(".")) {
    const m = rest.match(/^\.([a-zA-Z0-9_-]+)/);
    if (!m) return false;
    const classes = (el.className || "").split(/\s+/).filter(Boolean);
    if (!classes.includes(m[1])) return false;
    rest = rest.slice(m[0].length);
  }

  // [attr...] tokens
  const attrRe = /^\[([a-zA-Z0-9_-]+)(?:([\^\$\*]?)=["']([^"']*)["'])?\]/;
  while (rest.length > 0) {
    const m = rest.match(attrRe);
    if (!m) return false;
    const [, attrName, op, expected] = m;
    const actual = el.getAttribute(attrName);
    if (actual === null) return false;
    if (op === undefined && expected === undefined) {
      // existence check passed
    } else if (op === "") {
      if (actual !== expected) return false;
    } else if (op === "^") {
      if (!actual.startsWith(expected)) return false;
    } else if (op === "$") {
      if (!actual.endsWith(expected)) return false;
    } else if (op === "*") {
      if (!actual.includes(expected)) return false;
    }
    rest = rest.slice(m[0].length);
  }
  return true;
}

function matchesSelectorPart(el: FakeElement, part: string): boolean {
  const tokens = part.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return false;
  if (!matchesCompound(el, tokens[tokens.length - 1]!)) return false;
  if (tokens.length === 1) return true;
  let cur = el.parentElement;
  let idx = tokens.length - 2;
  while (cur && idx >= 0) {
    if (matchesCompound(cur, tokens[idx]!)) {
      idx -= 1;
    }
    cur = cur.parentElement;
  }
  return idx < 0;
}

class FakeDocument {
  readonly documentElement: FakeElement;
  readonly head: FakeElement;
  readonly body: FakeElement;
  visibilityState = "visible";
  hidden = false;
  totalInserts = 0;
  totalRemovals = 0;
  readonly listeners = new Map<string, Array<(ev: unknown) => void>>();

  constructor() {
    this.documentElement = new FakeElement("html", this);
    this.head = new FakeElement("head", this);
    this.body = new FakeElement("body", this);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
  }

  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this);
  }

  getElementById(id: string): FakeElement | null {
    return this.documentElement.querySelector(`#${id}`);
  }

  querySelector(selector: string): FakeElement | null {
    return this.documentElement.querySelector(selector);
  }

  querySelectorAll(selector: string): FakeElement[] {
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

function makeFakeWindow(doc: FakeDocument) {
  const storageMap = new Map<string, string>();
  const listeners = new Map<string, Array<(ev: unknown) => void>>();
  const rafQueue: Array<() => void> = [];
  const win: Record<string, unknown> = {
    document: doc,
    navigator: { language: "en-US" },
    location: { pathname: "/workspaces/ws-alpha/agents/agent-alpha", href: "http://localhost/workspaces/ws-alpha/agents/agent-alpha" },
    localStorage: {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storageMap.set(k, String(v));
      },
      removeItem: (k: string) => {
        storageMap.delete(k);
      },
    },
    getComputedStyle: (el: FakeElement) => ({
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
    dispatchEvent: () => true,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  };
  return {
    win: win as unknown as Window & Record<string, unknown>,
    flushRaf: () => {
      while (rafQueue.length > 0) {
        const fn = rafQueue.shift();
        fn?.();
      }
    },
  };
}

function makeSampleTree(workspaceId: string, agentId: string): SubagentAgentTree {
  return {
    agentId,
    workspaceId,
    workspaceName: "Sample Workspace",
    title: "Sample Workspace",
    cwd: "/workspace/sample",
    model: "test-model",
    agentStatus: "running",
    archived: false,
    rootConversationId: "conv-root-0001",
    rootStepCount: 12,
    rootToolCallCount: 4,
    rootLastMessagePreview: "Working on task",
    updatedAt: "2026-12-15T04:00:00.000Z",
    subagentSummary: {
      total: 2,
      running: 1,
      completed: 1,
      failed: 0,
      maxDepth: 1,
      totalSubagentSteps: 9,
    },
    rootTimersAndTasks: [],
    rootTimeline: [],
    flatSubagents: [
      {
        conversationId: "sub-conv-1111aaaa",
        parentConversationId: "conv-root-0001",
        depth: 1,
        role: "Researcher",
        subAgentType: "research",
        promptPreview: "Check layout",
        status: "running",
        badge: "running",
        stepCount: 5,
        toolCallCount: 2,
        lastToolName: "read_file",
        lastMessagePreview: "Inspecting DOM",
        lastErrorText: "",
        updatedAt: "2026-12-15T04:00:00.000Z",
        mtimeAgeSeconds: 5,
        transcriptPath: "sub-conv-1111aaaa/transcript.jsonl",
        nestedSubagentCount: 0,
        nestedRunningCount: 0,
        timersAndTasks: [],
      },
      {
        conversationId: "sub-conv-2222bbbb",
        parentConversationId: "conv-root-0001",
        depth: 1,
        role: "Verifier",
        subAgentType: "research",
        promptPreview: "Verify output",
        status: "completed",
        badge: "completed",
        stepCount: 4,
        toolCallCount: 1,
        lastToolName: "run_command",
        lastMessagePreview: "Verified",
        lastErrorText: "",
        updatedAt: "2026-12-15T03:58:00.000Z",
        mtimeAgeSeconds: 120,
        transcriptPath: "sub-conv-2222bbbb/transcript.jsonl",
        nestedSubagentCount: 0,
        nestedRunningCount: 0,
        timersAndTasks: [],
      },
    ],
  };
}

async function flushTimers(ms = 120): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function withFakeDom<T>(doc: FakeDocument, win: Window & Record<string, unknown>, fn: () => Promise<T>): Promise<T> {
  const prevWin = (globalThis as Record<string, unknown>).window;
  const prevDoc = (globalThis as Record<string, unknown>).document;
  (globalThis as Record<string, unknown>).window = win;
  (globalThis as Record<string, unknown>).document = doc;
  return fn().finally(() => {
    resetDomObserverBusForTests();
    if (prevWin === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = prevWin;
    if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document;
    else (globalThis as Record<string, unknown>).document = prevDoc;
  });
}

function setupLegacyCoexistenceFixture() {
  const doc = new FakeDocument();
  const { win, flushRaf } = makeFakeWindow(doc);

  const sidebarList = doc.createElement("div");
  sidebarList.setAttribute("data-testid", "sidebar-workspace-list-proj-1");
  const rowAlpha = doc.createElement("div");
  rowAlpha.setAttribute("data-testid", "sidebar-workspace-row-local:ws-alpha");
  rowAlpha.setAttribute("aria-selected", "true");
  const rowBeta = doc.createElement("div");
  rowBeta.setAttribute("data-testid", "sidebar-workspace-row-local:ws-beta");
  sidebarList.appendChild(rowAlpha);
  sidebarList.appendChild(rowBeta);
  doc.body.appendChild(sidebarList);

  const activeTab = doc.createElement("div");
  activeTab.setAttribute("data-testid", "workspace-tab-agent_agent-alpha");
  activeTab.setAttribute("aria-selected", "true");
  doc.body.appendChild(activeTab);

  const chatHost = doc.createElement("div");
  const nativePill = doc.createElement("div");
  nativePill.setAttribute("data-testid", "subagents-track-header");
  nativePill.textContent = "2 subagents";
  const composer = doc.createElement("div");
  composer.setAttribute("data-testid", "agent-composer");
  chatHost.appendChild(nativePill);
  chatHost.appendChild(composer);
  doc.body.appendChild(chatHost);

  const sampleTree = makeSampleTree("local:ws-alpha", "agent-alpha");
  const client: SubagentsTreeWebClient = {
    getLocale: () => "en",
    call: (async (rpc: unknown) => {
      const rpcName = typeof rpc === "string" ? rpc : (rpc as { name?: string })?.name;
      if (rpcName === "finder.manage_subagents") {
        return {
          ok: true,
          action: "tree",
          trees: [sampleTree],
        };
      }
      return { ok: true };
    }) as SubagentsTreeWebClient["call"],
  };

  return { doc, win, flushRaf, sidebarList, rowAlpha, rowBeta, chatHost, nativePill, composer, client, sampleTree };
}

test("RED/E1a: legacy 900c50c cleanup must not remove, remount, or shift rows for left sidebar block", async () => {
  const { doc, win, flushRaf, sidebarList, rowAlpha, rowBeta, client } = setupLegacyCoexistenceFixture();

  await withFakeDom(doc, win, async () => {
    const dispose = installDesktopSubagentsTreeEnhancer(client);
    try {
      await flushTimers(140);
      flushRaf();
      await flushTimers(30);
      flushRaf();

      const mountedSidebarBlock = rowAlpha.nextElementSibling;
      assert.ok(
        mountedSidebarBlock && mountedSidebarBlock !== rowBeta,
        "new copy must mount a left sidebar subagents block after rowAlpha",
      );
      const rowBetaIndexBefore = sidebarList.children.indexOf(rowBeta);
      assert.equal(rowBetaIndexBefore, 2, "rowBeta sits at index 2 once the block is mounted");
      const insertsBeforeLegacy = mountedSidebarBlock.insertedCount;

      // Exact legacy 900c50c cleanup (legacy-900c50c/client/subagents-tree-web.ts:3149-3156)
      const legacyMountedContainers = new Set<FakeElement>();
      for (const el of doc.querySelectorAll('[data-testid="paseo-finder-left-sidebar-subagents"]')) {
        if (!legacyMountedContainers.has(el)) {
          el.remove();
        }
      }

      assert.equal(
        mountedSidebarBlock.isConnected,
        true,
        "left sidebar block must NOT be removed by legacy 900c50c cleanup",
      );
      assert.equal(
        mountedSidebarBlock.removedCount,
        0,
        "left sidebar block must have 0 removals after legacy cleanup",
      );
      assert.equal(
        sidebarList.children.indexOf(rowBeta),
        rowBetaIndexBefore,
        "rowBeta position in sidebar must remain unchanged",
      );

      const sidebarApi = win.__paseoFinderSubagentsSidebar as { refreshNow?: () => void } | undefined;
      sidebarApi?.refreshNow?.();
      await flushTimers(50);
      flushRaf();

      assert.equal(
        rowAlpha.nextElementSibling,
        mountedSidebarBlock,
        "left sidebar block must remain the exact same DOM node without remount",
      );
      assert.equal(mountedSidebarBlock.insertedCount, insertsBeforeLegacy);
      assert.equal(getFlapAggregate(win).totalFlaps, 0);
    } finally {
      dispose();
    }
  });
});

test("RED/E1b: legacy 900c50c cleanup must not remove composer pill bar or un-suppress native track pill", async () => {
  const { doc, win, flushRaf, chatHost, nativePill, composer, client } = setupLegacyCoexistenceFixture();

  await withFakeDom(doc, win, async () => {
    const dispose = installDesktopSubagentsTreeEnhancer(client);
    try {
      await flushTimers(140);
      flushRaf();
      await flushTimers(30);
      flushRaf();

      const mountedComposerBar = chatHost.children.find(
        (el) => el !== nativePill && el !== composer,
      );
      assert.ok(mountedComposerBar, "new copy must mount a composer pill bar above agent-composer");
      const barInsertsBeforeLegacy = mountedComposerBar.insertedCount;

      // Exact legacy 900c50c cleanup (legacy-900c50c/client/subagents-tree-web.ts:3559-3586)
      for (const bar of doc.querySelectorAll('[data-testid="paseo-finder-subagents-bar"]')) {
        bar.remove();
      }
      let legacyClearedSuppressionCount = 0;
      for (const suppressed of doc.querySelectorAll('[data-vec-suppressed-by-unified-bar="1"]')) {
        suppressed.removeAttribute("data-vec-suppressed-by-unified-bar");
        suppressed.style.display = "";
        legacyClearedSuppressionCount += 1;
      }

      assert.equal(
        mountedComposerBar.isConnected,
        true,
        "composer pill bar must NOT be removed by legacy 900c50c cleanup",
      );
      assert.equal(
        mountedComposerBar.removedCount,
        0,
        "composer pill bar must have 0 removals after legacy cleanup",
      );
      assert.equal(
        legacyClearedSuppressionCount,
        0,
        "legacy 900c50c must match 0 suppressed native track pills",
      );

      const sidebarApi = win.__paseoFinderSubagentsSidebar as { refreshNow?: () => void } | undefined;
      sidebarApi?.refreshNow?.();
      await flushTimers(50);
      flushRaf();

      assert.equal(mountedComposerBar.insertedCount, barInsertsBeforeLegacy);
      assert.equal(getFlapAggregate(win).totalFlaps, 0);
    } finally {
      dispose();
    }
  });
});

test("E2: accepts an older 900c50c block sitting between row and new block without removing or re-inserting", async () => {
  const { doc, win, flushRaf, sidebarList, rowAlpha, rowBeta, client } = setupLegacyCoexistenceFixture();

  await withFakeDom(doc, win, async () => {
    const dispose = installDesktopSubagentsTreeEnhancer(client);
    try {
      await flushTimers(140);
      flushRaf();
      await flushTimers(30);
      flushRaf();

      const newBlock = doc.querySelector(`[data-testid="${SUBAGENTS_LEFT_SIDEBAR_BLOCK_TESTID}"]`);
      assert.ok(newBlock, "new copy block must be mounted");
      const insertsBefore = newBlock.insertedCount;
      const removalsBefore = newBlock.removedCount;

      // Simulate legacy 900c50c inserting its own block directly after rowAlpha (between rowAlpha and newBlock)
      const legacyBlock = doc.createElement("div");
      legacyBlock.setAttribute("data-testid", LEGACY_LEFT_SIDEBAR_BLOCK_TESTID);
      legacyBlock.setAttribute("data-workspace-id", "ws-alpha");
      rowAlpha.insertAdjacentElement("afterend", legacyBlock);

      assert.equal(newBlock.previousElementSibling, legacyBlock);
      assert.equal(
        isLeftSidebarBlockAcceptableAfterRow(rowAlpha as never, newBlock as never),
        true,
        "E2 predicate must accept legacy block between rowAlpha and newBlock",
      );
      assert.equal(
        isLeftSidebarBlockAcceptableAfterRow(rowAlpha as never, rowBeta as never),
        false,
        "E2 predicate must reject unrelated rows",
      );

      // Trigger another render pass in the new copy
      const sidebarApi = win.__paseoFinderSubagentsSidebar as { refreshNow?: () => void } | undefined;
      sidebarApi?.refreshNow?.();
      await flushTimers(50);
      flushRaf();

      assert.equal(newBlock.isConnected, true, "newBlock must stay connected");
      assert.equal(newBlock.removedCount, removalsBefore, "E2: must NEVER remove newBlock because legacy sits before it");
      assert.equal(newBlock.insertedCount, insertsBefore, "E2: must NEVER re-insert newBlock because legacy sits before it");
      assert.equal(newBlock.previousElementSibling, legacyBlock, "E2: legacy block remains untouched between row and newBlock");
      assert.equal(legacyBlock.isConnected, true, "E3: must NEVER remove legacy-owned node");
      assert.equal(sidebarList.children.indexOf(rowBeta), 3, "rowBeta order remains deterministic");
    } finally {
      dispose();
    }
  });
});

test("E3: hides duplicate legacy block on rendered workspace via stylesheet without touching legacy DOM, keeping unrendered legacy workspace visible", async () => {
  const { doc, win, flushRaf, rowAlpha, rowBeta, client } = setupLegacyCoexistenceFixture();

  // Pre-mount two legacy 900c50c blocks: one on ws-alpha (rendered by new copy), one on ws-beta (NOT rendered by new copy)
  const legacyAlpha = doc.createElement("div");
  legacyAlpha.setAttribute("data-testid", LEGACY_LEFT_SIDEBAR_BLOCK_TESTID);
  legacyAlpha.setAttribute("data-workspace-id", "ws-alpha");
  rowAlpha.insertAdjacentElement("afterend", legacyAlpha);

  const legacyBeta = doc.createElement("div");
  legacyBeta.setAttribute("data-testid", LEGACY_LEFT_SIDEBAR_BLOCK_TESTID);
  legacyBeta.setAttribute("data-workspace-id", "ws-beta");
  rowBeta.insertAdjacentElement("afterend", legacyBeta);

  await withFakeDom(doc, win, async () => {
    const dispose = installDesktopSubagentsTreeEnhancer(client);
    try {
      await flushTimers(140);
      flushRaf();
      await flushTimers(30);
      flushRaf();

      // Legacy nodes must NEVER be written to or removed
      assert.equal(legacyAlpha.isConnected, true, "E3: legacyAlpha must not be removed");
      assert.equal(legacyAlpha.style.display, undefined, "E3: must not write inline style on legacyAlpha");
      assert.equal(legacyBeta.isConnected, true, "E3: legacyBeta must not be removed");
      assert.equal(legacyBeta.style.display, undefined, "E3: must not write inline style on legacyBeta");

      const styleEl = doc.getElementById(SUBAGENTS_TREE_COEXISTENCE_STYLE_ID);
      assert.ok(styleEl, "E3 coexistence stylesheet must be mounted in document.head");
      const css = styleEl.textContent;
      assert.ok(
        css.includes(`[data-testid="${LEGACY_LEFT_SIDEBAR_BLOCK_TESTID}"][data-workspace-id="ws-alpha"]{display:none !important;}`),
        `E3 stylesheet must hide legacy ws-alpha block; got:\n${css}`,
      );
      assert.equal(
        css.includes(`data-workspace-id="ws-beta"`),
        false,
        "E3 stylesheet must NOT hide legacy ws-beta block that new copy does not render",
      );
      assert.ok(
        css.includes(`[data-testid="${LEGACY_COMPOSER_BAR_TESTID}"]{display:none !important;}`),
        "E3 stylesheet must hide duplicate legacy composer bar while new composer bar is mounted",
      );
      assert.ok(
        css.includes(`[${SUBAGENTS_NATIVE_TRACK_SUPPRESS_ATTR}="1"]{display:none !important;}`),
        "E3 stylesheet must suppress native track header via new attribute",
      );

      // Pure builder escaping sanity
      const escapedCss = buildSubagentsCoexistenceCss({
        mountedLeftSidebarWorkspaceIds: ['ws-"quoted"'],
        hasMountedComposerBar: false,
      });
      assert.ok(escapedCss.includes('data-workspace-id="ws-\\"quoted\\""'));
    } finally {
      dispose();
    }
  });
});

test("E4: records foreign-remove flaps for left sidebar block and composer pill bar; own removals record 0 flaps; notifies window-leader & Settings surfaces", async () => {
  const { doc, win, flushRaf, client } = setupLegacyCoexistenceFixture();

  // Verify Settings monitored surface list includes both new surfaces
  assert.ok(
    MONITORED_FLAP_SURFACES.includes(`${SUBAGENTS_FLAP_MODULE}:${SUBAGENTS_LEFT_SIDEBAR_FLAP_SURFACE}`),
    "MONITORED_FLAP_SURFACES must include subagents-tree:left-sidebar-block",
  );
  assert.ok(
    MONITORED_FLAP_SURFACES.includes(`${SUBAGENTS_FLAP_MODULE}:${SUBAGENTS_COMPOSER_BAR_FLAP_SURFACE}`),
    "MONITORED_FLAP_SURFACES must include subagents-tree:composer-pill-bar",
  );

  await withFakeDom(doc, win, async () => {
    let leaderNotifications = 0;
    const leaderHandle = registerWindowLeader({
      win,
      instanceId: "inst-e4-test",
      buildId: "e4test01",
      onRoleChange: () => {},
    });
    const unsubLeader = subscribeWindowLeaderChanges(() => {
      leaderNotifications += 1;
    }, win);

    const dispose = installDesktopSubagentsTreeEnhancer(client);
    try {
      await flushTimers(140);
      flushRaf();
      await flushTimers(30);
      flushRaf();

      const mountedBlock = doc.querySelector(`[data-testid="${SUBAGENTS_LEFT_SIDEBAR_BLOCK_TESTID}"]`);
      const mountedBar = doc.querySelector(`[data-testid="${SUBAGENTS_COMPOSER_BAR_TESTID}"]`);
      assert.ok(mountedBlock, "left sidebar block must be mounted");
      assert.ok(mountedBar, "composer pill bar must be mounted");
      assert.equal(getFlapAggregate(win).totalFlaps, 0, "initial mount records 0 flaps");

      const notifBefore = leaderNotifications;

      // Simulate a foreign script removing both mounted surfaces while their parent row & composer remain connected
      mountedBlock.remove();
      mountedBar.remove();

      // Next render pass detects foreign disappearance and remounts
      const sidebarApi = win.__paseoFinderSubagentsSidebar as { refreshNow?: () => void } | undefined;
      sidebarApi?.refreshNow?.();
      await flushTimers(50);
      flushRaf();

      const agg = getFlapAggregate(win);
      assert.equal(
        agg.counts[`${SUBAGENTS_FLAP_MODULE}|${SUBAGENTS_LEFT_SIDEBAR_FLAP_SURFACE}|remove|foreign`],
        1,
        `expected 1 foreign-remove flap for left-sidebar-block, got ${JSON.stringify(agg.counts)}`,
      );
      assert.equal(
        agg.counts[`${SUBAGENTS_FLAP_MODULE}|${SUBAGENTS_COMPOSER_BAR_FLAP_SURFACE}|remove|foreign`],
        1,
        `expected 1 foreign-remove flap for composer-pill-bar, got ${JSON.stringify(agg.counts)}`,
      );
      assert.equal(agg.last10mBySurface[`${SUBAGENTS_FLAP_MODULE}:${SUBAGENTS_LEFT_SIDEBAR_FLAP_SURFACE}`], 1);
      assert.equal(agg.last10mBySurface[`${SUBAGENTS_FLAP_MODULE}:${SUBAGENTS_COMPOSER_BAR_FLAP_SURFACE}`], 1);
      assert.ok(
        leaderNotifications > notifBefore,
        "window-leader must notify Settings listeners immediately when a foreign-remove flap is recorded",
      );
      // RA-M2 / R5: writer="foreign" remove flaps must NOT falsely trigger legacyPeerDetected
      assert.equal(leaderHandle.getStatus().legacyPeerDetected, false);

      // Verify FlapReport schema accepts the aggregate payload for the ledger
      const reportCheck = FlapReportSchema.safeParse({
        instanceId: "inst-e4-test",
        role: "leader",
        protocol: 2,
        version: "1.9.8",
        buildId: "e4test01",
        registeredCount: 1,
        legacyPeerDetected: false,
        evidence: [],
        bucketWindowMs: agg.bucketWindowMs,
        totalFlaps: agg.totalFlaps,
        last10mTotal: agg.last10mTotal,
        counts: agg.counts,
        last10mCounts: agg.last10mCounts,
        lastFlapAt: agg.lastFlapAt,
      });
      assert.equal(reportCheck.success, true, "FlapReportSchema must accept subagents-tree foreign-remove counters");

      // Own removal on dispose() must NOT increment flap counts
      const totalBeforeDispose = agg.totalFlaps;
      dispose();
      assert.equal(
        getFlapAggregate(win).totalFlaps,
        totalBeforeDispose,
        "own removal on dispose must record 0 additional flaps",
      );
    } finally {
      dispose();
      unsubLeader();
      leaderHandle.dispose();
    }
  });
});

test("E6: inline tool-call-badge chip uses new name/attrs so 900c50c idle cleanup never strips it", async () => {
  const { doc, win, flushRaf, client } = setupLegacyCoexistenceFixture();

  const badge = doc.createElement("div");
  badge.setAttribute("data-testid", "tool-call-badge");
  badge.textContent = "invoke_subagent Researcher";
  doc.body.appendChild(badge);

  await withFakeDom(doc, win, async () => {
    const dispose = installDesktopSubagentsTreeEnhancer(client);
    try {
      await flushTimers(140);
      flushRaf();
      await flushTimers(30);
      flushRaf();

      const chip = badge.querySelector(`[data-testid="${SUBAGENTS_INLINE_CHIP_TESTID}"]`);
      assert.ok(chip, "new copy must mount inline subagent chip under new testid");

      // Simulate legacy 900c50c inline badge cleanup (legacy-900c50c/client/subagents-tree-web.ts:4139-4141)
      badge.querySelector(`[data-testid="${LEGACY_INLINE_CHIP_TESTID}"]`)?.remove();
      badge.removeAttribute("data-paseo-finder-subagent-kind");
      badge.removeAttribute("data-paseo-finder-subagent-cid");

      assert.equal(chip.isConnected, true, "new inline chip must survive legacy 900c50c cleanup");
      assert.equal(chip.removedCount, 0);
    } finally {
      dispose();
    }
  });
});

test("E8: upgrade in place from 51dd19be removes stopped 51dd19be blocks while preserving live 900c50c blocks and clean dispose", async () => {
  const { doc, win, flushRaf, rowAlpha, rowBeta, chatHost, nativePill, client } = setupLegacyCoexistenceFixture();

  // Pre-existing global from stopped 51dd19be
  win.__paseoFinderSubagentsSidebar = { status: () => ({ old: true }) };

  // Stopped 51dd19be left sidebar block (carries pff-tree-block + data-paseo-finder-injected + data-tree-kind)
  const stopped51Block = doc.createElement("div");
  stopped51Block.className = "pff-tree-block";
  stopped51Block.setAttribute("data-testid", LEGACY_LEFT_SIDEBAR_BLOCK_TESTID);
  stopped51Block.setAttribute("data-workspace-id", "ws-alpha");
  stopped51Block.setAttribute("data-paseo-finder-injected", "true");
  stopped51Block.setAttribute("data-tree-kind", "subagents");
  rowAlpha.insertAdjacentElement("afterend", stopped51Block);

  // Stopped 51dd19be composer bar (8-segment data-render-sig with swarmMeta.phase)
  const stopped51Bar = doc.createElement("div");
  stopped51Bar.setAttribute("data-testid", LEGACY_COMPOSER_BAR_TESTID);
  stopped51Bar.setAttribute("data-render-sig", "agent-alpha:root:2:1::9:false:false");
  chatHost.appendChild(stopped51Bar);
  nativePill.setAttribute(LEGACY_SUPPRESSED_TRACK_ATTR, "1");
  nativePill.style.display = "none";

  // Live remote 900c50c block on ws-beta (NO pff-tree-block, NO data-paseo-finder-injected, NO data-tree-kind)
  const live900Block = doc.createElement("div");
  live900Block.setAttribute("data-testid", LEGACY_LEFT_SIDEBAR_BLOCK_TESTID);
  live900Block.setAttribute("data-workspace-id", "ws-beta");
  rowBeta.insertAdjacentElement("afterend", live900Block);

  // Live remote 900c50c composer bar (7-segment data-render-sig)
  const live900Bar = doc.createElement("div");
  live900Bar.setAttribute("data-testid", LEGACY_COMPOSER_BAR_TESTID);
  live900Bar.setAttribute("data-render-sig", "agent-remote:root:1:0:4:true:false");
  chatHost.appendChild(live900Bar);

  assert.equal(isStoppedPreWave5LeftSidebarBlock(stopped51Block as never), true);
  assert.equal(isStoppedPreWave5LeftSidebarBlock(live900Block as never), false);
  assert.equal(isStoppedPreWave5ComposerBar(stopped51Bar as never), true);
  assert.equal(isStoppedPreWave5ComposerBar(live900Bar as never), false);

  await withFakeDom(doc, win, async () => {
    const dispose = installDesktopSubagentsTreeEnhancer(client);
    try {
      // Immediately on startup sweep: stopped 51dd19be artifacts are removed; live 900c50c nodes untouched!
      assert.equal(stopped51Block.isConnected, false, "E8: stopped 51dd19be left sidebar block must be removed");
      assert.equal(stopped51Bar.isConnected, false, "E8: stopped 51dd19be composer bar must be removed");
      assert.equal(nativePill.hasAttribute(LEGACY_SUPPRESSED_TRACK_ATTR), false, "E8: stale 51dd19be suppression attr cleared");
      assert.equal(live900Block.isConnected, true, "E3/E8: live 900c50c left sidebar block must NOT be removed");
      assert.equal(live900Bar.isConnected, true, "E3/E8: live 900c50c composer bar must NOT be removed");

      await flushTimers(140);
      flushRaf();
      await flushTimers(30);
      flushRaf();

      const newBlock = doc.querySelector(
        `[data-testid="${SUBAGENTS_LEFT_SIDEBAR_BLOCK_TESTID}"][${SUBAGENTS_LEFT_SIDEBAR_WS_ATTR}="ws-alpha"]`,
      );
      assert.ok(newBlock, "Wave 5 block mounts cleanly after upgrading from 51dd19be");

      // Wave 5 dispose() must leave zero Wave 5 blocks, bars, or coexistence stylesheet behind
      dispose();
      assert.equal(doc.querySelectorAll(`[data-testid="${SUBAGENTS_LEFT_SIDEBAR_BLOCK_TESTID}"]`).length, 0);
      assert.equal(doc.querySelectorAll(`[data-testid="${SUBAGENTS_COMPOSER_BAR_TESTID}"]`).length, 0);
      assert.equal(doc.getElementById(SUBAGENTS_TREE_COEXISTENCE_STYLE_ID), null);
      assert.equal(nativePill.hasAttribute(SUBAGENTS_NATIVE_TRACK_SUPPRESS_ATTR), false);
      assert.equal(live900Block.isConnected, true, "Wave 5 dispose must never remove live 900c50c nodes");
      assert.equal(getFlapAggregate(win).totalFlaps, 0);
    } finally {
      dispose();
    }
  });
});
