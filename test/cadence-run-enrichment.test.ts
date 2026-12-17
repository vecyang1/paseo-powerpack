import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import {
  classifyScheduleRunOutputQuality,
  extractStructuredRunPointers,
  isOutputAlreadyInTranscript,
  isWritebackOnlyText,
} from "../shared/schedule-filter.ts";
import {
  type FoldCandidateRun,
  extractCadenceIdentity,
  foldDuplicateSyntheticRuns,
  loadCadenceArtifactsForRun,
  loadRotatedTranscriptFromDbs,
  pickSubstantiveAssistantSummary,
  resetCadenceEnrichmentCacheForTesting,
} from "../server/cadence-run-enrichment.ts";
import {
  handleInspectScheduleRuns,
  handleOpenScheduleRunSession,
  resetScheduleRunsCacheForTesting,
} from "../server/schedule-runs-handlers.ts";
import {
  readScheduleRunsPreferences,
  resetScheduleRunsPreferences,
  syncScheduleRunsPreferences,
} from "../client/schedule-runs-web.ts";

test("1. output quality classifier, writeback detection, transcript dedupe, and #6 pointer parsing", () => {
  assert.equal(
    classifyScheduleRunOutputQuality({
      id: "ag-state-CAD-20261126-life-partner-2026-11-26",
      output: "Cadence state snapshot (CAD-20261126-life-partner)",
    }),
    "stub",
  );
  assert.equal(
    classifyScheduleRunOutputQuality({
      id: "ag-receipt-1",
      output: "Cadence receipt marker (2026-11-26.success)",
    }),
    "stub",
  );
  assert.equal(
    classifyScheduleRunOutputQuality({
      id: "ag-sidecar-20261126_155006.311",
      output: "Antigravity Automations run (sidecar=life-partner); slot receipt 2026-11-26.success",
    }),
    "stub",
  );
  assert.equal(
    classifyScheduleRunOutputQuality({
      id: "ag-sidecar-20261103_083021.129",
      output:
        "Antigravity Automations run (sidecar=xhs-trend-hook-radar, conversationId=6b77321e-c8ad-478a-abe7-f39f902e5c8a); slot receipt 2026-11-03.success\nReceipt: /tmp/.run/cadence/CAD-1/receipts/2026-11-03.md\nSession: ag:6b77321e-c8ad-478a-abe7-f39f902e5c8a",
    }),
    "rich",
  );
  assert.equal(
    classifyScheduleRunOutputQuality({
      id: "real-wb",
      output: "本次巡检无额外回写需求。\n\nWriteback: no-op — no beneficial owner-surface update found",
    }),
    "writeback-only",
  );
  assert.equal(
    isWritebackOnlyText("### 审计总结\n- **检查项**: 全部通过\nWriteback: no-op"),
    false,
  );
  assert.equal(
    classifyScheduleRunOutputQuality({ id: "real-fail", output: "", error: "429 quota reached" }),
    "error-only",
  );
  assert.equal(
    classifyScheduleRunOutputQuality({ id: "real-empty", output: "", error: null }),
    "empty",
  );

  // outputAlreadyInTranscript prevents Screenshot 1 double-render
  assert.equal(
    isOutputAlreadyInTranscript("All checks passed cleanly.", [
      { role: "user", text: "Run check" },
      { role: "assistant", text: "Summary:\nAll checks passed cleanly." },
    ]),
    true,
  );
  assert.equal(
    isOutputAlreadyInTranscript("Different summary", [
      { role: "assistant", text: "All checks passed cleanly." },
    ]),
    false,
  );

  // #6 structured pointer parsing
  const pointers = extractStructuredRunPointers(
    [
      "Summary line here.",
      "Receipt: /tmp/2nd-brain/.run/cadence/CAD-20261126-life-partner/receipts/2026-11-26.md",
      "Report: [Audit Report](file:///tmp/2nd-brain/reports/audit%20v1.md)",
      "Flight Log: /tmp/2nd-brain/.run/cadence/CAD-20261126-life-partner/FLIGHT_LOG.md",
      "Session: paseo:agent-abc12345 ws=wks_3025abf335810794",
      "Session: ag:053052a7-ac33-4986-b9ac-f3846b769e48",
    ].join("\n"),
  );
  assert.equal(
    pointers.receiptPath,
    "/tmp/2nd-brain/.run/cadence/CAD-20261126-life-partner/receipts/2026-11-26.md",
  );
  assert.deepEqual(pointers.reportPaths, ["/tmp/2nd-brain/reports/audit v1.md"]);
  assert.equal(
    pointers.flightLogPath,
    "/tmp/2nd-brain/.run/cadence/CAD-20261126-life-partner/FLIGHT_LOG.md",
  );
  assert.equal(pointers.linkedAgentId, "agent-abc12345");
  assert.equal(pointers.linkedWorkspaceId, "wks_3025abf335810794");
  assert.equal(pointers.linkedConversationId, "053052a7-ac33-4986-b9ac-f3846b769e48");
});

test("2. .run/cadence + sidecar_data artifact enrichment repairs d9b3e681 stubs, metrics, files, and bogus duration", async () => {
  resetCadenceEnrichmentCacheForTesting();
  resetScheduleRunsCacheForTesting();

  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cadence-enrich-"));
  const schedulesDir = path.join(root, "paseo", "schedules");
  const projectsDir = path.join(root, "paseo", "projects");
  const cwd = path.join(root, "2nd-brain");
  const cadenceDir = path.join(
    cwd,
    ".run",
    "cadence",
    "CAD-20261126-life-partner-critic-forecast-audit",
  );
  const sidecarDataDir = path.join(root, "sidecar_data");
  const sidecarEvDir = path.join(
    sidecarDataDir,
    "life-partner-critic-forecast-audit",
    "events",
  );

  try {
    await fs.mkdir(schedulesDir, { recursive: true });
    await fs.mkdir(projectsDir, { recursive: true });
    await fs.mkdir(path.join(cadenceDir, "receipts"), { recursive: true });
    await fs.mkdir(path.join(cwd, "reports"), { recursive: true });
    await fs.mkdir(sidecarEvDir, { recursive: true });
    await fs.writeFile(path.join(projectsDir, "workspaces.json"), "[]", "utf8");

    const receiptPath = path.join(cadenceDir, "receipts", "2026-11-26.md");
    const reportPath = path.join(cwd, "reports", "life_partner_2026-11-26.md");
    await fs.writeFile(
      receiptPath,
      "# Life Partner Audit Receipt (2026-11-26)\n\n- **P0 Critical Redlines**: 5\n- Scanned 3726 real human messages and 0 unopened official mails.\n",
      "utf8",
    );
    await fs.writeFile(reportPath, "# Full Audit Report\nAll redlines verified.\n", "utf8");
    await fs.writeFile(path.join(cadenceDir, "FLIGHT_LOG.md"), "# Flight Log\nLeg #4\n", "utf8");
    await fs.writeFile(
      path.join(cadenceDir, "run_ledger.md"),
      [
        "# Run Ledger",
        "",
        "## [2026-11-26 15:50:41] [SUCCESS] - Life Partner Audit",
        "- **Summary**: Scanned 3726 human messages and verified 5 P0 redlines.",
        "- **Artifacts / Files**: [`reports/life_partner_2026-11-26.md`](reports/life_partner_2026-11-26.md)",
      ].join("\n"),
      "utf8",
    );
    await fs.writeFile(
      path.join(cadenceDir, "state.json"),
      JSON.stringify({
        cadence_id: "CAD-20261126-life-partner-critic-forecast-audit",
        date: "2026-11-26",
        status: "SUCCESS",
        p0_critical_count: 5,
        scanned_human_messages: 3726,
        mailmate_unopened_official: 0,
        receipt_path: receiptPath,
      }),
      "utf8",
    );
    await fs.writeFile(
      path.join(sidecarEvDir, "20261126_155006.311.json"),
      JSON.stringify({
        timestampMs: "1795679406311",
        commandInvocationTimestampMs: "1795679406311",
        error: "",
        payload: {
          newConversation: {
            source: "e2e_verification",
            duration: 19.21847,
            exitCode: 0,
          },
        },
      }),
      "utf8",
    );

    await fs.writeFile(
      path.join(schedulesDir, "d9b3e681.json"),
      JSON.stringify({
        id: "d9b3e681",
        name: "AG · Life Partner Audit",
        status: "active",
        prompt: "[ag-standby slug=life-partner-critic-forecast-audit sha=abcdef123456]\nRun CAD-20261126-life-partner-critic-forecast-audit.",
        cadence: { type: "cron", expression: "30 20 1,15 * *", timezone: "Asia/Shanghai" },
        target: { type: "new-agent", config: { provider: "antigravity", cwd } },
        runs: [
          {
            id: "ag-state-CAD-20261126-life-partner-critic-forecast-audit-2026-11-26",
            startedAt: "2026-11-26T08:30:33.000Z",
            endedAt: "2026-11-26T08:30:33.000Z",
            status: "succeeded",
            workspaceId: null,
            agentId: null,
            output: "Cadence state snapshot (CAD-20261126-life-partner-critic-forecast-audit)",
          },
          {
            id: "ag-sidecar-20261126_155006.311",
            startedAt: "2026-11-26T07:50:06.311Z",
            endedAt: "2026-11-26T08:30:33.674Z",
            status: "succeeded",
            workspaceId: null,
            agentId: null,
            output: "Antigravity Automations run (sidecar=life-partner-critic-forecast-audit); slot receipt 2026-11-26.success",
          },
        ],
      }),
      "utf8",
    );

    const ctx = {
      paseo: { workspaces: { list: async () => ({ entries: [] }) }, agents: { list: async () => ({ entries: [] }) } },
    } as never;

    const inspected = await handleInspectScheduleRuns(
      { scheduleId: "d9b3e681", onlyWithRuns: false, includeWorkspaceNames: true, maxRunsPerSchedule: 10 },
      ctx,
      { schedulesDir, homeDir: root, sidecarDataDir },
    );
    assert.equal(inspected.ok, true);
    const sched = inspected.schedules[0]!;
    const stateRun = sched.runs.find((r) => r.id.startsWith("ag-state-"))!;
    const sidecarRun = sched.runs.find((r) => r.id.startsWith("ag-sidecar-"))!;

    assert.equal(stateRun.outputQuality, "stub");
    assert.ok(stateRun.artifactSummary?.includes("3726"));
    assert.ok((stateRun.artifactMetrics?.length ?? 0) >= 3);
    assert.ok(stateRun.artifactFiles?.some((f) => f.path === receiptPath));
    assert.ok(stateRun.artifactFiles?.some((f) => f.path === reportPath));
    assert.ok(!stateRun.outputPreview.startsWith("Cadence state snapshot"));
    assert.equal(sidecarRun.durationMs, 19218);
    assert.equal(sidecarRun.durationFormatted, "19s");
    assert.equal(inspected.coverage?.hollowStubRuns, 0);
    assert.equal(inspected.coverage?.enrichedArtifactRuns, 2);

    // preview-timeline resolves cadence-artifact report instead of empty stub
    const preview = await handleOpenScheduleRunSession(
      {
        action: "preview-timeline",
        scheduleId: "d9b3e681",
        runId: stateRun.id,
        dryRun: true,
      },
      ctx,
      { schedulesDir, homeDir: root, sidecarDataDir },
    );
    assert.equal(preview.ok, true);
    assert.equal(preview.resolutionSource, "cadence-artifact");
    assert.ok(preview.artifactReport?.includes("Life Partner Audit Receipt"));
    assert.ok((preview.artifactFiles?.length ?? 0) >= 2);
    assert.equal(preview.timelineEntries.length, 0);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("3. foldDuplicateSyntheticRuns collapses same-slot duplicates while strictly preserving failed state contradictions", () => {
  const runs: FoldCandidateRun[] = [
    {
      id: "real-nov-25",
      status: "succeeded" as const,
      startedAt: "2026-11-25T19:40:00.000Z",
      endedAt: "2026-11-25T19:41:47.000Z",
      workspaceId: "wks_fc25301c9fd6dad9",
      agentId: "27e2cf75-5534-4fba-bd3c-ea6464f0d3e4",
      outputPreview: "IN_PARITY",
    },
    {
      id: "ag-state-CAD-20261108-glintmuse-2026-11-25",
      status: "succeeded" as const,
      startedAt: "2026-11-25T19:41:38.000Z",
      endedAt: "2026-11-25T19:41:38.000Z",
      workspaceId: null,
      agentId: null,
      outputPreview: "Cadence state snapshot",
    },
    {
      id: "ag-receipt-CAD-20261108-glintmuse-2026-11-25",
      status: "succeeded" as const,
      startedAt: "2026-11-25T19:41:39.000Z",
      endedAt: "2026-11-25T19:41:39.000Z",
      workspaceId: null,
      agentId: null,
      outputPreview: "Cadence receipt marker",
    },
    {
      id: "ag-state-CAD-20261108-glintmuse-failed-contradiction-2026-11-25",
      status: "failed" as const,
      startedAt: "2026-11-25T19:45:00.000Z",
      endedAt: "2026-11-25T19:45:00.000Z",
      workspaceId: null,
      agentId: null,
      outputPreview: "State failed contradiction",
    },
  ];

  const collapsed = foldDuplicateSyntheticRuns(runs, { collapse: true });
  assert.equal(collapsed.foldedCount, 2);
  assert.equal(collapsed.runs.length, 2, "must keep real run + failed contradiction");
  assert.equal(collapsed.runs[0]?.id, "real-nov-25");
  assert.equal(collapsed.runs[0]?.foldedMarkers?.length, 2);
  assert.equal(
    collapsed.runs[1]?.id,
    "ag-state-CAD-20261108-glintmuse-failed-contradiction-2026-11-25",
    "failed state contradiction MUST NOT be folded onto succeeded real run",
  );
});

test("4. multi-tier preview-timeline: writeback-only extraction, vault restore, and read-only SQLite semantic.db / summaries fallback", async () => {
  resetCadenceEnrichmentCacheForTesting();
  resetScheduleRunsCacheForTesting();

  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cadence-tiers-"));
  const paseoDir = path.join(root, ".paseo");
  const schedulesDir = path.join(paseoDir, "schedules");
  const projectsDir = path.join(paseoDir, "projects");
  const agentsDir = path.join(paseoDir, "agents", "aa");
  await fs.mkdir(schedulesDir, { recursive: true });
  await fs.mkdir(projectsDir, { recursive: true });
  await fs.mkdir(agentsDir, { recursive: true });
  await fs.writeFile(path.join(projectsDir, "workspaces.json"), "[]", "utf8");

  const cidSemantic = "ee109025-b023-408b-a822-07b2f3302ccc";
  const cidSummaries = "b635d780-b472-4594-8189-36436e03072b";
  const cidVault = "77fc2576-e8dd-42fe-9e71-7237233f764d";

  try {
    // Build real temp SQLite DBs via node:sqlite
    const { DatabaseSync } = await import("node:sqlite");
    const semanticDbPath = path.join(root, "semantic.db");
    const semDb = new DatabaseSync(semanticDbPath);
    semDb.exec("CREATE TABLE docs (home TEXT, cid TEXT, title TEXT, text TEXT, embedded_at TEXT)");
    semDb
      .prepare("INSERT INTO docs VALUES (?, ?, ?, ?, ?)")
      .run("cli", cidSemantic, "Mac Morning Speed Watch", "All 6 checks passed; swap 0 MB.", "2026-11-14T18:05:00Z");
    semDb.close();

    const cliSummariesDbPath = path.join(root, "conversation_summaries.db");
    const sumDb = new DatabaseSync(cliSummariesDbPath);
    sumDb.exec(
      "CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, preview TEXT, last_modified_time TEXT)",
    );
    sumDb
      .prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)")
      .run(cidSummaries, "Wheel Scout Radar", "Found 2 candidate wheels, 0 blockers.", "2026-11-23T03:20:00Z");
    sumDb.close();

    // Direct DB reader verification
    const semHit = loadRotatedTranscriptFromDbs(cidSemantic, {
      homeDir: root,
      semanticDbPath,
      cliSummariesDbPath,
      ideSummariesDbPath: path.join(root, "none.db"),
    });
    assert.equal(semHit?.source, "semantic-db");
    assert.ok(semHit?.entries[0]?.text.includes("All 6 checks passed"));

    const sumHit = loadRotatedTranscriptFromDbs(cidSummaries, {
      homeDir: root,
      semanticDbPath,
      cliSummariesDbPath,
      ideSummariesDbPath: path.join(root, "none.db"),
    });
    assert.equal(sumHit?.source, "summaries-db");
    assert.ok(sumHit?.entries[0]?.text.includes("Found 2 candidate wheels"));

    // Write schedule + agent records for rotated & writeback-masked runs
    await fs.writeFile(
      path.join(agentsDir, "aa000001.json"),
      JSON.stringify({
        id: "aa000001",
        workspaceId: "wks_rot_sem",
        provider: "antigravity",
        persistence: {
          sessionId: `plugin:${JSON.stringify({ version: 1, data: { sessionId: cidSemantic } })}`,
        },
      }),
      "utf8",
    );
    await fs.writeFile(
      path.join(agentsDir, "aa000002.json"),
      JSON.stringify({
        id: "aa000002",
        workspaceId: "wks_rot_vault",
        provider: "antigravity",
        persistence: {
          sessionId: `plugin:${JSON.stringify({ version: 1, data: { sessionId: cidVault } })}`,
        },
      }),
      "utf8",
    );

    await fs.writeFile(
      path.join(schedulesDir, "0180dc31.json"),
      JSON.stringify({
        id: "0180dc31",
        name: "Mac Speed Watch",
        status: "active",
        cadence: { type: "cron", expression: "0 8 * * *", timezone: "Asia/Shanghai" },
        target: { type: "new-agent", config: { provider: "antigravity", cwd: root } },
        runs: [
          {
            id: "run-sem",
            startedAt: "2026-11-14T18:00:00Z",
            endedAt: "2026-11-14T18:05:00Z",
            status: "succeeded",
            workspaceId: "wks_rot_sem",
            agentId: "aa000001",
            output: "Writeback: no-op",
          },
          {
            id: "run-vault",
            startedAt: "2026-11-20T14:00:00Z",
            endedAt: "2026-11-20T14:04:00Z",
            status: "succeeded",
            workspaceId: "wks_rot_vault",
            agentId: "aa000002",
            output: "Writeback: no-op",
          },
        ],
      }),
      "utf8",
    );

    const ctx = {
      paseo: { workspaces: { list: async () => ({ entries: [] }) }, agents: { list: async () => ({ entries: [] }) } },
    } as never;

    // Tier 3b: daemon returns empty -> falls through to semantic.db
    const semRes = await handleOpenScheduleRunSession(
      { action: "preview-timeline", scheduleId: "0180dc31", runId: "run-sem", dryRun: true },
      ctx,
      {
        schedulesDir,
        homeDir: root,
        semanticDbPath,
        cliSummariesDbPath,
        ideSummariesDbPath: path.join(root, "none.db"),
        bridge: { fetchAgentTimeline: async () => ({ entries: [] }) },
      },
    );
    assert.equal(semRes.ok, true);
    assert.equal(semRes.resolutionSource, "semantic-db");
    assert.equal(semRes.timelineEntries.length, 1);
    assert.ok(semRes.substantiveSummary?.includes("All 6 checks passed"));

    // Tier 3a: daemon returns empty -> restoreFromVault restores transcript.jsonl -> vault-restore
    const vaultRes = await handleOpenScheduleRunSession(
      { action: "preview-timeline", scheduleId: "0180dc31", runId: "run-vault", dryRun: true },
      ctx,
      {
        schedulesDir,
        homeDir: root,
        semanticDbPath: path.join(root, "none.db"),
        cliSummariesDbPath: path.join(root, "none2.db"),
        ideSummariesDbPath: path.join(root, "none3.db"),
        bridge: { fetchAgentTimeline: async () => ({ entries: [] }) },
        restoreFromVault: async (cid) => {
          const logDir = path.join(
            root,
            ".gemini",
            "antigravity-cli",
            "brain",
            cid,
            ".system_generated",
            "logs",
          );
          await fs.mkdir(logDir, { recursive: true });
          await fs.writeFile(
            path.join(logDir, "transcript.jsonl"),
            [
              JSON.stringify({
                step_index: 1,
                type: "USER_INPUT",
                source: "USER_EXPLICIT",
                created_at: "2026-11-20T14:00:05Z",
                content: "<USER_REQUEST>\nRun speed audit\n</USER_REQUEST>",
              }),
              JSON.stringify({
                step_index: 2,
                type: "PLANNER_RESPONSE",
                created_at: "2026-11-20T14:03:50Z",
                content: "Speed audit clear: free APFS 98 GB.",
              }),
              JSON.stringify({
                step_index: 3,
                type: "PLANNER_RESPONSE",
                created_at: "2026-11-20T14:03:59Z",
                content: "Writeback: no-op",
              }),
            ].join("\n"),
            "utf8",
          );
          return true;
        },
      },
    );
    assert.equal(vaultRes.ok, true);
    assert.equal(vaultRes.resolutionSource, "vault-restore");
    assert.equal(vaultRes.timelineEntries.length, 3);
    assert.equal(
      pickSubstantiveAssistantSummary(vaultRes.timelineEntries),
      "Speed audit clear: free APFS 98 GB.",
    );
    assert.equal(vaultRes.substantiveSummary, "Speed audit clear: free APFS 98 GB.");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("5. schedule runs preferences round-trip and reset to defaults", () => {
  const mem = new Map<string, string>();
  const storage = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => {
      mem.set(k, v);
    },
  };
  const updated = syncScheduleRunsPreferences(
    { collapseDuplicateMarkers: false, enrichCadenceArtifacts: false, autoReconcileTimeline: false },
    "plugin-settings",
    storage,
  );
  assert.equal(updated.collapseDuplicateMarkers, false);
  assert.equal(updated.enrichCadenceArtifacts, false);
  assert.equal(updated.autoReconcileTimeline, false);
  assert.equal(readScheduleRunsPreferences(storage).collapseDuplicateMarkers, false);

  const reset = resetScheduleRunsPreferences(storage);
  assert.equal(reset.enabled, true);
  assert.equal(reset.collapseDuplicateMarkers, true);
  assert.equal(reset.enrichCadenceArtifacts, true);
  assert.equal(reset.autoReconcileTimeline, true);
  assert.equal(reset.sourceBadge, "default");

  const idInfo = extractCadenceIdentity({
    runId: "ag-state-CAD-20261126-life-partner-critic-forecast-audit-2026-11-26",
  });
  assert.equal(idInfo.cadenceId, "CAD-20261126-life-partner-critic-forecast-audit");
  assert.equal(idInfo.slug, "life-partner-critic-forecast-audit");

  // loadCadenceArtifactsForRun fails open on missing directory
  return loadCadenceArtifactsForRun({ cwd: "/nonexistent/path/xyz", runId: "ag-state-1" }).then(
    (res) => {
      assert.equal(res.artifactSummary, null);
      assert.deepEqual(res.artifactFiles, []);
    },
  );
});
