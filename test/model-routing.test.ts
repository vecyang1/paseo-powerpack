import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { handleManageModelRouting } from "../server/model-routing-handlers";

const SAMPLE_STATUS = {
  ok: true,
  config_path: "/Users/test/.paseo/vec-model-routing.json",
  decision_mode: "auto",
  updated_at: "2026-11-14T00:40:00Z",
  checked_at: "2026-11-14T00:41:00Z",
  lanes: {
    bug_fix: {
      lane: "bug_fix",
      decision_mode: "auto",
      mode: "auto",
      preset_id: "auto:flash:high",
      provider: "antigravity",
      model: "gemini-4-hydrogen-high",
      target: "antigravity/gemini-4-hydrogen-high",
      display_label: "Gemini 4 Hydrogen (High)",
      effort: "high",
      ready_accounts: 13,
      best_quota_pct: 100,
      fallback_target: "antigravity/gemini-4-argon-high",
      dedup_per_workspace: true,
      dedup_cooldown_minutes: 30,
      reasons: ["newest flash tier -> gemini-4-hydrogen-high"],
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
      ready_accounts: 13,
      best_quota_pct: 100,
      fallback_target: "antigravity/gemini-3.8-flash-high",
      dedup_per_workspace: false,
      dedup_cooldown_minutes: 0,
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
      ready_accounts: 13,
      best_quota_pct: 100,
      fallback_target: "antigravity/gemini-3.8-flash-high",
      dedup_per_workspace: false,
      dedup_cooldown_minutes: 0,
      routing_mode: "flash_for_routine",
      reasons: ["autonomous flash_for_routine"],
    },
  },
  presets: [
    {
      id: "auto:flash:high",
      labelZh: "智能自动 · 最新 Flash 高推理",
      labelEn: "Auto · Latest Flash (High)",
    },
  ],
  schedule_alignment: {
    total: 150,
    active: 149,
    aligned: 150,
    drifted: 0,
    pinned: 1,
    drifted_samples: [],
  },
  message: "缺陷自愈: Gemini 4 Hydrogen (High) · 周期任务: Gemini 4 Hydrogen (High)",
};

describe("handleManageModelRouting", () => {
  it("maps status snapshot and shortens home directory", async () => {
    const calls: string[][] = [];
    const res = await handleManageModelRouting(
      { action: "status" },
      {
        homeDir: "/Users/test",
        exec: async (args) => {
          calls.push(args);
          return { stdout: JSON.stringify(SAMPLE_STATUS) };
        },
      },
    );
    assert.equal(res.ok, true);
    assert.equal(res.configPath, "~/.paseo/vec-model-routing.json");
    assert.equal(res.lanes.bug_fix.target, "antigravity/gemini-4-hydrogen-high");
    assert.equal(res.lanes.bug_fix.dedupPerWorkspace, true);
    assert.equal(res.scheduleAlignment.aligned, 150);
    assert.deepEqual(calls, [["status", "--json"]]);
  });

  it("passes set, retry escalation, quota fallback, and simulate arguments to routing CLI", async () => {
    const calls: string[][] = [];
    const res = await handleManageModelRouting(
      {
        action: "set",
        lane: "cadence",
        presetId: "pinned:antigravity/gemini-4-carbon-high",
        escalateOnRetryTier: "carbon",
        quotaFallbackEnabled: false,
        syncSchedules: true,
      },
      {
        homeDir: "/Users/test",
        exec: async (args) => {
          calls.push(args);
          return { stdout: JSON.stringify(SAMPLE_STATUS) };
        },
      },
    );
    assert.equal(res.ok, true);
    assert.deepEqual(calls, [
      [
        "set",
        "--lane",
        "cadence",
        "--preset",
        "pinned:antigravity/gemini-4-carbon-high",
        "--escalate-tier",
        "carbon",
        "--quota-fallback",
        "off",
        "--sync",
        "--json",
      ],
    ]);
  });
});
