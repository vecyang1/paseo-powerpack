import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { manageWorkspaceHygieneRpc } from "../shared/workspace-hygiene-contracts";

const execFileAsync = promisify(execFile);

export type WorkspaceHygieneCliExec = (
  args: string[],
) => Promise<{ stdout: string; stderr?: string }>;

export interface WorkspaceHygieneHandlerDeps {
  exec?: WorkspaceHygieneCliExec;
  homeDir?: string;
}

type Json = Record<string, unknown>;

const isRecord = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const asString = (v: unknown, fallback = ""): string =>
  typeof v === "string" ? v : fallback;
const asNumber = (v: unknown, fallback = 0): number =>
  typeof v === "number" && Number.isFinite(v) ? v : fallback;
const asBool = (v: unknown, fallback = false): boolean =>
  typeof v === "boolean" ? v : fallback;

async function resolveExecTarget(homeDir: string): Promise<{ bin: string; prefix: string[] }> {
  const envBin = process.env.PASEO_WORKSPACE_HYGIENE_CLI;
  if (envBin && envBin.trim()) {
    return { bin: envBin.trim(), prefix: [] };
  }
  const pyBin = path.join(homeDir, ".local", "bin", "python3");
  const scriptPath = path.join(homeDir, ".gemini", "antigravity", "scripts", "paseo_workspace_hygiene.py");
  try {
    await fs.access(scriptPath);
    let python = "python3";
    try {
      await fs.access(pyBin);
      python = pyBin;
    } catch {
      // fall back to python3 on PATH
    }
    return { bin: python, prefix: [scriptPath] };
  } catch {
    return { bin: path.join(homeDir, ".local", "bin", "antigravity-ops"), prefix: ["paseo-workspace-prune"] };
  }
}

function createDefaultExec(homeDir: string): WorkspaceHygieneCliExec {
  return async (args: string[]) => {
    const { bin, prefix } = await resolveExecTarget(homeDir);
    try {
      const { stdout, stderr } = await execFileAsync(bin, [...prefix, ...args], {
        timeout: 180_000,
        maxBuffer: 8 * 1024 * 1024,
        env: {
          ...process.env,
          PATH: `${path.join(homeDir, ".local", "bin")}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`,
          PYTHONNOUSERSITE: "1",
        },
      });
      return { stdout, stderr };
    } catch (err: unknown) {
      if (
        isRecord(err) &&
        typeof err.stdout === "string" &&
        err.stdout.trim().startsWith("{")
      ) {
        return {
          stdout: err.stdout,
          stderr: typeof err.stderr === "string" ? err.stderr : undefined,
        };
      }
      throw err;
    }
  };
}

function parseJsonObject(raw: string): Json | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export async function handleManageWorkspaceHygiene(
  input: RpcInput<typeof manageWorkspaceHygieneRpc>,
  deps: WorkspaceHygieneHandlerDeps = {},
): Promise<RpcOutput<typeof manageWorkspaceHygieneRpc>> {
  const startedAt = Date.now();
  const homeDir = deps.homeDir ?? os.homedir();
  const exec = deps.exec ?? createDefaultExec(homeDir);
  const action = input.action ?? "status";

  let cliArgs: string[];
  if (action === "dry_run") {
    cliArgs = ["prune", "--dry-run", "--json"];
    if (typeof input.olderThanDays === "number") {
      cliArgs.push("--older-than-days", String(input.olderThanDays));
    }
  } else if (action === "backup") {
    cliArgs = ["backup", "--json"];
  } else if (action === "apply") {
    cliArgs = ["prune", "--apply", "--json"];
    if (typeof input.olderThanDays === "number") {
      cliArgs.push("--older-than-days", String(input.olderThanDays));
    }
    if (input.backupGdrive === false) {
      cliArgs.push("--no-backup-gdrive");
    } else {
      cliArgs.push("--backup-gdrive");
    }
  } else if (action === "relaunch_desktop") {
    cliArgs = ["relaunch-desktop", "--json"];
  } else if (action === "schedule_install") {
    cliArgs = ["schedule-install", "--json"];
  } else if (action === "reset") {
    cliArgs = ["reset", "--json"];
  } else if (action === "config") {
    cliArgs = ["config", "--json"];
    if (typeof input.enabled === "boolean") {
      cliArgs.push("--enabled", input.enabled ? "on" : "off");
    }
    if (typeof input.olderThanDays === "number") {
      cliArgs.push("--older-than-days", String(input.olderThanDays));
    }
    if (typeof input.backupGdrive === "boolean") {
      cliArgs.push("--backup-gdrive", input.backupGdrive ? "on" : "off");
    }
    if (typeof input.scheduleWeekday === "number") {
      cliArgs.push("--weekday", String(input.scheduleWeekday));
    }
    if (typeof input.scheduleHour === "number") {
      cliArgs.push("--hour", String(input.scheduleHour));
    }
    if (typeof input.scheduleMinute === "number") {
      cliArgs.push("--minute", String(input.scheduleMinute));
    }
    if (typeof input.rendererGuardMode === "string") {
      cliArgs.push("--renderer-guard", input.rendererGuardMode);
    }
    if (typeof input.rendererRssMb === "number") {
      cliArgs.push("--renderer-rss-mb", String(input.rendererRssMb));
    }
    if (typeof input.rendererHardRssMb === "number") {
      cliArgs.push("--renderer-hard-rss-mb", String(input.rendererHardRssMb));
    }
  } else {
    cliArgs = ["status", "--json"];
  }

  const { stdout } = await exec(cliArgs);
  const parsed = parseJsonObject(stdout) ?? {};
  const cfg = isRecord(parsed.config) ? parsed.config : {};
  const metrics = isRecord(parsed.postMetrics)
    ? parsed.postMetrics
    : isRecord(parsed.metrics)
      ? parsed.metrics
      : {};
  const thresholds = isRecord(metrics.thresholds) ? metrics.thresholds : {};
  const prot = isRecord(metrics.protected) ? metrics.protected : {};
  const sched = isRecord(parsed.schedule) ? parsed.schedule : {};
  const lastRec = isRecord(sched.lastReceipt) ? sched.lastReceipt : null;
  const skew = isRecord(parsed.desktopSkew) ? parsed.desktopSkew : {};
  const emfile = isRecord(parsed.emfileHealth) ? parsed.emfileHealth : {};
  const mach = isRecord(parsed.machSessionHealth) ? parsed.machSessionHealth : {};
  const renderer = isRecord(parsed.rendererHealth) ? parsed.rendererHealth : {};
  const cloudBackup = isRecord(parsed.cloudBackup)
    ? parsed.cloudBackup
    : isRecord(parsed.backup)
      ? parsed.backup
      : null;

  const issues = Array.isArray(parsed.issues)
    ? parsed.issues.filter((x): x is string => typeof x === "string")
    : [];
  const errStr = asString(parsed.error);
  if (errStr && !issues.includes(errStr)) {
    issues.unshift(errStr);
  }

  const ok = asBool(parsed.ok, issues.length === 0);
  const maxCwdPath = asString(metrics.max_cwd_path);
  const topCwdLabel = maxCwdPath ? path.basename(maxCwdPath) || maxCwdPath : "none";
  const activeCount = asNumber(metrics.active, 0);
  const archivedCount = asNumber(metrics.archived, 0);
  const safeCandidateCount = asNumber(
    parsed.candidateCount,
    asNumber(metrics.safe_candidates, 0),
  );
  const olderThanDays = asNumber(cfg.older_than_days, asNumber(metrics.older_than_days, 7));
  const lastRunArchived = asNumber(parsed.archived, 0);
  const lastRunRequested = asNumber(parsed.requested, 0);
  const lastRunBackupVerified = asBool(cloudBackup?.verified, false);
  const rawGuardMode = asString(cfg.renderer_guard_mode, asString(renderer.mode, "auto"));
  const rendererGuardMode =
    rawGuardMode === "alert" || rawGuardMode === "off" ? rawGuardMode : "auto";

  let message: string;
  if (!ok) {
    message = issues[0] ?? "Workspace hygiene check reported issues";
  } else if (action === "dry_run") {
    message = `Dry-run: ${safeCandidateCount} safe stale candidates (>${olderThanDays}d)`;
  } else if (action === "backup") {
    message = lastRunBackupVerified
      ? "Cloud state snapshot verified"
      : "Backup preview ready";
  } else if (action === "apply") {
    message = `Archived ${lastRunArchived}/${lastRunRequested} stale workspaces`;
  } else if (action === "relaunch_desktop") {
    message = "Safely relaunched desktop window without interrupting background agents";
  } else if (action === "schedule_install") {
    message = `Weekly schedule synced (${asString(sched.scheduleExprEn, "Weekly Sun 03:30")})`;
  } else if (action === "config") {
    message = "Updated workspace hygiene settings";
  } else if (action === "reset") {
    message = "Restored default workspace hygiene settings";
  } else {
    message = `Active ${activeCount}, safe stale ${safeCandidateCount}`;
  }

  return {
    ok,
    action,
    configSource: asString(parsed.config_source) === "override" ? "override" : "default",
    enabled: asBool(cfg.enabled, true),
    olderThanDays,
    backupGdrive: asBool(cfg.backup_gdrive, true),
    activeThreshold: asNumber(cfg.active_threshold, asNumber(thresholds.active, 600)),
    maxCwdThreshold: asNumber(cfg.max_cwd_threshold, asNumber(thresholds.max_cwd, 250)),
    archivableThreshold: asNumber(cfg.archivable_threshold, asNumber(thresholds.archivable, 150)),
    scheduleWeekday: asNumber(cfg.schedule_weekday, 0),
    scheduleHour: asNumber(cfg.schedule_hour, 3),
    scheduleMinute: asNumber(cfg.schedule_minute, 30),
    scheduleLabel: asString(sched.label, "com.vec.paseo-workspace-hygiene"),
    scheduleExprEn: asString(sched.scheduleExprEn, "Weekly Sun 03:30"),
    scheduleExprZh: asString(sched.scheduleExprZh, "每周日 03:30"),
    scheduleLoaded: asBool(sched.loaded, false),
    scheduleSynced: asBool(sched.plistSynced, false),
    activeCount,
    archivedCount,
    watchedCwds: asNumber(metrics.watched_cwds, 0),
    topCwdLabel,
    topCwdActive: asNumber(metrics.max_cwd_active, 0),
    safeCandidateCount,
    protectedPinned: asNumber(prot.pinned, 0),
    protectedLabeled: asNumber(prot.labeled, 0),
    protectedWorktree: asNumber(prot.worktree, 0),
    protectedAttention: asNumber(prot.requires_attention, 0),
    protectedLive: asNumber(prot.live_agent, 0),
    protectedRecent: asNumber(prot.recent, 0),
    desktopSkewOk: asBool(skew.ok, true),
    desktopSkewSummary: asString(skew.details, ""),
    emfileOk: asBool(emfile.ok, true),
    recentEmfileCount: asNumber(emfile.recentEmfileCount, 0),
    machSessionOk: asBool(mach.ok, true),
    rendererGuardMode,
    rendererRssMbThreshold: asNumber(cfg.renderer_rss_mb_threshold, 2560),
    rendererHardRssMb: asNumber(cfg.renderer_hard_rss_mb, 3584),
    rendererRunning: asBool(renderer.running, false),
    rendererRssMb: asNumber(renderer.rssMb, 0),
    rendererCpuPct: asNumber(renderer.cpuPct, 0),
    rendererStrikes: asNumber(renderer.strikes, 0),
    rendererRequiredStrikes: asNumber(renderer.requiredStrikes, 2),
    rendererSafeToRelaunch: asBool(renderer.safeToRelaunch, false),
    rendererRelaunchCount: asNumber(renderer.relaunchCount, 0),
    rendererLastRelaunchAt: asString(renderer.lastRelaunchAt) || null,
    lastReceiptAt: lastRec ? asString(lastRec.completed_at) || null : null,
    lastReceiptOk: lastRec && typeof lastRec.ok === "boolean" ? lastRec.ok : null,
    lastReceiptArchived: lastRec ? asNumber(lastRec.archived, 0) : 0,
    lastReceiptBackupVerified: lastRec ? asBool(lastRec.backup_verified, false) : false,
    lastReceiptRemotePath: lastRec ? asString(lastRec.remote_path) || null : null,
    lastRunArchived,
    lastRunRequested,
    lastRunBackupVerified,
    issues,
    message,
    durationMs: Date.now() - startedAt,
  };
}
