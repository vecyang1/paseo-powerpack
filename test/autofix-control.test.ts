import assert from "node:assert/strict";
import { test } from "node:test";
import { handleInspectAutofixControl } from "../server/autofix-handlers";
import { handleManageModelRouting } from "../server/model-routing-handlers";

const SAMPLE_ROUTING_SNAPSHOT = {
  ok: true,
  config_path: "/Users/example/.paseo/vec-model-routing.json",
  decision_mode: "auto",
  updated_at: "2026-12-20T14:00:00Z",
  checked_at: "2026-12-20T14:05:00Z",
  lanes: {
    bug_fix: {
      lane: "bug_fix",
      decision_mode: "auto",
      mode: "auto",
      preset_id: "auto:helium:xhigh",
      provider: "antigravity",
      model: "gemini-helium-xhigh",
      target: "antigravity/gemini-helium-xhigh",
      display_label: "Gemini Helium (XHigh)",
      effort: "xhigh",
      runtime: "paseo",
      native_available: true,
      ready_accounts: 0,
      best_quota_pct: 0,
      fallback_target: "antigravity/gemini-4-neon-xhigh",
      dedup_per_workspace: true,
      dedup_cooldown_minutes: 30,
      escalate_on_retry_tier: "neon",
      quota_fallback_enabled: null,
      routing_mode: null,
      reasons: ["newest helium tier -> gemini-helium-xhigh"],
    },
    cadence: {
      lane: "cadence",
      decision_mode: "auto",
      mode: "auto",
      preset_id: "auto:flash:high",
      provider: "antigravity",
      model: "gemini-4-hydrogen-high",
      target: "antigravity/gemini-4-hydrogen-high",
      display_label: "Gemini 4 Hydrogen (High)",
      effort: "high",
      runtime: "paseo",
      native_available: true,
      ready_accounts: 13,
      best_quota_pct: 100,
      fallback_target: "antigravity/gemini-3.8-flash-high",
      dedup_per_workspace: false,
      dedup_cooldown_minutes: 0,
      escalate_on_retry_tier: null,
      quota_fallback_enabled: true,
      routing_mode: null,
      reasons: ["newest flash tier -> gemini-4-hydrogen-high"],
    },
    intake: {
      lane: "intake",
      decision_mode: "auto",
      mode: "auto",
      preset_id: "auto:flash:high",
      provider: "antigravity",
      model: "gemini-4-hydrogen-high",
      target: "antigravity/gemini-4-hydrogen-high",
      display_label: "Gemini 4 Hydrogen (High)",
      effort: "high",
      runtime: "paseo",
      native_available: true,
      ready_accounts: 13,
      best_quota_pct: 100,
      fallback_target: "antigravity/gemini-3.8-flash-high",
      dedup_per_workspace: false,
      dedup_cooldown_minutes: 0,
      escalate_on_retry_tier: null,
      quota_fallback_enabled: null,
      routing_mode: "flash_for_routine",
      reasons: ["autonomous flash_for_routine"],
    },
  },
  presets: [
    {
      id: "auto:helium:xhigh",
      labelZh: "智能自动 · Gemini Helium (Extra High)",
      labelEn: "Auto · Gemini Helium (Extra High)",
    },
    {
      id: "pinned:antigravity/gemini-helium-xhigh",
      labelZh: "固定 · Gemini Helium (Extra High)",
      labelEn: "Pinned · Gemini Helium (Extra High)",
    },
  ],
  schedule_alignment: {
    total: 162,
    active: 159,
    aligned: 162,
    drifted: 0,
    pinned: 0,
    drifted_samples: [],
  },
  message: "Auto-Fix: Gemini Helium (XHigh)",
};

test("handleInspectAutofixControl returns live hub metrics, persistent runs, and shortened code origins", async () => {
  const res = await handleInspectAutofixControl(
    { action: "overview", limit: 10 },
    {
      hubUrl: "http://127.0.0.1:9423",
      homeDir: "/Users/example",
      routingDeps: {
        homeDir: "/Users/example",
        exec: async () => ({ stdout: JSON.stringify(SAMPLE_ROUTING_SNAPSHOT) }),
      },
      fetchFn: async (url) => {
        assert.match(url, /\/api\/sentry\/metrics\?limit=10$/);
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              stats: {
                total_received: 5,
                verified: 5,
                auth_failed: 0,
                suppressed_noise: 1,
                auto_healed_benign: 1,
                coalesced_workspace: 0,
                dispatched_tasks: 2,
                ignored_events: 1,
                deduplicated: 1,
              },
              configured_secret: true,
              recent_tasks: [
                {
                  task_id: "tsk_sentry_abc",
                  status: "succeeded",
                  created_at: "2026-12-20 09:12:44",
                  completed_at: "2026-12-20 09:19:10",
                  project: "sample-service",
                  issue_id: "7909090124",
                  short_id: "SAMPLE-F",
                  title: "Unclosed client session",
                  culprit: "src/api/client.py",
                  url: "https://sentry.io/issues/7909090124/",
                  workspace_path: "/Users/example/work/sample-service",
                  model_tier: "gemini-helium-xhigh",
                  runtime: "paseo",
                  agent_id: "agt_123456",
                  conversation_id: "conv_123",
                  filter_noul: 0.9,
                  filter_reason: "Critical unhandled exception",
                  error: null,
                },
              ],
              code_origins: [
                {
                  id: "sentry_ingress",
                  role: "Sentry Webhook Ingress",
                  path: "/Users/example/hub/routes/sentry.py",
                  endpoint: "POST /webhook/sentry",
                },
              ],
            }),
        };
      },
    },
  );

  assert.equal(res.ok, true);
  assert.equal(res.hubReachable, true);
  assert.equal(res.lanes.bug_fix.target, "antigravity/gemini-helium-xhigh");
  assert.equal(res.lanes.bug_fix.runtime, "paseo");
  assert.equal(res.lanes.bug_fix.nativeAvailable, true);
  assert.equal(res.stats.dispatchedTasks, 2);
  assert.equal(res.recentTasks.length, 1);
  assert.equal(res.recentTasks[0]?.displayWorkspacePath, "~/work/sample-service");
  assert.equal(res.recentTasks[0]?.agentId, "agt_123456");
  assert.equal(res.codeOrigins[0]?.displayPath, "~/hub/routes/sentry.py");
});

test("handleInspectAutofixControl degrades gracefully when webhook hub is offline", async () => {
  const res = await handleInspectAutofixControl(
    { action: "overview" },
    {
      hubUrl: "http://127.0.0.1:9423",
      homeDir: "/Users/example",
      routingDeps: {
        homeDir: "/Users/example",
        exec: async () => ({ stdout: JSON.stringify(SAMPLE_ROUTING_SNAPSHOT) }),
      },
      fetchFn: async () => {
        throw new Error("ECONNREFUSED");
      },
    },
  );

  assert.equal(res.ok, true);
  assert.equal(res.hubReachable, false);
  assert.match(res.hubError ?? "", /ECONNREFUSED/);
  assert.equal(res.routingOk, true);
  assert.equal(res.lanes.bug_fix.model, "gemini-helium-xhigh");
  assert.ok(res.codeOrigins.length >= 2);
});

test("handleInspectAutofixControl runs real dry-run diagnose against /api/sentry/diagnose", async () => {
  let postedBody = "";
  const res = await handleInspectAutofixControl(
    {
      action: "diagnose",
      sampleProject: "billing-api",
      sampleTitle: "KeyError: missing stripe_id",
      sampleCulprit: "src/billing.py",
    },
    {
      hubUrl: "http://127.0.0.1:9423",
      homeDir: "/Users/example",
      routingDeps: {
        homeDir: "/Users/example",
        exec: async () => ({ stdout: JSON.stringify(SAMPLE_ROUTING_SNAPSHOT) }),
      },
      fetchFn: async (url, init) => {
        if (url.includes("/api/sentry/diagnose")) {
          postedBody = init?.body ?? "";
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                parsed_defect: {
                  project: "billing-api",
                  workspace_path: "/Users/example/work/billing-api",
                },
                benign_auto_heal_reason: null,
                resolved_model: "gemini-helium-xhigh",
                resolved_target: "antigravity/gemini-helium-xhigh",
                resolved_display_label: "Gemini Helium (XHigh)",
                resolved_effort: "xhigh",
                resolved_runtime: "paseo",
                dedup_per_workspace: true,
                dedup_cooldown_minutes: 30,
                filter_evaluation: {
                  is_critical: true,
                  noul: 0.92,
                  reason: "Critical error",
                },
                would_dispatch: true,
              }),
          };
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ stats: {}, recent_tasks: [], code_origins: [] }),
        };
      },
    },
  );

  assert.match(postedBody, /billing-api/);
  assert.equal(res.diagnoseResult?.wouldDispatch, true);
  assert.equal(res.diagnoseResult?.resolvedTarget, "antigravity/gemini-helium-xhigh");
  assert.equal(res.diagnoseResult?.resolvedRuntime, "paseo");
  assert.equal(res.diagnoseResult?.displayWorkspacePath, "~/work/billing-api");
});

test("handleManageModelRouting passes --runtime and helium/neon escalation options to CLI", async () => {
  const captured: string[][] = [];
  const res = await handleManageModelRouting(
    {
      action: "set",
      lane: "bug_fix",
      presetId: "auto:helium:xhigh",
      runtime: "paseo",
      escalateOnRetryTier: "neon",
    },
    {
      homeDir: "/Users/example",
      exec: async (args) => {
        captured.push(args);
        return { stdout: JSON.stringify(SAMPLE_ROUTING_SNAPSHOT) };
      },
    },
  );

  assert.equal(res.ok, true);
  assert.ok(captured[0]?.includes("--runtime"));
  assert.ok(captured[0]?.includes("paseo"));
  assert.ok(captured[0]?.includes("--escalate-tier"));
  assert.ok(captured[0]?.includes("neon"));
});
