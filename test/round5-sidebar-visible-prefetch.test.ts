import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import {
  installDesktopSubagentsTreeEnhancer,
  type SubagentsTreeWebClient,
} from "../client/subagents-tree-web";
import {
  getSubagentRowSetCacheSizeForTesting,
  handleManageSubagentsWithDeps,
  resetSubagentRpcCacheForTesting,
} from "../server/agent-history-handlers.ts";
import { invalidateAgentIndexCache } from "../server/agent-index-cache";
import {
  executeManageSubagentsNative,
  resetSubagentNativeCacheForTesting,
} from "../server/subagents-native";
import { manageSubagentsRpc } from "../shared/contracts";
import {
  LEGACY_LEFT_SIDEBAR_BLOCK_TESTID,
  SUBAGENTS_COMPOSER_BAR_TESTID,
  SUBAGENTS_LEFT_SIDEBAR_BLOCK_TESTID,
  SUBAGENTS_LEFT_SIDEBAR_TOGGLE_TESTID,
} from "../shared/subagents-tree-dom";
import {
  planSidebarTreePresentation,
  type SidebarSubagentTreeLike,
} from "../shared/swarm-sidebar-state";
import {
  isElementVisiblyShown,
  makeR3Env,
  makeSampleTree,
  R3Event,
  sleep,
  waitUntil,
  withR3Globals,
} from "./round3-review-fixes.test.ts";

function makeWsTree(
  wsId: string,
  agentId: string,
  name: string,
  opts?: { run?: number; done?: number; fail?: number },
) {
  const base = makeSampleTree();
  const run = opts?.run ?? 0;
  const done = opts?.done ?? 2;
  const fail = opts?.fail ?? 0;
  const flatSubagents = [
    ...Array.from({ length: run }, (_, i) => ({
      ...base.flatSubagents[0]!,
      conversationId: `${agentId}-run-${i + 1}`,
      role: `Runner ${i + 1}`,
      status: "running" as const,
      badge: "running",
    })),
    ...Array.from({ length: done }, (_, i) => ({
      ...base.flatSubagents[0]!,
      conversationId: `${agentId}-done-${i + 1}`,
      role: `Worker ${i + 1}`,
      status: "completed" as const,
      badge: "completed",
    })),
    ...Array.from({ length: fail }, (_, i) => ({
      ...base.flatSubagents[0]!,
      conversationId: `${agentId}-fail-${i + 1}`,
      role: `Failed ${i + 1}`,
      status: "failed" as const,
      badge: "failed",
    })),
  ];
  return {
    ...base,
    agentId,
    workspaceId: `local:${wsId}`,
    workspaceName: name,
    title: name,
    agentStatus: run > 0 ? "running" : "idle",
    subagentSummary: {
      total: flatSubagents.length,
      running: run,
      completed: done,
      failed: fail,
      maxDepth: 1,
      totalSubagentSteps: flatSubagents.length * 5,
    },
    flatSubagents,
  };
}

function makeSidebarRowWithTickingTime(
  doc: ReturnType<typeof makeR3Env>["doc"],
  tid: string,
  title: string,
  initialLabel: string,
  selected = false,
) {
  const row = doc.createElement("div");
  row.setAttribute("data-testid", tid);
  if (selected) row.setAttribute("aria-selected", "true");
  const titleEl = doc.createElement("div");
  titleEl.textContent = title;
  const timeEl = doc.createElement("div");
  timeEl.setAttribute("data-testid", "sidebar-workspace-timestamp");
  timeEl.textContent = initialLabel;
  row.appendChild(titleEl);
  row.appendChild(timeEl);
  return { row, timeEl };
}

// ===========================================================================
// R5-1: First 60 sidebar rows truncated out of the global top-20 window mount
// via the single `includeWorkspaceIds` request without clicking, while
// remote-only rows keep legacy blocks visible (E3).
// ===========================================================================

test("R5-1: sidebar rows outside global top-20 mount in 1 request via includeWorkspaceIds while remote-only legacy block stays visible", async () => {
  const env = makeR3Env("/workspaces/ws-1/agents/agent-1");
  const list = env.doc.createElement("div");
  const specs = [
    { tid: "sidebar-workspace-row-local:ws-1", label: "Top Row 1", time: "1m", selected: true },
    { tid: "sidebar-workspace-row-local:ws-2", label: "Top Row 2", time: "2m", selected: false },
    { tid: "sidebar-workspace-row-local:ws-3", label: "No Subagents Row 3", time: "3m", selected: false },
    { tid: "sidebar-workspace-row-local:ws-4", label: "Pinned Row 4", time: "12m", selected: false },
    { tid: "sidebar-workspace-row-local:ws-5", label: "Pinned Row 5", time: "25m", selected: false },
    { tid: "sidebar-workspace-row-srv_r:ws-remote", label: "Remote Only Row", time: "40m", selected: false },
  ];
  const rowEls = new Map<string, ReturnType<typeof env.doc.createElement>>();
  for (const s of specs) {
    const { row } = makeSidebarRowWithTickingTime(env.doc, s.tid, s.label, s.time, s.selected);
    list.appendChild(row);
    rowEls.set(s.tid, row);
  }
  const remoteLegacyBlock = env.doc.createElement("div");
  remoteLegacyBlock.setAttribute("data-testid", LEGACY_LEFT_SIDEBAR_BLOCK_TESTID);
  remoteLegacyBlock.setAttribute("data-workspace-id", "ws-remote");
  remoteLegacyBlock.textContent = "Subagents (1)";
  list.appendChild(remoteLegacyBlock);
  env.doc.body.appendChild(list);

  const tree1 = makeWsTree("ws-1", "agent-1", "Top Row 1");
  const tree2 = makeWsTree("ws-2", "agent-2", "Top Row 2");
  const tree4 = makeWsTree("ws-4", "agent-4", "Pinned Row 4");
  const tree5 = makeWsTree("ws-5", "agent-5", "Pinned Row 5");
  const extraByWs = new Map([
    ["ws-4", tree4],
    ["ws-5", tree5],
  ]);

  let globalCalls = 0;
  let perRowCalls = 0;

  const client: SubagentsTreeWebClient = {
    getLocale: () => "en",
    call: (async (
      _def: unknown,
      input: { workspaceId?: string; includeWorkspaceIds?: string[]; agentId?: string },
    ) => {
      if (input?.workspaceId) {
        if (input.workspaceId !== "ws-1") perRowCalls += 1;
        return { ok: true, action: "tree", trees: input.workspaceId === "ws-1" ? [tree1] : [] };
      }
      globalCalls += 1;
      const extra = (input?.includeWorkspaceIds ?? [])
        .map((w) => extraByWs.get(w))
        .filter((t): t is NonNullable<typeof t> => Boolean(t));
      return { ok: true, action: "tree", trees: [tree1, tree2, ...extra] };
    }) as unknown as SubagentsTreeWebClient["call"],
  };

  await withR3Globals(env, async () => {
    const dispose = installDesktopSubagentsTreeEnhancer(client);
    try {
      await waitUntil(
        () =>
          rowEls.get("sidebar-workspace-row-local:ws-1")?.nextElementSibling?.getAttribute("data-testid") ===
            SUBAGENTS_LEFT_SIDEBAR_BLOCK_TESTID &&
          rowEls.get("sidebar-workspace-row-local:ws-2")?.nextElementSibling?.getAttribute("data-testid") ===
            SUBAGENTS_LEFT_SIDEBAR_BLOCK_TESTID &&
          rowEls.get("sidebar-workspace-row-local:ws-4")?.nextElementSibling?.getAttribute("data-testid") ===
            SUBAGENTS_LEFT_SIDEBAR_BLOCK_TESTID &&
          rowEls.get("sidebar-workspace-row-local:ws-5")?.nextElementSibling?.getAttribute("data-testid") ===
            SUBAGENTS_LEFT_SIDEBAR_BLOCK_TESTID,
        4_000,
      );

      assert.equal(globalCalls, 1, "startup should send exactly 1 combined global+includeWorkspaceIds RPC");
      assert.equal(perRowCalls, 0, "must issue 0 per-row fallback RPCs");
      assert.notEqual(
        rowEls.get("sidebar-workspace-row-local:ws-3")?.nextElementSibling?.getAttribute("data-testid"),
        SUBAGENTS_LEFT_SIDEBAR_BLOCK_TESTID,
      );
      assert.equal(remoteLegacyBlock.isConnected, true);
      assert.equal(isElementVisiblyShown(env.doc, remoteLegacyBlock), true);
    } finally {
      dispose();
    }
  });
});

// ===========================================================================
// R5-2: Unscoped batch never poisons negative cache for composer pill bar.
// ===========================================================================

test("R5-2: unscoped global batch does not poison negative cache for composer pill bar on rows beyond 60", async () => {
  const env = makeR3Env("/workspace/ws-1");
  const list = env.doc.createElement("div");
  const { row: row1 } = makeSidebarRowWithTickingTime(
    env.doc,
    "sidebar-workspace-row-local:ws-1",
    "Row 1",
    "1m",
    true,
  );
  list.appendChild(row1);
  for (let i = 0; i < 62; i += 1) {
    const { row } = makeSidebarRowWithTickingTime(
      env.doc,
      `sidebar-workspace-row-local:ws-pad-${i}`,
      `Pad ${i}`,
      `${i + 2}m`,
    );
    list.appendChild(row);
  }
  const { row: row64 } = makeSidebarRowWithTickingTime(
    env.doc,
    "sidebar-workspace-row-local:ws-64",
    "Row 64",
    "3h",
  );
  list.appendChild(row64);

  const activeTab = env.doc.createElement("div");
  activeTab.setAttribute("data-testid", "workspace-tab-agent_agent-1");
  activeTab.setAttribute("aria-selected", "true");

  const composerWrap = env.doc.createElement("div");
  const composer = env.doc.createElement("div");
  composer.setAttribute("data-testid", "agent-composer");
  composerWrap.appendChild(composer);

  env.doc.body.appendChild(list);
  env.doc.body.appendChild(activeTab);
  env.doc.body.appendChild(composerWrap);

  const tree1 = makeWsTree("ws-1", "agent-1", "Row 1");
  const tree64 = makeWsTree("ws-64", "agent-64", "Row 64");
  let batchDone = false;

  const client: SubagentsTreeWebClient = {
    getLocale: () => "en",
    call: (async (
      _def: unknown,
      input: { workspaceId?: string; includeWorkspaceIds?: string[]; agentId?: string },
    ) => {
      if (input?.agentId === "agent-64" || input?.workspaceId === "ws-64") {
        return { ok: true, action: "tree", trees: [tree64] };
      }
      if (input?.workspaceId === "ws-1" || input?.agentId === "agent-1") {
        return { ok: true, action: "tree", trees: [tree1] };
      }
      if (Array.isArray(input?.includeWorkspaceIds)) {
        assert.ok(input.includeWorkspaceIds.length <= 60, "includeWorkspaceIds must be capped at 60");
        batchDone = true;
      }
      return { ok: true, action: "tree", trees: [tree1] };
    }) as unknown as SubagentsTreeWebClient["call"],
  };

  await withR3Globals(env, async () => {
    const dispose = installDesktopSubagentsTreeEnhancer(client);
    try {
      await waitUntil(() => batchDone, 3_000);
      await sleep(80);
      env.win.location.pathname = "/workspace/ws-64";
      row1.setAttribute("aria-selected", "false");
      row64.setAttribute("aria-selected", "true");
      activeTab.setAttribute("data-testid", "workspace-tab-agent_agent-64");
      env.win.dispatchEvent(new R3Event("popstate") as unknown as Event);

      await waitUntil(
        () =>
          Boolean(
            env.doc.querySelector(`[data-testid="${SUBAGENTS_COMPOSER_BAR_TESTID}"]`)?.querySelector(
              `[data-testid*="agent-64"]`,
            ),
          ),
        2_000,
      );
    } finally {
      dispose();
    }
  });
});

// ===========================================================================
// R5-V1 (Review Test 1): Row outside top-20 with 2 subagents (1 running)
// keeps `1/2 running` across 2+ global refreshes, prioritizes existing-block
// rows in `includeWorkspaceIds`, and NEVER synthetically rewrites running=0.
// ===========================================================================

test("R5-V1: running row outside global top-20 stays 1/2 running across refreshes and client never writes running=0 on its own", async () => {
  const env = makeR3Env("/workspace/ws-0");
  const list = env.doc.createElement("div");
  const rowEls = new Map<string, ReturnType<typeof env.doc.createElement>>();
  for (let i = 0; i < 65; i += 1) {
    const id = `ws-${i}`;
    const { row } = makeSidebarRowWithTickingTime(
      env.doc,
      `sidebar-workspace-row-local:${id}`,
      `Row ${i}`,
      `${i + 1}m`,
      i === 0,
    );
    list.appendChild(row);
    rowEls.set(id, row);
  }
  env.doc.body.appendChild(list);

  const tree0 = makeWsTree("ws-0", "agent-0", "Row 0", { run: 0, done: 1 });
  let runningTree25 = makeWsTree("ws-25", "agent-25", "Row 25", { run: 1, done: 1 });
  const observedIncludeLists: string[][] = [];
  let omitWs25Once = false;

  const client: SubagentsTreeWebClient = {
    getLocale: () => "en",
    call: (async (
      _def: unknown,
      input: { workspaceId?: string; includeWorkspaceIds?: string[] },
    ) => {
      if (input?.workspaceId) {
        return { ok: true, action: "tree", trees: input.workspaceId === "ws-0" ? [tree0] : [] };
      }
      const inc = input?.includeWorkspaceIds ?? [];
      observedIncludeLists.push([...inc]);
      const trees = [tree0];
      if (!omitWs25Once && inc.includes("ws-25")) {
        trees.push(runningTree25);
      }
      return { ok: true, action: "tree", trees, checkedWorkspaceIds: inc };
    }) as unknown as SubagentsTreeWebClient["call"],
  };

  await withR3Globals(env, async () => {
    const dispose = installDesktopSubagentsTreeEnhancer(client);
    try {
      await waitUntil(
        () =>
          rowEls.get("ws-25")?.nextElementSibling?.getAttribute("data-testid") ===
          SUBAGENTS_LEFT_SIDEBAR_BLOCK_TESTID,
        3_000,
      );

      const getWs25Block = () => rowEls.get("ws-25")?.nextElementSibling ?? null;
      assert.match(getWs25Block()?.textContent ?? "", /1\/2 running/i);
      assert.equal(getWs25Block()?.getAttribute("data-sidebar-collapsed"), "true");

      // Refresh #1: ws-25 is prioritized near the front of includeWorkspaceIds and stays 1/2 running
      const handle = (
        env.win as unknown as { __paseoFinderSubagentsSidebar?: { refreshNow?: () => void } }
      ).__paseoFinderSubagentsSidebar;
      handle?.refreshNow?.();
      await waitUntil(() => observedIncludeLists.length >= 2, 2_000);
      await sleep(60);

      const secondInc = observedIncludeLists[1]!;
      assert.ok(secondInc.length <= 60, "includeWorkspaceIds capped at 60");
      assert.ok(
        secondInc.indexOf("ws-25") >= 0 && secondInc.indexOf("ws-25") < 5,
        `existing-block row ws-25 must be prioritized ahead of empty rows (got index ${secondInc.indexOf("ws-25")})`,
      );
      assert.match(getWs25Block()?.textContent ?? "", /1\/2 running/i);
      assert.equal(getWs25Block()?.getAttribute("data-sidebar-collapsed"), "true");

      // Refresh #2: even if server omits ws-25 (e.g., older server stripping includeWorkspaceIds),
      // client MUST NOT synthetically rewrite running=0!
      omitWs25Once = true;
      handle?.refreshNow?.();
      await waitUntil(() => observedIncludeLists.length >= 3, 2_000);
      await sleep(60);
      assert.match(
        getWs25Block()?.textContent ?? "",
        /1\/2 running/i,
        "V1: client must NEVER synthetically overwrite running=0 when server did not answer for ws-25",
      );
      assert.equal(getWs25Block()?.getAttribute("data-sidebar-collapsed"), "true");

      // Refresh #3: server actually answers with real completion (0 running, 6 done) -> NOW updates!
      omitWs25Once = false;
      runningTree25 = makeWsTree("ws-25", "agent-25", "Row 25", { run: 0, done: 6 });
      handle?.refreshNow?.();
      await waitUntil(
        () => /6\s*·\s*Done/i.test(getWs25Block()?.textContent ?? ""),
        2_000,
      );
      assert.equal(
        getWs25Block()?.getAttribute("data-sidebar-collapsed"),
        "true",
        "V9: background 6-subagent block stays collapsed (1 line) when transitioning running -> done",
      );
    } finally {
      dispose();
    }
  });
});

// ===========================================================================
// R5-V2 (Review Test 2 + single-wave shift gate): Single request draws global
// results within 2s (including on older servers that strip includeWorkspaceIds),
// all blocks mount in 1 batch wave, and 0 shifts on empty follow-up.
// ===========================================================================

test("R5-V2: single-request draws global results in <2s (including on older server stripping includeWorkspaceIds) in 1 batch wave with 0 idle shifts", async () => {
  // Scenario A: Old server ignores/strips includeWorkspaceIds -> global top-20 draws in <2s, 0 per-row probes
  {
    const env = makeR3Env("/workspace/ws-3");
    const list = env.doc.createElement("div");
    const rowEls = new Map<string, ReturnType<typeof env.doc.createElement>>();
    for (const id of ["ws-1", "ws-2", "ws-3", "ws-4", "ws-5"]) {
      const { row } = makeSidebarRowWithTickingTime(
        env.doc,
        `sidebar-workspace-row-local:${id}`,
        `Row ${id}`,
        "4m",
        id === "ws-3",
      );
      list.appendChild(row);
      rowEls.set(id, row);
    }
    env.doc.body.appendChild(list);

    const tree1 = makeWsTree("ws-1", "agent-1", "Row 1");
    const tree2 = makeWsTree("ws-2", "agent-2", "Row 2");
    let perRowProbes = 0;

    let mountWaves = 0;
    let waveOpen = false;
    const obs = new env.MutationObserverCtor((recs) => {
      if (
        recs.some((r) =>
          r.addedNodes.some(
            (n) =>
              typeof (n as unknown as { getAttribute?: (k: string) => string | null }).getAttribute ===
                "function" &&
              (n as unknown as { getAttribute: (k: string) => string | null }).getAttribute(
                "data-testid",
              ) === SUBAGENTS_LEFT_SIDEBAR_BLOCK_TESTID,
          ),
        )
      ) {
        if (!waveOpen) {
          waveOpen = true;
          mountWaves += 1;
          queueMicrotask(() => {
            waveOpen = false;
          });
        }
      }
    });
    obs.observe(list, { childList: true });

    const oldServerClient: SubagentsTreeWebClient = {
      getLocale: () => "en",
      call: (async (_def: unknown, input: { workspaceId?: string }) => {
        if (input?.workspaceId) {
          if (input.workspaceId !== "ws-3") perRowProbes += 1;
          return { ok: true, action: "tree", trees: [] };
        }
        // Older server drops unknown includeWorkspaceIds and returns global top-N
        return { ok: true, action: "tree", trees: [tree1, tree2] };
      }) as unknown as SubagentsTreeWebClient["call"],
    };

    await withR3Globals(env, async () => {
      const t0 = Date.now();
      const dispose = installDesktopSubagentsTreeEnhancer(oldServerClient);
      try {
        await waitUntil(
          () =>
            rowEls.get("ws-1")?.nextElementSibling?.getAttribute("data-testid") ===
              SUBAGENTS_LEFT_SIDEBAR_BLOCK_TESTID &&
            rowEls.get("ws-2")?.nextElementSibling?.getAttribute("data-testid") ===
              SUBAGENTS_LEFT_SIDEBAR_BLOCK_TESTID,
          2_000,
        );
        assert.ok(Date.now() - t0 < 2_000, "global results must render within 2s");
        assert.equal(perRowProbes, 0, "old server must NOT trigger per-row fallback probes");
        assert.equal(mountWaves, 1, `expected 1 single mount wave, got ${mountWaves}`);

        // Idle refresh with same trees -> 0 additional waves/shifts
        const handle = (
          env.win as unknown as { __paseoFinderSubagentsSidebar?: { refreshNow?: () => void } }
        ).__paseoFinderSubagentsSidebar;
        handle?.refreshNow?.();
        await sleep(120);
        assert.equal(mountWaves, 1, "empty follow-up must produce 0 shifts");
      } finally {
        obs.disconnect();
        dispose();
      }
    });
  }
});

// ===========================================================================
// R5-V3 & R5-V4 (Review Tests 3 & 4): Thrown error and `ok: false` are
// treated identically — remember nothing, keep screen intact, retry after
// a few seconds (not 60s) with single `includeWorkspaceIds` request, 0 per-row
// fallback.
// ===========================================================================

test("R5-V3/V4: thrown error and ok:false both preserve screen, remember nothing, issue 0 per-row calls, and auto-retry within a few seconds", async () => {
  for (const mode of ["throw", "ok-false"] as const) {
    const env = makeR3Env("/workspace/ws-3");
    const list = env.doc.createElement("div");
    const rowEls = new Map<string, ReturnType<typeof env.doc.createElement>>();
    for (const id of ["ws-1", "ws-3", "ws-4", "ws-5"]) {
      const { row } = makeSidebarRowWithTickingTime(
        env.doc,
        `sidebar-workspace-row-local:${id}`,
        `Row ${id}`,
        "7m",
        id === "ws-3",
      );
      list.appendChild(row);
      rowEls.set(id, row);
    }
    env.doc.body.appendChild(list);

    const treesByWs = new Map([
      ["ws-1", makeWsTree("ws-1", "agent-1", "Row 1")],
      ["ws-4", makeWsTree("ws-4", "agent-4", "Row 4")],
      ["ws-5", makeWsTree("ws-5", "agent-5", "Row 5")],
    ]);

    let globalAttempts = 0;
    let perRowCalls = 0;
    const attemptTimes: number[] = [];

    const client: SubagentsTreeWebClient = {
      getLocale: () => "en",
      call: (async (
        _def: unknown,
        input: { workspaceId?: string; includeWorkspaceIds?: string[] },
      ) => {
        if (input?.workspaceId) {
          if (input.workspaceId !== "ws-3") perRowCalls += 1;
          return { ok: true, action: "tree", trees: [] };
        }
        globalAttempts += 1;
        attemptTimes.push(Date.now());
        if (globalAttempts === 1) {
          if (mode === "throw") throw new Error("Disconnected");
          return { ok: false, action: "tree", trees: [], message: "Subagent inspector error: EMFILE" };
        }
        const matched = (input?.includeWorkspaceIds ?? [])
          .map((w) => treesByWs.get(w))
          .filter((t): t is NonNullable<typeof t> => Boolean(t));
        return { ok: true, action: "tree", trees: matched };
      }) as unknown as SubagentsTreeWebClient["call"],
    };

    await withR3Globals(env, async () => {
      const dispose = installDesktopSubagentsTreeEnhancer(client);
      try {
        // Wait for auto-retry (initial at 0.8s fails -> retry fires ~3s later -> total ~3.8s, well under 60s!)
        await waitUntil(
          () =>
            rowEls.get("ws-1")?.nextElementSibling?.getAttribute("data-testid") ===
              SUBAGENTS_LEFT_SIDEBAR_BLOCK_TESTID &&
            rowEls.get("ws-4")?.nextElementSibling?.getAttribute("data-testid") ===
              SUBAGENTS_LEFT_SIDEBAR_BLOCK_TESTID &&
            rowEls.get("ws-5")?.nextElementSibling?.getAttribute("data-testid") ===
              SUBAGENTS_LEFT_SIDEBAR_BLOCK_TESTID,
          6_000,
        );
        assert.equal(perRowCalls, 0, `${mode}: must NEVER fall back to per-row probes`);
        assert.equal(globalAttempts, 2, `${mode}: should succeed on first retry`);
        const retryGap = attemptTimes[1]! - attemptTimes[0]!;
        assert.ok(
          retryGap >= 2_400 && retryGap <= 5_500,
          `${mode}: retry should happen after ~3s (got ${retryGap}ms, not 60s)`,
        );
      } finally {
        dispose();
      }
    });
  }
});

// ===========================================================================
// R5-V5/V6/V8 (Review Test 5 + V6 late rows + V8 hover from wait start & :hover)
// ===========================================================================

test("R5-V5/V6/V8: ticking relative timestamps trigger 0 extra RPCs, newly added rows backfill in ~300ms, and hover deferral counts from wait-start + supports :hover", async () => {
  const env = makeR3Env("/workspace/ws-3");
  const list = env.doc.createElement("div");
  const rowEls = new Map<string, ReturnType<typeof env.doc.createElement>>();
  const timeEls: Array<ReturnType<typeof env.doc.createElement>> = [];
  for (let i = 1; i <= 10; i += 1) {
    const id = `ws-${i}`;
    const { row, timeEl } = makeSidebarRowWithTickingTime(
      env.doc,
      `sidebar-workspace-row-local:${id}`,
      `Row ${i}`,
      `${i}m`,
      id === "ws-3",
    );
    list.appendChild(row);
    rowEls.set(id, row);
    timeEls.push(timeEl);
  }
  env.doc.body.appendChild(list);

  const treesByWs = new Map([
    ["ws-1", makeWsTree("ws-1", "agent-1", "Row 1")],
    ["ws-15", makeWsTree("ws-15", "agent-15", "Row 15")],
  ]);

  let globalCalls = 0;
  let perRowCalls = 0;

  const client: SubagentsTreeWebClient = {
    getLocale: () => "en",
    call: (async (
      _def: unknown,
      input: { workspaceId?: string; includeWorkspaceIds?: string[] },
    ) => {
      if (input?.workspaceId) {
        if (input.workspaceId !== "ws-3") perRowCalls += 1;
        return { ok: true, action: "tree", trees: [] };
      }
      globalCalls += 1;
      const matched = (input?.includeWorkspaceIds ?? [])
        .map((w) => treesByWs.get(w))
        .filter((t): t is NonNullable<typeof t> => Boolean(t));
      return { ok: true, action: "tree", trees: matched };
    }) as unknown as SubagentsTreeWebClient["call"],
  };

  await withR3Globals(env, async () => {
    const dispose = installDesktopSubagentsTreeEnhancer(client);
    try {
      await waitUntil(
        () =>
          rowEls.get("ws-1")?.nextElementSibling?.getAttribute("data-testid") ===
          SUBAGENTS_LEFT_SIDEBAR_BLOCK_TESTID,
        3_000,
      );
      const callsAfterInit = globalCalls;

      // V5: Tick relative timestamps across all 10 rows (1m -> 2m -> ... -> 60m) with DOM updates
      for (let m = 2; m <= 12; m += 1) {
        for (const [idx, te] of timeEls.entries()) {
          te.textContent = `${idx + m}m`;
        }
      }
      await sleep(450);
      assert.equal(
        globalCalls,
        callsAfterInit,
        `V5: relative-time ticks must trigger 0 extra RPCs (was ${callsAfterInit}, now ${globalCalls})`,
      );
      assert.equal(perRowCalls, 0);

      // V6: New rows appear (project group expanded) -> re-queries after ~300ms and mounts ws-15!
      const tExpand = Date.now();
      for (let i = 11; i <= 20; i += 1) {
        const id = `ws-${i}`;
        const { row } = makeSidebarRowWithTickingTime(
          env.doc,
          `sidebar-workspace-row-local:${id}`,
          `Row ${i}`,
          `${i}m`,
        );
        list.appendChild(row);
        rowEls.set(id, row);
      }
      await waitUntil(
        () =>
          rowEls.get("ws-15")?.nextElementSibling?.getAttribute("data-testid") ===
          SUBAGENTS_LEFT_SIDEBAR_BLOCK_TESTID,
        2_000,
      );
      assert.ok(Date.now() - tExpand < 2_000, "V6: late-appearing row should backfill in ~300ms, not 60s");

      // V8: Pointer hovering via `:hover` (without pointerenter ever firing!) STILL defers new blocks
      // from the moment the block starts waiting, and flushes on pointerleave.
      const origMatches = list.matches.bind(list);
      let fakeHover = true;
      list.matches = (sel: string) => (sel === ":hover" ? fakeHover : origMatches(sel));

      const { row: row21 } = makeSidebarRowWithTickingTime(
        env.doc,
        "sidebar-workspace-row-local:ws-21",
        "Row 21",
        "1m",
      );
      treesByWs.set("ws-21", makeWsTree("ws-21", "agent-21", "Row 21"));
      list.appendChild(row21);
      // Note: trigger refreshNow directly because V6 second row-set change waits 5s (tested in R5-R4/R6 below).
      const handle = (
        env.win as unknown as { __paseoFinderSubagentsSidebar?: { refreshNow?: () => void } }
      ).__paseoFinderSubagentsSidebar;
      handle?.refreshNow?.();
      await sleep(300);
      assert.notEqual(
        row21.nextElementSibling?.getAttribute("data-testid"),
        SUBAGENTS_LEFT_SIDEBAR_BLOCK_TESTID,
        "V8: when :hover is true (even without pointerenter), new block must defer instead of jumping under cursor",
      );

      // Pointer leaves -> flushes immediately
      fakeHover = false;
      list.dispatchEvent(new R3Event("pointerleave"));
      await waitUntil(
        () => row21.nextElementSibling?.getAttribute("data-testid") === SUBAGENTS_LEFT_SIDEBAR_BLOCK_TESTID,
        1_500,
      );
    } finally {
      dispose();
    }
  });
});

// ===========================================================================
// R5-V9: Background session subagents stay strictly 1 line across running,
// done, and failed (1 subagent = itself; 2+ = 1 summary line until clicked;
// manual choice preserved; active workspace keeps existing behaviour;
// compact/expanded densities keep constant height across state transitions).
// ===========================================================================

test("R5-V9: background sessions keep 1-line layout across running/done/failed (1=direct, 2+=summary), preserve manual toggle, and keep active session unchanged", () => {
  const mkSub = (id: string, status: "running" | "completed" | "failed") => ({
    conversationId: id,
    parentConversationId: "root",
    depth: 1,
    subAgentType: "research",
    role: id,
    status,
    stepCount: 4,
    updatedAt: "",
  });
  const mkTree = (statuses: Array<"running" | "completed" | "failed">): SidebarSubagentTreeLike => {
    const running = statuses.filter((s) => s === "running").length;
    const completed = statuses.filter((s) => s === "completed").length;
    const failed = statuses.filter((s) => s === "failed").length;
    return {
      agentId: "ag-v9",
      workspaceId: "wks-v9",
      rootConversationId: "root",
      agentStatus: running > 0 ? "running" : "idle",
      subagentSummary: {
        total: statuses.length,
        running,
        completed,
        failed,
        maxDepth: 1,
        totalSubagentSteps: statuses.length * 4,
      },
      flatSubagents: statuses.map((st, i) => mkSub(`sub-${i + 1}`, st)),
    };
  };

  // Helper: rendered line count of a plan in the sidebar
  const lineCount = (p: ReturnType<typeof planSidebarTreePresentation>) => {
    if (!p.visible) return 0;
    const headerLines = p.omitHeaderWhenDirect ? 0 : 1;
    const childLines = p.collapsed ? 0 : p.visibleRows.length;
    return headerLines + childLines;
  };

  // 1. Focused density, background session, 1 subagent -> always 1 direct line (the subagent itself)
  for (const st of ["running", "completed", "failed"] as const) {
    const p = planSidebarTreePresentation({
      tree: mkTree([st]),
      isActiveWorkspace: false,
      allArchived: false,
      prefs: { density: "focused", hideInactiveFinished: false },
      formatNodeName: (n) => n.role,
    });
    assert.equal(p.visible, true);
    assert.equal(p.collapsed, false, `1 subagent (${st}) should render itself directly`);
    assert.equal(p.omitHeaderWhenDirect, true, `1 subagent (${st}) should omit summary header`);
    assert.equal(lineCount(p), 1, `1 subagent (${st}) must occupy strictly 1 line`);
  }

  // 2. Focused density, background session, 2 subagents -> always 1 summary line across running/done/failed
  for (const statuses of [
    ["running", "completed"] as Array<"running" | "completed" | "failed">,
    ["running", "running"] as Array<"running" | "completed" | "failed">,
    ["completed", "completed"] as Array<"running" | "completed" | "failed">,
    ["failed", "completed"] as Array<"running" | "completed" | "failed">,
  ]) {
    const p = planSidebarTreePresentation({
      tree: mkTree(statuses),
      isActiveWorkspace: false,
      allArchived: false,
      prefs: { density: "focused", hideInactiveFinished: false },
      formatNodeName: (n) => n.role,
    });
    assert.equal(p.visible, true);
    assert.equal(p.collapsed, true, `2 subagents (${statuses.join(",")}) must stay collapsed summary line`);
    assert.equal(p.omitHeaderWhenDirect, false);
    assert.equal(lineCount(p), 1, `2 subagents (${statuses.join(",")}) must occupy strictly 1 line`);
  }

  // 3. Manual click expands 2-subagent background session and stays expanded across running -> done
  for (const statuses of [
    ["running", "completed"] as Array<"running" | "completed" | "failed">,
    ["completed", "completed"] as Array<"running" | "completed" | "failed">,
  ]) {
    const p = planSidebarTreePresentation({
      tree: mkTree(statuses),
      isActiveWorkspace: false,
      allArchived: false,
      manualCollapsed: false,
      prefs: { density: "focused", hideInactiveFinished: false },
      formatNodeName: (n) => n.role,
    });
    assert.equal(p.collapsed, false, "manual expansion must stay across state changes");
    assert.equal(p.omitHeaderWhenDirect, false, "keep toggle header so user can collapse back");
    assert.equal(lineCount(p), 3, "header + 2 rows = 3 lines in both running and done");
  }

  // 4. Compact density on background sessions: state changes alone NEVER change line count
  {
    const runLines = lineCount(
      planSidebarTreePresentation({
        tree: mkTree(["running", "completed"]),
        isActiveWorkspace: false,
        allArchived: false,
        prefs: { density: "compact", hideInactiveFinished: false },
        formatNodeName: (n) => n.role,
      }),
    );
    const doneLines = lineCount(
      planSidebarTreePresentation({
        tree: mkTree(["completed", "completed"]),
        isActiveWorkspace: false,
        allArchived: false,
        prefs: { density: "compact", hideInactiveFinished: false },
        formatNodeName: (n) => n.role,
      }),
    );
    const failLines = lineCount(
      planSidebarTreePresentation({
        tree: mkTree(["failed", "completed"]),
        isActiveWorkspace: false,
        allArchived: false,
        prefs: { density: "compact", hideInactiveFinished: false },
        formatNodeName: (n) => n.role,
      }),
    );
    assert.equal(runLines, 1, "compact: running stays 1 line");
    assert.equal(runLines, doneLines, "compact: running vs done must keep same line count");
    assert.equal(doneLines, failLines, "compact: done vs failed must keep same line count");
  }

  // 5. R6: `expanded` density matches 1.9.8 behaviour item-by-item
  // (background settled: 1-2 direct rows, 3+ & swarm collapsed; running/failed: expanded; active: same)
  {
    const exp1Done = planSidebarTreePresentation({
      tree: mkTree(["completed"]),
      isActiveWorkspace: false,
      allArchived: false,
      prefs: { density: "expanded", hideInactiveFinished: false },
      formatNodeName: (n) => n.role,
    });
    assert.equal(exp1Done.collapsed, false);
    assert.equal(exp1Done.omitHeaderWhenDirect, true);

    const exp2Done = planSidebarTreePresentation({
      tree: mkTree(["completed", "completed"]),
      isActiveWorkspace: false,
      allArchived: false,
      prefs: { density: "expanded", hideInactiveFinished: false },
      formatNodeName: (n) => n.role,
    });
    assert.equal(exp2Done.collapsed, false, "expanded 1.9.8: 2 settled rows expand directly");
    assert.equal(exp2Done.omitHeaderWhenDirect, true, "expanded 1.9.8: <=2 settled rows omit header");

    const exp4Done = planSidebarTreePresentation({
      tree: mkTree(["completed", "completed", "completed", "completed"]),
      isActiveWorkspace: false,
      allArchived: false,
      prefs: { density: "expanded", hideInactiveFinished: false },
      formatNodeName: (n) => n.role,
    });
    assert.equal(exp4Done.collapsed, true, "expanded 1.9.8: 4 settled rows collapse to summary");
    assert.equal(exp4Done.omitHeaderWhenDirect, false);

    const exp4Run = planSidebarTreePresentation({
      tree: mkTree(["running", "completed", "completed", "completed"]),
      isActiveWorkspace: false,
      allArchived: false,
      prefs: { density: "expanded", hideInactiveFinished: false },
      formatNodeName: (n) => n.role,
    });
    assert.equal(exp4Run.collapsed, false, "expanded 1.9.8: 4 running rows auto-expand");
    assert.equal(exp4Run.omitHeaderWhenDirect, false, "expanded 1.9.8: >3 rows keep header");

    const exp4Fail = planSidebarTreePresentation({
      tree: mkTree(["failed", "completed", "completed", "completed"]),
      isActiveWorkspace: false,
      allArchived: false,
      prefs: { density: "expanded", hideInactiveFinished: false },
      formatNodeName: (n) => n.role,
    });
    assert.equal(exp4Fail.collapsed, true, "expanded 1.9.8: settled background 4-row with old failure stays collapsed");

    const expActive4Fail = planSidebarTreePresentation({
      tree: mkTree(["failed", "completed", "completed", "completed"]),
      isActiveWorkspace: true,
      allArchived: false,
      prefs: { density: "expanded", hideInactiveFinished: false },
      formatNodeName: (n) => n.role,
    });
    assert.equal(expActive4Fail.collapsed, false, "expanded 1.9.8: active failed expands");
  }

  // 5. Active (opened) session keeps present behaviour (expands while running, collapses when done)
  const activeRun = planSidebarTreePresentation({
    tree: mkTree(["running", "completed"]),
    isActiveWorkspace: true,
    allArchived: false,
    prefs: { density: "focused", hideInactiveFinished: false },
    formatNodeName: (n) => n.role,
  });
  const activeDone = planSidebarTreePresentation({
    tree: mkTree(["completed", "completed"]),
    isActiveWorkspace: true,
    allArchived: false,
    prefs: { density: "focused", hideInactiveFinished: false },
    formatNodeName: (n) => n.role,
  });
  assert.equal(activeRun.collapsed, false, "active workspace auto-expands while running");
  assert.equal(activeDone.collapsed, true, "active workspace collapses when done");
});

// ===========================================================================
// R5-Server: Contract schema (`includeWorkspaceIds`) + SWR cache key isolation
// ===========================================================================

test("R5-Server: contract accepts includeWorkspaceIds (max 60) and SWR cache isolates unscoped vs includeWorkspaceIds vs compact", async () => {
  const parsed = manageSubagentsRpc.input.parse({
    action: "tree",
    includeWorkspaceIds: ["ws-4", "ws-5"],
    includeTimeline: false,
    limit: 20,
    source: "timeline-inline",
  });
  assert.deepEqual(parsed.includeWorkspaceIds, ["ws-4", "ws-5"]);

  resetSubagentRpcCacheForTesting();
  let calls = 0;
  const tree1 = makeWsTree("ws-1", "agent-1", "Row 1");
  const tree4 = makeWsTree("ws-4", "agent-4", "Row 4");
  const deps = {
    nowMs: () => 2_000_000,
    canSmartSkip: async () => false,
    executeCli: async (input: { includeWorkspaceIds?: string[] }) => {
      calls += 1;
      const trees = input.includeWorkspaceIds?.includes("ws-4") ? [tree1, tree4] : [tree1];
      return {
        ok: true,
        action: "tree" as const,
        targetAgentId: null,
        targetWorkspaceId: null,
        targetConversationId: null,
        summary: {
          agentsWithSubagents: trees.length,
          totalSubagents: trees.reduce((a, t) => a + t.subagentSummary.total, 0),
          runningSubagents: 0,
          completedSubagents: trees.reduce((a, t) => a + t.subagentSummary.total, 0),
          failedSubagents: 0,
        },
        trees,
        singleConversation: null,
        message: "ok",
        durationMs: 10,
      };
    },
  };

  const rUnscoped = await handleManageSubagentsWithDeps(
    { action: "tree", includeTimeline: false, limit: 20 },
    {} as never,
    deps,
  );
  const rWithIncludeA = await handleManageSubagentsWithDeps(
    { action: "tree", includeWorkspaceIds: ["ws-4", "ws-5"], includeTimeline: false, limit: 20, source: "timeline-inline" },
    {} as never,
    deps,
  );
  const rWithIncludeB = await handleManageSubagentsWithDeps(
    { action: "tree", includeWorkspaceIds: ["ws-6", "ws-7"], includeTimeline: false, limit: 20, source: "timeline-inline" },
    {} as never,
    deps,
  );
  assert.equal(calls, 3, "different includeWorkspaceIds sets must not collide in SWR cache key");
  assert.equal(rUnscoped.trees.length, 1);
  assert.equal(rWithIncludeA.trees.length, 2);
  assert.equal(rWithIncludeB.trees.length, 1);
  assert.equal(SUBAGENTS_LEFT_SIDEBAR_TOGGLE_TESTID.length > 0, true);

  // Server row-set cache cap: 65 distinct includeWorkspaceIds sets must stay capped at <= 50
  resetSubagentRpcCacheForTesting();
  for (let i = 0; i < 65; i += 1) {
    await handleManageSubagentsWithDeps(
      {
        action: "tree",
        includeWorkspaceIds: [`ws-cap-${i}`],
        includeTimeline: false,
        limit: 20,
        source: "timeline-inline",
      },
      {} as never,
      deps,
    );
  }
  assert.equal(
    getSubagentRowSetCacheSizeForTesting(),
    50,
    "server row-set cache must evict oldest sets past 50 entries",
  );
});

// ===========================================================================
// R5-R1 (Review v2 Test 1): When the global limit is reached mid-batch (16),
// requested `includeWorkspaceIds` sitting later in the same batch MUST still
// be returned, and `checkedWorkspaceIds` lists the requested rows.
// ===========================================================================

test("R5-R1: Phase 2 rewinds to batch start when limitTrees is hit mid-batch so no requested workspace is dropped", async () => {
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-r1-midbatch-"));
  try {
    const nowMs = Date.now();
    const brain = path.join(tmpHome, ".gemini", "antigravity-cli", "brain");
    const agentBucket = path.join(tmpHome, ".paseo", "agents", "proj");
    await Promise.all([
      fs.mkdir(brain, { recursive: true }),
      fs.mkdir(agentBucket, { recursive: true }),
    ]);

    // Create 18 workspaces (all in batch 0 [0..15] and batch 1 [16..17]) with subagents,
    // sorted newest-first by updatedAt. With limit=10, Phase 1 breaks mid-batch at index 9,
    // leaving indices 10..15 in the SAME 16-item batch!
    const total = 18;
    for (let idx = 0; idx < total; idx += 1) {
      const num = String(idx).padStart(2, "0");
      const rootCid = `10000000-0000-4000-8000-0000000000${num}`;
      const subCid = `20000000-0000-4000-8000-0000000000${num}`;
      const rootDir = path.join(brain, rootCid, ".system_generated", "logs");
      const subDir = path.join(brain, subCid, ".system_generated", "logs");
      await Promise.all([
        fs.mkdir(rootDir, { recursive: true }),
        fs.mkdir(subDir, { recursive: true }),
      ]);
      const ts = new Date(nowMs - idx * 60_000).toISOString();
      await fs.writeFile(
        path.join(agentBucket, `ag-${num}.json`),
        JSON.stringify({
          id: `ag-${num}`,
          workspaceId: `ws-${num}`,
          provider: "antigravity",
          title: `Session ${num}`,
          lastStatus: "idle",
          updatedAt: ts,
          persistence: {
            metadata: { pluginProviderPersistence: { version: 1, data: { sessionId: rootCid } } },
          },
        }),
      );
      await fs.writeFile(
        path.join(rootDir, "transcript.jsonl"),
        [
          JSON.stringify({
            step_index: 0,
            type: "PLANNER_RESPONSE",
            tool_calls: [{ name: "invoke_subagent", args: { TypeName: "research", Role: "Scout", Prompt: "check" } }],
          }),
          JSON.stringify({
            step_index: 1,
            type: "GENERIC",
            status: "DONE",
            content: JSON.stringify({ conversationId: subCid }),
          }),
        ].join("\n") + "\n",
      );
      await fs.writeFile(
        path.join(subDir, "transcript.jsonl"),
        `${JSON.stringify({ step_index: 0, type: "PLANNER_RESPONSE", tool_calls: [], content: "done" })}\n`,
      );
    }

    invalidateAgentIndexCache({ homeDir: tmpHome });
    resetSubagentNativeCacheForTesting();

    // Ask for limit=10 plus workspaces 11, 13, 15 (ALL in the tail of batch 0!) and 17 (batch 1).
    const requested = ["ws-11", "ws-13", "ws-15", "ws-17"];
    const res = await executeManageSubagentsNative(
      {
        action: "tree",
        includeTimeline: false,
        limit: 10,
        includeWorkspaceIds: requested,
        source: "timeline-inline",
      },
      nowMs,
      { homeDir: tmpHome, nowMs: () => nowMs },
    );

    assert.equal(res.ok, true);
    assert.deepEqual(res.checkedWorkspaceIds, requested);
    const gotWs = new Set(res.trees.map((t) => t.workspaceId));
    for (const w of requested) {
      assert.equal(gotWs.has(w), true, `R1: mid-batch requested workspace ${w} must not be dropped`);
    }
    // Verify R3 retained fields are present in compact response
    const t11 = res.trees.find((t) => t.workspaceId === "ws-11")!;
    assert.equal(t11.title, "Session 11");
    assert.equal(typeof t11.workspaceName, "string");
    assert.equal(typeof t11.rootStepCount, "number");
    assert.equal(typeof t11.rootToolCallCount, "number");
    assert.equal(typeof t11.flatSubagents[0]?.toolCallCount, "number");
    assert.equal(t11.flatSubagents[0]?.transcriptPath, undefined, "compact response still strips long drawer fields");
  } finally {
    invalidateAgentIndexCache({ homeDir: tmpHome });
    resetSubagentNativeCacheForTesting();
    await fs.rm(tmpHome, { recursive: true, force: true });
  }
});

// ===========================================================================
// R5-R2 (Review v2 Test 2 + 1-miss stability): Archived agent with row still
// present stays intact on 1st miss, removes block on 2nd consecutive miss;
// old server without checkedWorkspaceIds behaves like 1.9.8.
// ===========================================================================

test("R5-R2: checkedWorkspaceIds keeps block on 1 single miss, removes on 2 consecutive misses, and falls back to 1.9.8 on old server", async () => {
  // Scenario A: New server with checkedWorkspaceIds
  {
    const env = makeR3Env("/workspace/ws-0");
    const list = env.doc.createElement("div");
    const rowEls = new Map<string, ReturnType<typeof env.doc.createElement>>();
    for (let i = 0; i < 6; i += 1) {
      const id = `ws-${i}`;
      const { row } = makeSidebarRowWithTickingTime(
        env.doc,
        `sidebar-workspace-row-local:${id}`,
        `Row ${i}`,
        `${i + 1}m`,
        i === 0,
      );
      list.appendChild(row);
      rowEls.set(id, row);
    }
    env.doc.body.appendChild(list);

    const tree0 = makeWsTree("ws-0", "agent-0", "Row 0", { run: 0, done: 1 });
    const tree3 = makeWsTree("ws-3", "agent-3", "Row 3", { run: 1, done: 1 });
    let ws3Archived = false;
    let globalCalls = 0;

    const client: SubagentsTreeWebClient = {
      getLocale: () => "en",
      call: (async (_def: unknown, input: { workspaceId?: string; includeWorkspaceIds?: string[] }) => {
        if (input?.workspaceId) {
          return { ok: true, action: "tree", trees: input.workspaceId === "ws-0" ? [tree0] : [] };
        }
        globalCalls += 1;
        const inc = input?.includeWorkspaceIds ?? [];
        const trees = ws3Archived ? [tree0] : [tree0, tree3];
        return {
          ok: true,
          action: "tree",
          trees,
          checkedWorkspaceIds: inc,
          scannedAtMs: 1_700_000_000_000 + globalCalls * 1_000,
        };
      }) as unknown as SubagentsTreeWebClient["call"],
    };

    await withR3Globals(env, async () => {
      const dispose = installDesktopSubagentsTreeEnhancer(client);
      try {
        await waitUntil(
          () =>
            rowEls.get("ws-3")?.nextElementSibling?.getAttribute("data-testid") ===
            SUBAGENTS_LEFT_SIDEBAR_BLOCK_TESTID,
          3_000,
        );
        const handle = (
          env.win as unknown as { __paseoFinderSubagentsSidebar?: { refreshNow?: () => void } }
        ).__paseoFinderSubagentsSidebar;

        // Agent archived (row stays in sidebar). 1st miss MUST NOT remove the block!
        ws3Archived = true;
        const calls0 = globalCalls;
        handle?.refreshNow?.();
        await waitUntil(() => globalCalls >= calls0 + 1, 2_000);
        await sleep(60);
        assert.equal(
          rowEls.get("ws-3")?.nextElementSibling?.getAttribute("data-testid"),
          SUBAGENTS_LEFT_SIDEBAR_BLOCK_TESTID,
          "1 single missing answer must NOT remove the block (prevents transient flicker)",
        );

        // 2nd consecutive miss -> block is removed cleanly!
        const calls1 = globalCalls;
        handle?.refreshNow?.();
        await waitUntil(
          () =>
            globalCalls >= calls1 + 1 &&
            rowEls.get("ws-3")?.nextElementSibling?.getAttribute("data-testid") !==
              SUBAGENTS_LEFT_SIDEBAR_BLOCK_TESTID,
          2_000,
        );
      } finally {
        dispose();
      }
    });
  }

  // Scenario B: Old server (no checkedWorkspaceIds) -> 1.9.8 behaviour sets running=0 when omitted
  {
    const env = makeR3Env("/workspace/ws-0");
    const list = env.doc.createElement("div");
    const rowEls = new Map<string, ReturnType<typeof env.doc.createElement>>();
    for (let i = 0; i < 5; i += 1) {
      const id = `ws-${i}`;
      const { row } = makeSidebarRowWithTickingTime(
        env.doc,
        `sidebar-workspace-row-local:${id}`,
        `Row ${i}`,
        "5m",
        i === 0,
      );
      list.appendChild(row);
      rowEls.set(id, row);
    }
    env.doc.body.appendChild(list);

    const tree0 = makeWsTree("ws-0", "agent-0", "Row 0", { run: 0, done: 1 });
    const tree3 = makeWsTree("ws-3", "agent-3", "Row 3", { run: 1, done: 1 });
    let omitWs3 = false;
    let calls = 0;

    const oldClient: SubagentsTreeWebClient = {
      getLocale: () => "en",
      call: (async (_def: unknown, input: { workspaceId?: string }) => {
        if (input?.workspaceId) {
          return { ok: true, action: "tree", trees: input.workspaceId === "ws-0" ? [tree0] : [] };
        }
        calls += 1;
        // Old server: NO `checkedWorkspaceIds` field!
        return { ok: true, action: "tree", trees: omitWs3 ? [tree0] : [tree0, tree3] };
      }) as unknown as SubagentsTreeWebClient["call"],
    };

    await withR3Globals(env, async () => {
      const dispose = installDesktopSubagentsTreeEnhancer(oldClient);
      try {
        await waitUntil(
          () => /1\/2 running/i.test(rowEls.get("ws-3")?.nextElementSibling?.textContent ?? ""),
          3_000,
        );
        omitWs3 = true;
        const c0 = calls;
        const handle = (
          env.win as unknown as { __paseoFinderSubagentsSidebar?: { refreshNow?: () => void } }
        ).__paseoFinderSubagentsSidebar;
        handle?.refreshNow?.();
        await waitUntil(
          () => calls >= c0 + 1 && !/running/i.test(rowEls.get("ws-3")?.nextElementSibling?.textContent ?? ""),
          2_000,
        );
      } finally {
        dispose();
      }
    });
  }
});

// ===========================================================================
// R5-R3 (Review v2 Test 3 + compact never overwrites full):
// (a) Compact update preserves long fields of already-cached full tree while
//     updating fresh counts/status;
// (b) Opening drawer from compact cache with failing `inspect` shows ZERO
//     "undefined" strings anywhere in the drawer.
// ===========================================================================

test("R5-R3: compact prefetch preserves full cached fields and drawer never prints undefined even when inspect fails", async () => {
  const env = makeR3Env("/workspace/ws-1");
  const list = env.doc.createElement("div");
  const { row } = makeSidebarRowWithTickingTime(
    env.doc,
    "sidebar-workspace-row-local:ws-1",
    "Workspace Alpha",
    "2m",
    true,
  );
  list.appendChild(row);
  env.doc.body.appendChild(list);

  const makeFullTree = (run: number, done: number) => {
    const t = makeWsTree("ws-1", "agent-1", "SESSION TITLE", { run, done });
    t.workspaceName = "WORKSPACE NAME";
    t.rootStepCount = 42;
    t.rootToolCallCount = 7;
    t.flatSubagents = t.flatSubagents.map((s) => ({
      ...s,
      promptPreview: "KEEP THIS FULL PROMPT",
      transcriptPath: "/logs/sub.jsonl",
      lastToolName: "read_file",
      toolCallCount: 9,
    }));
    return t;
  };
  const makeCompactTree = (run: number, done: number) => {
    const full = makeFullTree(run, done);
    return {
      agentId: full.agentId,
      workspaceId: full.workspaceId,
      workspaceName: full.workspaceName,
      title: full.title,
      model: full.model,
      agentStatus: full.agentStatus,
      archived: false,
      rootConversationId: full.rootConversationId,
      rootStepCount: full.rootStepCount,
      rootToolCallCount: full.rootToolCallCount,
      updatedAt: full.updatedAt,
      subagentSummary: full.subagentSummary,
      flatSubagents: full.flatSubagents.map((s) => ({
        conversationId: s.conversationId,
        parentConversationId: s.parentConversationId,
        depth: s.depth,
        subAgentType: s.subAgentType,
        role: s.role,
        status: s.status,
        stepCount: s.stepCount,
        toolCallCount: s.toolCallCount,
        updatedAt: s.updatedAt,
      })),
    };
  };

  let inspectShouldFail = false;
  let globalPhase = 0;

  const client: SubagentsTreeWebClient = {
    getLocale: () => "en",
    call: (async (
      _def: unknown,
      input: { action?: string; workspaceId?: string; includeWorkspaceIds?: string[] },
    ) => {
      if (input?.action === "inspect") {
        if (inspectShouldFail) throw new Error("Inspect timeout");
        return { ok: true, action: "inspect", trees: [makeFullTree(1, 1)], singleConversation: null };
      }
      if (input?.workspaceId) {
        // First scope fetch returns compact tree with missing optional fields to test zero-undefined
        return { ok: true, action: "tree", trees: [makeCompactTree(1, 1)] };
      }
      globalPhase += 1;
      // Compact global prefetch updates counts (0 running, 2 done) while omitting promptPreview/transcriptPath
      return {
        ok: true,
        action: "tree",
        trees: [makeCompactTree(0, 2)],
        checkedWorkspaceIds: input?.includeWorkspaceIds ?? [],
      };
    }) as unknown as SubagentsTreeWebClient["call"],
  };

  await withR3Globals(env, async () => {
    const dispose = installDesktopSubagentsTreeEnhancer(client);
    try {
      await waitUntil(() => globalPhase >= 1, 3_000);

      // Part A: Open drawer while inspect FAILS -> must show 0 "undefined" strings!
      inspectShouldFail = true;
      env.win.dispatchEvent(
        Object.assign(new R3Event("keydown"), {
          key: "b",
          metaKey: true,
          shiftKey: true,
          altKey: false,
          ctrlKey: false,
        }) as unknown as Event,
      );
      await waitUntil(
        () => Boolean(env.doc.querySelector('[data-testid="paseo-finder-subagents-drawer"]')),
        2_000,
      );
      await sleep(80);
      const drawer1 = env.doc.querySelector('[data-testid="paseo-finder-subagents-drawer"]')!;
      assert.equal(
        /undefined/i.test(drawer1.textContent ?? ""),
        false,
        `R3: drawer must never contain "undefined" when inspect fails (got: ${(drawer1.textContent ?? "").slice(0, 240)})`,
      );
      assert.match(drawer1.textContent ?? "", /WORKSPACE NAME/);

      // Close drawer (Escape)
      env.win.dispatchEvent(Object.assign(new R3Event("keydown"), { key: "Escape" }) as unknown as Event);

      // Part B: Open drawer with inspect SUCCEEDING (loads full promptPreview + transcriptPath into cache)
      inspectShouldFail = false;
      env.win.dispatchEvent(
        Object.assign(new R3Event("keydown"), {
          key: "b",
          metaKey: true,
          shiftKey: true,
          altKey: false,
          ctrlKey: false,
        }) as unknown as Event,
      );
      await waitUntil(
        () => /KEEP THIS FULL PROMPT/.test(env.doc.querySelector('[data-testid="paseo-finder-subagents-drawer"]')?.textContent ?? ""),
        2_000,
      );
      env.win.dispatchEvent(Object.assign(new R3Event("keydown"), { key: "Escape" }) as unknown as Event);

      // Trigger another COMPACT prefetch (same tree, updated counts 0/2, NO promptPreview/transcriptPath)
      const pBefore = globalPhase;
      const handle = (
        env.win as unknown as { __paseoFinderSubagentsSidebar?: { refreshNow?: () => void } }
      ).__paseoFinderSubagentsSidebar;
      handle?.refreshNow?.();
      await waitUntil(() => globalPhase >= pBefore + 1, 2_000);

      // Reopen drawer while inspect FAILS -> long fields from full cache MUST STILL BE PRESERVED!
      inspectShouldFail = true;
      env.win.dispatchEvent(
        Object.assign(new R3Event("keydown"), {
          key: "b",
          metaKey: true,
          shiftKey: true,
          altKey: false,
          ctrlKey: false,
        }) as unknown as Event,
      );
      await waitUntil(
        () => Boolean(env.doc.querySelector('[data-testid="paseo-finder-subagents-drawer"]')),
        2_000,
      );
      await sleep(80);
      const drawer2Text =
        env.doc.querySelector('[data-testid="paseo-finder-subagents-drawer"]')?.textContent ?? "";
      assert.equal(/undefined/i.test(drawer2Text), false, "R3: zero undefined after compact merge");
      assert.match(
        drawer2Text,
        /KEEP THIS FULL PROMPT/,
        "R3: compact prefetch must preserve long fields (promptPreview) of already-cached full tree",
      );
      assert.match(
        drawer2Text,
        /Reveal Transcript/,
        "R3: compact prefetch must preserve transcriptPath (Reveal Transcript button)",
      );
    } finally {
      dispose();
    }
  });
});

// ===========================================================================
// R5-R4 (Review v2 Test 4): While a running task exists and server keeps
// failing, regular 3s/9s poll MUST NOT bypass the growing retry backoff
// (intervals grow 3s -> 6s -> 12s, not firing every 3s!).
// ===========================================================================

test("R5-R4: while a task is running and requests fail repeatedly, regular poll yields to growing retry backoff (3s -> 6s)", async () => {
  const env = makeR3Env("/workspace/ws-1");
  const list = env.doc.createElement("div");
  const { row } = makeSidebarRowWithTickingTime(
    env.doc,
    "sidebar-workspace-row-local:ws-1",
    "Running Row",
    "1m",
    false,
  );
  list.appendChild(row);
  env.doc.body.appendChild(list);

  const runningTree = makeWsTree("ws-1", "agent-1", "Running Row", { run: 1, done: 1 });
  let shouldFail = false;
  let initDone = false;
  const failTimes: number[] = [];

  const client: SubagentsTreeWebClient = {
    getLocale: () => "en",
    call: (async (_def: unknown, input: { workspaceId?: string; includeWorkspaceIds?: string[] }) => {
      if (input?.workspaceId) {
        return { ok: true, action: "tree", trees: [runningTree] };
      }
      if (shouldFail) {
        failTimes.push(Date.now());
        throw new Error("Server unreachable");
      }
      initDone = true;
      return {
        ok: true,
        action: "tree",
        trees: [runningTree],
        checkedWorkspaceIds: input?.includeWorkspaceIds ?? [],
      };
    }) as unknown as SubagentsTreeWebClient["call"],
  };

  await withR3Globals(env, async () => {
    const dispose = installDesktopSubagentsTreeEnhancer(client);
    try {
      await waitUntil(() => initDone, 3_000);
      // Flip server to failing and let the natural 9s running poll hit the first failure
      // (at that point `now - lastBatchPrefetchMs >= 8s`, so without the R4 `prefetchRetryTimer === null`
      // guard the 3s poll would bypass backoff and fire every 3s!).
      shouldFail = true;

      // Wait for 3 failed attempts: #1 (~9s natural poll), #2 (+3s), #3 (+6s).
      await waitUntil(() => failTimes.length >= 3, 22_000);
      const gap1 = failTimes[1]! - failTimes[0]!;
      const gap2 = failTimes[2]! - failTimes[1]!;
      assert.ok(gap1 >= 2_400 && gap1 <= 4_500, `R4: first retry gap should be ~3s (got ${gap1}ms)`);
      assert.ok(
        gap2 >= 5_000 && gap2 <= 8_000,
        `R4: second retry gap must grow to ~6s instead of firing every 3s via poll (got ${gap2}ms)`,
      );
    } finally {
      dispose();
    }
  });
});

// ===========================================================================
// R5-RowSet5s: First row-set change triggers after ~300ms; subsequent row-set
// changes wait at least 5s between requests (no 1-req-per-reorder storm).
// ===========================================================================

test("R5-RowSet5s: first row-set change fires after ~300ms and second change waits >=5s", async () => {
  const env = makeR3Env("/workspace/ws-0");
  const list = env.doc.createElement("div");
  for (let i = 0; i < 5; i += 1) {
    const { row } = makeSidebarRowWithTickingTime(
      env.doc,
      `sidebar-workspace-row-local:ws-${i}`,
      `Row ${i}`,
      "5m",
      i === 0,
    );
    list.appendChild(row);
  }
  env.doc.body.appendChild(list);

  const reqTimes: number[] = [];
  const client: SubagentsTreeWebClient = {
    getLocale: () => "en",
    call: (async (_def: unknown, input: { workspaceId?: string; includeWorkspaceIds?: string[] }) => {
      if (input?.workspaceId) return { ok: true, action: "tree", trees: [] };
      reqTimes.push(Date.now());
      return { ok: true, action: "tree", trees: [], checkedWorkspaceIds: input?.includeWorkspaceIds ?? [] };
    }) as unknown as SubagentsTreeWebClient["call"],
  };

  await withR3Globals(env, async () => {
    const dispose = installDesktopSubagentsTreeEnhancer(client);
    try {
      await waitUntil(() => reqTimes.length >= 1, 3_000);

      // 1st row-set change -> should fire in ~300ms
      const t1 = Date.now();
      const { row: rA } = makeSidebarRowWithTickingTime(env.doc, "sidebar-workspace-row-local:ws-new-a", "New A", "1m");
      list.appendChild(rA);
      await waitUntil(() => reqTimes.length >= 2, 2_000);
      assert.ok(reqTimes[1]! - t1 < 1_500, `1st row-set change should fire promptly (~300ms, got ${reqTimes[1]! - t1}ms)`);

      // 2nd row-set change right after -> must wait >= ~5s from the 1st row-set request!
      const { row: rB } = makeSidebarRowWithTickingTime(env.doc, "sidebar-workspace-row-local:ws-new-b", "New B", "1m");
      list.appendChild(rB);
      await sleep(1_200);
      assert.equal(reqTimes.length, 2, "2nd row-set change must NOT fire within 1.2s (5s min gap)");
      await waitUntil(() => reqTimes.length >= 3, 6_000);
      const gap = reqTimes[2]! - reqTimes[1]!;
      assert.ok(gap >= 4_500, `gap between two row-set requests must be >= 5s (got ${gap}ms)`);
    } finally {
      dispose();
    }
  });
});

// ===========================================================================
// Version 4 (N1–N4) Tests — written RED against Version 3 before fixes
// ===========================================================================

function makeNativeTranscriptLine(step: number, childCid: string, role = "Worker") {
  return JSON.stringify({
    step_index: step,
    created_at: "2026-12-15T10:00:00.000Z",
    type: "PLANNER_RESPONSE",
    tool_calls: [
      {
        id: `call-${step}`,
        name: "invoke_subagent",
        arguments_json: JSON.stringify({
          TypeName: "self",
          Role: role,
          Prompt: `Task ${step}`,
        }),
      },
    ],
  });
}

function makeNativeGenericResultLine(step: number, childCid: string) {
  return JSON.stringify({
    step_index: step,
    created_at: "2026-12-15T10:00:01.000Z",
    type: "GENERIC",
    content: JSON.stringify({ conversationId: childCid }),
  });
}

async function writeFakeAgentAndTranscript(
  homeDir: string,
  opts: {
    agentId: string;
    workspaceId: string;
    cid: string;
    childCid?: string;
    archivedAt?: string | null;
    withSubagent?: boolean;
  },
) {
  const agentsDir = path.join(homeDir, ".paseo", "agents");
  await fs.mkdir(agentsDir, { recursive: true });
  const agentFile = path.join(agentsDir, `${opts.agentId}.json`);
  const agentDoc: Record<string, unknown> = {
    id: opts.agentId,
    workspaceId: opts.workspaceId,
    provider: "antigravity",
    title: `Title ${opts.agentId}`,
    model: "gemini-3",
    updatedAt: "2026-12-15T10:05:00.000Z",
    lastStatus: "idle",
    persistence: {
      provider: "antigravity",
      sessionId: `plugin:${JSON.stringify({ data: { conversationId: opts.cid } })}`,
    },
  };
  if (opts.archivedAt) {
    agentDoc.archivedAt = opts.archivedAt;
  }
  await fs.writeFile(agentFile, JSON.stringify(agentDoc), "utf8");

  const logsDir = path.join(homeDir, ".gemini", "antigravity-cli", "brain", opts.cid, ".system_generated", "logs");
  await fs.mkdir(logsDir, { recursive: true });
  const transcriptPath = path.join(logsDir, "transcript.jsonl");
  if (opts.withSubagent !== false) {
    const childCid = opts.childCid ?? `${opts.cid}-child`;
    const lines = [
      makeNativeTranscriptLine(0, childCid),
      makeNativeGenericResultLine(1, childCid),
      JSON.stringify({
        step_index: 2,
        created_at: "2026-12-15T10:00:02.000Z",
        type: "SYSTEM_MESSAGE",
        source: "SYSTEM",
        content: `Subagent ${childCid} has gone idle`,
      }),
    ].join("\n") + "\n";
    await fs.writeFile(transcriptPath, lines, "utf8");

    const childLogsDir = path.join(
      homeDir,
      ".gemini",
      "antigravity-cli",
      "brain",
      childCid,
      ".system_generated",
      "logs",
    );
    await fs.mkdir(childLogsDir, { recursive: true });
    await fs.writeFile(
      path.join(childLogsDir, "transcript.jsonl"),
      JSON.stringify({
        step_index: 0,
        created_at: "2026-12-15T10:00:01.500Z",
        type: "PLANNER_RESPONSE",
        content: "Child finished cleanly",
      }) + "\n",
      "utf8",
    );
  } else {
    const plainLines = [
      JSON.stringify({
        step_index: 0,
        created_at: "2026-12-15T10:00:00.000Z",
        type: "USER_INPUT",
        content: "Hello",
      }),
      JSON.stringify({
        step_index: 1,
        created_at: "2026-12-15T10:00:01.000Z",
        type: "PLANNER_RESPONSE",
        content: "Hi there",
      }),
    ].join("\n") + "\n";
    await fs.writeFile(transcriptPath, plainLines, "utf8");
  }
  return { agentsDir, agentFile, transcriptPath };
}

test("R5-N1: merge starts from next (drops stale liveActivity, swarmMeta, nestedSubagentCount) and hides lastToolName when not running", async (t) => {
  const BASE_MS = 1_700_000_000_000;
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: BASE_MS });

  const env = makeR3Env("/workspace/ws-n1");
  const list = env.doc.createElement("div");
  const { row } = makeSidebarRowWithTickingTime(
    env.doc,
    "sidebar-workspace-row-local:ws-n1",
    "Swarm Row",
    "1m",
    true,
  );
  list.appendChild(row);
  env.doc.body.appendChild(list);

  // Phase 0: running swarm with liveActivity, lastToolName, nestedSubagentCount, promptPreview, transcriptPath
  // Phase 1: swarm member transitions working -> stopped/killed/failed without liveActivity (compact response)
  // Phase 2: swarmMeta & swarmMemberState removed completely (no longer swarm), nestedSubagentCount removed
  let phase: 0 | 1 | 2 = 0;

  const buildTree = () => {
    const base = makeWsTree("ws-n1", "agent-n1", "Swarm Row", {
      run: phase === 0 ? 1 : 0,
      done: phase === 2 ? 2 : 1,
      fail: phase === 1 ? 1 : 0,
    });
    const w0 = {
      ...base.flatSubagents[0]!,
      conversationId: "w-n1-0",
      role: "Worker 0",
      status: (phase === 0 ? "running" : phase === 1 ? "failed" : "completed") as
        | "running"
        | "failed"
        | "completed",
      badge: phase === 0 ? "running" : phase === 1 ? "failed" : "completed",
      stepCount: phase === 0 ? 3 : 8,
    };
    const w1 = {
      ...base.flatSubagents[1]!,
      conversationId: "w-n1-1",
      role: "Worker 1",
      status: "completed" as const,
      badge: "completed",
      stepCount: 4,
    };

    if (phase === 0) {
      return {
        ...base,
        cwd: "/repo/n1",
        swarmMeta: {
          swarmId: "sw-n1",
          title: "Swarm N1",
          phase: "working" as const,
          inProgress: true,
          workingCount: 1,
          waitingCount: 1,
          completedCount: 0,
          failedCount: 0,
          primaryTotal: 2,
          total: 2,
          systemCount: 0,
          primaryWorkingCount: 1,
        },
        flatSubagents: [
          {
            ...w0,
            promptPreview: "KEEP_LONG_PROMPT_N1",
            transcriptPath: "/tmp/keep-n1.jsonl",
            lastToolName: "edit_file",
            liveActivity: "EDITING x.ts",
            swarmMemberState: "working" as const,
            isSystemRoleWorker: false,
            nestedSubagentCount: 2,
            nestedRunningCount: 1,
          },
          {
            ...w1,
            swarmMemberState: "waiting" as const,
            isSystemRoleWorker: false,
          },
        ],
      };
    }

    if (phase === 1) {
      // Compact response: omits promptPreview, transcriptPath, lastToolName, liveActivity, nestedSubagentCount
      const compactW0 = {
        conversationId: w0.conversationId,
        parentConversationId: w0.parentConversationId,
        depth: w0.depth,
        subAgentType: w0.subAgentType,
        role: w0.role,
        status: "failed" as const,
        stepCount: w0.stepCount,
        toolCallCount: 5,
        updatedAt: w0.updatedAt,
        swarmMemberState: "stopped" as const,
        isSystemRoleWorker: false,
      };
      const compactW1 = {
        conversationId: w1.conversationId,
        parentConversationId: w1.parentConversationId,
        depth: w1.depth,
        subAgentType: w1.subAgentType,
        role: w1.role,
        status: "completed" as const,
        stepCount: w1.stepCount,
        toolCallCount: 2,
        updatedAt: w1.updatedAt,
        swarmMemberState: "killed" as const,
        isSystemRoleWorker: false,
      };
      return {
        agentId: base.agentId,
        workspaceId: base.workspaceId,
        workspaceName: base.workspaceName,
        title: base.title,
        model: base.model,
        agentStatus: "idle",
        archived: false,
        rootConversationId: base.rootConversationId,
        rootStepCount: base.rootStepCount,
        rootToolCallCount: base.rootToolCallCount,
        updatedAt: base.updatedAt,
        subagentSummary: {
          total: 2,
          running: 0,
          completed: 1,
          failed: 1,
          maxDepth: 1,
          totalSubagentSteps: 12,
        },
        swarmMeta: {
          swarmId: "sw-n1",
          title: "Swarm N1",
          phase: "failed" as const,
          inProgress: false,
          workingCount: 0,
          waitingCount: 0,
          completedCount: 1,
          failedCount: 1,
          primaryTotal: 2,
          total: 2,
          systemCount: 0,
          primaryWorkingCount: 0,
        },
        flatSubagents: [compactW0, compactW1],
      };
    }

    // Phase 2: swarmMeta & swarmMemberState & nestedSubagentCount all gone
    return {
      agentId: base.agentId,
      workspaceId: base.workspaceId,
      workspaceName: base.workspaceName,
      title: base.title,
      model: base.model,
      agentStatus: "idle",
      archived: false,
      rootConversationId: base.rootConversationId,
      rootStepCount: base.rootStepCount,
      rootToolCallCount: base.rootToolCallCount,
      updatedAt: base.updatedAt,
      subagentSummary: {
        total: 2,
        running: 0,
        completed: 2,
        failed: 0,
        maxDepth: 1,
        totalSubagentSteps: 12,
      },
      flatSubagents: [
        {
          conversationId: w0.conversationId,
          parentConversationId: w0.parentConversationId,
          depth: w0.depth,
          subAgentType: w0.subAgentType,
          role: w0.role,
          status: "completed" as const,
          stepCount: w0.stepCount,
          toolCallCount: 5,
          updatedAt: w0.updatedAt,
        },
        {
          conversationId: w1.conversationId,
          parentConversationId: w1.parentConversationId,
          depth: w1.depth,
          subAgentType: w1.subAgentType,
          role: w1.role,
          status: "completed" as const,
          stepCount: w1.stepCount,
          toolCallCount: 2,
          updatedAt: w1.updatedAt,
        },
      ],
    };
  };

  let scanTick = BASE_MS;
  const client: SubagentsTreeWebClient = {
    getLocale: () => "en",
    call: (async (_def: unknown, input: { workspaceId?: string; includeWorkspaceIds?: string[]; action?: string }) => {
      if (input?.action === "inspect" || input?.action === "timeline") {
        // Simulate inspect failing so drawer must rely on merged cached tree
        return { ok: false, action: input.action, trees: [] };
      }
      if (input?.workspaceId) {
        return { ok: true, action: "tree", trees: [buildTree()] };
      }
      scanTick += 1_000;
      return {
        ok: true,
        action: "tree",
        trees: [buildTree()],
        checkedWorkspaceIds: input?.includeWorkspaceIds ?? [],
        scannedAtMs: scanTick,
      };
    }) as unknown as SubagentsTreeWebClient["call"],
  };

  const tickSeconds = async (sec: number) => {
    for (let i = 0; i < sec * 4; i += 1) {
      t.mock.timers.tick(250);
      await Promise.resolve();
      await Promise.resolve();
    }
  };

  await withR3Globals(env, async () => {
    const dispose = installDesktopSubagentsTreeEnhancer(client);
    try {
      await tickSeconds(3);
      assert.ok(
        env.doc.querySelector(`[data-testid="${SUBAGENTS_LEFT_SIDEBAR_BLOCK_TESTID}"]`),
        "initial swarm block should mount",
      );

      // Move to Phase 1 (stopped/failed, no liveActivity) and let natural 9s running poll refresh
      phase = 1;
      await tickSeconds(12);
      assert.equal(
        env.doc
          .querySelector(`[data-testid="${SUBAGENTS_LEFT_SIDEBAR_BLOCK_TESTID}"]`)
          ?.getAttribute("data-swarm-phase"),
        "failed",
        "block should transition to failed phase",
      );

      // Expand sidebar block to inspect item tooltip
      const toggle = env.doc.querySelector(
        `[data-testid="${SUBAGENTS_LEFT_SIDEBAR_TOGGLE_TESTID}"]`,
      ) as HTMLElement | null;
      if (toggle && !env.doc.querySelector('[data-testid^="paseo-finder-subagents-tree-item-"]')) {
        toggle.click();
      }
      await tickSeconds(1);
      const itemRow = env.doc.querySelector(
        '[data-testid^="paseo-finder-subagents-tree-item-"]',
      ) as HTMLElement | null;
      assert.ok(itemRow, "sidebar item row should render");
      assert.equal(
        itemRow.title.includes("EDITING x.ts"),
        false,
        `N1: stopped/failed worker tooltip must NOT keep stale liveActivity (got: ${itemRow.title})`,
      );

      // Open drawer on Worker 0 -> must keep promptPreview (long field) but NOT show stale lastToolName ("edit_file")
      itemRow.click();
      await tickSeconds(1);
      const drawerText =
        env.doc.querySelector('[data-testid="paseo-finder-subagents-drawer"]')?.textContent ?? "";
      assert.match(
        drawerText,
        /KEEP_LONG_PROMPT_N1/,
        "N1: whitelisted long field promptPreview must still be preserved across compact merge",
      );
      assert.equal(
        drawerText.includes("edit_file"),
        false,
        `N1: non-running worker drawer must NOT display stale lastToolName as current action (got: ${drawerText})`,
      );

      // Move to Phase 2 (swarmMeta & swarmMemberState removed) -> advance past 120s idle poll so both scoped & batch refresh
      phase = 2;
      await tickSeconds(125);
      const blockAfter = env.doc.querySelector(
        `[data-testid="${SUBAGENTS_LEFT_SIDEBAR_BLOCK_TESTID}"]`,
      );
      assert.ok(blockAfter, "sidebar block should still exist in Phase 2");
      assert.equal(
        blockAfter.getAttribute("data-swarm-phase") || "",
        "",
        `N1: response without swarmMeta must stop showing Swarm (got data-swarm-phase=${blockAfter.getAttribute("data-swarm-phase")})`,
      );
      assert.equal(
        /Swarm/i.test(blockAfter.textContent ?? ""),
        false,
        `N1: response without swarmMeta must not show Swarm label (got: ${blockAfter.textContent})`,
      );
    } finally {
      dispose();
    }
  });
});

test("R5-N2: single miss served twice from real handleManageSubagentsWithDeps cache (shared fake clock) never removes block; missing scannedAtMs counts 0 misses", async (t) => {
  resetSubagentRpcCacheForTesting();
  const BASE_MS = 1_700_000_000_000;
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: BASE_MS });

  const env = makeR3Env("/workspace/none");
  const list = env.doc.createElement("div");
  for (let i = 0; i < 6; i += 1) {
    const { row } = makeSidebarRowWithTickingTime(
      env.doc,
      `sidebar-workspace-row-local:ws-${i}`,
      `Row ${i}`,
      "10h",
      false,
    );
    list.appendChild(row);
  }
  env.doc.body.appendChild(list);

  // Only running row is ws-3; ws-0 is idle. Real executeCli drops ws-3 ONCE at t=60s.
  let droppedOnce = false;
  let scanCount = 0;
  let dropScanCount = 0;
  let omitScannedAtMsMode = false;

  const executeCli = async (inp: { includeWorkspaceIds?: string[]; workspaceId?: string }) => {
    const elapsedSec = (Date.now() - BASE_MS) / 1000;
    scanCount += 1;
    const shouldDropWs3 = !droppedOnce && elapsedSec >= 60;
    if (shouldDropWs3) {
      droppedOnce = true;
      dropScanCount += 1;
    }
    const ws0 = makeWsTree("ws-0", "ag-0", "Row 0", { run: 0, done: 2 });
    const ws3 = makeWsTree("ws-3", "ag-3", "Row 3", { run: 1, done: 2 });
    const trees = shouldDropWs3 ? [ws0] : [ws0, ws3];
    const baseOut = {
      ok: true,
      action: "tree" as const,
      targetAgentId: null,
      targetWorkspaceId: null,
      targetConversationId: null,
      summary: {
        agentsWithSubagents: trees.length,
        totalSubagents: trees.reduce((acc, tr) => acc + tr.subagentSummary.total, 0),
        runningSubagents: trees.reduce((acc, tr) => acc + tr.subagentSummary.running, 0),
        completedSubagents: trees.reduce((acc, tr) => acc + tr.subagentSummary.completed, 0),
        failedSubagents: 0,
      },
      trees,
      checkedWorkspaceIds: inp.includeWorkspaceIds ?? [],
      ...(omitScannedAtMsMode ? {} : { scannedAtMs: Date.now() }),
      singleConversation: null,
      message: "ok",
      durationMs: 1,
    };
    return baseOut;
  };

  const client: SubagentsTreeWebClient = {
    getLocale: () => "en",
    call: (async (_def: unknown, input: Record<string, unknown>) => {
      const res = await handleManageSubagentsWithDeps(
        input as Parameters<typeof handleManageSubagentsWithDeps>[0],
        {} as Parameters<typeof handleManageSubagentsWithDeps>[1],
        {
          executeCli: executeCli as unknown as NonNullable<
            Parameters<typeof handleManageSubagentsWithDeps>[2]
          >["executeCli"],
          canSmartSkip: async () => false,
          nowMs: () => Date.now(),
        },
      );
      return JSON.parse(JSON.stringify(res));
    }) as unknown as SubagentsTreeWebClient["call"],
  };

  const hasWs3Block = () => {
    const row3 = env.doc.querySelector('[data-testid="sidebar-workspace-row-local:ws-3"]');
    const next = row3?.nextElementSibling as HTMLElement | null;
    return Boolean(next?.getAttribute("data-testid") === SUBAGENTS_LEFT_SIDEBAR_BLOCK_TESTID);
  };

  await withR3Globals(env, async () => {
    const dispose = installDesktopSubagentsTreeEnhancer(client);
    try {
      // Advance 5s for initial prefetch & render
      for (let i = 0; i < 20; i += 1) {
        t.mock.timers.tick(250);
        await Promise.resolve();
        await Promise.resolve();
      }
      assert.equal(hasWs3Block(), true, "ws-3 block must mount initially");

      // Step through 240s (covering drop at 60s, cached replay at ~69s, and 120s idle window)
      let vanishedAtSec: number | null = null;
      for (let sec = 5; sec <= 240; sec += 1) {
        for (let q = 0; q < 4; q += 1) {
          t.mock.timers.tick(250);
          await Promise.resolve();
          await Promise.resolve();
        }
        if (!hasWs3Block() && vanishedAtSec === null) {
          vanishedAtSec = sec;
        }
      }
      assert.equal(dropScanCount, 1, "expected exactly 1 dropped scan at ~60s");
      assert.ok(scanCount >= 4, `expected multiple real scans (got ${scanCount})`);
      assert.equal(
        vanishedAtSec,
        null,
        `N2: single dropped scan served twice from server cache must NEVER remove ws-3 block (vanished at ${vanishedAtSec}s)`,
      );

      // Sub-check: checkedWorkspaceIds WITHOUT scannedAtMs must count 0 misses even across repeated drops
      resetSubagentRpcCacheForTesting();
      omitScannedAtMsMode = true;
      droppedOnce = false; // will drop once, then verify even if every scan drops without scannedAtMs
      dispose();
      let batchCallsNoScanned = 0;
      const dispose2 = installDesktopSubagentsTreeEnhancer({
        getLocale: () => "en",
        call: (async (_def: unknown, input: { workspaceId?: string; includeWorkspaceIds?: string[] }) => {
          if (input?.workspaceId) {
            return { ok: true, action: "tree", trees: [] };
          }
          batchCallsNoScanned += 1;
          if (batchCallsNoScanned === 1) {
            return {
              ok: true,
              action: "tree",
              trees: [makeWsTree("ws-3", "ag-3", "Row 3", { run: 1, done: 1 })],
              checkedWorkspaceIds: input?.includeWorkspaceIds ?? [],
              scannedAtMs: Date.now(),
            };
          }
          // Subsequent batch answers carry checkedWorkspaceIds WITHOUT scannedAtMs -> must count 0 misses
          return {
            ok: true,
            action: "tree",
            trees: [],
            checkedWorkspaceIds: input?.includeWorkspaceIds ?? [],
          };
        }) as unknown as SubagentsTreeWebClient["call"],
      });
      try {
        for (let sec = 0; sec < 40; sec += 1) {
          for (let q = 0; q < 4; q += 1) {
            t.mock.timers.tick(250);
            await Promise.resolve();
            await Promise.resolve();
          }
        }
        assert.ok(
          batchCallsNoScanned >= 3,
          `expected >=3 batch calls without scannedAtMs (got ${batchCallsNoScanned})`,
        );
        assert.equal(
          hasWs3Block(),
          true,
          "N2: response with checkedWorkspaceIds but without scannedAtMs must count 0 misses",
        );
      } finally {
        dispose2();
      }
    } finally {
      dispose();
      resetSubagentRpcCacheForTesting();
    }
  });
});

test("R5-N3a: unreadable transcript does not poison markerCache (restoring permissions recovers tree on next scan)", async () => {
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), "t196-n3-poison-"));
  let transcriptPath = "";
  try {
    invalidateAgentIndexCache();
    resetSubagentNativeCacheForTesting();
    const created = await writeFakeAgentAndTranscript(tmpHome, {
      agentId: "agent-p1",
      workspaceId: "ws-p1",
      cid: "cid-p1-root",
      childCid: "cid-p1-child",
    });
    transcriptPath = created.transcriptPath;

    // 1. Make transcript unreadable (chmod 0)
    await fs.chmod(transcriptPath, 0o000);
    const res1 = await executeManageSubagentsNative(
      { action: "tree", limit: 20, includeWorkspaceIds: ["ws-p1"] },
      Date.now(),
      { homeDir: tmpHome },
    );
    assert.equal(res1.trees.length, 0, "unreadable transcript cannot yield a tree");

    // 2. Restore read permission WITHOUT changing content/mtime and WITHOUT clearing caches!
    await fs.chmod(transcriptPath, 0o600);
    const res2 = await executeManageSubagentsNative(
      { action: "tree", limit: 20, includeWorkspaceIds: ["ws-p1"] },
      Date.now(),
      { homeDir: tmpHome },
    );
    assert.equal(
      res2.trees.length,
      1,
      "N3: restoring transcript readability must recover tree on next scan (markerCache must NOT be poisoned)",
    );
    assert.equal(res2.trees[0]!.workspaceId, "ws-p1");
    assert.equal(
      res1.checkedWorkspaceIds?.includes("ws-p1"),
      false,
      "N3: unreadable transcript must NOT be listed in checkedWorkspaceIds",
    );
  } finally {
    if (transcriptPath) {
      await fs.chmod(transcriptPath, 0o600).catch(() => {});
    }
    invalidateAgentIndexCache();
    resetSubagentNativeCacheForTesting();
    await fs.rm(tmpHome, { recursive: true, force: true });
  }
});

test("R5-N3b: checkedWorkspaceIds lists only workspaces with a definitive conclusion (unreadable/missing/truncated transcript, corrupt agent JSON, unreadable dir, other-host omitted; archived & clean-empty included)", async () => {
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), "t196-n3-conclusive-"));
  let agentsDir = "";
  let agent2File = "";
  let transcript2Path = "";
  try {
    const a1 = await writeFakeAgentAndTranscript(tmpHome, {
      agentId: "agent-1",
      workspaceId: "ws-1",
      cid: "cid-1-root",
    });
    const a2 = await writeFakeAgentAndTranscript(tmpHome, {
      agentId: "agent-2",
      workspaceId: "ws-2",
      cid: "cid-2-root",
    });
    await writeFakeAgentAndTranscript(tmpHome, {
      agentId: "agent-3",
      workspaceId: "ws-3",
      cid: "cid-3-root",
    });
    await writeFakeAgentAndTranscript(tmpHome, {
      agentId: "agent-empty",
      workspaceId: "ws-empty",
      cid: "cid-empty-root",
      withSubagent: false,
    });
    agentsDir = a1.agentsDir;
    agent2File = a2.agentFile;
    transcript2Path = a2.transcriptPath;

    const origAgent2 = await fs.readFile(agent2File, "utf8");
    const origTranscript2 = await fs.readFile(transcript2Path);
    const reqIds = ["ws-1", "ws-2", "ws-3", "ws-empty", "other-host-row"];

    const runFresh = async () => {
      invalidateAgentIndexCache();
      resetSubagentNativeCacheForTesting();
      return executeManageSubagentsNative(
        { action: "tree", limit: 20, includeWorkspaceIds: reqIds },
        Date.now(),
        { homeDir: tmpHome },
      );
    };

    // Baseline: ws-1/2/3/empty are conclusive; other-host-row has no agent info on this host -> NOT listed
    const baseRes = await runFresh();
    assert.deepEqual(
      [...(baseRes.checkedWorkspaceIds ?? [])].sort(),
      ["ws-1", "ws-2", "ws-3", "ws-empty"],
      "N3: baseline must include known local rows (including clean-empty) and omit other-host-row",
    );
    assert.equal(typeof baseRes.scannedAtMs, "number", "N2: native response must include scannedAtMs");

    // 1. Transcript unreadable (chmod 0)
    await fs.chmod(transcript2Path, 0o000);
    const rUnreadable = await runFresh();
    await fs.chmod(transcript2Path, 0o600);
    assert.equal(
      rUnreadable.checkedWorkspaceIds?.includes("ws-2"),
      false,
      "N3: unreadable transcript must NOT list ws-2 in checkedWorkspaceIds",
    );

    // 2. Transcript briefly missing
    await fs.rename(transcript2Path, `${transcript2Path}.tmp`);
    const rMissing = await runFresh();
    await fs.rename(`${transcript2Path}.tmp`, transcript2Path);
    assert.equal(
      rMissing.checkedWorkspaceIds?.includes("ws-2"),
      false,
      "N3: missing transcript must NOT list ws-2 in checkedWorkspaceIds",
    );

    // 3. Transcript truncated mid-rewrite (60 bytes half JSON line)
    await fs.writeFile(transcript2Path, origTranscript2.subarray(0, 60));
    const rTrunc = await runFresh();
    await fs.writeFile(transcript2Path, origTranscript2);
    assert.equal(
      rTrunc.checkedWorkspaceIds?.includes("ws-2"),
      false,
      "N3: truncated mid-rewrite transcript must NOT list ws-2 in checkedWorkspaceIds",
    );

    // 4. Agent JSON half-written (80 bytes invalid JSON)
    await fs.writeFile(agent2File, origAgent2.slice(0, 80), "utf8");
    const rHalfAgent = await runFresh();
    await fs.writeFile(agent2File, origAgent2, "utf8");
    assert.equal(
      rHalfAgent.checkedWorkspaceIds?.includes("ws-2"),
      false,
      "N3: half-written agent JSON must NOT list ws-2 in checkedWorkspaceIds",
    );

    // 5. Agents directory unreadable (chmod 0)
    await fs.chmod(agentsDir, 0o000);
    const rDirUnreadable = await runFresh();
    await fs.chmod(agentsDir, 0o700);
    assert.deepEqual(
      rDirUnreadable.checkedWorkspaceIds,
      [],
      "N3: unreadable agents directory must list NO workspaces in checkedWorkspaceIds",
    );

    // 6. Agent archived -> IS conclusive (listed in checkedWorkspaceIds, not in trees)
    const archivedDoc = { ...JSON.parse(origAgent2), archivedAt: "2026-12-15T10:10:00.000Z" };
    await fs.writeFile(agent2File, JSON.stringify(archivedDoc), "utf8");
    const rArchived = await runFresh();
    await fs.writeFile(agent2File, origAgent2, "utf8");
    assert.equal(
      rArchived.trees.some((tr) => tr.workspaceId === "ws-2"),
      false,
      "archived agent should not appear in active trees",
    );
    assert.equal(
      rArchived.checkedWorkspaceIds?.includes("ws-2"),
      true,
      "N3: archived agent is conclusive and MUST be listed in checkedWorkspaceIds",
    );
  } finally {
    if (agentsDir) await fs.chmod(agentsDir, 0o700).catch(() => {});
    if (transcript2Path) await fs.chmod(transcript2Path, 0o600).catch(() => {});
    invalidateAgentIndexCache();
    resetSubagentNativeCacheForTesting();
    await fs.rm(tmpHome, { recursive: true, force: true });
  }
});

test("R5-N4: sidebar prefetch never evicts the currently open workspace even after consecutive misses", async (t) => {
  const BASE_MS = 1_700_000_000_000;
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: BASE_MS });

  const env = makeR3Env("/workspace/ws-open");
  const list = env.doc.createElement("div");
  const { row: openRow } = makeSidebarRowWithTickingTime(
    env.doc,
    "sidebar-workspace-row-local:ws-open",
    "Open Row",
    "1m",
    true,
  );
  const { row: bgRow } = makeSidebarRowWithTickingTime(
    env.doc,
    "sidebar-workspace-row-local:ws-bg",
    "Background Row",
    "5m",
    false,
  );
  list.appendChild(openRow);
  list.appendChild(bgRow);
  env.doc.body.appendChild(list);

  // Add native agent-composer so composer bar mounts for the open session
  const composerWrap = env.doc.createElement("div");
  const composer = env.doc.createElement("div");
  composer.setAttribute("data-testid", "agent-composer");
  composerWrap.appendChild(composer);
  env.doc.body.appendChild(composerWrap);

  const openTree = makeWsTree("ws-open", "ag-open", "Open Row", { run: 0, done: 2 });
  const bgTree = makeWsTree("ws-bg", "ag-bg", "Background Row", { run: 1, done: 1 });

  let sidebarBatchCall = 0;
  let scannedAt = BASE_MS;
  const client: SubagentsTreeWebClient = {
    getLocale: () => "en",
    call: (async (_def: unknown, input: { workspaceId?: string; includeWorkspaceIds?: string[] }) => {
      if (input?.workspaceId) {
        return { ok: true, action: "tree", trees: [openTree] };
      }
      sidebarBatchCall += 1;
      scannedAt += 10_000;
      if (sidebarBatchCall === 1) {
        return {
          ok: true,
          action: "tree",
          trees: [openTree, bgTree],
          checkedWorkspaceIds: input?.includeWorkspaceIds ?? [],
          scannedAtMs: scannedAt,
        };
      }
      // Calls 2, 3, 4: sidebar query omits BOTH ws-open and ws-bg with distinct scannedAtMs
      return {
        ok: true,
        action: "tree",
        trees: [],
        checkedWorkspaceIds: input?.includeWorkspaceIds ?? [],
        scannedAtMs: scannedAt,
      };
    }) as unknown as SubagentsTreeWebClient["call"],
  };

  await withR3Globals(env, async () => {
    const dispose = installDesktopSubagentsTreeEnhancer(client);
    try {
      for (let i = 0; i < 12; i += 1) {
        t.mock.timers.tick(250);
        await Promise.resolve();
        await Promise.resolve();
      }
      assert.equal(
        env.doc.querySelectorAll(`[data-testid="${SUBAGENTS_LEFT_SIDEBAR_BLOCK_TESTID}"]`).length,
        2,
        "both ws-open and ws-bg blocks should mount initially",
      );
      assert.ok(
        env.doc.querySelector(`[data-testid="${SUBAGENTS_COMPOSER_BAR_TESTID}"]`),
        "composer bar should mount for open session",
      );

      // Step every 250ms across 35s and verify ws-open block & composer bar NEVER vanish even briefly
      let openBlockVanishedAtSec: number | null = null;
      let composerBarVanishedAtSec: number | null = null;
      for (let step = 0; step < 35 * 4; step += 1) {
        t.mock.timers.tick(250);
        await Promise.resolve();
        await Promise.resolve();
        const openNext = openRow.nextElementSibling as HTMLElement | null;
        if (
          openNext?.getAttribute("data-testid") !== SUBAGENTS_LEFT_SIDEBAR_BLOCK_TESTID &&
          openBlockVanishedAtSec === null
        ) {
          openBlockVanishedAtSec = Math.round(((step + 1) * 250) / 1000);
        }
        if (
          !env.doc.querySelector(`[data-testid="${SUBAGENTS_COMPOSER_BAR_TESTID}"]`) &&
          composerBarVanishedAtSec === null
        ) {
          composerBarVanishedAtSec = Math.round(((step + 1) * 250) / 1000);
        }
      }
      assert.ok(sidebarBatchCall >= 3, `expected >=3 sidebar batch calls (got ${sidebarBatchCall})`);

      // Background ws-bg MUST be evicted after 2 distinct misses
      const bgNext = bgRow.nextElementSibling as HTMLElement | null;
      assert.notEqual(
        bgNext?.getAttribute("data-testid"),
        SUBAGENTS_LEFT_SIDEBAR_BLOCK_TESTID,
        "non-open background row should be evicted after 2 distinct misses",
      );

      // Open ws-open MUST NEVER vanish even for a single tick!
      assert.equal(
        openBlockVanishedAtSec,
        null,
        `N4: currently open workspace block must NEVER be evicted by sidebar prefetch (vanished at ${openBlockVanishedAtSec}s)`,
      );
      assert.equal(
        composerBarVanishedAtSec,
        null,
        `N4: currently open workspace composer bar must NEVER vanish on sidebar prefetch miss (vanished at ${composerBarVanishedAtSec}s)`,
      );
    } finally {
      dispose();
    }
  });
});

// ===========================================================================
// L1 (1.9.9 final narrowing of N4):
// Sidebar query protects the open session ONLY while its own scoped request
// has NOT confirmed empty (strictly separated from sidebar-cached trees).
//   1. Own request returns empty -> normal 2-distinct-scans eviction applies
//      (even if a lagging sidebar SWR response briefly writes an idle tree
//      into shared cache after own request confirmed empty).
//   2. Own request fails (`ok: false`) or throws -> block & bar stay mounted.
//   3. Sidebar misses open session while own request succeeds -> block & bar
//      never flicker.
// ===========================================================================

test("R5-L1-1: open session whose own request returns empty follows normal 2-distinct-scan removal (not fooled by lagging sidebar cache)", async (t) => {
  const BASE_MS = 1_700_000_000_000;
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: BASE_MS });

  const env = makeR3Env("/workspace/ws-l1");
  const list = env.doc.createElement("div");
  const { row: openRow } = makeSidebarRowWithTickingTime(
    env.doc,
    "sidebar-workspace-row-local:ws-l1",
    "Open Running Row",
    "1m",
    true,
  );
  list.appendChild(openRow);
  env.doc.body.appendChild(list);

  const composerWrap = env.doc.createElement("div");
  const composer = env.doc.createElement("div");
  composer.setAttribute("data-testid", "agent-composer");
  composerWrap.appendChild(composer);
  env.doc.body.appendChild(composerWrap);

  const runningTree = makeWsTree("ws-l1", "ag-l1", "Open Running Row", { run: 1, done: 1 });
  const staleLaggingSidebarIdleTree = makeWsTree("ws-l1", "ag-l1", "Open Running Row", {
    run: 0,
    done: 2,
  });

  // Phases:
  //   0: both own & sidebar return runningTree
  //   1: own returns empty; sidebar serves 1 lagging SWR response (runningTree -> idle) to test source isolation
  //   2: own returns empty; sidebar misses ws-l1 once (distinct scannedAtMs #1) -> block must stay after 1 miss
  //   3: own returns empty; sidebar misses ws-l1 a second time (distinct scannedAtMs #2) -> block must be removed!
  let ownEmpty = false;
  let sidebarMode: "running" | "lagging-stale" | "miss" = "running";
  let scannedAt = BASE_MS;
  let missSidebarCalls = 0;

  const client: SubagentsTreeWebClient = {
    getLocale: () => "en",
    call: (async (_def: unknown, input: { workspaceId?: string; includeWorkspaceIds?: string[] }) => {
      if (input?.workspaceId) {
        return { ok: true, action: "tree", trees: ownEmpty ? [] : [runningTree] };
      }
      scannedAt += 10_000;
      if (sidebarMode === "running") {
        return {
          ok: true,
          action: "tree",
          trees: [runningTree],
          checkedWorkspaceIds: input?.includeWorkspaceIds ?? [],
          scannedAtMs: scannedAt,
        };
      }
      if (sidebarMode === "lagging-stale") {
        // Flip immediately to miss for subsequent scans after injecting 1 lagging idle tree
        sidebarMode = "miss";
        return {
          ok: true,
          action: "tree",
          trees: [staleLaggingSidebarIdleTree],
          checkedWorkspaceIds: input?.includeWorkspaceIds ?? [],
          scannedAtMs: scannedAt,
        };
      }
      missSidebarCalls += 1;
      return {
        ok: true,
        action: "tree",
        trees: [],
        checkedWorkspaceIds: input?.includeWorkspaceIds ?? [],
        scannedAtMs: scannedAt,
      };
    }) as unknown as SubagentsTreeWebClient["call"],
  };

  const hasBlock = () =>
    (openRow.nextElementSibling as HTMLElement | null)?.getAttribute("data-testid") ===
    SUBAGENTS_LEFT_SIDEBAR_BLOCK_TESTID;

  const tickSeconds = async (sec: number) => {
    for (let i = 0; i < sec * 4; i += 1) {
      t.mock.timers.tick(250);
      await Promise.resolve();
      await Promise.resolve();
    }
  };

  await withR3Globals(env, async () => {
    const dispose = installDesktopSubagentsTreeEnhancer(client);
    try {
      await tickSeconds(3);
      assert.equal(hasBlock(), true, "initial running block must mount");
      assert.ok(
        env.doc.querySelector(`[data-testid="${SUBAGENTS_COMPOSER_BAR_TESTID}"]`),
        "initial composer bar must mount",
      );

      // Step 1: own request returns empty (session archived / gone); composer bar clears.
      // Let own 3s poll run, then let sidebar inject 1 lagging SWR idle tree (shared cache overwrite test).
      ownEmpty = true;
      await tickSeconds(4);
      assert.equal(
        Boolean(env.doc.querySelector(`[data-testid="${SUBAGENTS_COMPOSER_BAR_TESTID}"]`)),
        false,
        "composer bar should clear once own request returns empty",
      );

      // Trigger lagging sidebar response (writes idle tree into shared treeCacheByKey), then 1st real miss
      sidebarMode = "lagging-stale";
      await tickSeconds(10); // lagging SWR arrives (~9s while running) -> flips to miss
      // Now advance through idle poll for 1st miss (~60s)
      await tickSeconds(65);
      assert.equal(
        missSidebarCalls,
        1,
        `expected exactly 1 miss scan after lagging SWR (got ${missSidebarCalls})`,
      );
      assert.equal(
        hasBlock(),
        true,
        "L1: after only 1 distinct miss scan, normal rule must still keep the block",
      );

      // Advance through 2nd distinct miss scan (~60s) -> block MUST now be removed!
      await tickSeconds(65);
      assert.ok(
        missSidebarCalls >= 2,
        `expected >=2 distinct miss scans (got ${missSidebarCalls})`,
      );
      assert.equal(
        hasBlock(),
        false,
        "L1: open session whose own request returned empty must be removed after 2 distinct sidebar misses (not stuck running forever)",
      );
    } finally {
      dispose();
    }
  });
});

test("R5-L1-2: open session whose own request fails (ok:false) or throws keeps sidebar block and composer bar", async (t) => {
  for (const mode of ["ok-false", "throw"] as const) {
    const BASE_MS = 1_700_000_000_000;
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: BASE_MS });

    const env = makeR3Env("/workspace/ws-l1-err");
    const list = env.doc.createElement("div");
    const { row: openRow } = makeSidebarRowWithTickingTime(
      env.doc,
      "sidebar-workspace-row-local:ws-l1-err",
      "Open Err Row",
      "1m",
      true,
    );
    list.appendChild(openRow);
    env.doc.body.appendChild(list);

    const composerWrap = env.doc.createElement("div");
    const composer = env.doc.createElement("div");
    composer.setAttribute("data-testid", "agent-composer");
    composerWrap.appendChild(composer);
    env.doc.body.appendChild(composerWrap);

    const runningTree = makeWsTree("ws-l1-err", "ag-l1-err", "Open Err Row", { run: 1, done: 1 });
    let failOwn = false;
    let missSidebar = false;
    let scannedAt = BASE_MS;
    let sidebarMissCount = 0;

    const client: SubagentsTreeWebClient = {
      getLocale: () => "en",
      call: (async (_def: unknown, input: { workspaceId?: string; includeWorkspaceIds?: string[] }) => {
        if (input?.workspaceId) {
          if (failOwn) {
            if (mode === "throw") throw new Error("transient own read error");
            return { ok: false, action: "tree", trees: [] };
          }
          return { ok: true, action: "tree", trees: [runningTree] };
        }
        scannedAt += 10_000;
        if (missSidebar) {
          sidebarMissCount += 1;
          return {
            ok: true,
            action: "tree",
            trees: [],
            checkedWorkspaceIds: input?.includeWorkspaceIds ?? [],
            scannedAtMs: scannedAt,
          };
        }
        return {
          ok: true,
          action: "tree",
          trees: [runningTree],
          checkedWorkspaceIds: input?.includeWorkspaceIds ?? [],
          scannedAtMs: scannedAt,
        };
      }) as unknown as SubagentsTreeWebClient["call"],
    };

    const tickSeconds = async (sec: number) => {
      for (let i = 0; i < sec * 4; i += 1) {
        t.mock.timers.tick(250);
        await Promise.resolve();
        await Promise.resolve();
      }
    };

    await withR3Globals(env, async () => {
      const dispose = installDesktopSubagentsTreeEnhancer(client);
      try {
        await tickSeconds(3);
        assert.equal(
          (openRow.nextElementSibling as HTMLElement | null)?.getAttribute("data-testid"),
          SUBAGENTS_LEFT_SIDEBAR_BLOCK_TESTID,
          `[${mode}] initial block must mount`,
        );

        failOwn = true;
        missSidebar = true;
        await tickSeconds(35);
        assert.ok(
          sidebarMissCount >= 3,
          `[${mode}] expected >=3 distinct sidebar miss scans (got ${sidebarMissCount})`,
        );
        assert.equal(
          (openRow.nextElementSibling as HTMLElement | null)?.getAttribute("data-testid"),
          SUBAGENTS_LEFT_SIDEBAR_BLOCK_TESTID,
          `L1 [${mode}]: failed/thrown own request must preserve sidebar block`,
        );
        assert.ok(
          env.doc.querySelector(`[data-testid="${SUBAGENTS_COMPOSER_BAR_TESTID}"]`),
          `L1 [${mode}]: failed/thrown own request must preserve composer bar`,
        );
      } finally {
        dispose();
      }
    });
    t.mock.timers.reset();
  }
});

test("R5-L1-3: sidebar occasionally missing open session while own request succeeds causes 0 block or composer-bar flicker", async (t) => {
  const BASE_MS = 1_700_000_000_000;
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: BASE_MS });

  const env = makeR3Env("/workspace/ws-l1-ok");
  const list = env.doc.createElement("div");
  const { row: openRow } = makeSidebarRowWithTickingTime(
    env.doc,
    "sidebar-workspace-row-local:ws-l1-ok",
    "Open Healthy Row",
    "1m",
    true,
  );
  list.appendChild(openRow);
  env.doc.body.appendChild(list);

  const composerWrap = env.doc.createElement("div");
  const composer = env.doc.createElement("div");
  composer.setAttribute("data-testid", "agent-composer");
  composerWrap.appendChild(composer);
  env.doc.body.appendChild(composerWrap);

  const runningTree = makeWsTree("ws-l1-ok", "ag-l1-ok", "Open Healthy Row", { run: 1, done: 1 });
  let batchCalls = 0;
  let scannedAt = BASE_MS;

  const client: SubagentsTreeWebClient = {
    getLocale: () => "en",
    call: (async (_def: unknown, input: { workspaceId?: string; includeWorkspaceIds?: string[] }) => {
      if (input?.workspaceId) {
        return { ok: true, action: "tree", trees: [runningTree] };
      }
      batchCalls += 1;
      scannedAt += 10_000;
      return {
        ok: true,
        action: "tree",
        trees: batchCalls === 1 ? [runningTree] : [],
        checkedWorkspaceIds: input?.includeWorkspaceIds ?? [],
        scannedAtMs: scannedAt,
      };
    }) as unknown as SubagentsTreeWebClient["call"],
  };

  await withR3Globals(env, async () => {
    const dispose = installDesktopSubagentsTreeEnhancer(client);
    try {
      for (let i = 0; i < 12; i += 1) {
        t.mock.timers.tick(250);
        await Promise.resolve();
        await Promise.resolve();
      }
      assert.equal(
        (openRow.nextElementSibling as HTMLElement | null)?.getAttribute("data-testid"),
        SUBAGENTS_LEFT_SIDEBAR_BLOCK_TESTID,
        "initial block must mount",
      );

      let blockVanishedAt: number | null = null;
      let barVanishedAt: number | null = null;
      for (let step = 0; step < 35 * 4; step += 1) {
        t.mock.timers.tick(250);
        await Promise.resolve();
        await Promise.resolve();
        if (
          (openRow.nextElementSibling as HTMLElement | null)?.getAttribute("data-testid") !==
            SUBAGENTS_LEFT_SIDEBAR_BLOCK_TESTID &&
          blockVanishedAt === null
        ) {
          blockVanishedAt = Math.round(((step + 1) * 250) / 1000);
        }
        if (
          !env.doc.querySelector(`[data-testid="${SUBAGENTS_COMPOSER_BAR_TESTID}"]`) &&
          barVanishedAt === null
        ) {
          barVanishedAt = Math.round(((step + 1) * 250) / 1000);
        }
      }
      assert.ok(batchCalls >= 3, `expected >=3 sidebar batch calls (got ${batchCalls})`);
      assert.equal(blockVanishedAt, null, `L1: open block must never flicker (vanished at ${blockVanishedAt}s)`);
      assert.equal(barVanishedAt, null, `L1: composer bar must never flicker (vanished at ${barVanishedAt}s)`);
    } finally {
      dispose();
    }
  });
});


