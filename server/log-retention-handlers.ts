import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { manageLogRetentionRpc } from "../shared/log-retention-contracts";

const execFileAsync = promisify(execFile);

export type LogRetentionCliExec = (
  args: string[],
) => Promise<{ stdout: string; stderr?: string }>;

export interface LogRetentionHandlerDeps {
  exec?: LogRetentionCliExec;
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

function shortenHome(rawPath: string, homeDir: string): string {
  const root = homeDir.replace(/\/+$/, "");
  return root && rawPath.startsWith(`${root}/`)
    ? `~${rawPath.slice(root.length)}`
    : rawPath;
}

function defaultCliPath(homeDir: string): string {
  const envBin = process.env.PASEO_LOG_RETENTION_CLI;
  if (envBin && envBin.trim()) return envBin.trim();
  const localBin = path.join(homeDir, ".local", "bin", "antigravity-ops");
  return fs.existsSync(localBin) ? localBin : "antigravity-ops";
}

function createDefaultExec(homeDir: string): LogRetentionCliExec {
  const bin = defaultCliPath(homeDir);
  return async (args: string[]) => {
    try {
      const { stdout, stderr } = await execFileAsync(bin, ["logs", ...args], {
        timeout: 30_000,
        maxBuffer: 4 * 1024 * 1024,
        env: {
          ...process.env,
          PATH: `${path.join(homeDir, ".local", "bin")}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`,
        },
      });
      return { stdout, stderr };
    } catch (err: unknown) {
      // `antigravity-ops logs status --json` exits 1 with valid JSON stdout when issues exist
      if (isRecord(err) && typeof err.stdout === "string" && err.stdout.trim().startsWith("{")) {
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

export async function handleManageLogRetention(
  input: RpcInput<typeof manageLogRetentionRpc>,
  deps: LogRetentionHandlerDeps = {},
): Promise<RpcOutput<typeof manageLogRetentionRpc>> {
  const startedAt = Date.now();
  const homeDir = deps.homeDir ?? os.homedir();
  const exec = deps.exec ?? createDefaultExec(homeDir);
  const action = input.action ?? "status";

  let cliArgs: string[];
  if (action === "dry_run") {
    cliArgs = ["sync", "--dry-run", "--json"];
  } else if (action === "sync") {
    cliArgs = ["sync", "--json"];
  } else if (action === "reset") {
    cliArgs = ["reset", "--json"];
  } else if (action === "config") {
    cliArgs = ["config", "--json"];
    if (typeof input.enabled === "boolean") {
      cliArgs.push("--enabled", input.enabled ? "on" : "off");
    }
    if (typeof input.retentionHours === "number") {
      cliArgs.push("--retention-hours", String(input.retentionHours));
    }
    if (typeof input.maxBackupMb === "number") {
      cliArgs.push("--max-backup-mb", String(input.maxBackupMb));
    }
    if (typeof input.nativeMaxFiles === "number") {
      cliArgs.push("--native-max-files", String(input.nativeMaxFiles));
    }
    if (typeof input.nativeMaxSize === "string" && input.nativeMaxSize.trim()) {
      cliArgs.push("--native-max-size", input.nativeMaxSize.trim());
    }
  } else {
    cliArgs = ["status", "--json"];
  }

  const { stdout } = await exec(cliArgs);
  const parsed = parseJsonObject(stdout) ?? {};
  const cfg = isRecord(parsed.config) ? parsed.config : {};
  const nativeRot = isRecord(parsed.native_rotate) ? parsed.native_rotate : {};
  const live = isRecord(parsed.live) ? parsed.live : {};
  const backup = isRecord(parsed.backup) ? parsed.backup : {};
  const coverage = isRecord(parsed.coverage) ? parsed.coverage : {};
  const legacy = isRecord(parsed.legacy_sidecar) ? parsed.legacy_sidecar : {};
  const counts = isRecord(parsed.counts) ? parsed.counts : {};

  const issues = Array.isArray(parsed.issues)
    ? parsed.issues.filter((x): x is string => typeof x === "string")
    : [];
  const actions = Array.isArray(parsed.actions)
    ? parsed.actions.filter((x): x is string => typeof x === "string")
    : [];

  const ok = asBool(parsed.ok, issues.length === 0);
  const configSource = asString(parsed.config_source) === "override" ? "override" : "default";
  const retentionHours = asNumber(cfg.retention_hours, 48);
  const maxBackupMb = asNumber(cfg.max_backup_mb, 512);
  const backupCount = asNumber(backup.count, 0);
  const backupTotalMb = asNumber(backup.total_mb, 0);
  const spanHours = asNumber(coverage.span_hours, 0);
  const copiedCount = asNumber(counts.copied, 0);
  const restoredLiveCount = asNumber(counts.restored_live, 0);
  const prunedAgeCount = asNumber(counts.pruned_age, 0);
  const prunedCapCount = asNumber(counts.pruned_cap, 0);
  const removedLegacyCount = asNumber(counts.removed_legacy, 0);

  let message: string;
  if (!ok) {
    message = issues[0] ?? "日志保留状态存在待修复项";
  } else if (action === "dry_run") {
    message = `演练完成：待归档 ${copiedCount} 个，待恢复主目录 ${restoredLiveCount} 个，待清理超期 ${prunedAgeCount} 个`;
  } else if (action === "sync") {
    message = `归档对账完成：新增归档 ${copiedCount} 个，恢复主目录 ${restoredLiveCount} 个，清理超期 ${prunedAgeCount} 个`;
  } else if (action === "config") {
    message = `已更新日志保留策略：窗口 ${retentionHours} 小时，容量上限 ${maxBackupMb} MB`;
  } else if (action === "reset") {
    message = "已恢复默认日志保留策略：窗口 48 小时，容量上限 512 MB";
  } else {
    message = `状态健康：归档 ${backupCount} 个分片（${backupTotalMb} MB），当前覆盖 ${spanHours} 小时`;
  }

  return {
    ok,
    action,
    dryRun: asBool(parsed.dry_run, action === "dry_run"),
    configSource,
    configPath: shortenHome(
      asString(parsed.patches_config_path, "~/.config/vec/paseo-patches.json"),
      homeDir,
    ),
    enabled: asBool(cfg.enabled, true),
    retentionHours,
    maxBackupMb,
    nativeMaxSize: asString(nativeRot.max_size, "10m"),
    nativeMaxFiles: asNumber(nativeRot.max_files, 16),
    supervisorApplied: asBool(nativeRot.supervisor_applied, false),
    liveRotatedCount: asNumber(live.rotated_count, 0),
    liveTotalMb: asNumber(live.total_mb, 0),
    backupCount,
    backupTotalMb,
    mergedFilesCount: asNumber(coverage.merged_files, 0),
    oldestAt: typeof coverage.oldest_at === "string" ? coverage.oldest_at : null,
    spanHours,
    legacyClean: asBool(legacy.clean, true),
    copiedCount,
    restoredLiveCount,
    prunedAgeCount,
    prunedCapCount,
    removedLegacyCount,
    issues,
    actions,
    message,
    durationMs: Date.now() - startedAt,
  };
}
