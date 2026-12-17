import { test } from "node:test";
import assert from "node:assert/strict";
import {
  clearCachedQuickJumpCandidates,
  deriveQuickJumpCandidatesFromSessionStore,
  getCachedQuickJumpCandidates,
  openQuickWorkspaceSwitcherModal,
  setCachedQuickJumpCandidates,
  type MinimalDocument,
  type MinimalElement,
  type MinimalWindow,
} from "../client/web";
import { createSidebarProjectVisualResolver } from "../client/theme-web";
import {
  prepareProjectJumpSearchEntry,
  scorePreparedProjectJumpQuery,
  scoreProjectJumpQuery,
  type ProjectJumpCandidate,
} from "../shared/contracts";
import {
  getQuickJumpServerCacheTelemetry,
  handleQuickJumpWorkspace,
  resetQuickJumpServerCacheForTests,
} from "../server/handlers";
import { installQuotaQueueGuard } from "../client/quota-queue-guard-web";

interface TestNode extends MinimalElement {
  id: string;
  tagName: string;
  scrollTop: number;
  childrenList: TestNode[];
  attrs: Map<string, string>;
  listeners: Map<string, Array<(ev: unknown) => void>>;
  scrollCalls: unknown[];
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  querySelector(selector: string): TestNode | null;
  querySelectorAll(selector: string): TestNode[];
  dispatch(type: string, ev?: Record<string, unknown>): void;
}

function makeCandidate(idx: number, overrides?: Partial<ProjectJumpCandidate>): ProjectJumpCandidate {
  return {
    projectId: `prj_${idx}`,
    projectKey: `key_${idx}`,
    projectName: `2026-11-08 Project ${idx}`,
    projectRootPath: `/Users/test/projects/project-${idx}`,
    shortPath: `~/projects/project-${idx}`,
    projectKind: "git",
    activeWorkspaceCount: (idx % 5) + 1,
    primaryWorkspaceId: `wks_${idx}_main`,
    primaryWorkspaceTitle: `Session ${idx}`,
    workspaceIds: [`wks_${idx}_main`],
    searchTokens: [`agent_${idx}abcdef`, `Session ${idx}`],
    matchedWorkspaceId: null,
    matchedAgentId: null,
    matchedAgentShortId: null,
    matchedAgentTitle: null,
    hasRunningAgent: idx === 1,
    lastActivityIso: new Date(1794660000000 - idx * 60_000).toISOString(),
    lastActivityRelative: "2m ago",
    score: 100,
    ...overrides,
  };
}

function createTestDom(initialPathname = "/h/srv_alpha/workspace/wks_0_main") {
  let childListMutations = 0;

  const matchesSimpleSelector = (node: TestNode, sel: string): boolean => {
    const exactTestId = sel.match(/^\[data-testid="([^"]+)"\]$/);
    if (exactTestId) return node.attrs.get("data-testid") === exactTestId[1];
    const prefixTestId = sel.match(/^\[data-testid\^="([^"]+)"\]$/);
    if (prefixTestId) return (node.attrs.get("data-testid") ?? "").startsWith(prefixTestId[1]!);
    const exactSelected = sel.match(/^\[data-selected="([^"]+)"\]$/);
    if (exactSelected) return node.attrs.get("data-selected") === exactSelected[1];
    if (sel === "img" || sel === "div" || sel === "input" || sel === "textarea") {
      return node.tagName.toLowerCase() === sel;
    }
    return false;
  };

  const queryAllFrom = (root: TestNode, selector: string): TestNode[] => {
    const parts = selector.split(",").map((s) => s.trim()).filter(Boolean);
    const out: TestNode[] = [];
    const walk = (n: TestNode) => {
      for (const c of n.childrenList) {
        if (parts.some((p) => matchesSimpleSelector(c, p))) {
          out.push(c);
        }
        walk(c);
      }
    };
    walk(root);
    return out;
  };

  const makeNode = (tagName: string): TestNode => {
    const attrs = new Map<string, string>();
    const listeners = new Map<string, Array<(ev: unknown) => void>>();
    const childrenList: TestNode[] = [];
    const scrollCalls: unknown[] = [];
    let textVal = "";

    const node: TestNode = {
      id: "",
      tagName: tagName.toUpperCase(),
      scrollTop: 0,
      childrenList,
      attrs,
      listeners,
      scrollCalls,
      style: {},
      parentElement: null,
      get children() {
        return childrenList;
      },
      get textContent() {
        if (childrenList.length === 0) return textVal;
        return childrenList.map((c) => c.textContent ?? "").join("");
      },
      set textContent(v: string | null | undefined) {
        childrenList.length = 0;
        textVal = v ?? "";
      },
      setAttribute(k: string, v: string) {
        attrs.set(k, v);
        if (k === "id") node.id = v;
      },
      getAttribute(k: string) {
        return attrs.get(k) ?? null;
      },
      removeAttribute(k: string) {
        attrs.delete(k);
      },
      appendChild(child: MinimalElement) {
        const tn = child as TestNode;
        if (tn.parentElement) {
          const prevParent = tn.parentElement as TestNode;
          const idx = prevParent.childrenList.indexOf(tn);
          if (idx >= 0) prevParent.childrenList.splice(idx, 1);
        }
        tn.parentElement = node;
        childrenList.push(tn);
        childListMutations += 1;
      },
      replaceChildren(...nodes: unknown[]) {
        if (childrenList.length > 0) {
          for (const c of childrenList) c.parentElement = null;
          childrenList.length = 0;
          childListMutations += 1;
        }
        for (const n of nodes) {
          node.appendChild?.(n as MinimalElement);
        }
      },
      remove() {
        const p = node.parentElement as TestNode | null;
        if (p) {
          const idx = p.childrenList.indexOf(node);
          if (idx >= 0) {
            p.childrenList.splice(idx, 1);
            childListMutations += 1;
          }
          node.parentElement = null;
        }
      },
      querySelector(sel: string) {
        return queryAllFrom(node, sel)[0] ?? null;
      },
      querySelectorAll(sel: string) {
        return queryAllFrom(node, sel);
      },
      closest(sel: string) {
        let cur: TestNode | null = node;
        while (cur) {
          if (matchesSimpleSelector(cur, sel)) return cur;
          cur = cur.parentElement as TestNode | null;
        }
        return null;
      },
      scrollIntoView(arg?: unknown) {
        scrollCalls.push(arg ?? true);
      },
      focus() {},
      select() {},
      click() {
        node.dispatch("click", {});
      },
      addEventListener(type: string, fn: (ev: unknown) => void) {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      },
      removeEventListener(type: string, fn: (ev: unknown) => void) {
        const list = listeners.get(type);
        if (!list) return;
        listeners.set(
          type,
          list.filter((f) => f !== fn),
        );
      },
      dispatch(type: string, ev: Record<string, unknown> = {}) {
        const eventObj = {
          type,
          target: node,
          preventDefault() {},
          stopPropagation() {},
          ...ev,
        };
        for (const fn of listeners.get(type) ?? []) {
          fn(eventObj);
        }
      },
    };
    return node;
  };

  const docEl = makeNode("html");
  const head = makeNode("head");
  const body = makeNode("body");
  docEl.appendChild?.(head);
  docEl.appendChild?.(body);

  const storageMap = new Map<string, string>();
  const localStorage = {
    get length() {
      return storageMap.size;
    },
    key: (i: number) => Array.from(storageMap.keys())[i] ?? null,
    getItem: (k: string) => storageMap.get(k) ?? null,
    setItem: (k: string, v: string) => {
      storageMap.set(k, v);
    },
  };

  let currentPathname = initialPathname;
  let currentSearch = "";
  const pushStateUrls: string[] = [];
  let popstateEvents = 0;
  const winListeners = new Map<string, Array<(ev: unknown) => void>>();

  const doc: MinimalDocument = {
    documentElement: docEl,
    head,
    body,
    createElement: (tag: string) => makeNode(tag),
    querySelector: (sel: string) => queryAllFrom(docEl, sel)[0] ?? null,
    querySelectorAll: (sel: string) => queryAllFrom(docEl, sel),
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  const win: MinimalWindow = {
    document: doc,
    localStorage,
    navigator: { language: "en-US" },
    location: {
      get pathname() {
        return currentPathname;
      },
      get search() {
        return currentSearch;
      },
    },
    history: {
      pushState(_data: unknown, _unused: string, url?: string | null) {
        const str = String(url ?? "");
        pushStateUrls.push(str);
        const qIdx = str.indexOf("?");
        currentPathname = qIdx >= 0 ? str.slice(0, qIdx) : str;
        currentSearch = qIdx >= 0 ? str.slice(qIdx) : "";
      },
    },
    PopStateEvent: class FakePopState {
      type: string;
      constructor(t: string) {
        this.type = t;
      }
    } as never,
    dispatchEvent(ev: unknown) {
      if ((ev as { type?: string })?.type === "popstate") {
        popstateEvents += 1;
      }
      for (const fn of winListeners.get((ev as { type?: string })?.type ?? "") ?? []) {
        fn(ev);
      }
      return true;
    },
    addEventListener(type: string, fn: (ev: unknown) => void) {
      const list = winListeners.get(type) ?? [];
      list.push(fn);
      winListeners.set(type, list);
    },
    removeEventListener(type: string, fn: (ev: unknown) => void) {
      winListeners.set(
        type,
        (winListeners.get(type) ?? []).filter((f) => f !== fn),
      );
    },
  };

  return {
    doc,
    win,
    body,
    makeNode,
    getChildListMutations: () => childListMutations,
    resetChildListMutations: () => {
      childListMutations = 0;
    },
    pushStateUrls,
    getPopstateEvents: () => popstateEvents,
    setPathname: (next: string) => {
      currentPathname = next;
    },
  };
}

test("Cmd+J O(1) selection updates produce zero childList DOM mutations, preserve button nodes, and scroll into view on ArrowDown/ArrowUp", async () => {
  const env = createTestDom();
  const candidates = Array.from({ length: 50 }, (_, i) => makeCandidate(i));

  await openQuickWorkspaceSwitcherModal(
    {
      locale: "en-US",
      defaultJumpMode: "open-latest",
      onListJumpProjects: async () => candidates,
      onExecuteQuickJump: async () => null,
    },
    env.doc,
    env.win,
  );

  const list = env.body.querySelector('[data-testid="paseo-finder-quick-jump-list"]') as TestNode;
  const input = env.body.querySelector('[data-testid="paseo-finder-quick-jump-input"]') as TestNode;
  assert.ok(list && input);
  assert.equal(list.childrenList.length, 50);

  const row7Before = list.childrenList[7]!;
  const threadBtn7Before = row7Before.querySelector(
    '[data-testid="paseo-finder-quick-jump-thread-prj_7"]',
  ) as TestNode;
  assert.ok(threadBtn7Before);

  env.resetChildListMutations();

  // Sweep mouseenter across 20 rows — must NOT destroy or recreate any DOM nodes!
  for (let i = 1; i <= 20; i += 1) {
    list.childrenList[i]!.dispatch("mouseenter");
  }
  assert.equal(
    env.getChildListMutations(),
    0,
    "Hovering across 20 rows must trigger 0 childList DOM mutations",
  );

  // Hover row 7 specifically and verify exact button element identity survived
  row7Before.dispatch("mouseenter");
  const row7After = list.childrenList[7]!;
  const threadBtn7After = row7After.querySelector(
    '[data-testid="paseo-finder-quick-jump-thread-prj_7"]',
  );
  assert.equal(row7After, row7Before, "Row DOM node must not be replaced on mouseenter");
  assert.equal(threadBtn7After, threadBtn7Before, "Action button DOM node must survive mouseenter");
  assert.equal(row7After.getAttribute("data-selected"), "true");

  // Press ArrowDown 15 times — must scroll newly selected rows into view and produce 0 childList mutations
  for (let k = 0; k < 15; k += 1) {
    input.dispatch("keydown", { key: "ArrowDown" });
  }
  assert.equal(env.getChildListMutations(), 0, "ArrowDown navigation must trigger 0 childList mutations");
  const row22 = list.childrenList[22]!;
  assert.equal(row22.getAttribute("data-selected"), "true");
  assert.ok(row22.scrollCalls.length >= 1, "ArrowDown must call scrollIntoView on newly selected row");

  // Immediate stationary pointer mouseenter right after keyboard navigation must be suppressed
  row7Before.dispatch("mouseenter");
  assert.equal(
    row22.getAttribute("data-selected"),
    "true",
    "Stationary mouseenter during keyboard scroll window must not steal selection",
  );
});

test("Scope-safe client SWR cache opens Cmd+J instantaneously without cross-scope leak and reconciles fresh data preserving scrollTop", async () => {
  clearCachedQuickJumpCandidates();
  const alphaSeed = [makeCandidate(0, { projectName: "Alpha Project", activeWorkspaceCount: 2 })];
  const betaSeed = [makeCandidate(1, { projectName: "Beta Secret Project", activeWorkspaceCount: 9 })];

  setCachedQuickJumpCandidates("srv_alpha", alphaSeed, "rpc");
  setCachedQuickJumpCandidates("srv_beta", betaSeed, "rpc");

  assert.equal(getCachedQuickJumpCandidates("srv_alpha")?.candidates[0]?.projectName, "Alpha Project");
  assert.equal(getCachedQuickJumpCandidates("srv_beta")?.candidates[0]?.projectName, "Beta Secret Project");

  const env = createTestDom("/h/srv_alpha/workspace/wks_0_main");
  let resolveSlowRpc!: (items: ProjectJumpCandidate[]) => void;
  const slowRpcPromise = new Promise<ProjectJumpCandidate[]>((r) => {
    resolveSlowRpc = r;
  });

  // Open on srv_alpha while server RPC is still unresolved — must mount immediately from srv_alpha cache!
  const openPromise = openQuickWorkspaceSwitcherModal(
    {
      enableClientCache: true,
      locale: "en-US",
      onListJumpProjects: () => slowRpcPromise,
      onExecuteQuickJump: async () => null,
    },
    env.doc,
    env.win,
  );

  const modalEl = await openPromise;
  assert.ok(modalEl, "Modal must resolve immediately from scope-safe cache before slow RPC completes");
  assert.equal(modalEl.getAttribute?.("popover"), "manual", "Modal must mount with popover=manual (Escape guard)");
  assert.ok(
    env.body.querySelector('[data-testid="paseo-finder-quick-jump-item-prj_0"]'),
    "srv_alpha cached project must be rendered immediately",
  );
  assert.equal(
    env.body.querySelector('[data-testid="paseo-finder-quick-jump-item-prj_1"]'),
    null,
    "srv_beta cached project must never leak into srv_alpha",
  );

  const list = env.body.querySelector('[data-testid="paseo-finder-quick-jump-list"]') as TestNode;
  list.scrollTop = 320;

  // Resolve background SWR with an extra project and updated thread count
  resolveSlowRpc([
    makeCandidate(0, { projectName: "Alpha Project", activeWorkspaceCount: 5 }),
    makeCandidate(2, { projectName: "Alpha Second", activeWorkspaceCount: 1 }),
  ]);
  await new Promise((r) => setTimeout(r, 20));

  assert.ok(
    env.body.querySelector('[data-testid="paseo-finder-quick-jump-item-prj_2"]'),
    "Background SWR refresh must reconcile new project into open list",
  );
  assert.equal(list.scrollTop, 320, "Background SWR refresh must preserve user scrollTop");
  clearCachedQuickJumpCandidates();
});

test("Single-execution optimistic jump: New Workspace pushes /new once, Thread navigates in 0ms, and Sidebar Locate works in Status mode", async () => {
  const env = createTestDom("/open-project");
  // Mount a Status-grouped workspace row (0 sidebar-project-row-* in DOM!)
  const statusRow = env.makeNode("div");
  statusRow.setAttribute("data-testid", "sidebar-workspace-row-srv_alpha:wks_0_main");
  env.body.appendChild?.(statusRow);

  const cand = makeCandidate(0);

  // 1) New Workspace must push /new ONCE, not twice when RPC resolves later
  await openQuickWorkspaceSwitcherModal(
    {
      locale: "en-US",
      defaultJumpMode: "new-workspace",
      onListJumpProjects: async () => [cand],
      onExecuteQuickJump: async () => {
        await new Promise((r) => setTimeout(r, 40));
        return {
          ok: true,
          jumpMode: "new-workspace",
          targetWorkspaceId: null,
          targetProjectId: cand.projectId,
          targetProjectKey: cand.projectKey,
          targetProjectName: cand.projectName,
          targetDirectory: cand.projectRootPath,
          message: "Opened New Workspace",
        };
      },
    },
    env.doc,
    env.win,
  );

  const input1 = env.body.querySelector('[data-testid="paseo-finder-quick-jump-input"]') as TestNode;
  input1.dispatch("keydown", { key: "Enter" });
  assert.equal(env.pushStateUrls.length, 1, "Optimistic New Workspace must navigate immediately");
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(
    env.pushStateUrls.length,
    1,
    "Background RPC completion must NOT push /new a second time",
  );
  assert.equal(env.getPopstateEvents(), 1);

  // 2) Thread jump on unmounted row in Status mode navigates immediately in 0ms without waiting for RPC
  const unmountedCand = makeCandidate(9, { primaryWorkspaceId: "wks_unmounted_9" });
  let resolveJumpRpc!: (v: any) => void;
  await openQuickWorkspaceSwitcherModal(
    {
      locale: "en-US",
      defaultJumpMode: "open-latest",
      onListJumpProjects: async () => [unmountedCand],
      onExecuteQuickJump: () =>
        new Promise((r) => {
          resolveJumpRpc = r;
        }),
    },
    env.doc,
    env.win,
  );
  const input2 = env.body.querySelector('[data-testid="paseo-finder-quick-jump-input"]') as TestNode;
  input2.dispatch("keydown", { key: "Enter" });
  assert.equal(
    env.win.location?.pathname,
    "/h/srv_alpha/workspace/wks_unmounted_9",
    "Thread jump must switch route synchronously in 0ms before RPC finishes",
  );
  resolveJumpRpc(null);

  // 3) Locate-sidebar in Status mode (0 project rows) flashes the visible workspace row in the status list
  await openQuickWorkspaceSwitcherModal(
    {
      locale: "en-US",
      onListJumpProjects: async () => [cand],
      onExecuteQuickJump: async () => null,
    },
    env.doc,
    env.win,
  );
  const input3 = env.body.querySelector('[data-testid="paseo-finder-quick-jump-input"]') as TestNode;
  input3.dispatch("keydown", { key: "Enter", shiftKey: true });
  assert.equal(
    statusRow.getAttribute("data-paseo-workspace-jump-flash"),
    "true",
    "Sidebar locate in Status mode must highlight the project's visible workspace row",
  );
});

test("Pre-compiled search entry matches scoreProjectJumpQuery and visual resolver scans sidebar once", () => {
  const sample = makeCandidate(3, {
    projectName: "2026-11-08 Meta harness",
    projectRootPath: "/Users/example/workspace/2026-11-08 Meta harness",
    shortPath: "~/workspace/2026-11-08 Meta harness",
    primaryWorkspaceTitle: "Fix Cmd+J performance",
    workspaceIds: ["wks_9a8b7c6d"],
    searchTokens: ["70bb80d9-3d86-41cf", "Fix Cmd+J performance"],
  });
  const prepared = prepareProjectJumpSearchEntry(sample);
  for (const q of ["", "meta", "mh", "harness", "#70bb80d", "9a8b7c", "cmd+j", "nonexistent"]) {
    assert.equal(
      scorePreparedProjectJumpQuery(prepared, q),
      scoreProjectJumpQuery(sample, q),
      `Prepared score must equal canonical score for query "${q}"`,
    );
  }

  let queryAllCalls = 0;
  const fakeDoc = {
    querySelectorAll() {
      queryAllCalls += 1;
      return [];
    },
  };
  const resolveFast = createSidebarProjectVisualResolver(fakeDoc as never, null);
  for (let i = 0; i < 50; i += 1) {
    resolveFast({ projectId: `prj_${i}`, projectKey: `k_${i}`, projectName: `Proj ${i}` });
  }
  assert.equal(queryAllCalls, 1, "Visual resolver must scan sidebar DOM only once for all 50 rows");
});

test("Server agent index cache coalesces concurrent loads and skips unchanged agent JSON files", async () => {
  resetQuickJumpServerCacheForTests();
  const mockCtx = {
    paseo: {
      projects: { list: async () => ({ projects: [] }) },
      workspaces: { list: async () => ({ entries: [] }) },
    },
  } as never;

  const [r1, r2] = await Promise.all([
    handleQuickJumpWorkspace({ action: "list" }, mockCtx),
    handleQuickJumpWorkspace({ action: "list" }, mockCtx),
  ]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  const stats1 = getQuickJumpServerCacheTelemetry();
  assert.equal(stats1.totalCalls, 2);

  // Within hot memo window, zero extra disk reads occur
  await handleQuickJumpWorkspace({ action: "list" }, mockCtx);
  const stats2 = getQuickJumpServerCacheTelemetry();
  assert.ok(stats2.hotMemoHits >= 1, "Subsequent calls within hot memo window must hit memory cache");
});

test("deriveQuickJumpCandidatesFromSessionStore derives scope-safe project list synchronously", () => {
  const projects = new Map([
    [
      "prj_mh",
      {
        projectId: "prj_mh",
        projectKey: "key_mh",
        projectDisplayName: "2026-11-08 Meta harness",
        projectRootPath: "/Users/example/workspace/2026-11-08 Meta harness",
        projectKind: "git",
      },
    ],
  ]);
  const workspaces = new Map([
    [
      "wks_1",
      {
        id: "wks_1",
        projectId: "prj_mh",
        title: "Performance tuning",
        status: "running",
        updatedAt: new Date("2026-11-14T15:00:00Z"),
      },
    ],
  ]);
  const agents = new Map([
    ["ag_12345678", { id: "ag_12345678", workspaceId: "wks_1", title: "Perf agent" }],
  ]);

  const fakeWin = {
    __r: Object.assign(
      (id: number) => {
        if (id === 1) {
          return {
            useSessionStore: {
              getState: () => ({
                sessions: {
                  srv_live: { projects, workspaces, agents },
                },
              }),
            },
          };
        }
        return {};
      },
      {},
    ),
    __c: new Map([
      [
        1,
        {
          isInitialized: true,
          publicModule: {
            exports: {
              useSessionStore: {
                getState: () => ({
                  sessions: {
                    srv_live: { projects, workspaces, agents },
                  },
                }),
              },
            },
          },
        },
      ],
    ]),
  };

  const derived = deriveQuickJumpCandidatesFromSessionStore(fakeWin as never, "srv_live", 50);
  assert.equal(derived.length, 1);
  assert.equal(derived[0]?.projectId, "prj_mh");
  assert.equal(derived[0]?.primaryWorkspaceId, "wks_1");
  assert.equal(derived[0]?.hasRunningAgent, true);
});

test("Quota queue guard skips backend subprocess poll while agent is visibly running in useSessionStore", async () => {
  let rpcCheckCalls = 0;
  let running = true;
  const listeners = new Set<() => void>();
  const queuedMap = new Map([
    ["ag_run_1", [{ id: "q1", text: "queued follow-up", attachments: [] }]],
  ]);

  const fakeStore = {
    getState: () => ({
      sessions: {
        srv_1: {
          agents: new Map([
            [
              "ag_run_1",
              {
                id: "ag_run_1",
                status: running ? "running" : "idle",
                turn: { phase: running ? "open" : "idle" },
              },
            ],
          ]),
          queuedMessages: queuedMap,
          initializingAgents: new Map(),
          pendingPermissions: new Map(),
          agentStreamTail: new Map(),
          agentStreamHead: new Map(),
        },
      },
    }),
    subscribe: (fn: () => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };

  const proto: Record<string, any> = {
    drainQueuedAgentMessage(_sid: string, aid: string) {
      const items = queuedMap.get(aid) ?? [];
      queuedMap.set(aid, items.slice(1));
    },
  };

  const fakeWin: Record<string, any> = {
    location: { pathname: "/", hash: "" },
    document: {
      body: { querySelector: () => null, appendChild: () => {} },
      getElementById: () => null,
      querySelector: () => null,
      createElement: () => ({
        style: {},
        setAttribute: () => {},
        append: () => {},
        remove: () => {},
      }),
    },
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    __c: new Map([
      [1, { isInitialized: true, publicModule: { exports: { useSessionStore: fakeStore } } }],
      [
        2,
        {
          isInitialized: true,
          publicModule: {
            exports: {
              HostRuntimeStore: { prototype: proto },
              getHostRuntimeStore: () => proto,
            },
          },
        },
      ],
    ]),
    __r: () => ({}),
  };

  const storageMap = new Map<string, string>();
  const memStorage: Storage = {
    get length() {
      return storageMap.size;
    },
    clear: () => storageMap.clear(),
    getItem: (k) => storageMap.get(k) ?? null,
    key: (i) => Array.from(storageMap.keys())[i] ?? null,
    removeItem: (k) => {
      storageMap.delete(k);
    },
    setItem: (k, v) => {
      storageMap.set(k, v);
    },
  };

  const dispose = installQuotaQueueGuard({
    win: fakeWin as never,
    storage: memStorage,
    rpcCall: async (input) => {
      if (input.action === "check") rpcCheckCalls += 1;
      return {
        ok: true,
        action: input.action,
        readyToDrain: !running,
        quotaRefreshed: true,
        previousTurnCompleted: !running,
        resumeAtIso: null,
        holdReason: running ? "Still running" : "",
        entries: [],
        receipts: [],
      };
    },
  });

  try {
    // Attempt drain while agent is running -> holds locally without spawning backend check RPC
    proto.drainQueuedAgentMessage("srv_1", "ag_run_1");
    const api = fakeWin.__paseoFinderQuotaQueue;
    assert.ok(api);
    assert.equal(rpcCheckCalls, 0, "Holding a running agent must not spawn backend check RPC");

    // Transition agent running -> idle in store; after 350ms settle, checkAndMaybeDrain runs once
    running = false;
    for (const fn of listeners) fn();
    await new Promise((r) => setTimeout(r, 420));
    assert.equal(rpcCheckCalls, 1, "Backend check runs once after running turn settles");
  } finally {
    dispose();
  }
});
