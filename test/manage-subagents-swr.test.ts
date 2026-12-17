import assert from "node:assert/strict";
import { test } from "node:test";
import {
  handleManageSubagentsWithDeps,
  resetSubagentRpcCacheForTesting,
} from "../server/agent-history-handlers.ts";

function makePayload(total: number, running = 0) {
  return {
    ok: true,
    action: "tree" as const,
    targetAgentId: null,
    targetWorkspaceId: null,
    targetConversationId: null,
    summary: {
      agentsWithSubagents: 1,
      totalSubagents: total,
      runningSubagents: running,
      completedSubagents: total - running,
      failedSubagents: 0,
    },
    trees: [],
    singleConversation: null,
    message: `Subagent Tree: 1 session(s) · ${total} subagents`,
    durationMs: 1800,
  };
}

test("handleManageSubagents SWR serves stale cache immediately without blocking on slow CLI", async () => {
  resetSubagentRpcCacheForTesting();
  let fakeNow = 1_000_000;
  let cliCalls = 0;
  let releaseRefresh: (() => void) | null = null;

  const deps = {
    nowMs: () => fakeNow,
    canSmartSkip: async () => false,
    executeCli: async () => {
      cliCalls += 1;
      if (cliCalls === 1) {
        return makePayload(2, 0);
      }
      await new Promise<void>((resolve) => {
        releaseRefresh = resolve;
      });
      return makePayload(3, 0);
    },
  };

  // 1. Cold call awaits first fetch
  const first = await handleManageSubagentsWithDeps(
    { action: "tree", includeTimeline: false, limit: 20 },
    {} as never,
    deps,
  );
  assert.equal(first.summary.totalSubagents, 2);
  assert.equal(cliCalls, 1);

  // 2. Advance past 30s TTL (but within 300s SWR window): must return cached payload immediately without awaiting slow CLI
  fakeNow += 36_000;
  const staleRes = await handleManageSubagentsWithDeps(
    { action: "tree", includeTimeline: false, limit: 20 },
    {} as never,
    deps,
  );
  assert.equal(staleRes.summary.totalSubagents, 2);
  assert.ok(staleRes.durationMs < 50, `Expected SWR hit <50ms, got ${staleRes.durationMs}ms`);
  assert.equal(cliCalls, 2);

  // 3. Another call while background refresh is still pending must not spawn a 3rd CLI call
  const secondStale = await handleManageSubagentsWithDeps(
    { action: "tree", includeTimeline: false, limit: 20 },
    {} as never,
    deps,
  );
  assert.equal(secondStale.summary.totalSubagents, 2);
  assert.equal(cliCalls, 2);

  // 4. Complete background refresh and verify next call returns updated data
  (releaseRefresh as (() => void) | null)?.();
  await new Promise((r) => setTimeout(r, 10));
  const refreshed = await handleManageSubagentsWithDeps(
    { action: "tree", includeTimeline: false, limit: 20 },
    {} as never,
    deps,
  );
  assert.equal(refreshed.summary.totalSubagents, 3);
  assert.equal(cliCalls, 2);
});

test("handleManageSubagents failed background SWR refresh preserves stale payload and clears inFlight", async () => {
  resetSubagentRpcCacheForTesting();
  let fakeNow = 2_000_000;
  let cliCalls = 0;

  const deps = {
    nowMs: () => fakeNow,
    canSmartSkip: async () => false,
    executeCli: async () => {
      cliCalls += 1;
      if (cliCalls === 1) return makePayload(5, 0);
      if (cliCalls === 2) throw new Error("transient python failure");
      return makePayload(6, 0);
    },
  };

  const first = await handleManageSubagentsWithDeps(
    { action: "tree", includeTimeline: false, limit: 20 },
    {} as never,
    deps,
  );
  assert.equal(first.summary.totalSubagents, 5);

  // Expire TTL -> triggers background refresh #2 which rejects
  fakeNow += 36_000;
  const stale = await handleManageSubagentsWithDeps(
    { action: "tree", includeTimeline: false, limit: 20 },
    {} as never,
    deps,
  );
  assert.equal(stale.summary.totalSubagents, 5);
  await new Promise((r) => setTimeout(r, 15));

  // Next call should still serve stale #1 and kick off refresh #3 cleanly (not stuck on rejected inFlight)
  const afterFail = await handleManageSubagentsWithDeps(
    { action: "tree", includeTimeline: false, limit: 20 },
    {} as never,
    deps,
  );
  assert.equal(afterFail.summary.totalSubagents, 5);
  assert.equal(cliCalls, 3);

  await new Promise((r) => setTimeout(r, 15));
  const recovered = await handleManageSubagentsWithDeps(
    { action: "tree", includeTimeline: false, limit: 20 },
    {} as never,
    deps,
  );
  assert.equal(recovered.summary.totalSubagents, 6);
});

test("handleManageSubagents populates agent-only and workspace-only cache keys from batch tree and blocks past 300s SWR cap", async () => {
  resetSubagentRpcCacheForTesting();
  let fakeNow = 3_000_000;
  let cliCalls = 0;

  const sampleTree = {
    agentId: "ag_swr_01",
    workspaceId: "local:wks_swr_01",
    workspaceName: "swr-ws",
    title: "SWR Test",
    cwd: "/tmp",
    model: "flash",
    agentStatus: "idle",
    archived: false,
    rootConversationId: "conv_swr_01",
    rootStepCount: 3,
    rootToolCallCount: 1,
    rootLastMessagePreview: "done",
    rootTimersAndTasks: [],
    updatedAt: "2026-11-16T00:00:00Z",
    subagentSummary: {
      total: 1,
      running: 0,
      completed: 1,
      failed: 0,
      maxDepth: 1,
      totalSubagentSteps: 4,
    },
    flatSubagents: [],
    rootTimeline: [],
  };

  const deps = {
    nowMs: () => fakeNow,
    canSmartSkip: async () => false,
    executeCli: async () => {
      cliCalls += 1;
      return {
        ...makePayload(cliCalls, 0),
        trees: [sampleTree],
      };
    },
  };

  // Batch fetch populates agent-only and workspace-only keys (limit=5)
  await handleManageSubagentsWithDeps(
    { action: "tree", includeTimeline: false, limit: 20 },
    {} as never,
    deps,
  );
  assert.equal(cliCalls, 1);

  const agentOnly = await handleManageSubagentsWithDeps(
    { action: "tree", agentId: "ag_swr_01", includeTimeline: false, limit: 5 },
    {} as never,
    deps,
  );
  assert.equal(agentOnly.trees.length, 1);
  assert.equal(agentOnly.trees[0].agentId, "ag_swr_01");
  assert.equal(cliCalls, 1, "agent-only scope must hit batch-populated cache key");

  // Past 300s SWR cap: must block and fetch fresh payload synchronously
  fakeNow += 305_000;
  const expiredRes = await handleManageSubagentsWithDeps(
    { action: "tree", includeTimeline: false, limit: 20 },
    {} as never,
    deps,
  );
  assert.equal(cliCalls, 2);
  assert.equal(expiredRes.summary.totalSubagents, 2);
});

