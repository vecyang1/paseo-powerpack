import assert from "node:assert/strict";
import test from "node:test";
import { pluginSettings } from "../shared/contracts";
import {
  PASEO_IDENTITY_BG_HEX,
  PASEO_IDENTITY_FG_DARK_HEX,
  PASEO_IDENTITY_FG_LIGHT_HEX,
} from "../shared/paseo-theme";
import {
  HEADER_LABELS_CONTAINER_TESTID,
  getHeaderLabelsStatus,
  installHeaderLabels,
  notifyHeaderLabelsUpdated,
  readHeaderLabelsPreferences,
  resolveHeaderLabelChips,
  runHeaderLabelsSelfTest,
  syncHeaderLabelsPreferences,
} from "../client/header-labels-web";
import {
  extractActiveWorkspaceHeaderProjectName,
  type MinimalDocument,
  type MinimalElement,
  type MinimalWindow,
} from "../client/web";

interface MockEl extends MinimalElement {
  tagName: string;
  id: string;
  textContent: string;
  children: MockEl[];
  parentElement: MockEl | null;
  attributes: Record<string, string>;
  listeners: Record<string, Array<(ev: unknown) => void>>;
  style: Record<string, string>;
  nextSibling: MockEl | null;
}

function createMockNode(tagName = "div"): MockEl {
  const attrs: Record<string, string> = {};
  const listeners: Record<string, Array<(ev: unknown) => void>> = {};
  const customProps: Record<string, string> = {};
  const styleObj: Record<string, string> = {};
  Object.defineProperty(styleObj, "setProperty", {
    enumerable: false,
    value: (name: string, value: string) => {
      customProps[name] = value;
    },
  });
  Object.defineProperty(styleObj, "getPropertyValue", {
    enumerable: false,
    value: (name: string) => customProps[name] ?? "",
  });

  let ownText = "";
  const node: MockEl = {
    tagName: tagName.toUpperCase(),
    id: "",
    get textContent(): string {
      if (node.children.length === 0) return ownText;
      return ownText + node.children.map((c) => c.textContent).join("");
    },
    set textContent(val: string) {
      ownText = String(val ?? "");
      for (const ch of node.children) ch.parentElement = null;
      node.children.length = 0;
    },
    children: [],
    parentElement: null,
    attributes: attrs,
    listeners,
    style: styleObj,
    get nextSibling(): MockEl | null {
      const parent = node.parentElement;
      if (!parent) return null;
      const idx = parent.children.indexOf(node);
      return idx >= 0 && idx + 1 < parent.children.length
        ? parent.children[idx + 1]!
        : null;
    },
    getAttribute(name: string) {
      if (name === "id" && node.id) return node.id;
      return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name]! : null;
    },
    setAttribute(name: string, value: string) {
      attrs[name] = String(value);
      if (name === "id") node.id = String(value);
    },
    removeAttribute(name: string) {
      delete attrs[name];
      if (name === "id") node.id = "";
    },
    appendChild(child: MinimalElement) {
      const c = child as MockEl;
      if (c.parentElement) {
        const oldIdx = c.parentElement.children.indexOf(c);
        if (oldIdx >= 0) c.parentElement.children.splice(oldIdx, 1);
      }
      c.parentElement = node;
      node.children.push(c);
      return child;
    },
    insertBefore(newNode: MinimalElement, refNode: MinimalElement | null) {
      const c = newNode as MockEl;
      if (c.parentElement) {
        const oldIdx = c.parentElement.children.indexOf(c);
        if (oldIdx >= 0) c.parentElement.children.splice(oldIdx, 1);
      }
      c.parentElement = node;
      if (!refNode) {
        node.children.push(c);
        return newNode;
      }
      const idx = node.children.indexOf(refNode as MockEl);
      if (idx === -1) {
        node.children.push(c);
      } else {
        node.children.splice(idx, 0, c);
      }
      return newNode;
    },
    replaceChildren(...nodes: MinimalElement[]) {
      for (const existing of node.children) {
        existing.parentElement = null;
      }
      node.children.length = 0;
      for (const n of nodes) {
        node.appendChild?.(n);
      }
    },
    remove() {
      const parent = node.parentElement;
      if (!parent) return;
      const idx = parent.children.indexOf(node);
      if (idx >= 0) parent.children.splice(idx, 1);
      node.parentElement = null;
    },
    addEventListener(type: string, cb: (ev: unknown) => void) {
      listeners[type] ??= [];
      listeners[type]!.push(cb);
    },
    removeEventListener(type: string, cb: (ev: unknown) => void) {
      listeners[type] = (listeners[type] ?? []).filter((fn) => fn !== cb);
    },
    querySelector(sel: string) {
      return (node.querySelectorAll?.(sel) ?? [])[0] ?? null;
    },
    querySelectorAll(sel: string) {
      const out: MockEl[] = [];
      const match = (el: MockEl): boolean => {
        if (sel.startsWith("#")) {
          return el.id === sel.slice(1) || el.getAttribute?.("id") === sel.slice(1);
        }
        const prefix = sel.match(/^\[([^\^$*=~\]]+)\^="([^"]*)"\]$/);
        if (prefix) {
          const val = el.getAttribute?.(prefix[1]!) ?? "";
          return val.startsWith(prefix[2]!);
        }
        const eq = sel.match(/^\[([^\^$*=~\]]+)="([^"]*)"\]$/);
        if (eq) {
          return el.getAttribute?.(eq[1]!) === eq[2];
        }
        return el.tagName.toLowerCase() === sel.toLowerCase();
      };
      const walk = (curr: MockEl) => {
        for (const ch of curr.children) {
          if (match(ch)) out.push(ch);
          walk(ch);
        }
      };
      walk(node);
      return out;
    },
    getBoundingClientRect() {
      return { left: 100, top: 20, right: 400, bottom: 48, width: 300, height: 28 };
    },
  };
  return node;
}

function createHarnessDom(options: {
  workspaceId: string;
  title: string;
  projectName?: string;
  assignedLabels: string[];
  catalog: Array<{ name: string; color: string }>;
  theme?: "light" | "dark";
}) {
  const storageMap = new Map<string, string>();
  storageMap.set(
    "paseo:app-settings",
    JSON.stringify({ theme: options.theme ?? "dark" }),
  );
  const localStorage = {
    get length() {
      return storageMap.size;
    },
    key: (index: number) => Array.from(storageMap.keys())[index] ?? null,
    getItem: (k: string) => storageMap.get(k) ?? null,
    setItem: (k: string, v: string) => {
      storageMap.set(k, v);
    },
  };

  const head = createMockNode("head");
  const body = createMockNode("body");
  const root = createMockNode("div");
  root.setAttribute?.("id", "root");
  body.appendChild?.(root);

  const headerGroup = createMockNode("div");
  const titleEl = createMockNode("div");
  titleEl.setAttribute?.("data-testid", "workspace-header-title");
  titleEl.textContent = options.title;
  headerGroup.appendChild?.(titleEl);

  if (options.projectName) {
    const projectRow = createMockNode("div");
    const subtitleEl = createMockNode("div");
    subtitleEl.setAttribute?.("data-testid", "workspace-header-subtitle");
    subtitleEl.textContent = options.projectName;
    projectRow.appendChild?.(subtitleEl);
    headerGroup.appendChild?.(projectRow);
  }
  root.appendChild?.(headerGroup);

  const doc: MinimalDocument = {
    head,
    body,
    documentElement: root,
    createElement: (tag: string) => createMockNode(tag),
    querySelector: (sel: string) => {
      if (sel.startsWith("#")) {
        return head.querySelector?.(sel) ?? body.querySelector?.(sel) ?? null;
      }
      return body.querySelector?.(sel) ?? null;
    },
    querySelectorAll: (sel: string) => [
      ...Array.from(head.querySelectorAll?.(sel) ?? []),
      ...Array.from(body.querySelectorAll?.(sel) ?? []),
    ],
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  let currentLabels = [...options.assignedLabels];
  let currentCatalog = [...options.catalog];
  const sessionSubs = new Set<() => void>();
  const labelSubs = new Set<() => void>();

  const useSessionStore = {
    getState: () => ({
      sessions: {
        local: {
          workspaces: new Map([
            [
              options.workspaceId,
              {
                id: options.workspaceId,
                labels: currentLabels,
              },
            ],
          ]),
        },
      },
    }),
    subscribe: (fn: () => void) => {
      sessionSubs.add(fn);
      return () => sessionSubs.delete(fn);
    },
  };

  const useWorkspaceLabels = {
    getState: () => ({
      hosts: {
        local: {
          labels: currentCatalog,
        },
      },
    }),
    subscribe: (fn: () => void) => {
      labelSubs.add(fn);
      return () => labelSubs.delete(fn);
    },
  };

  const metroMap = new Map<number, { isInitialized: boolean; publicModule: { exports: Record<string, unknown> } }>([
    [1, { isInitialized: true, publicModule: { exports: { useSessionStore } } }],
    [2, { isInitialized: true, publicModule: { exports: { useWorkspaceLabels } } }],
  ]);

  const winListeners: Record<string, Array<(ev: unknown) => void>> = {};
  const win: MinimalWindow & {
    __c?: unknown;
    getComputedStyle?: (el: MinimalElement) => { backgroundColor?: string };
  } = {
    document: doc,
    localStorage,
    __c: metroMap,
    location: { pathname: `/h/local/workspace/${options.workspaceId}` },
    innerWidth: 1280,
    innerHeight: 800,
    getComputedStyle: () => ({
      backgroundColor: options.theme === "light" ? "rgb(255, 255, 255)" : "rgb(24, 27, 26)",
    }),
    addEventListener: (type: string, cb: (ev: unknown) => void) => {
      winListeners[type] ??= [];
      winListeners[type]!.push(cb);
    },
    removeEventListener: (type: string, cb: (ev: unknown) => void) => {
      winListeners[type] = (winListeners[type] ?? []).filter((fn) => fn !== cb);
    },
    dispatchEvent: (ev: unknown) => {
      const type = (ev as { type?: string })?.type;
      if (!type) return false;
      for (const cb of winListeners[type] ?? []) cb(ev);
      return true;
    },
  };

  return {
    doc,
    win,
    head,
    body,
    headerGroup,
    titleEl,
    localStorage,
    setAssignedLabels(next: string[]) {
      currentLabels = [...next];
      for (const fn of sessionSubs) fn();
    },
    setCatalog(next: Array<{ name: string; color: string }>) {
      currentCatalog = [...next];
      for (const fn of labelSubs) fn();
    },
  };
}

test("1. pluginSettings defaults showWorkspaceLabelsInHeader=true and resolveHeaderLabelChips applies Paseo identity colors", () => {
  const defaults = pluginSettings.schema.parse({});
  assert.equal(defaults.showWorkspaceLabelsInHeader, true);

  const STAR_TAG = "\u2b50";
  const THINK_TAG = "\ud83e\udd14";
  const catalogByKey = new Map([
    [STAR_TAG, { name: STAR_TAG, color: "amber" as const }],
    ["feat", { name: "feat", color: "red" as const }],
    [THINK_TAG, { name: THINK_TAG, color: "violet" as const }],
  ]);

  const darkChips = resolveHeaderLabelChips({
    assignedLabels: [STAR_TAG, "feat", "FEAT", "custom"],
    catalogByKey,
    colorScheme: "dark",
  });
  assert.equal(darkChips.length, 3);
  assert.equal(darkChips[0]!.color, "amber");
  assert.equal(darkChips[0]!.bgHex, `${PASEO_IDENTITY_BG_HEX.amber}1a`);
  assert.equal(darkChips[0]!.fgHex, PASEO_IDENTITY_FG_DARK_HEX.amber);
  assert.equal(darkChips[1]!.color, "red");
  assert.equal(darkChips[2]!.name, "custom");

  const lightChips = resolveHeaderLabelChips({
    assignedLabels: [STAR_TAG],
    catalogByKey,
    colorScheme: "light",
  });
  assert.equal(lightChips[0]!.fgHex, PASEO_IDENTITY_FG_LIGHT_HEX.amber);
});

test("2. installHeaderLabels mounts pills right after workspace-header-title and before project subtitle without breaking project name extraction", () => {
  const STAR_TAG = "\u2b50";
  const THINK_TAG = "\ud83e\udd14";
  const harness = createHarnessDom({
    workspaceId: "wks_scrapling",
    title: "评估 Scrapling 爬虫库引入价值",
    projectName: "Workspace Hub",
    assignedLabels: [STAR_TAG, THINK_TAG, "feat"],
    catalog: [
      { name: STAR_TAG, color: "amber" },
      { name: THINK_TAG, color: "violet" },
      { name: "feat", color: "red" },
    ],
    theme: "dark",
  });

  let openedCount = 0;
  const dispose = installHeaderLabels({
    win: harness.win,
    doc: harness.doc,
    storage: harness.localStorage,
    getLocale: () => "zh-CN",
    onOpenLabelsBar: () => {
      openedCount += 1;
    },
  });

  try {
    // Child order in headerGroup must be: [0] title, [1] workspace-header-labels, [2] project row
    assert.equal(harness.headerGroup.children.length, 3);
    assert.equal(
      harness.headerGroup.children[0]!.getAttribute?.("data-testid"),
      "workspace-header-title",
    );
    const labelsContainer = harness.headerGroup.children[1]!;
    assert.equal(
      labelsContainer.getAttribute?.("data-testid"),
      HEADER_LABELS_CONTAINER_TESTID,
    );
    assert.equal(labelsContainer.children.length, 3);
    assert.equal(labelsContainer.children[0]!.textContent, STAR_TAG);
    assert.equal(labelsContainer.children[2]!.textContent, "feat");
    assert.equal(
      labelsContainer.children[2]!.getAttribute?.("data-label-color"),
      "red",
    );

    // Regression guard: project name extractor must skip our injected labels container
    assert.equal(
      extractActiveWorkspaceHeaderProjectName(harness.doc, harness.win),
      "Workspace Hub",
    );

    // Clicking or pressing Enter on a pill opens the labels bar and stops propagation
    let parentClicks = 0;
    harness.headerGroup.addEventListener?.("click", () => {
      parentClicks += 1;
    });
    const firstChip = labelsContainer.children[0]!;
    let stopped = false;
    for (const cb of firstChip.listeners.click ?? []) {
      cb({
        preventDefault: () => {},
        stopPropagation: () => {
          stopped = true;
        },
      });
    }
    assert.equal(openedCount, 1);
    assert.equal(stopped, true);
    assert.equal(parentClicks, 0);

    const status = getHeaderLabelsStatus();
    assert.equal(status.installed, true);
    assert.deepEqual(status.assignedLabels, [STAR_TAG, THINK_TAG, "feat"]);
    const selfTest = runHeaderLabelsSelfTest();
    assert.equal(selfTest.ok, true);
    assert.equal(selfTest.containerMounted, true);
    assert.equal(selfTest.chipCount, 3);
  } finally {
    dispose();
  }
});

test("3. Header tags react live to store changes, optimistic snapshots, untagged clean removal, and preference toggle", async () => {
  const harness = createHarnessDom({
    workspaceId: "wks_live",
    title: "Live Thread",
    projectName: "Meta harness",
    assignedLabels: [],
    catalog: [
      { name: "bug", color: "red" },
      { name: "shipped", color: "emerald" },
    ],
    theme: "light",
  });

  const dispose = installHeaderLabels({
    win: harness.win,
    doc: harness.doc,
    storage: harness.localStorage,
    getLocale: () => "en",
  });

  try {
    // Initially untagged -> zero extra DOM nodes
    assert.equal(
      harness.doc.querySelector?.(`[data-testid="${HEADER_LABELS_CONTAINER_TESTID}"]`),
      null,
    );

    // Optimistic snapshot immediately mounts pills
    notifyHeaderLabelsUpdated(
      {
        workspaceId: "wks_live",
        assignedLabels: ["bug"],
        catalog: [{ name: "bug", color: "red" }],
      },
      harness.win,
    );
    const mounted = harness.doc.querySelector?.(
      `[data-testid="${HEADER_LABELS_CONTAINER_TESTID}"]`,
    );
    assert.ok(mounted);
    assert.equal(mounted.children?.length, 1);
    assert.equal(mounted.children?.[0]?.textContent, "bug");

    // Store update adds a second label (debounced)
    harness.setAssignedLabels(["bug", "shipped"]);
    await new Promise((r) => setTimeout(r, 80));
    const mounted2 = harness.doc.querySelector?.(
      `[data-testid="${HEADER_LABELS_CONTAINER_TESTID}"]`,
    );
    assert.equal(mounted2?.children?.length, 2);

    // Turning setting off removes container cleanly
    syncHeaderLabelsPreferences(
      { enabled: false },
      harness.localStorage,
      harness.win,
    );
    assert.equal(readHeaderLabelsPreferences(harness.localStorage, harness.win).enabled, false);
    assert.equal(
      harness.doc.querySelector?.(`[data-testid="${HEADER_LABELS_CONTAINER_TESTID}"]`),
      null,
    );

    // Turning setting back on restores pills immediately
    syncHeaderLabelsPreferences(
      { enabled: true },
      harness.localStorage,
      harness.win,
    );
    const restored = harness.doc.querySelector?.(
      `[data-testid="${HEADER_LABELS_CONTAINER_TESTID}"]`,
    );
    assert.equal(restored?.children?.length, 2);

    // Unassigning all labels removes container cleanly
    harness.setAssignedLabels([]);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(
      harness.doc.querySelector?.(`[data-testid="${HEADER_LABELS_CONTAINER_TESTID}"]`),
      null,
    );
  } finally {
    dispose();
  }
});
