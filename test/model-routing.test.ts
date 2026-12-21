import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  formatLaneReadiness,
  formatLaneTargetSummary,
  formatSchedulesToolbarLabel,
  installModelRoutingSchedulesButton,
} from "../client/model-routing-web";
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
      preset_id: "auto:helium:xhigh",
      provider: "antigravity",
      model: "gemini-helium-xhigh",
      base_model: "gemini-helium",
      thinking_option_id: "xhigh",
      target: "antigravity/gemini-helium-xhigh",
      display_label: "Gemini Helium (XHigh)",
      effort: "xhigh",
      native_available: true,
      ready_accounts: 0,
      best_quota_pct: 0,
      fallback_target: "antigravity/gemini-4-hydrogen-high",
      dedup_per_workspace: false,
      dedup_cooldown_minutes: 0,
      quota_fallback_enabled: true,
      reasons: ["newest helium tier -> gemini-helium-xhigh"],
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
    assert.equal(res.lanes.cadence.target, "antigravity/gemini-helium-xhigh");
    assert.equal(res.lanes.cadence.baseModel, "gemini-helium");
    assert.equal(res.lanes.cadence.thinkingOptionId, "xhigh");
    assert.equal(res.lanes.cadence.nativeAvailable, true);
    assert.equal(res.scheduleAlignment.aligned, 150);
    assert.deepEqual(calls, [["status", "--json"]]);
  });

  it("formats native readiness, target summary, and Schedules toolbar label", async () => {
    const res = await handleManageModelRouting(
      { action: "status" },
      {
        homeDir: "/Users/test",
        exec: async () => ({ stdout: JSON.stringify(SAMPLE_STATUS) }),
      },
    );
    assert.equal(formatLaneReadiness(res.lanes.cadence, false), "Native ready");
    assert.equal(formatLaneReadiness(res.lanes.cadence, true), "原生已就绪");
    assert.equal(
      formatLaneTargetSummary(res.lanes.cadence),
      "antigravity/gemini-helium · thinking=xhigh",
    );
    assert.equal(
      formatSchedulesToolbarLabel(res, false),
      "Default: Gemini Helium (XHigh)",
    );
    assert.equal(
      formatSchedulesToolbarLabel(
        {
          ...res,
          scheduleAlignment: { ...res.scheduleAlignment, drifted: 2 },
        },
        true,
      ),
      "默认: Gemini Helium (XHigh) · 2 待同步",
    );
  });

  it("mounts the Schedules toolbar default-model button next to schedules-all-runs-btn", async () => {
    const children: Array<Record<string, unknown>> = [];
    const allRunsBtn: Record<string, unknown> = {
      getAttribute: (k: string) => (k === "data-testid" ? "schedules-all-runs-btn" : null),
      parentElement: null,
    };
    const rightGroup: Record<string, unknown> = {
      insertBefore: (node: Record<string, unknown>, ref: Record<string, unknown>) => {
        const idx = children.indexOf(ref);
        if (idx >= 0) children.splice(idx, 0, node);
        else children.push(node);
        node.parentElement = rightGroup;
      },
    };
    allRunsBtn.parentElement = rightGroup;
    children.push(allRunsBtn);

    const byId = new Map<string, Record<string, unknown>>();
    const toolbar: Record<string, unknown> = {
      id: "paseo-finder-all-runs-toolbar",
      querySelector: (sel: string) =>
        sel.includes("schedules-all-runs-btn") ? allRunsBtn : null,
    };
    byId.set("paseo-finder-all-runs-toolbar", toolbar);

    const listeners = new Map<string, Array<(ev: unknown) => void>>();
    const doc = {
      documentElement: { getAttribute: () => "en" },
      getElementById: (id: string) => byId.get(id) ?? null,
      querySelector: (sel: string) =>
        sel.includes("schedules-all-runs-btn") ? allRunsBtn : null,
      createElement: () => {
        const attrs = new Map<string, string>();
        let proxyRef: Record<string, unknown>;
        const el: Record<string, unknown> = {
          id: "",
          type: "",
          textContent: "",
          title: "",
          style: { cssText: "" },
          setAttribute: (k: string, v: string) => {
            attrs.set(k, v);
            if (k === "id") byId.set(v, proxyRef);
          },
          getAttribute: (k: string) => attrs.get(k) ?? null,
          remove: () => {
            byId.delete(String(el.id));
            const idx = children.indexOf(proxyRef);
            if (idx >= 0) children.splice(idx, 1);
          },
        };
        proxyRef = new Proxy(el, {
          set(target, prop, value) {
            target[prop as string] = value;
            if (prop === "id" && typeof value === "string" && value) {
              byId.set(value, proxyRef);
            }
            return true;
          },
        });
        return proxyRef;
      },
    };
    const fakeWin = {
      document: doc,
      navigator: { language: "en-US" },
      location: { pathname: "/schedules", hash: "" },
      setInterval: () => 1,
      clearInterval: () => {},
      addEventListener: (ev: string, fn: (e: unknown) => void) => {
        listeners.set(ev, [...(listeners.get(ev) ?? []), fn]);
      },
      removeEventListener: (ev: string, fn: (e: unknown) => void) => {
        listeners.set(
          ev,
          (listeners.get(ev) ?? []).filter((f) => f !== fn),
        );
      },
    };

    const res = await handleManageModelRouting(
      { action: "status" },
      {
        homeDir: "/Users/test",
        exec: async () => ({ stdout: JSON.stringify(SAMPLE_STATUS) }),
      },
    );
    const dispose = installModelRoutingSchedulesButton(
      async () => res,
      fakeWin as unknown as Window,
    );
    await new Promise((r) => setTimeout(r, 10));

    const mounted = byId.get("paseo-finder-schedules-model-routing-btn");
    assert.ok(mounted, "Expected Schedules toolbar button to be mounted");
    assert.equal(children[0], mounted);
    assert.equal(children[1], allRunsBtn);
    assert.equal(mounted.textContent, "Default: Gemini Helium (XHigh)");
    dispose();
    assert.equal(byId.get("paseo-finder-schedules-model-routing-btn"), undefined);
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
