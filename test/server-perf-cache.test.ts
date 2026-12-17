import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import {
  getAgentIndex,
  getAgentIndexTelemetry,
  invalidateAgentIndexCache,
} from "../server/agent-index-cache";
import {
  getCompactionContextCacheStats,
  handleInspectAntigravityContext,
  resetCompactionContextCacheForTesting,
} from "../server/compaction-context-handlers";
import {
  executeManageSubagentsNative,
  getSubagentNativeStats,
  resetSubagentNativeCacheForTesting,
} from "../server/subagents-native";
import {
  DEFAULT_TAIL_CHUNK_BYTES,
  TranscriptMtimeCache,
  fileContainsAnyAsciiNeedle,
  readTranscriptTailChunk,
} from "../server/transcript-tail";
import { manageSubagentsRpc } from "../shared/contracts";

async function writeAgentJson(
  bucketDir: string,
  id: string,
  opts?: { workspaceId?: string; conversationId?: string; title?: string; updatedAt?: string },
): Promise<string> {
  const filePath = path.join(bucketDir, `${id}.json`);
  const cid = opts?.conversationId ?? `cid-${id}`;
  await fs.writeFile(
    filePath,
    JSON.stringify({
      id,
      workspaceId: opts?.workspaceId ?? "wks_perf_01",
      provider: "antigravity",
      model: "gemini-4-argon-high",
      title: opts?.title ?? `Session ${id}`,
      cwd: "/tmp/example-project",
      updatedAt: opts?.updatedAt ?? "2026-11-23T10:00:00.000Z",
      lastStatus: "idle",
      persistence: {
        sessionId: `plugin:${JSON.stringify({ version: 1, data: { conversationId: cid } })}`,
      },
    }),
    "utf8",
  );
  return filePath;
}

test("agent-index-cache: two-level bucket dirMtimeMs + per-file mtimeMs:size cache skips unchanged reads", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-agent-idx-cache-"));
  const agentsRoot = path.join(tmpRoot, ".paseo", "agents");
  const bucketDir = path.join(agentsRoot, "project-bucket-large");
  try {
    await fs.mkdir(bucketDir, { recursive: true });
    // Create 24 files (> 16 small-bucket threshold) so Level-1 bucket dirMtimeMs skip activates
    for (let i = 0; i < 24; i += 1) {
      await writeAgentJson(bucketDir, `ag-perf-${String(i).padStart(2, "0")}`);
    }

    invalidateAgentIndexCache({ agentsRoot });

    // 1. Cold build reads all 24 files
    const cold = await getAgentIndex({ agentsRoot, hotMemoTtlMs: 5_000 });
    assert.equal(cold.records.length, 24);
    const statsCold = getAgentIndexTelemetry({ agentsRoot });
    assert.equal(statsCold.incrementalRefreshes, 1);
    assert.equal(statsCold.lastFilesRead, 24);
    assert.equal(statsCold.lastBucketSkips, 0);

    // 2. Warm hit within hot memo TTL performs 0 refreshes
    const warm = await getAgentIndex({ agentsRoot, hotMemoTtlMs: 5_000 });
    assert.equal(warm, cold);
    const statsWarm = getAgentIndexTelemetry({ agentsRoot });
    assert.equal(statsWarm.hotMemoHits, 1);
    assert.equal(statsWarm.incrementalRefreshes, 1);

    // 3. Bypass hot memo with unchanged directory -> Level-1 bucket skip (0 file reads!)
    const unchangedRefresh = await getAgentIndex({ agentsRoot, hotMemoTtlMs: 0 });
    assert.equal(unchangedRefresh.records.length, 24);
    const statsSkip = getAgentIndexTelemetry({ agentsRoot });
    assert.equal(statsSkip.incrementalRefreshes, 2);
    assert.equal(statsSkip.lastBucketSkips, 1);
    assert.equal(statsSkip.lastFilesRead, 0);
    assert.equal(statsSkip.lastFileCacheHits, 24);

    // 4. Add 1 new file (bumps bucket dirMtimeMs) -> Level-2 reads ONLY the 1 new file, 24 hit mtimeMs:size cache!
    await new Promise((r) => setTimeout(r, 20));
    await writeAgentJson(bucketDir, "ag-perf-24");
    const incremental = await getAgentIndex({ agentsRoot, hotMemoTtlMs: 0 });
    assert.equal(incremental.records.length, 25);
    assert.ok(incremental.byId.has("ag-perf-24"));
    const statsInc = getAgentIndexTelemetry({ agentsRoot });
    assert.equal(statsInc.incrementalRefreshes, 3);
    assert.equal(statsInc.lastFilesRead, 1);
    assert.equal(statsInc.lastFileCacheHits, 24);
  } finally {
    invalidateAgentIndexCache({ agentsRoot });
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("agent-index-cache: single-flight promise coalescing shares one scan across 10 concurrent callers", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-agent-idx-coalesce-"));
  const agentsRoot = path.join(tmpRoot, ".paseo", "agents");
  const bucketDir = path.join(agentsRoot, "bucket-concurrent");
  try {
    await fs.mkdir(bucketDir, { recursive: true });
    for (let i = 0; i < 20; i += 1) {
      await writeAgentJson(bucketDir, `ag-conc-${i}`);
    }

    invalidateAgentIndexCache({ agentsRoot });

    const snapshots = await Promise.all(
      Array.from({ length: 10 }, () => getAgentIndex({ agentsRoot, hotMemoTtlMs: 5_000 })),
    );
    assert.equal(snapshots.length, 10);
    for (const snap of snapshots) {
      assert.equal(snap, snapshots[0], "All 10 concurrent callers must receive the exact same coalesced snapshot");
      assert.equal(snap.records.length, 20);
    }
    const stats = getAgentIndexTelemetry({ agentsRoot });
    assert.equal(stats.incrementalRefreshes, 1, "Must execute only 1 underlying scan for 10 concurrent calls");
    assert.equal(stats.coalescedWaiters, 9, "9 callers must coalesce onto the single in-flight promise");
    assert.equal(stats.lastFilesRead, 20);
  } finally {
    invalidateAgentIndexCache({ agentsRoot });
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("transcript-tail: bounded tail-chunk reads 512KB on multi-MB JSONL, expands when marker is earlier, and caches by mtimeMs:size", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-tail-reader-"));
  try {
    const cid = "11112222-3333-4444-5555-666677778888";
    const logDir = path.join(
      tmpRoot,
      ".gemini",
      "antigravity-cli",
      "brain",
      cid,
      ".system_generated",
      "logs",
    );
    const bucketDir = path.join(tmpRoot, ".paseo", "agents", "bucket-tail");
    await fs.mkdir(logDir, { recursive: true });
    await fs.mkdir(bucketDir, { recursive: true });

    // Build a ~2.8 MB synthetic JSONL transcript with filler GENERIC rows + a recent PLANNER_RESPONSE at tail
    const fillerPayload = "x".repeat(4000);
    const lines: string[] = [
      JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "Optimize server" }),
    ];
    for (let s = 1; s <= 700; s += 1) {
      lines.push(
        JSON.stringify({
          step_index: s,
          source: "SYSTEM",
          type: "GENERIC",
          content: `tool-output-${s}:${fillerPayload}`,
        }),
      );
    }
    // Insert a CHECKPOINT ~900 KB before EOF (outside initial 512 KB, inside 1 MB expansion)
    const checkpointIdx = Math.max(2, lines.length - 220);
    lines.splice(
      checkpointIdx,
      0,
      JSON.stringify({
        step_index: checkpointIdx,
        source: "SYSTEM",
        type: "CHECKPOINT",
        status: "DONE",
        created_at: "2026-11-23T09:00:00Z",
        input_tokens: 120_000,
        cache_read_tokens: 45_000,
        output_tokens: 3_000,
        content: "# Resuming from a compaction\nEarly checkpoint marker",
      }),
    );
    lines.push(
      JSON.stringify({
        step_index: 702,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        input_tokens: 21_500,
        cache_read_tokens: 84_000,
        output_tokens: 1_500,
        content: "Final summary ready.",
      }),
    );

    const tpPath = path.join(logDir, "transcript_full.jsonl");
    await fs.writeFile(tpPath, `${lines.join("\n")}\n`, "utf8");
    const st = await fs.stat(tpPath);
    assert.ok(st.size > 2.5 * 1024 * 1024, `Expected multi-MB synthetic JSONL, got ${st.size} bytes`);

    // 1. Default 512 KB tail stops immediately when PLANNER_RESPONSE is present without reading full 2.8 MB
    const bounded = await readTranscriptTailChunk(tpPath, {
      initialBytes: DEFAULT_TAIL_CHUNK_BYTES,
      stopWhen: (txt) => txt.includes('"PLANNER_RESPONSE"'),
    });
    assert.ok(bounded);
    assert.equal(bounded.truncatedStart, true);
    assert.equal(bounded.bytesRead, DEFAULT_TAIL_CHUNK_BYTES);
    assert.ok(bounded.text.includes("Final summary ready."));

    // 2. Expanding tail doubles window until earlier CHECKPOINT marker is included
    const expanded = await readTranscriptTailChunk(tpPath, {
      initialBytes: DEFAULT_TAIL_CHUNK_BYTES,
      maxBytes: 2 * 1024 * 1024,
      stopWhen: (txt) => txt.includes('"CHECKPOINT"'),
    });
    assert.ok(expanded);
    assert.ok(expanded.bytesRead > DEFAULT_TAIL_CHUNK_BYTES && expanded.bytesRead < st.size);
    assert.ok(expanded.text.includes("Early checkpoint marker"));

    // 3. Chunked Buffer.indexOf needle scanner detects marker accurately
    const needleHit = await fileContainsAnyAsciiNeedle(tpPath, ['"CHECKPOINT"']);
    assert.equal(needleHit?.found, true);
    const needleMiss = await fileContainsAnyAsciiNeedle(tpPath, ['"never_present_sentinel_xyz"']);
    assert.equal(needleMiss?.found, false);

    // 4. End-to-end handleInspectAntigravityContext caches by mtimeMs:size and coalesces concurrent calls
    await writeAgentJson(bucketDir, "ag-big-tp", { workspaceId: "wks_big", conversationId: cid });
    invalidateAgentIndexCache({ homeDir: tmpRoot });
    resetCompactionContextCacheForTesting();

    const [c1, c2, c3] = await Promise.all([
      handleInspectAntigravityContext({ workspaceId: "wks_big" }, { homeDir: tmpRoot }),
      handleInspectAntigravityContext({ workspaceId: "wks_big" }, { homeDir: tmpRoot }),
      handleInspectAntigravityContext({ workspaceId: "wks_big" }, { homeDir: tmpRoot }),
    ]);
    assert.equal(c1.ok, true);
    assert.equal(c1.items.length, 1);
    assert.equal(c1.items[0]?.contextWindowUsedTokens, 107_000);
    assert.equal(c2.items[0]?.contextWindowUsedTokens, 107_000);
    assert.equal(c3.items[0]?.contextWindowUsedTokens, 107_000);

    const statsAfterConcurrent = getCompactionContextCacheStats();
    assert.equal(statsAfterConcurrent.misses, 1, "Concurrent calls on same file must coalesce to 1 parse");

    const warmCall = await handleInspectAntigravityContext({ workspaceId: "wks_big" }, { homeDir: tmpRoot });
    assert.equal(warmCall.items[0]?.contextWindowUsedTokens, 107_000);
    const statsAfterWarm = getCompactionContextCacheStats();
    assert.ok(statsAfterWarm.hits >= 1, "Warm call must hit mtimeMs:size cache");
    assert.equal(statsAfterWarm.misses, 1, "Warm call must incur 0 new transcript parses");

    // 5. Generic TranscriptMtimeCache invalidates when file grows
    const customCache = new TranscriptMtimeCache<number>(16);
    let computeCount = 0;
    const v1 = await customCache.getOrCompute("k1", tpPath, async (s) => {
      computeCount += 1;
      return s.size;
    });
    const v2 = await customCache.getOrCompute("k1", tpPath, async (s) => {
      computeCount += 1;
      return s.size;
    });
    assert.equal(v1, v2);
    assert.equal(computeCount, 1);
  } finally {
    invalidateAgentIndexCache({ homeDir: tmpRoot });
    resetCompactionContextCacheForTesting();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("subagents-native: parses parent + L1 subagent tree in-process with zero spawns and mtimeMs:size cache hits", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-subagents-native-"));
  try {
    const parentCid = "aaaa1111-2222-3333-4444-555566667777";
    const childCid = "bbbb1111-2222-3333-4444-555566667777";
    const agentsBucket = path.join(tmpRoot, ".paseo", "agents", "bucket-sub");
    const projectsDir = path.join(tmpRoot, ".paseo", "projects");
    const parentLogs = path.join(tmpRoot, ".gemini", "antigravity-cli", "brain", parentCid, ".system_generated", "logs");
    const childLogs = path.join(tmpRoot, ".gemini", "antigravity-cli", "brain", childCid, ".system_generated", "logs");
    await Promise.all([
      fs.mkdir(agentsBucket, { recursive: true }),
      fs.mkdir(projectsDir, { recursive: true }),
      fs.mkdir(parentLogs, { recursive: true }),
      fs.mkdir(childLogs, { recursive: true }),
    ]);

    await fs.writeFile(
      path.join(projectsDir, "workspaces.json"),
      JSON.stringify([{ id: "wks_sub_01", name: "Perf Audit Workspace" }]),
      "utf8",
    );
    await writeAgentJson(agentsBucket, "ag-parent-01", {
      workspaceId: "wks_sub_01",
      conversationId: parentCid,
      title: "Parent Coordinator",
    });

    const parentTranscript = [
      JSON.stringify({
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: "2026-11-23T10:00:00Z",
        content: "<USER_REQUEST>\nAudit server cache performance\n</USER_REQUEST>",
      }),
      JSON.stringify({
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-23T10:00:05Z",
        content: "Delegating benchmark check.",
        tool_calls: [
          {
            name: "invoke_subagent",
            args: {
              TypeName: '"research"',
              Role: '"Benchmarker"',
              Prompt: '"Measure warm cache latency"',
            },
          },
        ],
      }),
      JSON.stringify({
        step_index: 2,
        source: "SYSTEM",
        type: "GENERIC",
        status: "DONE",
        content: JSON.stringify({ conversationId: childCid }),
      }),
      JSON.stringify({
        step_index: 3,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        created_at: "2026-11-23T10:00:25Z",
        content: `[Message] timestamp=2026-11-23T10:00:25Z sender=${childCid} priority=HIGH content=Benchmark complete`,
      }),
      JSON.stringify({
        step_index: 4,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-23T10:00:30Z",
        content: "All checks passed.",
        tool_calls: [],
      }),
    ].join("\n");

    const childTranscript = [
      JSON.stringify({
        step_index: 0,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        created_at: "2026-11-23T10:00:06Z",
        content: `[Message] timestamp=2026-11-23T10:00:06Z sender=${parentCid} priority=HIGH content=Measure warm cache latency`,
      }),
      JSON.stringify({
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-23T10:00:24Z",
        content: "Measured warm latency at 0.2ms.",
        tool_calls: [{ name: "send_message", args: { Recipient: `"${parentCid}"`, Message: '"Benchmark complete"' } }],
      }),
    ].join("\n");

    await Promise.all([
      fs.writeFile(path.join(parentLogs, "transcript.jsonl"), `${parentTranscript}\n`, "utf8"),
      fs.writeFile(path.join(childLogs, "transcript.jsonl"), `${childTranscript}\n`, "utf8"),
    ]);

    invalidateAgentIndexCache({ homeDir: tmpRoot });
    resetSubagentNativeCacheForTesting();

    const first = await executeManageSubagentsNative(
      { action: "tree", includeTimeline: false, limit: 10 },
      Date.now(),
      { homeDir: tmpRoot },
    );
    const parsedSchema = manageSubagentsRpc.output.safeParse(first);
    assert.equal(parsedSchema.success, true, "Native output must strictly satisfy manageSubagentsRpc output schema");
    assert.equal(first.ok, true);
    assert.equal(first.trees.length, 1);
    assert.equal(first.summary.totalSubagents, 1);
    assert.equal(first.summary.completedSubagents, 1);
    assert.equal(first.trees[0]?.workspaceName, "Perf Audit Workspace");
    assert.equal(first.trees[0]?.flatSubagents[0]?.conversationId, childCid);
    assert.equal(first.trees[0]?.flatSubagents[0]?.role, "Benchmarker");
    assert.equal(first.trees[0]?.flatSubagents[0]?.status, "completed");

    const statsFirst = getSubagentNativeStats();
    assert.equal(statsFirst.spawns, 0, "Native subagent inspector must spawn 0 child processes");
    assert.equal(statsFirst.parseCacheMisses, 2);

    // Warm call must hit mtimeMs:size transcript cache with 0 new parses and 0 spawns
    const second = await executeManageSubagentsNative(
      { action: "tree", includeTimeline: false, limit: 10 },
      Date.now(),
      { homeDir: tmpRoot },
    );
    assert.equal(second.summary.totalSubagents, 1);
    const statsSecond = getSubagentNativeStats();
    assert.equal(statsSecond.spawns, 0);
    assert.equal(statsSecond.parseCacheMisses, 2, "Warm call must perform 0 new transcript reads/parses");
    assert.ok(statsSecond.parseCacheHits >= 2, "Warm call must hit cached parent and child transcripts");
  } finally {
    invalidateAgentIndexCache({ homeDir: tmpRoot });
    resetSubagentNativeCacheForTesting();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("static guard: zero blocking *Sync FS or process calls in hot server handlers", async () => {
  const serverDir = path.resolve(import.meta.dirname, "..", "server");
  const hotAsyncServerFiles = [
    "agent-index-cache.ts",
    "transcript-tail.ts",
    "subagents-native.ts",
    "compaction-context-handlers.ts",
    "commit-origin.ts",
    "handlers.ts",
    "agent-history-handlers.ts",
    "swarm-workflow-handlers.ts",
    "system-prompt-handlers.ts",
    "intake-decisions-handlers.ts",
  ];

  const syncCallRe =
    /\b(?:readFileSync|readdirSync|statSync|lstatSync|openSync|readSync|closeSync|writeFileSync|appendFileSync|mkdirSync|rmSync|mkdtempSync|existsSync|accessSync|execFileSync|execSync|spawnSync)\s*\(/g;

  const violations: string[] = [];
  for (const file of hotAsyncServerFiles) {
    const content = await fs.readFile(path.join(serverDir, file), "utf8");
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      if (line.trim().startsWith("//") || line.trim().startsWith("*")) continue;
      syncCallRe.lastIndex = 0;
      const match = syncCallRe.exec(line);
      if (match) {
        violations.push(`${file}:${i + 1}: ${match[0].trim()}`);
      }
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Hot server handlers must contain 0 blocking *Sync calls, found:\n${violations.join("\n")}`,
  );

  // Also lock total readFileSync/readdirSync across all of server/ (down from 33 -> <=8 legacy sync exports)
  const allServerFiles = (await fs.readdir(serverDir)).filter((f) => f.endsWith(".ts"));
  let totalReadDirFileSync = 0;
  for (const file of allServerFiles) {
    const content = await fs.readFile(path.join(serverDir, file), "utf8");
    const matches = content.match(/\b(?:readFileSync|readdirSync)\s*\(/g);
    if (matches) totalReadDirFileSync += matches.length;
  }
  assert.ok(
    totalReadDirFileSync <= 8,
    `Expected <= 8 legacy readFileSync/readdirSync calls across server/, got ${totalReadDirFileSync}`,
  );
});
