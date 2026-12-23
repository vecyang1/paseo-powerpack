import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { handleManageIntakeDecisions } from "../server/intake-decisions-handlers";
import { isIntakeDecisionsChord } from "../client/intake-decisions-web";

test("handleManageIntakeDecisions reads cached review_queue.json fast and shortens home paths", async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-intake-test-"));
  const intakeHome = path.join(tmpHome, ".paseo", "vec-intake");
  fs.mkdirSync(intakeHome, { recursive: true });
  fs.writeFileSync(
    path.join(intakeHome, "config.json"),
    JSON.stringify({ max_decision_rounds: 6, max_concurrent: 3 }),
    "utf-8",
  );
  fs.writeFileSync(
    path.join(intakeHome, "review_queue.json"),
    JSON.stringify({
      generated_at: "2026-11-12T12:00:00.000Z",
      total_tasks: 12,
      actionable_blocked_count: 1,
      superseded_duplicate_count: 2,
      concerns_count: 1,
      counts_by_state: { done: 8, blocked: 1, concerns: 1 },
      buckets: {
        spend_or_purchase: [
          {
            task_id: "00000000-0000-0000-0000-00001f5a3bcb",
            short_id: "1f5a3bcb",
            state: "blocked",
            title: "Domain consolidation plan",
            priority: "Do Next",
            kind: "decision",
            profile: "Gemini 3.8 Flash (High)",
            agent_id: "659818cd-eb32-4ebb-808d-856a57ee8132",
            workspace_id: "wks_29eb75f2cd6489df",
            agent_live_status: "closed",
            resumable: true,
            decision_rounds: 0,
            finished_at: "2026-11-12T10:00:00.000Z",
            url: "https://notion.so/1f5a3bcb",
            report: path.join(intakeHome, "reports", "r1.report.md"),
            summary: "Prepared two domain routes",
            checkpoints: ["Pick domain"],
            options: [
              { index: 1, label: "Use subdomain apps.example.com", recommended: true },
              { index: 2, label: "Register new domain ($10.46/yr)", recommended: false },
            ],
            bucket: "spend_or_purchase",
          },
        ],
      },
    }),
    "utf-8",
  );

  let cliCalls = 0;
  const res = await handleManageIntakeDecisions(
    { action: "list" },
    {
      homeDir: tmpHome,
      intakeHome,
      exec: async () => {
        cliCalls += 1;
        return { stdout: "{}" };
      },
    },
  );

  assert.equal(cliCalls, 0, "cached queue with structured options should not spawn CLI");
  assert.equal(res.ok, true);
  assert.equal(res.available, true);
  assert.equal(res.actionableBlockedCount, 1);
  assert.equal(res.doneCount, 8);
  assert.equal(res.maxDecisionRounds, 6);
  assert.equal(res.maxConcurrent, 3);
  assert.equal(res.externalScanEnabled, true);
  assert.equal(res.slackIntakePolicy, "explicit_opt_in");
  assert.equal(res.includeHumanCreated, false);
  assert.equal(res.slackReplyVerbosity, "compact");
  assert.ok(res.includeSources.includes("github comment intake"));
  assert.equal(res.items.length, 1);
  assert.equal(res.items[0]?.shortId, "1f5a3bcb");
  assert.equal(res.items[0]?.workspaceId, "wks_29eb75f2cd6489df");
  assert.equal(res.items[0]?.report, "~/.paseo/vec-intake/reports/r1.report.md");
  assert.equal(res.items[0]?.options.length, 2);
  assert.equal(res.items[0]?.options[0]?.recommended, true);
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test("handleManageIntakeDecisions reads slack_intake_policy and slack_reply_verbosity overrides", async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-intake-slack-pol-"));
  const intakeHome = path.join(tmpHome, ".paseo", "vec-intake");
  fs.mkdirSync(intakeHome, { recursive: true });
  fs.writeFileSync(
    path.join(intakeHome, "config.json"),
    JSON.stringify({
      slack_intake_policy: "off",
      include_human_created: true,
      slack_reply_verbosity: "silent",
    }),
    "utf-8",
  );
  fs.writeFileSync(
    path.join(intakeHome, "review_queue.json"),
    JSON.stringify({
      generated_at: "2026-12-23T00:00:00.000Z",
      total_tasks: 0,
      actionable_blocked_count: 0,
      superseded_duplicate_count: 0,
      concerns_count: 0,
      counts_by_state: {},
      buckets: {},
    }),
    "utf-8",
  );
  const res = await handleManageIntakeDecisions(
    { action: "list" },
    {
      homeDir: tmpHome,
      intakeHome,
      exec: async () => ({ stdout: "{}" }),
    },
  );
  assert.equal(res.slackIntakePolicy, "off");
  assert.equal(res.includeHumanCreated, true);
  assert.equal(res.slackReplyVerbosity, "silent");
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test("handleManageIntakeDecisions preview_answer invokes dry-run CLI and maps preview", async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-intake-prev-"));
  const intakeHome = path.join(tmpHome, ".paseo", "vec-intake");
  fs.mkdirSync(intakeHome, { recursive: true });
  fs.writeFileSync(
    path.join(intakeHome, "review_queue.json"),
    JSON.stringify({
      generated_at: "2026-11-12T12:00:00.000Z",
      total_tasks: 1,
      actionable_blocked_count: 0,
      superseded_duplicate_count: 0,
      concerns_count: 0,
      counts_by_state: {},
      buckets: {},
    }),
    "utf-8",
  );

  const recordedArgs: string[][] = [];
  const res = await handleManageIntakeDecisions(
    {
      action: "preview_answer",
      taskId: "1f5a3bcb",
      choice: 1,
      text: "Go ahead",
    },
    {
      homeDir: tmpHome,
      intakeHome,
      exec: async (args) => {
        recordedArgs.push(args);
        return {
          stdout: JSON.stringify({
            ok: true,
            dry_run: true,
            mode: "resume_existing_agent",
            task_id: "00000000-0000-0000-0000-00001f5a3bcb",
            short_id: "1f5a3bcb",
            title: "Domain plan",
            agent_id: "659818cd-eb32-4ebb-808d-856a57ee8132",
            agent_status: "closed",
            workspace_id: "wks_29eb75f2cd6489df",
            profile: "Gemini 3.8 Flash (High)",
            round: 1,
            max_decision_rounds: 8,
            decision_text: "Selected Option 1",
            next_report: path.join(intakeHome, "reports", "r2.report.md"),
          }),
        };
      },
    },
  );

  assert.equal(recordedArgs.length, 1);
  assert.deepEqual(recordedArgs[0], [
    "answer",
    "1f5a3bcb",
    "--json",
    "--dry-run",
    "--choice",
    "1",
    "--text",
    "Go ahead",
  ]);
  assert.equal(res.ok, true);
  assert.equal(res.preview?.mode, "resume_existing_agent");
  assert.equal(res.preview?.nextReport, "~/.paseo/vec-intake/reports/r2.report.md");
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test("isIntakeDecisionsChord matches Ctrl+Cmd+D strictly without Shift or Option", () => {
  assert.equal(
    isIntakeDecisionsChord({ code: "KeyD", metaKey: true, ctrlKey: true, shiftKey: false, altKey: false }),
    true,
  );
  // Option+D belongs to Toggle Session Done; Cmd+D belongs to Dictation
  assert.equal(
    isIntakeDecisionsChord({ code: "KeyD", metaKey: false, ctrlKey: false, shiftKey: false, altKey: true }),
    false,
  );
  assert.equal(
    isIntakeDecisionsChord({ code: "KeyD", metaKey: true, ctrlKey: false, shiftKey: false, altKey: false }),
    false,
  );
});

test("handleManageIntakeDecisions scan_external invokes CLI with dry-run/sources and maps summary", async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-intake-ext-"));
  const intakeHome = path.join(tmpHome, ".paseo", "vec-intake");
  fs.mkdirSync(intakeHome, { recursive: true });
  fs.writeFileSync(
    path.join(intakeHome, "state.json"),
    JSON.stringify({ external_scan: { last_run_at: "2026-11-22T15:00:00.000Z" } }),
    "utf-8",
  );
  fs.writeFileSync(
    path.join(intakeHome, "review_queue.json"),
    JSON.stringify({
      generated_at: "2026-11-22T15:00:00.000Z",
      total_tasks: 2,
      actionable_blocked_count: 0,
      superseded_duplicate_count: 0,
      concerns_count: 0,
      counts_by_state: { done: 2 },
      buckets: {},
    }),
    "utf-8",
  );

  const recorded: Array<{ args: string[]; timeoutMs?: number }> = [];
  const res = await handleManageIntakeDecisions(
    { action: "scan_external", dryRun: true, sources: "github", force: true },
    {
      homeDir: tmpHome,
      intakeHome,
      exec: async (args, opts) => {
        recorded.push({ args, timeoutMs: opts?.timeoutMs });
        return {
          stdout: JSON.stringify({
            at: "2026-11-22T16:00:00.000Z",
            dry_run: true,
            ran: ["github"],
            github: {
              notifications_fetched: 12,
              created: [{ target: "getpaseo/paseo#9395", subtype: "repro", title: "Repro #9395", url: "https://github.com/getpaseo/paseo/issues/9395" }],
              auto_resolved: [{ target: "getpaseo/paseo#9082" }],
              skipped: [{ target: "other#1" }],
            },
            email: null,
            errors: [],
          }),
        };
      },
    },
  );

  assert.equal(recorded.length, 1);
  assert.deepEqual(recorded[0]?.args, ["scan-external", "--sources", "github", "--json", "--dry-run", "--force"]);
  assert.equal(recorded[0]?.timeoutMs, 45_000);
  assert.equal(res.ok, true);
  assert.equal(res.lastExternalScanAt, "2026-11-22T15:00:00.000Z");
  assert.equal(res.externalScan?.githubNotifications, 12);
  assert.equal(res.externalScan?.githubCreated, 1);
  assert.equal(res.externalScan?.githubAutoResolved, 1);
  assert.equal(res.externalScan?.items[0]?.target, "getpaseo/paseo#9395");
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test("handleManageIntakeDecisions audit_signals invokes intake audit CLI and maps signalAudit", async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-intake-audit-"));
  const intakeHome = path.join(tmpHome, ".paseo", "vec-intake");
  fs.mkdirSync(intakeHome, { recursive: true });
  fs.writeFileSync(
    path.join(intakeHome, "config.json"),
    JSON.stringify({
      github_scan_interval_minutes: 30,
      github_oss_trigger_policy: "strict_actionable",
      github_pr_bot_min_severity: "p2",
      github_email_oss_fallback: false,
    }),
    "utf-8",
  );
  fs.writeFileSync(
    path.join(intakeHome, "review_queue.json"),
    JSON.stringify({
      generated_at: "2026-12-02T10:00:00.000Z",
      total_tasks: 54,
      actionable_blocked_count: 1,
      superseded_duplicate_count: 2,
      concerns_count: 2,
      counts_by_state: { done: 34 },
      buckets: {},
    }),
    "utf-8",
  );

  const recorded: string[][] = [];
  const res = await handleManageIntakeDecisions(
    { action: "audit_signals", days: 14, applySafe: false },
    {
      homeDir: tmpHome,
      intakeHome,
      exec: async (args) => {
        recorded.push(args);
        return {
          stdout: JSON.stringify({
            generated_at: "2026-12-02T10:35:00.000Z",
            window_days: 14,
            needs_attention: true,
            oss: {
              total: 54,
              spawned: 39,
              productive: 29,
              noop_waste: 10,
              waste_rate: 0.256,
              suppressed_high_signal: 3,
              top_noise_actors: [{ actor: "coderabbitai[bot]", count: 3 }],
            },
            ci: { billing_locked: 8 },
            recommendations: [{ key: "github_scan_interval_minutes", safe_auto_apply: true }],
            applied: [],
          }),
        };
      },
    },
  );

  assert.deepEqual(recorded[0], ["audit", "--days", "14", "--json"]);
  assert.equal(res.ok, true);
  assert.equal(res.githubOssTriggerPolicy, "strict_actionable");
  assert.equal(res.githubScanIntervalMinutes, 30);
  assert.equal(res.githubPrBotMinSeverity, "p2");
  assert.equal(res.githubEmailOssFallback, false);
  assert.equal(res.signalAudit?.ossSpawned, 39);
  assert.equal(res.signalAudit?.ossNoopWaste, 10);
  assert.equal(res.signalAudit?.ossSuppressedHigh, 3);
  assert.equal(res.signalAudit?.ciBillingLocked, 8);
  assert.equal(res.signalAudit?.topNoiseActors[0]?.actor, "coderabbitai[bot]");
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test("handleManageIntakeDecisions reads cached meta_evolution_state.json and meta config with zero CLI spawns", async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-intake-meta-cache-"));
  const intakeHome = path.join(tmpHome, ".paseo", "vec-intake");
  fs.mkdirSync(intakeHome, { recursive: true });
  fs.writeFileSync(
    path.join(intakeHome, "config.json"),
    JSON.stringify({
      meta_evolution_enabled: false,
      max_open_meta_tasks: 6,
      meta_evolution_window_days: 60,
      meta_evolution_cooldown_days: 10,
    }),
    "utf-8",
  );
  fs.writeFileSync(
    path.join(intakeHome, "review_queue.json"),
    JSON.stringify({
      generated_at: "2026-12-02T11:00:00.000Z",
      total_tasks: 10,
      actionable_blocked_count: 0,
      superseded_duplicate_count: 0,
      concerns_count: 0,
      counts_by_state: { done: 10 },
      buckets: {},
    }),
    "utf-8",
  );
  fs.writeFileSync(
    path.join(intakeHome, "meta_evolution_state.json"),
    JSON.stringify({
      version: 1,
      generated_at: "2026-12-02T11:10:00.000Z",
      dry_run: true,
      window_days: 30,
      hot_days: 7,
      enabled: true,
      max_open_meta_tasks: 4,
      cooldown_days: 7,
      open_meta_tasks_count: 1,
      available_slots: 3,
      candidates_total: 9,
      by_layer: {
        safe_auto_heal: 2,
        auto_dispatch_engineering: 5,
        human_decision: 2,
      },
      owner_batches: [
        {
          owner_key: "antigravity-ops",
          owner_label: "antigravity-ops",
          count: 3,
          max_severity: "HIGH",
          titles: ["Fix schedule double alarm", "Prune stale feedback"],
          fingerprints: ["fp-1", "fp-2"],
          status: "ready_to_dispatch",
          cooldown_until: null,
          notion_task_title: "【元认知演进·antigravity-ops】修复 3 项重复异常",
          task_id: null,
          task_url: null,
        },
        {
          owner_key: "vec-skills",
          owner_label: "vec-skills",
          count: 2,
          max_severity: "MEDIUM",
          titles: ["Sync cadence card"],
          fingerprints: ["fp-3"],
          status: "cooldown",
          cooldown_until: "2026-12-09T11:10:00.000Z",
          notion_task_title: "【元认知演进·vec-skills】修复 2 项漂移",
          task_id: null,
          task_url: null,
        },
      ],
      human_decisions: [
        {
          id: "tcc-1",
          owner_key: "macos-tcc",
          severity: "HIGH",
          title: "Grant Screen Recording TCC",
          reason: "Requires manual macOS System Settings approval",
        },
      ],
      dispatched: [],
      errors: [],
    }),
    "utf-8",
  );

  let cliCalls = 0;
  const res = await handleManageIntakeDecisions(
    { action: "list" },
    {
      homeDir: tmpHome,
      intakeHome,
      exec: async () => {
        cliCalls += 1;
        return { stdout: "{}" };
      },
    },
  );

  assert.equal(cliCalls, 0, "cached meta_evolution_state.json read must not spawn CLI");
  assert.equal(res.ok, true);
  assert.equal(res.metaEvolutionEnabled, false);
  assert.equal(res.maxOpenMetaTasks, 6);
  assert.equal(res.metaEvolutionWindowDays, 60);
  assert.equal(res.metaEvolutionCooldownDays, 10);
  assert.ok(res.includeSources.includes("meta cadence evolution"));
  assert.equal(res.metaEvolution?.generatedAt, "2026-12-02T11:10:00.000Z");
  assert.equal(res.metaEvolution?.dryRun, true);
  assert.equal(res.metaEvolution?.windowDays, 30);
  assert.equal(res.metaEvolution?.hotDays, 7);
  assert.equal(res.metaEvolution?.openMetaTasksCount, 1);
  assert.equal(res.metaEvolution?.availableSlots, 3);
  assert.equal(res.metaEvolution?.candidatesTotal, 9);
  assert.equal(res.metaEvolution?.safeAutoHealCount, 2);
  assert.equal(res.metaEvolution?.autoDispatchEngineeringCount, 5);
  assert.equal(res.metaEvolution?.humanDecisionCount, 2);
  assert.equal(res.metaEvolution?.ownerBatchesCount, 2);
  assert.equal(res.metaEvolution?.readyBatchesCount, 1);
  assert.equal(res.metaEvolution?.ownerBatches[0]?.ownerKey, "antigravity-ops");
  assert.equal(res.metaEvolution?.ownerBatches[0]?.count, 3);
  assert.equal(res.metaEvolution?.humanDecisions[0]?.id, "tcc-1");
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test("handleManageIntakeDecisions meta_evolve invokes intake meta-evolve CLI and maps live summary", async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-intake-meta-rpc-"));
  const intakeHome = path.join(tmpHome, ".paseo", "vec-intake");
  fs.mkdirSync(intakeHome, { recursive: true });
  fs.writeFileSync(
    path.join(intakeHome, "review_queue.json"),
    JSON.stringify({
      generated_at: "2026-12-02T11:00:00.000Z",
      total_tasks: 4,
      actionable_blocked_count: 0,
      superseded_duplicate_count: 0,
      concerns_count: 0,
      counts_by_state: { done: 4 },
      buckets: {},
    }),
    "utf-8",
  );

  const recorded: Array<{ args: string[]; timeoutMs?: number }> = [];
  const res = await handleManageIntakeDecisions(
    { action: "meta_evolve", dryRun: true, windowDays: 30 },
    {
      homeDir: tmpHome,
      intakeHome,
      exec: async (args, opts) => {
        recorded.push({ args, timeoutMs: opts?.timeoutMs });
        return {
          stdout: JSON.stringify({
            version: 1,
            generated_at: "2026-12-02T11:15:00.000Z",
            dry_run: true,
            window_days: 30,
            hot_days: 7,
            enabled: true,
            max_open_meta_tasks: 4,
            cooldown_days: 7,
            open_meta_tasks_count: 0,
            available_slots: 4,
            candidates_total: 6,
            by_layer: {
              safe_auto_heal: 1,
              auto_dispatch_engineering: 4,
              human_decision: 1,
            },
            owner_batches: [
              {
                owner_key: "paseo-schedules",
                owner_label: "paseo-schedules",
                count: 4,
                max_severity: "HIGH",
                titles: ["Repair silent executor failures"],
                fingerprints: ["sched-1"],
                status: "ready_to_dispatch",
                cooldown_until: null,
              },
            ],
            human_decisions: [
              {
                id: "gh-billing",
                owner_key: "github-billing",
                severity: "HIGH",
                title: "GitHub Actions spending limit locked",
                reason: "Requires billing approval",
              },
            ],
            dispatched: [],
            errors: [],
          }),
        };
      },
    },
  );

  assert.equal(recorded.length, 1);
  assert.deepEqual(recorded[0]?.args, ["meta-evolve", "--dry-run", "--window-days", "30", "--json"]);
  assert.equal(recorded[0]?.timeoutMs, 35_000);
  assert.equal(res.ok, true);
  assert.equal(res.action, "meta_evolve");
  assert.equal(res.metaEvolution?.ownerBatchesCount, 1);
  assert.equal(res.metaEvolution?.availableSlots, 4);
  assert.equal(res.metaEvolution?.humanDecisionCount, 1);
  assert.match(res.message, /Dry-run meta-evolution \(30d\): 0\/4 open \(4 slots\), 1 batches, 1 human decisions/);

  // Verify execute mode passes --execute and flags non-empty errors as ok=false
  const execRecorded: Array<{ args: string[]; timeoutMs?: number }> = [];
  const execRes = await handleManageIntakeDecisions(
    { action: "meta_evolve", dryRun: false, windowDays: 14 },
    {
      homeDir: tmpHome,
      intakeHome,
      exec: async (args, opts) => {
        execRecorded.push({ args, timeoutMs: opts?.timeoutMs });
        return {
          stdout: JSON.stringify({
            version: 1,
            generated_at: "2026-12-02T11:16:00.000Z",
            dry_run: false,
            window_days: 14,
            hot_days: 7,
            enabled: true,
            max_open_meta_tasks: 4,
            cooldown_days: 7,
            open_meta_tasks_count: 1,
            available_slots: 3,
            candidates_total: 2,
            by_layer: { safe_auto_heal: 0, auto_dispatch_engineering: 2, human_decision: 0 },
            owner_batches: [],
            human_decisions: [],
            dispatched: [{ owner_key: "vec-skills", owner_label: "vec-skills", title: "Batch", task_id: "t1", task_url: "", count: 2 }],
            errors: ["partial dispatch warning"],
          }),
        };
      },
    },
  );
  assert.deepEqual(execRecorded[0]?.args, ["meta-evolve", "--execute", "--window-days", "14", "--json"]);
  assert.equal(execRecorded[0]?.timeoutMs, 90_000);
  assert.equal(execRes.ok, false);
  assert.equal(execRes.metaEvolution?.dispatchedCount, 1);
  assert.equal(execRes.metaEvolution?.errors.length, 1);
  fs.rmSync(tmpHome, { recursive: true, force: true });
});
