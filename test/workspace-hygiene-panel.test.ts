import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { handleManageWorkspaceHygiene } from "../server/workspace-hygiene-handlers";

const SAMPLE_STATUS = {
  ok: true,
  action: "status",
  config: {
    enabled: true,
    older_than_days: 7,
    backup_gdrive: true,
    active_threshold: 600,
    max_cwd_threshold: 250,
    archivable_threshold: 150,
    schedule_weekday: 0,
    schedule_hour: 3,
    schedule_minute: 30,
    renderer_guard_mode: "auto",
    renderer_rss_mb_threshold: 2560,
    renderer_hard_rss_mb: 3584,
  },
  config_source: "override",
  metrics: {
    active: 438,
    archived: 4038,
    watched_cwds: 21,
    max_cwd_active: 175,
    max_cwd_path: "/workspace/demo-root",
    safe_candidates: 0,
    older_than_days: 7,
    thresholds: { active: 600, max_cwd: 250, archivable: 150 },
    protected: {
      pinned: 47,
      labeled: 84,
      worktree: 0,
      requires_attention: 20,
      live_agent: 8,
      recent: 279,
    },
  },
  desktopSkew: { ok: true, diskVersion: "0.17.4", details: "disk_ver=0.17.4", issues: [] },
  emfileHealth: { ok: true, recentEmfileCount: 0, daemonPid: 22025, details: "recent_emfile_10m=0" },
  machSessionHealth: { ok: true, supervisorPid: 3185, predatesGuiSession: false, staleChildrenCount: 0, details: "live_sock=ok" },
  rendererHealth: {
    ok: true,
    running: true,
    mode: "auto",
    pid: 72662,
    rssMb: 465.2,
    cpuPct: 8.3,
    uiResponsive: true,
    strikes: 0,
    requiredStrikes: 2,
    safeToRelaunch: true,
    relaunchCount: 1,
    lastRelaunchAt: "2026-11-24T12:59:00Z",
    lastRelaunchReason: "Renderer OOM-imminent",
    details: "mode=auto, rss=465.2MB",
  },
  schedule: {
    label: "com.vec.paseo-workspace-hygiene",
    loaded: true,
    plistSynced: true,
    scheduleExprEn: "Weekly Sun 03:30",
    scheduleExprZh: "每周日 03:30",
    lastReceipt: {
      completed_at: "2026-11-24T04:40:00Z",
      ok: true,
      archived: 0,
      backup_verified: true,
      remote_path: "gdrive:AutoBackups/paseo/paseo-state-backup-20261124.tar.gz",
    },
  },
  issues: [],
};

describe("Workspace Hygiene Settings Handler (single SSOT)", () => {
  it("maps status payload into typed UI snapshot", async () => {
    const seenArgs: string[][] = [];
    const res = await handleManageWorkspaceHygiene(
      { action: "status" },
      {
        exec: async (args) => {
          seenArgs.push(args);
          return { stdout: JSON.stringify(SAMPLE_STATUS) };
        },
      },
    );
    assert.deepEqual(seenArgs, [["status", "--json"]]);
    assert.equal(res.ok, true);
    assert.equal(res.configSource, "override");
    assert.equal(res.activeCount, 438);
    assert.equal(res.topCwdLabel, "demo-root");
    assert.equal(res.scheduleLoaded, true);
    assert.equal(res.lastReceiptBackupVerified, true);
    assert.equal(res.protectedLabeled, 84);
    assert.equal(res.emfileOk, true);
    assert.equal(res.recentEmfileCount, 0);
    assert.equal(res.machSessionOk, true);
    assert.equal(res.rendererGuardMode, "auto");
    assert.equal(res.rendererRunning, true);
    assert.equal(res.rendererRssMb, 465.2);
    assert.equal(res.rendererSafeToRelaunch, true);
    assert.equal(res.rendererRelaunchCount, 1);
  });

  it("forwards config mutations cleanly without duplicating business logic", async () => {
    const seenArgs: string[][] = [];
    await handleManageWorkspaceHygiene(
      {
        action: "config",
        enabled: false,
        olderThanDays: 14,
        backupGdrive: true,
        scheduleWeekday: 6,
        scheduleHour: 2,
        scheduleMinute: 30,
        rendererGuardMode: "alert",
        rendererHardRssMb: 3072,
      },
      {
        exec: async (args) => {
          seenArgs.push(args);
          return { stdout: JSON.stringify(SAMPLE_STATUS) };
        },
      },
    );
    assert.deepEqual(seenArgs, [
      [
        "config",
        "--json",
        "--enabled",
        "off",
        "--older-than-days",
        "14",
        "--backup-gdrive",
        "on",
        "--weekday",
        "6",
        "--hour",
        "2",
        "--minute",
        "30",
        "--renderer-guard",
        "alert",
        "--renderer-hard-rss-mb",
        "3072",
      ],
    ]);
  });

  it("forwards dry_run, backup, apply, relaunch_desktop, schedule_install, and reset actions", async () => {
    const calls: string[][] = [];
    const exec = async (args: string[]) => {
      calls.push(args);
      return {
        stdout: JSON.stringify({
          ...SAMPLE_STATUS,
          candidateCount: 12,
          archived: 12,
          requested: 12,
          cloudBackup: { verified: true },
        }),
      };
    };

    const dry = await handleManageWorkspaceHygiene({ action: "dry_run", olderThanDays: 7 }, { exec });
    assert.equal(dry.safeCandidateCount, 12);

    const bk = await handleManageWorkspaceHygiene({ action: "backup" }, { exec });
    assert.equal(bk.lastRunBackupVerified, true);

    const ap = await handleManageWorkspaceHygiene({ action: "apply", backupGdrive: true }, { exec });
    assert.equal(ap.lastRunArchived, 12);

    const rl = await handleManageWorkspaceHygiene({ action: "relaunch_desktop" }, { exec });
    assert.equal(rl.ok, true);

    await handleManageWorkspaceHygiene({ action: "schedule_install" }, { exec });
    await handleManageWorkspaceHygiene({ action: "reset" }, { exec });

    assert.deepEqual(calls, [
      ["prune", "--dry-run", "--json", "--older-than-days", "7"],
      ["backup", "--json"],
      ["prune", "--apply", "--json", "--backup-gdrive"],
      ["relaunch-desktop", "--json"],
      ["schedule-install", "--json"],
      ["reset", "--json"],
    ]);
  });
});
