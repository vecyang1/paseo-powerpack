import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import ts from "typescript";
import { PASEO_THEMES } from "../shared/paseo-theme";
import {
  MODEL_BRAND_MIN_CONTRAST,
  compareSessionBrands,
  resolveModelBrandStatusPip,
  wcagContrastRatio,
} from "../shared/model-brand-icons";
import { SWARM_SIDEBAR_SCHEMA_VERSION } from "../shared/swarm-sidebar-state";
import {
  COMPACT_MODEL_TAG_TESTID,
  MODEL_BRAND_ICON_TESTID,
  createCompactModelTagElement,
  createModelBrandIconElement,
  resolveAccessibleMutedColor,
} from "../client/model-brand-icon-web";
import {
  CHILD_ROW_CLEAR_BTN_TESTID,
  CLEARED_ARCHIVE_BTN_TESTID,
  CLEARED_RESTORE_BTN_TESTID,
  CLEARED_RESTORE_ROW_TESTID,
  buildSidebarTreePrimitivesCss,
  pickSidebarTreeThemePalette,
  readDismissedChildrenState,
  resolveRestoreRowTextColor,
} from "../client/sidebar-tree-primitives-web";
import { markSubagentsArchivedForAgent } from "../client/subagents-tree-web";
import {
  SIDEBAR_CHILD_SESSIONS_PREFS_KEY,
  SIDEBAR_CHILD_SESSIONS_STYLE_ID,
  TAB_BLOCK_TESTID,
  TAB_ROW_TESTID,
  installSidebarChildSessions,
  runSidebarChildSessionsSelfTest,
} from "../client/sidebar-child-sessions-web";
import { openMultiModelRaceModal } from "../client/multi-model-race-web";
import {
  SWARM_WORKFLOW_PREFS_KEY,
  migrateSwarmWorkflowPrefs,
  readSwarmWorkflowPrefs,
} from "../client/swarm-workflow-web";

const PLUGIN_ROOT = path.resolve(import.meta.dirname, "..");

// ---------------------------------------------------------------------------
// Minimal zero-dependency DOM harness for real installSidebarChildSessions tests
// ---------------------------------------------------------------------------

class MiniElement {
  tagName: string;
  id = "";
  className = "";
  type = "";
  title = "";
  disabled = false;
  innerHTML = "";
  private _text = "";
  style: Record<string, string> = {};
  attrs = new Map<string, string>();
  children: MiniElement[] = [];
  parentElement: MiniElement | null = null;
  listeners = new Map<string, Array<(ev: any) => void>>();
  nodeType = 1;
  clientWidth = 0;
  scrollWidth = 0;
  popoverShown = false;

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }

  showPopover(): void {
    this.popoverShown = true;
  }

  hidePopover(): void {
    this.popoverShown = false;
  }

  get textContent(): string {
    if (this.children.length === 0) return this._text;
    return this._text + this.children.map((c) => c.textContent).join("");
  }

  set textContent(v: string) {
    this._text = v;
    this.children = [];
  }

  get childNodes(): MiniElement[] {
    return this.children;
  }

  get firstElementChild(): MiniElement | null {
    return this.children[0] ?? null;
  }

  setAttribute(k: string, v: string): void {
    const val = String(v);
    this.attrs.set(k, val);
    if (k === "id") this.id = val;
    if (k === "class") this.className = val;
  }

  getAttribute(k: string): string | null {
    if (k === "id" && this.id) return this.id;
    if (k === "class" && this.className) return this.className;
    return this.attrs.get(k) ?? null;
  }

  removeAttribute(k: string): void {
    this.attrs.delete(k);
  }

  appendChild<T extends MiniElement>(child: T): T {
    if (!(child instanceof MiniElement)) {
      throw new Error("HierarchyRequestError: cannot append non-element node (e.g. Document)");
    }
    if (child.parentElement) {
      child.remove();
    }
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  append(...nodes: MiniElement[]): void {
    for (const n of nodes) this.appendChild(n);
  }

  remove(): void {
    if (!this.parentElement) return;
    const idx = this.parentElement.children.indexOf(this);
    if (idx >= 0) this.parentElement.children.splice(idx, 1);
    this.parentElement = null;
  }

  addEventListener(type: string, fn: (ev: any) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, fn: (ev: any) => void): void {
    const list = this.listeners.get(type) ?? [];
    const idx = list.indexOf(fn);
    if (idx >= 0) list.splice(idx, 1);
  }

  dispatchClick(opts: { altKey?: boolean; shiftKey?: boolean } = {}): void {
    let stopped = false;
    const ev = {
      type: "click",
      target: this,
      altKey: Boolean(opts.altKey),
      shiftKey: Boolean(opts.shiftKey),
      preventDefault: () => {},
      stopPropagation: () => {
        stopped = true;
      },
    };
    let cur: MiniElement | null = this;
    while (cur && !stopped) {
      for (const fn of cur.listeners.get("click") ?? []) {
        fn(ev);
      }
      cur = cur.parentElement;
    }
  }

  getBoundingClientRect() {
    return { top: 40, left: 20, right: 240, bottom: 72, width: 220, height: 32 };
  }

  matches(selector: string): boolean {
    return selector
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .some((part) => matchesSimpleSelector(this, part));
  }

  closest(selector: string): MiniElement | null {
    let cur: MiniElement | null = this;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  querySelectorAll(selector: string): MiniElement[] {
    const out: MiniElement[] = [];
    const parts = selector
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const walk = (node: MiniElement) => {
      for (const child of node.children) {
        if (parts.some((p) => matchesDescendantSelector(child, p, this))) {
          out.push(child);
        }
        walk(child);
      }
    };
    walk(this);
    return out;
  }

  querySelector(selector: string): MiniElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

function matchesSimpleSelector(el: MiniElement, sel: string): boolean {
  let rest = sel.trim();
  if (!rest) return false;
  // Tag prefix
  const tagMatch = /^([a-zA-Z0-9_-]+)/.exec(rest);
  if (tagMatch) {
    if (el.tagName.toLowerCase() !== tagMatch[1]!.toLowerCase()) return false;
    rest = rest.slice(tagMatch[0].length);
  }
  // Classes and attribute selectors
  while (rest.length > 0) {
    if (rest.startsWith(".")) {
      const clsMatch = /^\.([a-zA-Z0-9_-]+)/.exec(rest);
      if (!clsMatch) return false;
      const classes = el.className.split(/\s+/).filter(Boolean);
      if (!classes.includes(clsMatch[1]!)) return false;
      rest = rest.slice(clsMatch[0].length);
      continue;
    }
    if (rest.startsWith("[")) {
      const attrMatch = /^\[([a-zA-Z0-9_-]+)(?:(\^=|\$=|=)"([^"]*)")?\]/.exec(rest);
      if (!attrMatch) return false;
      const [, attrName, op, expected] = attrMatch;
      const actual = el.getAttribute(attrName!);
      if (!op) {
        if (actual === null) return false;
      } else if (op === "=") {
        if (actual !== expected) return false;
      } else if (op === "^=") {
        if (actual === null || !actual.startsWith(expected!)) return false;
      } else if (op === "$=") {
        if (actual === null || !actual.endsWith(expected!)) return false;
      }
      rest = rest.slice(attrMatch[0].length);
      continue;
    }
    return false;
  }
  return true;
}

function matchesDescendantSelector(el: MiniElement, selector: string, root: MiniElement): boolean {
  const tokens = selector.trim().split(/\s+/);
  if (tokens.length === 0) return false;
  if (!matchesSimpleSelector(el, tokens[tokens.length - 1]!)) return false;
  let cur = el.parentElement;
  for (let i = tokens.length - 2; i >= 0; i -= 1) {
    const need = tokens[i]!;
    let found = false;
    while (cur && cur !== root.parentElement) {
      if (matchesSimpleSelector(cur, need)) {
        found = true;
        cur = cur.parentElement;
        break;
      }
      cur = cur.parentElement;
    }
    if (!found) return false;
  }
  return true;
}

function createMiniDomEnv(themeClass = "light") {
  const storageMap = new Map<string, string>([
    [
      SIDEBAR_CHILD_SESSIONS_PREFS_KEY,
      JSON.stringify({ enabled: true, tabChildren: true, colleagues: true, defaultState: "expanded" }),
    ],
  ]);
  const winListeners = new Map<string, Array<(ev: any) => void>>();
  const docListeners = new Map<string, Array<(ev: any) => void>>();
  const head = new MiniElement("head");
  const body = new MiniElement("body");
  const documentElement = new MiniElement("html");
  documentElement.className = themeClass;
  documentElement.appendChild(head);
  documentElement.appendChild(body);

  let nextTimerId = 1;
  const win: any = {
    innerWidth: 1280,
    innerHeight: 800,
    location: { pathname: "/workspace/wks_parent", search: "", hash: "" },
    navigator: { language: "en-US", userAgent: "test-agent" },
    localStorage: {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => storageMap.set(k, String(v)),
      removeItem: (k: string) => storageMap.delete(k),
    },
    addEventListener: (t: string, fn: (ev: any) => void) => {
      const list = winListeners.get(t) ?? [];
      list.push(fn);
      winListeners.set(t, list);
    },
    removeEventListener: (t: string, fn: (ev: any) => void) => {
      const list = winListeners.get(t) ?? [];
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent: (ev: any) => {
      for (const fn of [...(winListeners.get(ev.type) ?? [])]) fn(ev);
      return true;
    },
    setTimeout: (_fn: () => void, _ms?: number) => nextTimerId++,
    clearTimeout: (_id: number) => {},
    confirm: (_msg: string) => true,
    matchMedia: () => ({ matches: false }),
    getComputedStyle: () => ({ backgroundColor: "", color: "", visibility: "visible" }),
  };

  const doc: any = {
    defaultView: win,
    documentElement,
    head,
    body,
    createElement: (tag: string) => new MiniElement(tag),
    getElementById: (id: string) => {
      const walk = (n: MiniElement): MiniElement | null => {
        if (n.id === id) return n;
        for (const c of n.children) {
          const hit = walk(c);
          if (hit) return hit;
        }
        return null;
      };
      return walk(documentElement);
    },
    querySelector: (sel: string) => documentElement.querySelector(sel),
    querySelectorAll: (sel: string) => documentElement.querySelectorAll(sel),
    addEventListener: (t: string, fn: (ev: any) => void) => {
      const list = docListeners.get(t) ?? [];
      list.push(fn);
      docListeners.set(t, list);
    },
    removeEventListener: (t: string, fn: (ev: any) => void) => {
      const list = docListeners.get(t) ?? [];
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
  };
  win.document = doc;

  return { win, doc, storageMap, body };
}

function mountParentSidebarRow(body: MiniElement, serverId: string, workspaceId: string) {
  const list = new MiniElement("div");
  list.setAttribute("data-testid", "sidebar-workspace-list-proj");
  const item = new MiniElement("div");
  const row = new MiniElement("div");
  row.setAttribute("data-testid", `sidebar-workspace-row-${serverId}:${workspaceId}`);
  row.textContent = "Parent Session";
  item.appendChild(row);
  list.appendChild(item);
  body.appendChild(list);
  return { list, item, row };
}

// ---------------------------------------------------------------------------
// 1. Zero nested <button> + Narrow sidebar container CSS + 7-theme zero dark hex
// ---------------------------------------------------------------------------

test("Unified UI 1: child rows use div[role=button] with zero nested <button> and narrow-sidebar @container safety", () => {
  const { win, doc, body } = createMiniDomEnv("light");
  mountParentSidebarRow(body, "srv_1", "wks_parent");

  const store = {
    getState: () => ({
      sessions: {
        srv_1: {
          agents: new Map([
            [
              "p1",
              {
                id: "p1",
                workspaceId: "wks_parent",
                title: "Parent",
                provider: "antigravity",
                model: "gemini-4-neon-xhigh",
                status: "idle",
              },
            ],
            [
              "c1",
              {
                id: "c1",
                workspaceId: "wks_parent",
                parentAgentId: "p1",
                title: "Research Child",
                provider: "antigravity",
                model: "gemini-4-hydrogen-high",
                status: "idle",
                lastActivityAt: "2026-12-14T00:00:00.000Z",
              },
            ],
            [
              "c2",
              {
                id: "c2",
                workspaceId: "wks_parent",
                parentAgentId: "p1",
                title: "Running Child",
                provider: "claude",
                model: "claude-opus-5-5-high",
                status: "running",
                turn: { phase: "open" },
              },
            ],
          ]),
          workspaces: new Map([
            ["wks_parent", { id: "wks_parent", title: "Parent Session", status: "running" }],
          ]),
        },
      },
    }),
  };

  const handle = installSidebarChildSessions(doc, {
    win,
    storeOverride: store as never,
    getLocale: () => "en",
  });
  handle.renderNow();

  const rows = doc.querySelectorAll(`[data-testid="${TAB_ROW_TESTID}"]`) as MiniElement[];
  assert.equal(rows.length, 2);

  for (const row of rows) {
    assert.equal(row.tagName, "DIV", "clickable child row must be <div role=button>, never <button>");
    assert.equal(row.getAttribute("role"), "button");
    assert.equal(row.getAttribute("tabindex"), "0");
    // No nested button inside button anywhere inside the block
    const buttons = row.querySelectorAll("button");
    for (const btn of buttons) {
      assert.equal(btn.querySelectorAll("button").length, 0, "zero nested <button>");
    }
  }

  // Idle row has clear button + Hydrogen compact tag; running row has NO clear button + Opus 5.5 tag
  const idleRow = rows.find((r) => r.getAttribute("data-agent-id") === "c1")!;
  const runningRow = rows.find((r) => r.getAttribute("data-agent-id") === "c2")!;
  assert.ok(idleRow.querySelector(`[data-testid="${CHILD_ROW_CLEAR_BTN_TESTID}"]`));
  assert.equal(runningRow.querySelector(`[data-testid="${CHILD_ROW_CLEAR_BTN_TESTID}"]`), null);
  assert.equal(
    idleRow.querySelector(`[data-testid="${COMPACT_MODEL_TAG_TESTID}"]`)?.textContent,
    "Hydrogen",
  );
  assert.equal(
    runningRow.querySelector(`[data-testid="${COMPACT_MODEL_TAG_TESTID}"]`)?.textContent,
    "Opus 5.5",
  );

  // Verify narrow-sidebar @container protection & min-width: 64px in injected stylesheet
  const styleEl = doc.getElementById(SIDEBAR_CHILD_SESSIONS_STYLE_ID) as MiniElement | null;
  assert.ok(styleEl);
  assert.match(styleEl.textContent, /container-type:inline-size/);
  assert.match(styleEl.textContent, /@container \(max-width: 160px\)\{\.pff-model-tag\{display:none !important;\}\}/);
  assert.match(styleEl.textContent, /\.pff-row \.pff-title\{[^}]*min-width:64px/);

  handle();
});

test("Unified UI 2: all 7 Paseo themes render zero hardcoded dark-island hex in tree CSS and model tags", () => {
  const lightForbiddenDarkHex = /#(18181b|09090b|27272a|141716|10b981|6ee7b7)\b/i;
  const lightCss = buildSidebarTreePrimitivesCss(pickSidebarTreeThemePalette(PASEO_THEMES.light));
  assert.equal(
    lightForbiddenDarkHex.test(lightCss),
    false,
    "light theme CSS must never contain dark-island or neon-emerald hex literals",
  );

  const cmp = compareSessionBrands(
    { provider: "claude", model: "claude-opus-5-5-high" },
    { provider: "antigravity", model: "gemini-4-neon-xhigh" },
  );
  const { doc } = createMiniDomEnv("light");
  for (const theme of Object.values(PASEO_THEMES)) {
    const css = buildSidebarTreePrimitivesCss(pickSidebarTreeThemePalette(theme));
    assert.ok(css.includes(theme.border), `${theme.name} uses theme border token`);
    assert.ok(css.includes(theme.foreground), `${theme.name} uses theme foreground token`);
    assert.ok(css.includes(theme.surfaceSidebarHover), `${theme.name} uses theme hover token`);

    const tag = createCompactModelTagElement(doc, {
      comparison: cmp,
      mode: "always",
      tokens: theme,
    }) as unknown as MiniElement;
    assert.ok(tag);
    assert.equal(tag.textContent, "Opus 5.5");
    assert.equal(tag.style.backgroundColor, theme.surface2);
    assert.equal(tag.style.border, `1px solid ${theme.border}`);
  }
});

// ---------------------------------------------------------------------------
// 2. Hover Clear soft-clear -> reload persistence -> 1-click Restore -> auto re-attach
// ---------------------------------------------------------------------------

test("Unified UI 3: soft-clear persists across remount, 1-click Restore brings row back, and running/new activity auto re-attaches", () => {
  const { win, doc, body } = createMiniDomEnv("light");
  mountParentSidebarRow(body, "srv_1", "wks_parent");

  const childState: {
    status: string;
    running: boolean;
    lastActivityAt: string;
  } = {
    status: "idle",
    running: false,
    lastActivityAt: "2026-12-14T00:00:00.000Z",
  };

  const store = {
    getState: () => ({
      sessions: {
        srv_1: {
          agents: new Map([
            [
              "p1",
              {
                id: "p1",
                workspaceId: "wks_parent",
                title: "Parent",
                provider: "antigravity",
                model: "gemini-4-neon",
                status: "idle",
              },
            ],
            [
              "c1",
              {
                id: "c1",
                workspaceId: "wks_parent",
                parentAgentId: "p1",
                title: "Finished Sub",
                provider: "antigravity",
                model: "gemini-4-hydrogen",
                status: childState.status,
                turn: { phase: childState.running ? "open" : "idle" },
                lastActivityAt: childState.lastActivityAt,
              },
            ],
          ]),
          workspaces: new Map([["wks_parent", { id: "wks_parent", title: "Parent" }]]),
        },
      },
    }),
  };

  let handle = installSidebarChildSessions(doc, {
    win,
    storeOverride: store as never,
    getLocale: () => "en",
  });
  handle.renderNow();

  // Click clear button (plain click = soft clear)
  const clearBtn = doc.querySelector(`[data-testid="${CHILD_ROW_CLEAR_BTN_TESTID}"]`) as MiniElement | null;
  assert.ok(clearBtn, "clear button rendered on finished child");
  clearBtn.dispatchClick();

  assert.equal(doc.querySelectorAll(`[data-testid="${TAB_ROW_TESTID}"]`).length, 0, "cleared row leaves view");
  const restoreRow = doc.querySelector(`[data-testid="${CLEARED_RESTORE_ROW_TESTID}"]`) as MiniElement | null;
  assert.ok(restoreRow, "restore footer row mounted under parent");
  assert.match(restoreRow.textContent, /1 cleared/);
  assert.ok(readDismissedChildrenState(win).entries["c1"], "persisted to localStorage");

  // Simulate page refresh: dispose & reinstall against same localStorage
  handle();
  handle = installSidebarChildSessions(doc, {
    win,
    storeOverride: store as never,
    getLocale: () => "en",
  });
  handle.renderNow();
  assert.equal(doc.querySelectorAll(`[data-testid="${TAB_ROW_TESTID}"]`).length, 0, "stays cleared after reload");
  const restoreBtn = doc.querySelector(`[data-testid="${CLEARED_RESTORE_BTN_TESTID}"]`) as MiniElement | null;
  assert.ok(restoreBtn);

  // 1-click Restore brings row back immediately
  restoreBtn.dispatchClick();
  assert.equal(doc.querySelectorAll(`[data-testid="${TAB_ROW_TESTID}"]`).length, 1, "restored in 0ms");
  assert.equal(readDismissedChildrenState(win).entries["c1"], undefined);

  // Clear again, then wake child up (new activity / running) -> auto re-attach
  const clearBtnAgain = doc.querySelector(`[data-testid="${CHILD_ROW_CLEAR_BTN_TESTID}"]`) as MiniElement;
  clearBtnAgain.dispatchClick();
  assert.equal(doc.querySelectorAll(`[data-testid="${TAB_ROW_TESTID}"]`).length, 0);

  childState.running = true;
  childState.status = "running";
  childState.lastActivityAt = "2026-12-14T00:05:00.000Z";
  handle.renderNow();

  assert.equal(
    doc.querySelectorAll(`[data-testid="${TAB_ROW_TESTID}"]`).length,
    1,
    "running/reused child auto re-attaches",
  );
  assert.equal(readDismissedChildrenState(win).entries["c1"], undefined);

  handle();
});

// ---------------------------------------------------------------------------
// 3. Option+Click triggers real archive RPC (`finder.manage_child_sessions`)
// ---------------------------------------------------------------------------

test("Unified UI 4: Option+Click on clear button invokes finder.manage_child_sessions archive_one", async () => {
  const { win, doc, body } = createMiniDomEnv("light");
  mountParentSidebarRow(body, "srv_1", "wks_parent");

  const rpcCalls: Array<Record<string, unknown>> = [];
  const store = {
    getState: () => ({
      sessions: {
        srv_1: {
          agents: new Map([
            ["p1", { id: "p1", workspaceId: "wks_parent", title: "Parent", status: "idle" }],
            [
              "c_arch",
              {
                id: "c_arch",
                workspaceId: "wks_parent",
                parentAgentId: "p1",
                title: "Archivable Sub",
                provider: "claude",
                model: "claude-sonnet-5-5",
                status: "idle",
              },
            ],
          ]),
          workspaces: new Map([["wks_parent", { id: "wks_parent", title: "Parent" }]]),
        },
      },
    }),
  };

  const handle = installSidebarChildSessions(doc, {
    win,
    storeOverride: store as never,
    getLocale: () => "en",
    manageChildSessions: async (input) => {
      rpcCalls.push(input as unknown as Record<string, unknown>);
      return {
        ok: true,
        action: input.action,
        dryRun: false,
        parentAgentIds: ["p1"],
        parentWorkspaceId: "wks_parent",
        archived: [
          {
            agentId: "c_arch",
            workspaceId: "wks_parent",
            title: "Archivable Sub",
            mode: "agent",
            via: "parent-label",
            provider: "claude",
            model: "claude-sonnet-5-5",
            archivedAt: "2026-12-14T00:10:00.000Z",
            verified: true,
          },
        ],
        skipped: [],
        errors: [],
        children: [],
        summary: "Archived 1 child",
      };
    },
  });
  handle.renderNow();

  const clearBtn = doc.querySelector(`[data-testid="${CHILD_ROW_CLEAR_BTN_TESTID}"]`) as MiniElement | null;
  assert.ok(clearBtn);
  clearBtn.dispatchClick({ altKey: true });
  await Promise.resolve();

  assert.equal(rpcCalls.length, 1);
  assert.deepEqual(rpcCalls[0], {
    action: "archive_one",
    targetAgentId: "c_arch",
    targetWorkspaceId: "wks_parent",
    parentAgentId: "p1",
    parentWorkspaceId: "wks_parent",
    includeTeamMembers: true,
  });

  handle();
});

// ---------------------------------------------------------------------------
// 4. Standby hollow ring & blue running dot + Drawer icon/badge contract
// ---------------------------------------------------------------------------

test("Unified UI 5: standby renders hollow ring, working dot uses blue statusDotRunning, and Drawer renders brand icon + compact model tag", () => {
  const { doc } = createMiniDomEnv("dark");
  const cmp = compareSessionBrands(
    { provider: "antigravity", model: "gemini-4-hydrogen-high" },
    { provider: "antigravity", model: "gemini-4-neon-xhigh" },
  );

  const standbyEl = createModelBrandIconElement({
    doc,
    comparison: cmp,
    mode: "always",
    theme: PASEO_THEMES.dark,
    statusPip: resolveModelBrandStatusPip({ state: "standby", standbyRing: true }),
  }) as unknown as MiniElement;
  assert.ok(standbyEl);
  const pip = standbyEl.children[0]!;
  assert.equal(pip.getAttribute("data-brand-pip"), "standby");
  assert.equal(pip.style.border, `1.5px solid ${PASEO_THEMES.dark.foregroundMuted}`);
  assert.equal(pip.style.backgroundColor, PASEO_THEMES.dark.surfaceSidebar);

  const runningEl = createModelBrandIconElement({
    doc,
    comparison: cmp,
    mode: "always",
    theme: PASEO_THEMES.dark,
    statusPip: resolveModelBrandStatusPip({ state: "working", standbyRing: true }),
  }) as unknown as MiniElement;
  assert.equal(runningEl.children[0]!.getAttribute("data-brand-pip"), "running");
  assert.equal(runningEl.children[0]!.style.backgroundColor, PASEO_THEMES.dark.statusDotRunning);

  // Verify subagents-tree-web.ts uses blue statusDotRunning for working dot and renders icons + tags in Drawer
  const subagentsSrc = fs.readFileSync(
    path.join(PLUGIN_ROOT, "client", "subagents-tree-web.ts"),
    "utf8",
  );
  const dotFnMatch = /const applySidebarDotStyle =[\s\S]{0,900}?if \(dotKind === "working"\)[\s\S]{0,200}/.exec(
    subagentsSrc,
  );
  assert.ok(dotFnMatch, "applySidebarDotStyle found");
  assert.ok(
    dotFnMatch[0].includes("tokens.statusDotRunning"),
    "working dot must use tokens.statusDotRunning (blue), not statusWarning (amber)",
  );
  assert.ok(
    subagentsSrc.includes('data-testid", "paseo-finder-subagent-detail-model"') ||
      subagentsSrc.includes('"paseo-finder-subagent-detail-model"'),
    "Drawer detail header renders full model summary",
  );
  assert.ok(
    subagentsSrc.includes("const rootBrandIcon = createModelBrandIconElement(") &&
      subagentsSrc.includes("const subBrandIcon = createModelBrandIconElement(") &&
      subagentsSrc.includes("const subModelTag = createCompactModelTagElement("),
    "Drawer tree rows render brand icons and compact model tags",
  );
  // Zero hardcoded mode: "different" remaining anywhere in subagents-tree-web.ts
  assert.equal(
    /createModelBrandIconElement\(\{[\s\S]{0,300}mode:\s*"different"/.test(subagentsSrc),
    false,
    "zero hardcoded mode: 'different' in subagents-tree-web.ts",
  );
  assert.equal(MODEL_BRAND_ICON_TESTID, "paseo-finder-model-brand-icon");
  assert.equal(TAB_BLOCK_TESTID, "paseo-finder-sidebar-child-v2-rows");
});

// ---------------------------------------------------------------------------
// 5. Swarm sidebar schemaVersion: 2 one-time migration
// ---------------------------------------------------------------------------

test("Unified UI 6: Swarm sidebar prefs schemaVersion v1->v2 migrates default true->false once and preserves explicit v2 true", () => {
  const v1 = migrateSwarmWorkflowPrefs({
    sidebarDensity: "focused",
    sidebarHideInactiveFinished: true,
    sidebarHideSystemRoleWorkers: true,
  });
  assert.equal(v1.migrated, true);
  assert.equal(v1.prefs.schemaVersion, SWARM_SIDEBAR_SCHEMA_VERSION);
  assert.equal(v1.prefs.sidebarHideInactiveFinished, false);

  const v2Explicit = migrateSwarmWorkflowPrefs({
    schemaVersion: SWARM_SIDEBAR_SCHEMA_VERSION,
    sidebarHideInactiveFinished: true,
  });
  assert.equal(v2Explicit.migrated, false);
  assert.equal(v2Explicit.prefs.sidebarHideInactiveFinished, true);

  // Full localStorage round-trip via readSwarmWorkflowPrefs(win)
  const { win, storageMap } = createMiniDomEnv("light");
  storageMap.set(
    SWARM_WORKFLOW_PREFS_KEY,
    JSON.stringify({
      sidebarDensity: "focused",
      sidebarHideInactiveFinished: true,
    }),
  );
  const firstRead = readSwarmWorkflowPrefs(win);
  assert.equal(firstRead.sidebarHideInactiveFinished, false);
  assert.equal(firstRead.schemaVersion, 2);

  // Persisted as v2; if user now explicitly sets true in v2, it stays true forever
  const persisted = JSON.parse(storageMap.get(SWARM_WORKFLOW_PREFS_KEY) ?? "{}") as {
    schemaVersion?: number;
    sidebarHideInactiveFinished?: boolean;
  };
  assert.equal(persisted.schemaVersion, 2);
  storageMap.set(
    SWARM_WORKFLOW_PREFS_KEY,
    JSON.stringify({ ...persisted, sidebarHideInactiveFinished: true }),
  );
  const secondRead = readSwarmWorkflowPrefs(win);
  assert.equal(secondRead.sidebarHideInactiveFinished, true);
});

// ---------------------------------------------------------------------------
// 6. Hermes safety check on new/modified sidebar modules
// ---------------------------------------------------------------------------

function scanForLoopClosures(src: string, label: string): string[] {
  const sf = ts.createSourceFile(label, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const hits: string[] = [];
  const collectNames = (nameNode: ts.BindingName, out: Set<string>) => {
    if (ts.isIdentifier(nameNode)) out.add(nameNode.text);
    else if (ts.isObjectBindingPattern(nameNode) || ts.isArrayBindingPattern(nameNode)) {
      for (const el of nameNode.elements) if (ts.isBindingElement(el)) collectNames(el.name, out);
    }
  };
  const visit = (node: ts.Node) => {
    if (ts.isForStatement(node) || ts.isForOfStatement(node) || ts.isForInStatement(node)) {
      const loopVars = new Set<string>();
      const init = node.initializer;
      if (init && ts.isVariableDeclarationList(init) && (init.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const)) !== 0) {
        for (const decl of init.declarations) collectNames(decl.name, loopVars);
      }
      const visitDecl = (n: ts.Node) => {
        if (ts.isFunctionLike(n)) return;
        if (ts.isVariableStatement(n) && (n.declarationList.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const)) !== 0) {
          for (const d of n.declarationList.declarations) collectNames(d.name, loopVars);
        }
        ts.forEachChild(n, visitDecl);
      };
      visitDecl(node.statement);
      if (loopVars.size > 0) {
        const captured = new Set<string>();
        const scanFn = (n: ts.Node, inFn: boolean, shadowed: Set<string>) => {
          if (ts.isFunctionLike(n)) {
            const next = new Set(shadowed);
            for (const p of n.parameters) collectNames(p.name, next);
            ts.forEachChild(n, (c) => scanFn(c, true, next));
            return;
          }
          if (inFn && ts.isVariableDeclarationList(n)) {
            for (const d of n.declarations) collectNames(d.name, shadowed);
          }
          if (inFn && ts.isIdentifier(n)) {
            const parent = n.parent;
            const skip =
              (ts.isPropertyAccessExpression(parent) && parent.name === n) ||
              (ts.isPropertyAssignment(parent) && parent.name === n) ||
              (ts.isBindingElement(parent) && parent.propertyName === n) ||
              (ts.isMethodDeclaration(parent) && parent.name === n) ||
              ts.isTypeReferenceNode(parent);
            if (!skip && loopVars.has(n.text) && !shadowed.has(n.text)) captured.add(n.text);
          }
          ts.forEachChild(n, (c) => scanFn(c, inFn, shadowed));
        };
        scanFn(node.statement, false, new Set());
        if (captured.size > 0) {
          const lc = sf.getLineAndCharacterOfPosition(node.getStart(sf));
          hits.push(`${label}:${lc.line + 1} captures [${[...captured].join(", ")}]`);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

test("Unified UI 7: new/updated sidebar UI primitives have zero Hermes for-loop closure captures", () => {
  for (const rel of [
    "client/model-brand-icon-web.ts",
    "client/sidebar-tree-primitives-web.ts",
    "client/sidebar-child-sessions-web.ts",
    "client/swarm-workflow-web.ts",
    "client/multi-model-race-web.ts",
  ]) {
    const src = fs.readFileSync(path.join(PLUGIN_ROOT, rel), "utf8");
    assert.deepEqual(
      scanForLoopClosures(src, rel),
      [],
      `${rel} must have zero for-(const/let) loop closure captures`,
    );
  }
});

// ---------------------------------------------------------------------------
// 7. Stage 3B QA + Reviewer Regression Guards
// ---------------------------------------------------------------------------

test("Unified UI 8: openMultiModelRaceModal mounts popover overlay onto doc.body without HierarchyRequestError", async () => {
  const { win, doc, body } = createMiniDomEnv("light");
  await openMultiModelRaceModal(
    {
      win,
      call: async () => ({
        ok: true,
        action: "status",
        error: null,
        ledgerPath: "/tmp/races.json",
        config: {
          defaultIsolation: "worktree",
          defaultBranchPrefix: "race",
          maxContenders: 6,
          showNewWorkspaceTrigger: true,
          attachToParentByDefault: true,
        },
        gitContext: null,
        profiles: [],
        projects: [],
        races: [],
        totalRaces: 0,
        activeRaces: 0,
        preview: null,
        launchedRace: null,
        archiveResult: null,
      }),
      getLocale: () => "en",
    },
    { initialTab: "launch" },
  );
  const overlay = doc.getElementById("paseo-finder-multi-race-overlay") as MiniElement | null;
  assert.ok(overlay, "race modal overlay must be mounted in DOM");
  assert.equal(overlay.parentElement, body, "overlay must be appended to doc.body");
  assert.equal(overlay.popoverShown, true, "overlay must open as top-layer popover");
});

test("Unified UI 9: model tags keep flex-shrink:0 and WCAG AA >= 4.5:1 across Light & Dark; clear target is 24px and restore Archive stays hidden/non-clickable when idle", () => {
  const { doc } = createMiniDomEnv("light");
  const sameModel = compareSessionBrands(
    { provider: "antigravity", model: "gemini-4-neon-xhigh" },
    { provider: "antigravity", model: "gemini-4-neon-high" },
  );
  const sameBrandDiff = compareSessionBrands(
    { provider: "antigravity", model: "gemini-4-hydrogen-high" },
    { provider: "antigravity", model: "gemini-4-neon-xhigh" },
  );
  const crossBrand = compareSessionBrands(
    { provider: "claude", model: "claude-opus-5-5-high" },
    { provider: "antigravity", model: "gemini-4-neon-xhigh" },
  );

  for (const theme of [PASEO_THEMES.light, PASEO_THEMES.dark]) {
    // 1. Same model (`Neon`) on transparent tag over sidebar surface
    const neonTag = createCompactModelTagElement(doc, {
      comparison: sameModel,
      mode: "always",
      tokens: theme,
    }) as unknown as MiniElement;
    assert.ok(neonTag);
    assert.equal(neonTag.style.flex, "0 0 auto");
    assert.equal(neonTag.style.flexShrink, "0");
    assert.ok(
      wcagContrastRatio(neonTag.style.color, theme.surfaceSidebar) >= MODEL_BRAND_MIN_CONTRAST,
      `${theme.name} Neon tag contrast (${neonTag.style.color} on ${theme.surfaceSidebar}) must be >= 4.5`,
    );

    // 2. Same brand different model (`Hydrogen`) on surface2
    const hydroTag = createCompactModelTagElement(doc, {
      comparison: sameBrandDiff,
      mode: "always",
      tokens: theme,
    }) as unknown as MiniElement;
    assert.ok(hydroTag);
    assert.equal(hydroTag.style.flexShrink, "0");
    assert.ok(
      wcagContrastRatio(hydroTag.style.color, theme.surface2) >= MODEL_BRAND_MIN_CONTRAST,
      `${theme.name} Hydrogen tag contrast (${hydroTag.style.color} on ${theme.surface2}) must be >= 4.5`,
    );

    // 3. Cross brand (`Opus 5.5`) on surface2
    const opusTag = createCompactModelTagElement(doc, {
      comparison: crossBrand,
      mode: "always",
      tokens: theme,
    }) as unknown as MiniElement;
    assert.ok(opusTag);
    assert.ok(
      wcagContrastRatio(opusTag.style.color, theme.surface2) >= MODEL_BRAND_MIN_CONTRAST,
      `${theme.name} Opus 5.5 tag contrast (${opusTag.style.color} on ${theme.surface2}) must be >= 4.5`,
    );

    // 4. Restore row muted text contrast (resting AND hover surfaces >= 4.6:1) + 24px clear button + hidden/non-clickable restore Archive
    const palette = pickSidebarTreeThemePalette(theme);
    const css = buildSidebarTreePrimitivesCss(palette);
    const restoreColor = resolveRestoreRowTextColor(palette);
    for (const surface of [theme.surfaceSidebar, theme.surfaceSidebarHover, theme.surface2]) {
      assert.ok(
        wcagContrastRatio(restoreColor, surface) >= 4.6,
        `${theme.name} restore row contrast (${restoreColor} on ${surface}) must be >= 4.6`,
      );
    }
    assert.ok(
      wcagContrastRatio(resolveAccessibleMutedColor(theme, theme.surfaceSidebar), theme.surfaceSidebar) >=
        MODEL_BRAND_MIN_CONTRAST,
    );
    assert.match(css, /\.pff-row \.pff-clear-btn\{[^}]*width:24px;height:24px;/);
    assert.match(
      css,
      /\.pff-restore-archive-btn,\.pff-restore-archive\{[^}]*visibility:hidden;pointer-events:none;opacity:0;/,
    );
  }
});

test("Unified UI 10: restore-row Archive scopes strictly to targetAgentIds and runs dryRun:true before confirming dryRun:false", async () => {
  const { win, doc, body } = createMiniDomEnv("light");
  mountParentSidebarRow(body, "srv_1", "wks_parent");

  const rpcCalls: Array<Record<string, unknown>> = [];
  let confirmPrompt = "";
  win.confirm = (msg: string) => {
    confirmPrompt = msg;
    return true;
  };

  const store = {
    getState: () => ({
      sessions: {
        srv_1: {
          agents: new Map([
            ["p1", { id: "p1", workspaceId: "wks_parent", title: "Parent", status: "idle" }],
            [
              "c_dismissed",
              {
                id: "c_dismissed",
                workspaceId: "wks_parent",
                parentAgentId: "p1",
                title: "Cleared Sibling",
                provider: "antigravity",
                model: "gemini-4-hydrogen",
                status: "idle",
              },
            ],
            [
              "c_visible",
              {
                id: "c_visible",
                workspaceId: "wks_parent",
                parentAgentId: "p1",
                title: "Visible Sibling",
                provider: "claude",
                model: "claude-opus-5-5",
                status: "idle",
              },
            ],
          ]),
          workspaces: new Map([["wks_parent", { id: "wks_parent", title: "Parent" }]]),
        },
      },
    }),
  };

  const handle = installSidebarChildSessions(doc, {
    win,
    storeOverride: store as never,
    getLocale: () => "en",
    manageChildSessions: async (input) => {
      rpcCalls.push(input as unknown as Record<string, unknown>);
      return {
        ok: true,
        action: input.action,
        dryRun: Boolean(input.dryRun),
        parentAgentIds: ["p1"],
        parentWorkspaceId: "wks_parent",
        archived: [
          {
            agentId: "c_dismissed",
            workspaceId: "wks_parent",
            title: "Cleared Sibling",
            mode: "agent",
            modeReason: "same_workspace_as_parent",
            via: "parent-label",
            provider: "antigravity",
            model: "gemini-4-hydrogen",
            archivedAt: input.dryRun ? null : "2026-12-14T00:10:00.000Z",
            verified: !input.dryRun,
          },
        ],
        skipped: [],
        errors: [],
        children: [],
        summary: "Archived 1 child",
      };
    },
  });
  handle.renderNow();

  // Soft-clear only c_dismissed; c_visible remains visible
  const dismissedRow = doc.querySelector(
    `[data-testid="${TAB_ROW_TESTID}"][data-agent-id="c_dismissed"]`,
  ) as MiniElement;
  const clearBtn = dismissedRow.querySelector(
    `[data-testid="${CHILD_ROW_CLEAR_BTN_TESTID}"]`,
  ) as MiniElement;
  clearBtn.dispatchClick();

  const archiveBtn = doc.querySelector(
    `[data-testid="${CLEARED_ARCHIVE_BTN_TESTID}"]`,
  ) as MiniElement | null;
  assert.ok(archiveBtn, "restore row renders scoped Archive button");
  archiveBtn.dispatchClick();
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(rpcCalls.length, 2, "must run dryRun:true then confirmed dryRun:false");
  assert.deepEqual(rpcCalls[0], {
    action: "archive_finished",
    parentWorkspaceId: "wks_parent",
    targetAgentIds: ["c_dismissed"],
    dryRun: true,
  });
  assert.deepEqual(rpcCalls[1], {
    action: "archive_finished",
    parentWorkspaceId: "wks_parent",
    targetAgentIds: ["c_dismissed"],
    dryRun: false,
  });
  assert.match(confirmPrompt, /Cleared Sibling/);

  handle();
});

test("Unified UI 11: Check placement returns status='skipped' when sidebar has 0 rows and fails on clipped model badges", () => {
  // 1. Empty view (Settings page with 0 sidebar rows) must NOT return false-green PASS
  const emptyEnv = createMiniDomEnv("light");
  const emptyChecks = runSidebarChildSessionsSelfTest(emptyEnv.doc);
  for (const name of ["model-icons", "model-badges", "race-linkage", "group-lights"]) {
    const check = emptyChecks.find((c) => c.name === name);
    assert.ok(check, `${name} check present`);
    assert.equal(check.status, "skipped", `${name} must be skipped on 0-row view`);
    assert.equal(check.ok, false, `${name} must not report false-green ok:true on 0-row view`);
  }

  // 2. Clipped badge (scrollWidth > clientWidth + 1) must FAIL
  const { win, doc, body } = createMiniDomEnv("light");
  mountParentSidebarRow(body, "srv_1", "wks_parent");
  const store = {
    getState: () => ({
      sessions: {
        srv_1: {
          agents: new Map([
            ["p1", { id: "p1", workspaceId: "wks_parent", title: "Parent", status: "idle" }],
            [
              "c1",
              {
                id: "c1",
                workspaceId: "wks_parent",
                parentAgentId: "p1",
                title: "Child",
                provider: "antigravity",
                model: "gemini-4-hydrogen",
                status: "idle",
              },
            ],
          ]),
          workspaces: new Map([["wks_parent", { id: "wks_parent", title: "Parent" }]]),
        },
      },
    }),
  };
  const handle = installSidebarChildSessions(doc, {
    win,
    storeOverride: store as never,
    getLocale: () => "en",
  });
  handle.renderNow();

  const tag = doc.querySelector(`[data-testid="${COMPACT_MODEL_TAG_TESTID}"]`) as MiniElement;
  assert.ok(tag);
  tag.clientWidth = 22;
  tag.scrollWidth = 54;
  const clippedChecks = runSidebarChildSessionsSelfTest(doc);
  const clippedBadgeCheck = clippedChecks.find((c) => c.name === "model-badges");
  assert.ok(clippedBadgeCheck);
  assert.equal(clippedBadgeCheck.status, "fail");
  assert.equal(clippedBadgeCheck.ok, false);
  assert.match(clippedBadgeCheck.detail, /clipped model tag/);

  handle();
});

test("Unified UI 12: clearing an error child records lastActivityAtClearMs and stays cleared until new activity arrives", () => {
  const { win, doc, body } = createMiniDomEnv("light");
  mountParentSidebarRow(body, "srv_1", "wks_parent");

  const errorChild = {
    id: "c_err",
    workspaceId: "wks_parent",
    parentAgentId: "p1",
    title: "Failed Sub",
    provider: "antigravity",
    model: "gemini-4-hydrogen",
    status: "idle",
    requiresAttention: true,
    attentionReason: "error",
    lastActivityAt: null as string | null,
  };
  const store = {
    getState: () => ({
      sessions: {
        srv_1: {
          agents: new Map<string, any>([
            ["p1", { id: "p1", workspaceId: "wks_parent", title: "Parent", status: "idle" }],
            ["c_err", { ...errorChild }],
          ]),
          workspaces: new Map([["wks_parent", { id: "wks_parent", title: "Parent" }]]),
        },
      },
    }),
  };
  const handle = installSidebarChildSessions(doc, {
    win,
    storeOverride: store as never,
    getLocale: () => "en",
  });
  handle.renderNow();

  const clearBtn = doc.querySelector(`[data-testid="${CHILD_ROW_CLEAR_BTN_TESTID}"]`) as MiniElement;
  assert.ok(clearBtn, "error child is clearable");
  clearBtn.dispatchClick();

  const entry = readDismissedChildrenState(win).entries["c_err"];
  assert.ok(entry, "error child persisted in dismissed store");
  assert.equal(typeof entry.lastActivityAtClearMs, "number", "lastActivityAtClearMs must be non-null");

  // Re-render without new activity: error row stays cleared (no infinite bounce-back)
  handle.renderNow();
  assert.equal(doc.querySelectorAll(`[data-testid="${TAB_ROW_TESTID}"]`).length, 0);

  // New error activity after clear time wakes the row back up
  errorChild.lastActivityAt = new Date((entry.lastActivityAtClearMs ?? Date.now()) + 10_000).toISOString();
  handle.renderNow();
  assert.equal(doc.querySelectorAll(`[data-testid="${TAB_ROW_TESTID}"]`).length, 1);

  handle();
});

test("Unified UI 13: batch archive fails closed without win.confirm, pins dry-run IDs against TOCTOU, and markSubagentsArchivedForAgent syncs unified store", async () => {
  // 1. Fail-closed when win.confirm is missing (N3) + TOCTOU pinning when confirm is present (N4)
  const { win, doc, body } = createMiniDomEnv("light");
  mountParentSidebarRow(body, "srv_1", "wks_parent");

  const rpcCalls: Array<Record<string, unknown>> = [];
  const toasts: Array<{ msg: string; variant?: string }> = [];
  const store = {
    getState: () => ({
      sessions: {
        srv_1: {
          agents: new Map([
            ["p1", { id: "p1", workspaceId: "wks_parent", title: "Parent", status: "idle" }],
            ["c1", { id: "c1", workspaceId: "wks_parent", parentAgentId: "p1", title: "Sub 1", status: "idle" }],
            ["c2", { id: "c2", workspaceId: "wks_parent", parentAgentId: "p1", title: "Sub 2", status: "idle" }],
          ]),
          workspaces: new Map([["wks_parent", { id: "wks_parent", title: "Parent" }]]),
        },
      },
    }),
  };

  const handle = installSidebarChildSessions(doc, {
    win,
    storeOverride: store as never,
    getLocale: () => "en",
    showToast: (msg, opts) => toasts.push({ msg, variant: opts?.variant }),
    manageChildSessions: async (input) => {
      rpcCalls.push(input as unknown as Record<string, unknown>);
      return {
        ok: true,
        action: input.action,
        dryRun: Boolean(input.dryRun),
        parentAgentIds: ["p1"],
        parentWorkspaceId: "wks_parent",
        // Dry-run approves ONLY c1 (c2 skipped as finished_unread)
        archived: [
          {
            agentId: "c1",
            workspaceId: "wks_parent",
            title: "Sub 1",
            mode: "agent",
            modeReason: "same_workspace_as_parent",
            via: "parent-label",
            provider: null,
            model: null,
            archivedAt: input.dryRun ? null : "2026-12-14T00:10:00.000Z",
            verified: !input.dryRun,
          },
        ],
        skipped: [
          { agentId: "c2", workspaceId: "wks_parent", title: "Sub 2", reason: "finished_unread" },
        ],
        errors: [],
        children: [],
        summary: "1 archived, 1 skipped",
      };
    },
  });
  handle.renderNow();

  // Clear both c1 and c2
  for (const id of ["c1", "c2"]) {
    const row = doc.querySelector(`[data-testid="${TAB_ROW_TESTID}"][data-agent-id="${id}"]`) as MiniElement;
    (row.querySelector(`[data-testid="${CHILD_ROW_CLEAR_BTN_TESTID}"]`) as MiniElement).dispatchClick();
  }

  // Case A: win.confirm missing -> fail closed (only dryRun:true runs, never dryRun:false)
  delete win.confirm;
  const archiveBtn = doc.querySelector(`[data-testid="${CLEARED_ARCHIVE_BTN_TESTID}"]`) as MiniElement;
  archiveBtn.dispatchClick();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(rpcCalls.length, 1, "must stop after dryRun:true when win.confirm is missing");
  assert.equal(rpcCalls[0]!.dryRun, true);
  assert.ok(toasts.some((t) => t.variant === "error"), "must notify user that confirmation is unavailable");

  // Case B: win.confirm present -> final dryRun:false pins exact confirmed IDs (["c1"], NOT ["c1", "c2"])
  rpcCalls.length = 0;
  win.confirm = () => true;
  archiveBtn.dispatchClick();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(rpcCalls.length, 2);
  assert.deepEqual(rpcCalls[0]!.targetAgentIds, ["c1", "c2"]);
  assert.deepEqual(rpcCalls[1], {
    action: "archive_finished",
    parentWorkspaceId: "wks_parent",
    targetAgentIds: ["c1"],
    dryRun: false,
  });

  handle();

  // 2. markSubagentsArchivedForAgent syncs unified soft-clear store (N1)
  const env2 = createMiniDomEnv("light");
  markSubagentsArchivedForAgent("parent-1", ["vec-subagent:sub-abc"], env2.win);
  const synced = readDismissedChildrenState(env2.win).entries["sub-abc"];
  assert.ok(synced, "markSubagentsArchivedForAgent must populate unified dismissed store");
  assert.equal(synced.kind, "internal-subagent");
  assert.equal(typeof synced.lastActivityAtClearMs, "number");
});
