import assert from "node:assert/strict";
import test from "node:test";
import { handleManageProxyTraffic } from "../server/proxy-traffic-handlers";

test("handleManageProxyTraffic maps status, trace, config, and reset cleanly", async () => {
  const calls: string[][] = [];
  const exec = async (args: string[]) => {
    calls.push(args);
    if (args[0] === "config") {
      return {
        stdout: JSON.stringify({
          ok: true,
          actions: [args.includes("--reset") ? "Reset proxy traffic logging defaults" : "Set log_retention.max_body_age_hours=72"],
          config: { enable_logging: true, max_body_age_hours: 72, max_rows: 100000, max_disk_mb: 512 },
        }),
      };
    }
    return {
      stdout: JSON.stringify({
        ok: true,
        checkedAt: "2026-11-25T10:30:00Z",
        model_filter: "3.8-flash-low",
        hours: 24,
        days: 7,
        config: {
          enable_logging: true,
          max_body_age_hours: 24,
          max_rows: 100000,
          max_disk_mb: 512,
          matching_custom_mappings: { "gemini-3.1-flash-lite*": "gemini-3.8-flash-low" },
        },
        live_window: {
          total_rows_in_db: 72,
          matched_requests: 40,
          min_time: "2026-11-25 18:20:00",
          max_time: "2026-11-25 18:25:00",
          callers: [
            {
              caller: "jetski_safety_prefilter",
              label_zh: "Jetski 安全预检 (sir_flash_lite)",
              label_en: "Jetski Safety Pre-Filter (sir_flash_lite)",
              short_zh: "Jetski 预检",
              short_en: "Safety Pre-Filter",
              mode: "LOG (non-blocking)",
              requests: 36,
              share_pct: 90.0,
              input_tokens: 430000,
              cached_tokens: 0,
              uncached_input_tokens: 430000,
              output_tokens: 1800,
            },
          ],
          top_source_projects: [{ project: "26.11.25-landfall-polyglot", requests: 13 }],
        },
        history: {
          summary: {
            matched_requests: 27324,
            total_requests: 86484,
            request_share_pct: 31.6,
            matched_uncached_input_tokens: 543170000,
            total_uncached_input_tokens: 1541200000,
            uncached_share_pct: 35.2,
            estimated_cost_usd: 418.8,
            matched_zero_token_requests: 483,
            first_seen: "2026-01-30 02:10:49",
            last_seen: "2026-11-25 18:28:13",
          },
          today_routes: [
            {
              requested_model: "gemini-3.1-flash-lite-preview",
              mapped_model: "gemini-3.8-flash-low",
              mapping_rule: "gemini-3.1-flash-lite* -> gemini-3.8-flash-low",
              requests: 8553,
              uncached_input_tokens: 80400000,
              cached_tokens: 10000,
              output_tokens: 808400,
              zero_token_requests: 0,
              estimated_cost_usd: 63.33,
            },
          ],
        },
        shared_quota: {
          checked: true,
          target_model: "gemini-3.8-flash-low",
          shared_with_flagship: true,
        },
        warmup_errors_tail: [{ time: "2026-11-25T17:35:24", email: "user@example.com", model: "gemini-3.8-flash-low", status: 403 }],
        insights: ["Shared Gemini quota bucket"],
      }),
    };
  };

  const st = await handleManageProxyTraffic({ action: "status", model: "3.8-flash-low" }, { exec, homeDir: "/tmp" });
  assert.equal(st.ok, true);
  assert.equal(st.liveWindow.callers[0].shortEn, "Safety Pre-Filter");
  assert.equal(st.sharedQuota.sharedWithFlagship, true);
  assert.equal(st.warmupErrorCount, 1);

  const cfg = await handleManageProxyTraffic(
    { action: "config", model: "3.8-flash-low", retentionHours: 72, enableLogging: false },
    { exec, homeDir: "/tmp" },
  );
  assert.equal(cfg.ok, true);
  assert.match(cfg.message, /max_body_age_hours=72/);

  const rst = await handleManageProxyTraffic({ action: "reset", model: "3.8-flash-low" }, { exec, homeDir: "/tmp" });
  assert.equal(rst.ok, true);
  assert.match(rst.message, /Reset proxy traffic logging defaults/);

  assert.deepEqual(calls, [
    ["trace", "--model", "3.8-flash-low", "--hours", "24", "--days", "7", "--limit", "12", "--json"],
    ["config", "--json", "--retention-hours", "72", "--enable-logging", "off"],
    ["trace", "--model", "3.8-flash-low", "--hours", "24", "--days", "7", "--limit", "12", "--json"],
    ["config", "--json", "--reset"],
    ["trace", "--model", "3.8-flash-low", "--hours", "24", "--days", "7", "--limit", "12", "--json"],
  ]);
});

test("handleManageProxyTraffic handles CLI failures gracefully", async () => {
  const res = await handleManageProxyTraffic(
    { action: "status" },
    {
      exec: async () => {
        throw new Error("cli unavailable");
      },
      homeDir: "/tmp",
    },
  );
  assert.equal(res.ok, false);
  assert.match(res.message, /cli unavailable/);
});
