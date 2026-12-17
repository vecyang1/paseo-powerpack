import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import {
  buildHostWorkspacePathname,
  classifyScheduleRunSource,
  matchesScheduleFilter,
  matchesScheduleRunFilter,
  parseWorkspaceIdAndServerHint,
  tokenizeScheduleQuery,
} from "../shared/schedule-filter.ts";
import {
  decorateSchedulesDomOnDocument,
  getLastScheduleNavigationReceipt,
  isSelfInjectedMutationBatch,
  navigateToPaseoWorkspace,
  resetScheduleRunsCacheForTesting as resetClientScheduleCache,
  type MinimalScheduleDomDocument,
  type MinimalScheduleDomElement,
} from "../client/schedule-runs-web.ts";
import {
  handleInspectScheduleRuns,
  handleOpenScheduleRunSession,
  resetScheduleRunsCacheForTesting as resetServerScheduleCache,
} from "../server/schedule-runs-handlers.ts";

test("1. schedule-filter pure multi-token AND matching, facets, run sources, and route builder", () => {
  assert.deepEqual(tokenizeScheduleQuery("  外部轮子   radar  "), ["外部轮子", "radar"]);

  const wheelSched = {
    id: "068f4e5d",
    name: "AG · 外部轮子全自动侦察哨兵 (Autonomous Wheel Scout & Absorption Radar)",
    status: "active",
    standbySlug: "autonomous-wheel-radar",
    cronExpression: "25 8 * * *",
    timezone: "Asia/Shanghai",
    provider: "antigravity",
    model: "gemini-4-hydrogen-high",
    cwd: "/Users/example/knowledge-vault",
    promptPreview: "CAD-20261113-autonomous-wheel-radar",
    totalRuns: 14,
    failedRuns: 0,
    runningRuns: 0,
    lastRunStatus: "succeeded",
  };
  const failedSched = {
    id: "ff001122",
    name: "Inro IG Audit",
    status: "active",
    standbySlug: null,
    cronExpression: "35 10 * * 1",
    timezone: "Asia/Shanghai",
    provider: "claude",
    model: "claude-opus-5-5",
    cwd: "/Users/example/inro",
    totalRuns: 3,
    failedRuns: 1,
    runningRuns: 0,
    lastRunStatus: "failed",
  };
  const runningSched = {
    id: "aa998877",
    name: "Mac Speed Health",
    status: "active",
    totalRuns: 1,
    failedRuns: 0,
    runningRuns: 1,
    lastRunStatus: "running",
    domText: "Mac Speed Health knowledge vault",
  };

  // Multi-token AND strictly narrows
  assert.equal(matchesScheduleFilter(wheelSched, { query: "外部轮子" }), true);
  assert.equal(matchesScheduleFilter(wheelSched, { query: "wheel radar knowledge-vault" }), true);
  assert.equal(matchesScheduleFilter(wheelSched, { query: "wheel radar inro" }), false);
  assert.equal(matchesScheduleFilter(wheelSched, { query: "068f4e5d" }), true);
  assert.equal(matchesScheduleFilter(wheelSched, { query: "hydrogen" }), true);

  // Facets
  assert.equal(matchesScheduleFilter(wheelSched, { facet: "failed" }), false);
  assert.equal(matchesScheduleFilter(failedSched, { facet: "failed" }), true);
  assert.equal(matchesScheduleFilter(runningSched, { facet: "running" }), true);
  assert.equal(matchesScheduleFilter(wheelSched, { facet: "running" }), false);
  assert.equal(matchesScheduleFilter(wheelSched, { facet: "with-runs" }), true);

  // Run source classification (never falsely labels snapshots or archived runs as active)
  assert.equal(
    classifyScheduleRunSource({ id: "r1", workspaceId: "wks_1", isArchived: false }),
    "active-workspace",
  );
  assert.equal(
    classifyScheduleRunSource({ id: "r2", workspaceId: "wks_2", isArchived: true }),
    "archived-workspace",
  );
  assert.equal(
    classifyScheduleRunSource({
      id: "ag-state-CAD-20261113-autonomous-wheel-radar-2026-11-18",
      workspaceId: null,
      isArchived: false,
    }),
    "state-snapshot",
  );
  assert.equal(
    classifyScheduleRunSource({ id: "ag-sidecar-20261018", workspaceId: null, isArchived: false }),
    "sidecar-run",
  );
  assert.equal(
    classifyScheduleRunSource({ id: "ag-receipt-CAD-1", workspaceId: null, isArchived: false }),
    "receipt",
  );

  // Single-schedule runs filter
  assert.equal(
    matchesScheduleRunFilter(
      { id: "r1", workspaceId: "wks_1", status: "succeeded", outputPreview: "all clear" },
      { facet: "sessions", query: "clear" },
    ),
    true,
  );
  assert.equal(
    matchesScheduleRunFilter(
      { id: "ag-state-1", workspaceId: null, status: "succeeded", outputPreview: "snapshot" },
      { facet: "sessions" },
    ),
    false,
  );

  // Route builder & workspace ID parser
  assert.deepEqual(parseWorkspaceIdAndServerHint("srv_example_local:wks_00311848100b0298"), {
    serverHint: "srv_example_local",
    workspaceId: "wks_00311848100b0298",
  });
  assert.equal(
    buildHostWorkspacePathname("srv_example_local", "srv_example_local:wks_00311848100b0298"),
    "/h/srv_example_local/workspace/wks_00311848100b0298",
  );
});

test("2. decorateSchedulesDomOnDocument mounts filter bar, fixes nested col-header order, filters rows with 0 steady-state writes, and isolates MutationObserver", () => {
  resetClientScheduleCache();

  interface SimEl extends MinimalScheduleDomElement {
    tag: string;
    childrenList: SimEl[];
    listeners: Map<string, Array<(ev: any) => void>>;
  }

  const makeEl = (tag: string, attrs: Record<string, string> = {}, text = ""): SimEl => {
    const attrMap = new Map<string, string>(Object.entries(attrs));
    let rawText: string | null = text;
    const el: SimEl = {
      tag,
      id: attrs.id,
      style: {},
      childrenList: [],
      listeners: new Map(),
      parentElement: null,
      get firstChild() {
        return el.childrenList[0] ?? null;
      },
      get nextElementSibling() {
        const parent = el.parentElement as SimEl | null;
        if (!parent) return null;
        const idx = parent.childrenList.indexOf(el);
        return idx >= 0 ? (parent.childrenList[idx + 1] ?? null) : null;
      },
      get textContent() {
        if (rawText) return rawText;
        return el.childrenList.map((c) => c.textContent ?? "").join("");
      },
      set textContent(v: string | null) {
        rawText = v;
      },
      getAttribute: (n) => (n === "id" ? el.id ?? null : attrMap.get(n) ?? null),
      setAttribute: (n, v) => {
        if (n === "id") el.id = v;
        attrMap.set(n, v);
      },
      removeAttribute: (n) => {
        attrMap.delete(n);
      },
      hasAttribute: (n) => (n === "id" ? Boolean(el.id) : attrMap.has(n)),
      appendChild: (child) => {
        const sc = child as SimEl;
        if (sc.parentElement) {
          const prev = sc.parentElement as SimEl;
          const oldIdx = prev.childrenList.indexOf(sc);
          if (oldIdx >= 0) prev.childrenList.splice(oldIdx, 1);
        }
        sc.parentElement = el;
        el.childrenList.push(sc);
      },
      insertBefore: (newNode, refNode) => {
        const sc = newNode as SimEl;
        if (sc.parentElement) {
          const prev = sc.parentElement as SimEl;
          const oldIdx = prev.childrenList.indexOf(sc);
          if (oldIdx >= 0) prev.childrenList.splice(oldIdx, 1);
        }
        sc.parentElement = el;
        const idx = refNode ? el.childrenList.indexOf(refNode as SimEl) : -1;
        if (idx >= 0) el.childrenList.splice(idx, 0, sc);
        else el.childrenList.push(sc);
      },
      addEventListener: (type, fn) => {
        const arr = el.listeners.get(type) ?? [];
        arr.push(fn);
        el.listeners.set(type, arr);
      },
      querySelector: <T = MinimalScheduleDomElement>(sel: string): T | null =>
        (queryAll(el, sel)[0] as unknown as T) ?? null,
    };
    return el;
  };

  const matchSel = (el: SimEl, sel: string): boolean => {
    const s = sel.trim();
    const eq = /^\[data-testid="([^"]+)"\]$/.exec(s);
    if (eq) return el.getAttribute("data-testid") === eq[1];
    const pfx = /^\[data-testid\^="([^"]+)"\]$/.exec(s);
    if (pfx) return (el.getAttribute("data-testid") ?? "").startsWith(pfx[1]!);
    return false;
  };

  const queryAll = (root: SimEl, sel: string): SimEl[] => {
    const out: SimEl[] = [];
    const visit = (cur: SimEl) => {
      if (matchSel(cur, sel)) out.push(cur);
      for (const ch of cur.childrenList) visit(ch);
    };
    visit(root);
    return out;
  };

  const findById = (root: SimEl, id: string): SimEl | null => {
    if (root.id === id) return root;
    for (const ch of root.childrenList) {
      const hit = findById(ch, id);
      if (hit) return hit;
    }
    return null;
  };

  // Real Paseo nested structure: schedules-table -> card -> rowContainer -> schedule-row-<id>
  const tableEl = makeEl("div", { "data-testid": "schedules-table" });
  const cardEl = makeEl("div");
  const wrappers = new Map<string, SimEl>();
  for (const item of [
    { id: "068f4e5d", text: "AG · 外部轮子全自动侦察哨兵 knowledge-vault" },
    { id: "1d48ae36", text: "Inro 每周 IG 自动化体检 inro" },
    { id: "99aabbcc", text: "Beeper 生产环境风控实时哨兵 knowledge-vault" },
  ]) {
    const rowContainer = makeEl("div");
    const row = makeEl("div", { "data-testid": `schedule-row-${item.id}` }, item.text);
    const trailing = makeEl("div");
    const kebab = makeEl("button", { "data-testid": `schedule-kebab-${item.id}` });
    trailing.appendChild(kebab);
    row.appendChild(trailing);
    rowContainer.appendChild(row);
    cardEl.appendChild(rowContainer);
    wrappers.set(item.id, rowContainer);
  }
  tableEl.appendChild(cardEl);

  const doc: MinimalScheduleDomDocument = {
    createElement: (tag) => makeEl(tag),
    getElementById: (id) => findById(tableEl, id),
    querySelector: (sel) => (queryAll(tableEl, sel)[0] as never) ?? null,
    querySelectorAll: (sel) => queryAll(tableEl, sel) as never,
  };

  const schedulesById = new Map([
    [
      "068f4e5d",
      {
        id: "068f4e5d",
        name: "AG · 外部轮子全自动侦察哨兵",
        totalRuns: 14,
        lastRunStatus: "succeeded",
        status: "active" as const,
      },
    ],
    [
      "1d48ae36",
      {
        id: "1d48ae36",
        name: "Inro 每周 IG 自动化体检",
        totalRuns: 3,
        lastRunStatus: "failed",
        status: "active" as const,
      },
    ],
    [
      "99aabbcc",
      {
        id: "99aabbcc",
        name: "Beeper 生产环境风控实时哨兵",
        totalRuns: 384,
        lastRunStatus: "succeeded",
        status: "active" as const,
      },
    ],
  ]);

  const nowMs = Date.UTC(2026, 10, 19, 7, 0, 0);
  const p1 = decorateSchedulesDomOnDocument(doc, {
    schedulesById,
    totals: { totalSchedules: 3, schedulesWithRuns: 3, totalRuns: 401 },
    isZh: false,
    nowMs,
    onOpenDrawer: () => {},
  });
  assert.ok(p1.domWrites > 0);
  // Column header MUST sit ABOVE cardEl (index 1), never dumped at bottom (index 2)!
  assert.equal(tableEl.childrenList[0]?.id, "paseo-finder-all-runs-toolbar");
  assert.equal(tableEl.childrenList[1]?.id, "paseo-finder-schedules-col-header");
  assert.equal(tableEl.childrenList[2], cardEl);

  // Filter input exists and is classified as self-injected
  const filterInput = findById(tableEl, "paseo-finder-schedules-filter-input");
  assert.ok(filterInput);
  assert.equal(isSelfInjectedMutationBatch([{ target: filterInput }]), true);

  // Pass 2 unfiltered = 0 writes
  const p2 = decorateSchedulesDomOnDocument(doc, {
    schedulesById,
    totals: { totalSchedules: 3, schedulesWithRuns: 3, totalRuns: 401 },
    isZh: false,
    nowMs,
    onOpenDrawer: () => {},
  });
  assert.equal(p2.domWrites, 0);

  // Apply filter query "外部轮子" -> only 068f4e5d visible, others hidden via attribute on rowContainer
  const pFilter1 = decorateSchedulesDomOnDocument(doc, {
    schedulesById,
    totals: { totalSchedules: 3, schedulesWithRuns: 3, totalRuns: 401 },
    isZh: false,
    nowMs,
    filterQuery: "外部轮子",
    filterFacet: "all",
    onOpenDrawer: () => {},
  });
  assert.ok(pFilter1.domWrites > 0);
  assert.notEqual(wrappers.get("068f4e5d")?.getAttribute("data-finder-schedule-filtered-out"), "1");
  assert.equal(wrappers.get("1d48ae36")?.getAttribute("data-finder-schedule-filtered-out"), "1");
  assert.equal(wrappers.get("99aabbcc")?.getAttribute("data-finder-schedule-filtered-out"), "1");
  assert.equal(findById(tableEl, "paseo-finder-all-runs-summary")?.textContent, "1 of 3 schedules");

  // Repeat same filter -> 0 DOM writes!
  const pFilter2 = decorateSchedulesDomOnDocument(doc, {
    schedulesById,
    totals: { totalSchedules: 3, schedulesWithRuns: 3, totalRuns: 401 },
    isZh: false,
    nowMs,
    filterQuery: "外部轮子",
    filterFacet: "all",
    onOpenDrawer: () => {},
  });
  assert.equal(pFilter2.domWrites, 0);

  // Zero-match query -> shows empty state banner and hides card & col-header
  decorateSchedulesDomOnDocument(doc, {
    schedulesById,
    totals: { totalSchedules: 3, schedulesWithRuns: 3, totalRuns: 401 },
    isZh: false,
    nowMs,
    filterQuery: "nonexistent-xyz-999",
    filterFacet: "all",
    onOpenDrawer: () => {},
  });
  const emptyEl = findById(tableEl, "paseo-finder-schedules-filter-empty");
  assert.ok(emptyEl);
  assert.notEqual(emptyEl.getAttribute("data-finder-schedule-filtered-out"), "1");
  assert.equal(cardEl.getAttribute("data-finder-schedule-filtered-out"), "1");
  assert.equal(isSelfInjectedMutationBatch([{ target: emptyEl }]), true);
});

test("3. navigateToPaseoWorkspace resolves real serverId, calls Metro navigateToWorkspace, and never pushes bare /workspace/<id>", () => {
  const metroCalls: Array<Record<string, unknown>> = [];
  const pushedPaths: string[] = [];

  const mockMetroMap = new Map<number, any>([
    [
      1,
      {
        isInitialized: true,
        publicModule: {
          exports: {
            useSessionStore: {
              getState: () => ({
                sessions: {
                  srv_example_local: {
                    workspaces: new Map([["wks_00311848100b0298", { id: "wks_00311848100b0298" }]]),
                    agents: new Map(),
                  },
                },
              }),
            },
          },
        },
      },
    ],
    [
      2,
      {
        isInitialized: true,
        publicModule: {
          exports: {
            navigateToWorkspace: (arg: Record<string, unknown>) => {
              metroCalls.push(arg);
            },
          },
        },
      },
    ],
  ]);

  const fakeWinWithMetro = {
    __c: mockMetroMap,
    location: { pathname: "/schedules" },
    history: {
      pushState: (_s: unknown, _t: string, url: string) => {
        pushedPaths.push(url);
      },
    },
    dispatchEvent: () => true,
    setTimeout: () => 0,
    document: { querySelector: () => null },
  } as unknown as Window;

  const r1 = navigateToPaseoWorkspace(
    "wks_00311848100b0298",
    "0e83ca21-bbe3-4f41-93d5-5b811578bf88",
    { win: fakeWinWithMetro, doc: fakeWinWithMetro.document },
  );
  assert.equal(r1.ok, true);
  assert.equal(r1.source, "metro-navigate-workspace");
  assert.equal(r1.serverId, "srv_example_local");
  assert.equal(r1.targetPath, "/h/srv_example_local/workspace/wks_00311848100b0298");
  assert.equal(metroCalls.length, 1);
  assert.deepEqual(metroCalls[0], {
    serverId: "srv_example_local",
    workspaceId: "wks_00311848100b0298",
    target: { kind: "agent", agentId: "0e83ca21-bbe3-4f41-93d5-5b811578bf88" },
  });
  assert.equal(getLastScheduleNavigationReceipt()?.targetPath, r1.targetPath);

  // Fallback without Metro MUST use `/h/<serverId>/workspace/<id>` (resolved from sidebar testId), NEVER `/workspace/<id>`!
  const fakeWinNoMetro = {
    location: { pathname: "/schedules" },
    history: {
      pushState: (_s: unknown, _t: string, url: string) => {
        pushedPaths.push(url);
      },
    },
    dispatchEvent: () => true,
    setTimeout: () => 0,
    document: {
      querySelector: (sel: string) => {
        if (sel.includes("sidebar-workspace-row-")) {
          return {
            getAttribute: (k: string) =>
              k === "data-testid" ? "sidebar-workspace-row-srv_example_local:wks_other" : null,
          };
        }
        return null;
      },
    },
  } as unknown as Window;

  const r2 = navigateToPaseoWorkspace("wks_59dd8aba7381c67f", null, {
    win: fakeWinNoMetro,
    doc: fakeWinNoMetro.document,
  });
  assert.equal(r2.ok, true);
  assert.equal(r2.source, "history-push");
  assert.equal(r2.serverId, "srv_example_local");
  assert.equal(r2.targetPath, "/h/srv_example_local/workspace/wks_59dd8aba7381c67f");
  assert.equal(pushedPaths[0], "/h/srv_example_local/workspace/wks_59dd8aba7381c67f");
  assert.equal(pushedPaths[0]?.startsWith("/workspace/"), false);
});

test("4. server schedule-runs handlers respect archivedAt in workspaces.json, surface restore errors, and clean preview timelines", async () => {
  resetServerScheduleCache();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "sched-open-fix-"));
  const schedulesDir = path.join(root, "schedules");
  const projectsDir = path.join(root, "projects");
  await fs.mkdir(schedulesDir, { recursive: true });
  await fs.mkdir(projectsDir, { recursive: true });

  try {
    await fs.writeFile(
      path.join(projectsDir, "workspaces.json"),
      JSON.stringify([
        {
          workspaceId: "wks_active_1",
          title: "Active Wheel Run",
          archivedAt: null,
        },
        {
          workspaceId: "wks_archived_2",
          title: "Archived Wheel Run",
          archivedAt: "2026-11-18T00:29:06.074Z",
        },
      ]),
      "utf8",
    );

    await fs.writeFile(
      path.join(schedulesDir, "sched_wheel.json"),
      JSON.stringify({
        id: "sched_wheel",
        name: "AG · 外部轮子哨兵",
        status: "active",
        cadence: { expression: "25 8 * * *", timezone: "Asia/Shanghai" },
        target: { type: "new-agent", config: { provider: "antigravity", model: "gemini-4-hydrogen-high", cwd: "/tmp/2nd-brain" } },
        runs: [
          {
            id: "run_archived",
            status: "succeeded",
            startedAt: "2026-11-18T00:25:00Z",
            endedAt: "2026-11-18T00:29:00Z",
            workspaceId: "wks_archived_2",
            agentId: "agent_archived_2",
            output: "Completed archive run",
          },
          {
            id: "run_snapshot",
            status: "succeeded",
            startedAt: "2026-11-18T00:30:00Z",
            endedAt: "2026-11-18T00:30:00Z",
            workspaceId: null,
            agentId: null,
            output: "Cadence state snapshot",
          },
          {
            id: "run_active",
            status: "succeeded",
            startedAt: "2026-11-19T00:25:00Z",
            endedAt: "2026-11-19T00:44:00Z",
            workspaceId: "wks_active_1",
            agentId: "agent_active_1",
            output: "Completed active run",
          },
        ],
      }),
      "utf8",
    );

    const ctx = {
      paseo: {
        workspaces: { list: async () => ({ entries: [{ id: "wks_active_1", name: "Active Wheel Run" }] }) },
        agents: { list: async () => ({ entries: [] }) },
      },
    } as never;

    const inspected = await handleInspectScheduleRuns(
      { scheduleId: "sched_wheel", onlyWithRuns: false, includeWorkspaceNames: true, maxRunsPerSchedule: 10 },
      ctx,
      { schedulesDir },
    );
    assert.equal(inspected.ok, true);
    const sched = inspected.schedules[0]!;
    const activeRun = sched.runs.find((r) => r.id === "run_active")!;
    const archivedRun = sched.runs.find((r) => r.id === "run_archived")!;
    const snapRun = sched.runs.find((r) => r.id === "run_snapshot")!;
    assert.equal(activeRun.isArchived, false);
    assert.equal(activeRun.workspaceName, "Active Wheel Run");
    assert.equal(archivedRun.isArchived, true, "workspaces.json entries with archivedAt != null must be marked isArchived=true");
    assert.equal(archivedRun.workspaceName, "Archived Wheel Run", "archived runs still preserve their workspace title from workspaces.json");
    assert.equal(snapRun.workspaceId, null);

    // Preview timeline requests direction=tail, limit=200 and cleans starter boilerplate
    const capturedCalls: Array<Record<string, unknown>> = [];
    const previewRes = await handleOpenScheduleRunSession(
      { action: "preview-timeline", scheduleId: "sched_wheel", runId: "run_archived", dryRun: true },
      ctx,
      {
        schedulesDir,
        bridge: {
          inspectWorkspaceRecovery: async () => ({
            kind: "recoverable",
            action: "unarchive",
            workspaceName: "Archived Wheel Run",
          }),
          fetchAgentTimeline: async (_aid, opts) => {
            capturedCalls.push((opts ?? {}) as Record<string, unknown>);
            return {
              entries: [
                {
                  timestamp: "2026-11-18T00:25:01Z",
                  item: {
                    type: "user_message",
                    text: "<system starter prompt in paseo>\nboilerplate...\n<user prompt>:\nRun wheel radar scan",
                  },
                },
                {
                  timestamp: "2026-11-18T00:29:00Z",
                  item: {
                    type: "assistant_message",
                    text: "Wheel radar scan finished with 0 regressions.",
                  },
                },
              ],
            };
          },
        },
      },
    );
    assert.equal(previewRes.ok, true);
    assert.equal(capturedCalls[0]?.direction, "tail");
    assert.equal(capturedCalls[0]?.limit, 200);
    assert.equal(previewRes.timelineEntries.length, 2);
    assert.equal(previewRes.timelineEntries[0]?.text, "Run wheel radar scan");

    // Failed restoreWorkspace surfaces explicit error instead of silently claiming ok
    const failedOpen = await handleOpenScheduleRunSession(
      { action: "open-run", scheduleId: "sched_wheel", runId: "run_archived", dryRun: false },
      ctx,
      {
        schedulesDir,
        bridge: {
          inspectWorkspaceRecovery: async () => ({
            kind: "recoverable",
            action: "unarchive",
            workspaceName: "Archived Wheel Run",
          }),
          restoreWorkspace: async () => {
            throw new Error("Worktree directory missing on disk");
          },
          fetchAgentTimeline: async () => ({
            entries: [
              {
                timestamp: "2026-11-18T00:29:00Z",
                item: { type: "assistant_message", text: "Saved summary" },
              },
            ],
          }),
        },
      },
    );
    assert.equal(failedOpen.ok, false);
    assert.match(failedOpen.error ?? "", /Worktree directory missing/);
    assert.equal(failedOpen.timelineEntries.length, 1);

    // Active workspace with reason="workspace_not_archived" stays ok=true!
    const activeOpen = await handleOpenScheduleRunSession(
      { action: "open-run", scheduleId: "sched_wheel", runId: "run_active", dryRun: false },
      ctx,
      {
        schedulesDir,
        bridge: {
          inspectWorkspaceRecovery: async () => ({
            kind: "unavailable",
            reason: "workspace_not_archived",
            message: "This workspace is not archived, but it is unavailable from the host.",
          }),
          fetchAgentTimeline: async () => ({ entries: [] }),
        },
      },
    );
    assert.equal(activeOpen.ok, true);
    assert.equal(activeOpen.workspaceId, "wks_active_1");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("5. static route guard: no client module pushes bare /workspace/<id> without /h/<serverId>/workspace/", async () => {
  const bareWorkspaceNavPattern =
    /(?:pushState|replaceState)\s*\([^)]*["'`]\/workspace\/|(?:location\.pathname|location\.href)\s*=\s*["'`]\/workspace\//;

  // Negative self-test: verify the guard flags a broken bare /workspace/ pushState
  const brokenSample = 'win.history.pushState({}, "", `/workspace/${encodeURIComponent(wsId)}`);';
  assert.equal(
    bareWorkspaceNavPattern.test(brokenSample),
    true,
    "Guard must detect bare /workspace/ pushState navigation",
  );
  // Positive self-test: host-scoped /h/<serverId>/workspace/ path passes
  const scopedSample = 'win.history.pushState({}, "", `/h/${encodeURIComponent(serverId)}/workspace/${encodeURIComponent(wsId)}`);';
  assert.equal(
    bareWorkspaceNavPattern.test(scopedSample),
    false,
    "Host-scoped /h/<serverId>/workspace/ path must pass",
  );

  const clientDir = path.resolve(import.meta.dirname, "..", "client");
  const entries = await fs.readdir(clientDir, { withFileTypes: true });
  const offenders: string[] = [];
  let scanned = 0;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!entry.name.endsWith(".ts") && !entry.name.endsWith(".tsx")) continue;
    scanned += 1;
    const raw = await fs.readFile(path.join(clientDir, entry.name), "utf8");
    const stripped = raw
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    if (bareWorkspaceNavPattern.test(stripped)) {
      offenders.push(entry.name);
    }
  }
  assert.ok(scanned >= 10, `expected to scan plugin client modules, scanned=${scanned}`);
  assert.deepEqual(
    offenders,
    [],
    `Client modules must never navigate to bare /workspace/<id> (use Metro navigateToWorkspace or buildHostWorkspacePathname): ${offenders.join(", ")}`,
  );
});

test("6. static anti-duplication & timeline-heal guard in schedule-runs-web.ts", async () => {
  const webPath = path.resolve(import.meta.dirname, "..", "client", "schedule-runs-web.ts");
  const src = await fs.readFile(webPath, "utf8");

  // Must NEVER fabricate a synthetic ASSISTANT bubble duplicating outBox when timelineEntries is empty
  const forbiddenDuplicateStubPattern =
    /res\.timelineEntries\.length\s*>\s*0\s*\?\s*res\.timelineEntries\s*:\s*\[\s*\{\s*role:\s*["']assistant["']/;
  assert.equal(
    forbiddenDuplicateStubPattern.test(src),
    false,
    "schedule-runs-web.ts must never fabricate a duplicate assistant stub bubble when timelineEntries is empty",
  );

  // Must check output deduplication and wire post-open timeline reconciliation + openFileTargetRpc
  assert.equal(
    src.includes("isOutputAlreadyInTranscript("),
    true,
    "schedule-runs-web.ts must deduplicate outBox against expanded timeline via isOutputAlreadyInTranscript",
  );
  assert.equal(
    src.includes("reconcileAgentNow"),
    true,
    "schedule-runs-web.ts must trigger TimelineHistoryShield.reconcileAgentNow after opening archived runs",
  );
  assert.equal(
    src.includes("openFileTargetRpc"),
    true,
    "schedule-runs-web.ts must wire clickable artifact file pills to openFileTargetRpc",
  );
});
