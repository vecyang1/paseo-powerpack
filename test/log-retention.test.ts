import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { handleManageLogRetention } from "../server/log-retention-handlers";

describe("finder.manage_log_retention handler", () => {
  it("maps status, dry_run, sync, config, and reset actions cleanly", async () => {
    const seenArgs: string[][] = [];
    const fakeExec = async (args: string[]) => {
      seenArgs.push(args);
      const isDry = args.includes("--dry-run");
      const isCfg = args[0] === "config";
      return {
        stdout: JSON.stringify({
          ok: true,
          dry_run: isDry,
          patches_config_path: "/Users/example/.config/vec/paseo-patches.json",
          config_source: isCfg ? "override" : "default",
          config: {
            enabled: true,
            retention_hours: isCfg ? 72 : 48,
            max_backup_mb: 512,
          },
          native_rotate: {
            max_size: "10m",
            max_files: 16,
            supervisor_applied: false,
          },
          live: {
            rotated_count: 1,
            total_mb: 11.9,
          },
          backup: {
            count: 4,
            total_mb: 40.0,
          },
          coverage: {
            merged_files: 5,
            oldest_at: "2026-11-14 00:49:10",
            span_hours: 21.18,
          },
          legacy_sidecar: {
            clean: true,
          },
          counts: {
            copied: isDry ? 2 : 1,
            restored_live: 0,
            pruned_age: 1,
            pruned_cap: 0,
            removed_legacy: 0,
          },
          issues: [],
          actions: isDry ? ["[dry-run] Would archive 2"] : [],
        }),
      };
    };

    const statusRes = await handleManageLogRetention(
      { action: "status" },
      { exec: fakeExec, homeDir: "/Users/example" },
    );
    assert.equal(statusRes.ok, true);
    assert.equal(statusRes.configPath, "~/.config/vec/paseo-patches.json");
    assert.equal(statusRes.retentionHours, 48);
    assert.equal(statusRes.nativeMaxFiles, 16);
    assert.equal(statusRes.backupCount, 4);
    assert.equal(statusRes.spanHours, 21.18);

    const dryRes = await handleManageLogRetention(
      { action: "dry_run" },
      { exec: fakeExec, homeDir: "/Users/example" },
    );
    assert.equal(dryRes.dryRun, true);
    assert.equal(dryRes.copiedCount, 2);
    assert.deepEqual(seenArgs[1], ["sync", "--dry-run", "--json"]);

    const cfgRes = await handleManageLogRetention(
      { action: "config", retentionHours: 72, maxBackupMb: 512, enabled: true },
      { exec: fakeExec, homeDir: "/Users/example" },
    );
    assert.equal(cfgRes.configSource, "override");
    assert.equal(cfgRes.retentionHours, 72);
    assert.deepEqual(seenArgs[2], [
      "config",
      "--json",
      "--enabled",
      "on",
      "--retention-hours",
      "72",
      "--max-backup-mb",
      "512",
    ]);
  });
});
