import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type {
  ModelRoutingLaneId,
  ModelRoutingLaneStatus,
  ModelRoutingPreset,
  ModelRoutingScheduleAlignment,
  ModelRoutingSimulation,
  manageModelRoutingRpc,
} from "../shared/model-routing-contracts";

const execFileAsync = promisify(execFile);

export type ModelRoutingCliExec = (
  args: string[],
) => Promise<{ stdout: string; stderr?: string }>;

export interface ModelRoutingHandlerDeps {
  exec?: ModelRoutingCliExec;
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
  const envBin = process.env.PASEO_MODEL_ROUTING_CLI;
  if (envBin && envBin.trim()) return envBin.trim();
  const localBin = path.join(homeDir, ".local", "bin", "antigravity-ops");
  return fs.existsSync(localBin) ? localBin : "antigravity-ops";
}

function createDefaultExec(homeDir: string): ModelRoutingCliExec {
  const bin = defaultCliPath(homeDir);
  return async (args: string[]) => {
    const { stdout, stderr } = await execFileAsync(bin, ["routing", ...args], {
      timeout: 95_000,
      maxBuffer: 4 * 1024 * 1024,
      env: {
        ...process.env,
        PATH: `${path.join(homeDir, ".local", "bin")}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`,
      },
    });
    return { stdout, stderr };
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

function mapLane(lane: ModelRoutingLaneId, raw: unknown): ModelRoutingLaneStatus {
  const obj = isRecord(raw) ? raw : {};
  const dm = asString(obj.decision_mode) === "manual" ? "manual" : "auto";
  const mode = asString(obj.mode) === "pinned" ? "pinned" : "auto";
  const reasons = Array.isArray(obj.reasons)
    ? obj.reasons.filter((x): x is string => typeof x === "string")
    : [];
  const rawRuntime = asString(obj.runtime);
  const runtime: "paseo" | "antigravity_ide" | "auto" =
    rawRuntime === "antigravity_ide" || rawRuntime === "auto" ? rawRuntime : "paseo";
  const defaultHelium = lane === "bug_fix" || lane === "cadence";
  return {
    lane,
    decisionMode: dm,
    mode,
    presetId: asString(obj.preset_id, defaultHelium ? "auto:helium:xhigh" : "auto:flash:high"),
    provider: asString(obj.provider, "antigravity"),
    model: asString(obj.model, defaultHelium ? "gemini-helium-xhigh" : "gemini-4-hydrogen-high"),
    baseModel: asString(obj.base_model) || undefined,
    thinkingOptionId:
      typeof obj.thinking_option_id === "string"
        ? obj.thinking_option_id
        : null,
    target: asString(
      obj.target,
      defaultHelium ? "antigravity/gemini-helium-xhigh" : "antigravity/gemini-4-hydrogen-high",
    ),
    displayLabel: asString(
      obj.display_label,
      defaultHelium ? "Gemini Helium (XHigh)" : "Gemini 4 Hydrogen (High)",
    ),
    effort: asString(obj.effort, defaultHelium ? "xhigh" : "high"),
    runtime,
    nativeAvailable: asBool(obj.native_available, false),
    readyAccounts: asNumber(obj.ready_accounts, 0),
    bestQuotaPct: asNumber(obj.best_quota_pct, 0),
    fallbackTarget: asString(
      obj.fallback_target,
      "antigravity/gemini-3.8-flash-high",
    ),
    dedupPerWorkspace: asBool(obj.dedup_per_workspace, lane === "bug_fix"),
    dedupCooldownMinutes: asNumber(
      obj.dedup_cooldown_minutes,
      lane === "bug_fix" ? 30 : 0,
    ),
    escalateOnRetryTier:
      typeof obj.escalate_on_retry_tier === "string"
        ? obj.escalate_on_retry_tier
        : null,
    quotaFallbackEnabled:
      typeof obj.quota_fallback_enabled === "boolean"
        ? obj.quota_fallback_enabled
        : null,
    routingMode:
      typeof obj.routing_mode === "string" ? obj.routing_mode : null,
    reasons,
  };
}

function mapAlignment(raw: unknown): ModelRoutingScheduleAlignment {
  const obj = isRecord(raw) ? raw : {};
  const samples = Array.isArray(obj.drifted_samples)
    ? obj.drifted_samples.filter((x): x is string => typeof x === "string")
    : [];
  return {
    total: asNumber(obj.total, 0),
    active: asNumber(obj.active, 0),
    aligned: asNumber(obj.aligned, 0),
    drifted: asNumber(obj.drifted, 0),
    pinned: asNumber(obj.pinned, 0),
    driftedSamples: samples,
  };
}

function mapPresets(raw: unknown): ModelRoutingPreset[] {
  if (!Array.isArray(raw)) return [];
  const out: ModelRoutingPreset[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const id = asString(item.id).trim();
    if (!id) continue;
    out.push({
      id,
      labelZh: asString(item.labelZh, id),
      labelEn: asString(item.labelEn, id),
    });
  }
  return out;
}

function mapSimulation(raw: Json): ModelRoutingSimulation {
  const route = isRecord(raw.route) ? raw.route : {};
  const reasons = Array.isArray(route.reasons)
    ? route.reasons.filter((x): x is string => typeof x === "string")
    : [];
  const rawRuntime = asString(route.runtime);
  const runtime: "paseo" | "antigravity_ide" | "auto" | undefined =
    rawRuntime === "paseo" || rawRuntime === "antigravity_ide" || rawRuntime === "auto"
      ? rawRuntime
      : undefined;
  return {
    scenario: asString(raw.scenario, "bug_fix"),
    scenarioLabel: asString(raw.scenario_label, "bug_fix"),
    summary: asString(raw.summary),
    target: asString(route.target, "antigravity/gemini-helium-xhigh"),
    displayLabel: asString(route.display_label, "Gemini Helium (XHigh)"),
    effort: asString(route.effort, "xhigh"),
    runtime,
    nativeAvailable: asBool(route.native_available, false),
    readyAccounts: asNumber(route.ready_accounts, 0),
    bestQuotaPct: asNumber(route.best_quota_pct, 0),
    dedupPerWorkspace: asBool(route.dedup_per_workspace, false),
    dedupCooldownMinutes: asNumber(route.dedup_cooldown_minutes, 0),
    reasons,
  };
}

export async function handleManageModelRouting(
  input: RpcInput<typeof manageModelRoutingRpc>,
  deps: ModelRoutingHandlerDeps = {},
): Promise<RpcOutput<typeof manageModelRoutingRpc>> {
  const started = Date.now();
  const homeDir = deps.homeDir ?? os.homedir();
  const exec = deps.exec ?? createDefaultExec(homeDir);
  const action = input.action ?? "status";

  let simulation: ModelRoutingSimulation | null = null;
  let snapJson: Json | null = null;

  if (action === "simulate") {
    const sc = input.scenario ?? "bug_fix";
    const [simOut, stOut] = await Promise.all([
      exec(["simulate", "--scenario", sc, "--json"]),
      exec(["status", "--json"]),
    ]);
    const simParsed = parseJsonObject(simOut.stdout);
    if (simParsed) simulation = mapSimulation(simParsed);
    snapJson = parseJsonObject(stOut.stdout);
  } else if (action === "set") {
    const args: string[] = ["set"];
    if (input.decisionMode) args.push("--decision-mode", input.decisionMode);
    if (input.lane) args.push("--lane", input.lane);
    if (input.presetId) args.push("--preset", input.presetId);
    if (input.effort) args.push("--effort", input.effort);
    if (input.runtime) args.push("--runtime", input.runtime);
    if (input.routingMode) args.push("--routing-mode", input.routingMode);
    if (input.dedupPerWorkspace !== undefined) {
      args.push("--dedup-workspace", input.dedupPerWorkspace ? "on" : "off");
    }
    if (input.dedupCooldownMinutes !== undefined) {
      args.push("--dedup-cooldown", String(input.dedupCooldownMinutes));
    }
    if (input.escalateOnRetryTier) {
      args.push("--escalate-tier", input.escalateOnRetryTier);
    }
    if (input.quotaFallbackEnabled !== undefined) {
      args.push("--quota-fallback", input.quotaFallbackEnabled ? "on" : "off");
    }
    if (input.syncSchedules) args.push("--sync");
    args.push("--json");
    const { stdout } = await exec(args);
    snapJson = parseJsonObject(stdout);
  } else if (action === "sync") {
    const { stdout } = await exec(["sync", "--json"]);
    snapJson = parseJsonObject(stdout);
  } else if (action === "reset") {
    const args: string[] = ["reset"];
    if (input.lane) args.push("--lane", input.lane);
    if (input.syncSchedules) args.push("--sync");
    args.push("--json");
    const { stdout } = await exec(args);
    snapJson = parseJsonObject(stdout);
  } else {
    const { stdout } = await exec(["status", "--json"]);
    snapJson = parseJsonObject(stdout);
  }

  const snap = snapJson ?? {};
  const lanesRaw = isRecord(snap.lanes) ? snap.lanes : {};
  const syncBlock = isRecord(snap.sync) ? snap.sync : null;
  const reconciled =
    syncBlock && typeof syncBlock.reconciled_schedules === "number"
      ? syncBlock.reconciled_schedules
      : null;

  return {
    ok: snapJson !== null && snap.ok !== false,
    action,
    configPath: shortenHome(
      asString(snap.config_path, "~/.paseo/vec-model-routing.json"),
      homeDir,
    ),
    decisionMode: asString(snap.decision_mode) === "manual" ? "manual" : "auto",
    updatedAt: typeof snap.updated_at === "string" ? snap.updated_at : null,
    checkedAt: asString(snap.checked_at, new Date().toISOString()),
    lanes: {
      bug_fix: mapLane("bug_fix", lanesRaw.bug_fix),
      cadence: mapLane("cadence", lanesRaw.cadence),
      intake: mapLane("intake", lanesRaw.intake),
    },
    presets: mapPresets(snap.presets),
    scheduleAlignment: mapAlignment(snap.schedule_alignment),
    simulation,
    reconciledSchedules: reconciled,
    message: simulation
      ? simulation.summary
      : asString(snap.message, "Model routing ready"),
    durationMs: Date.now() - started,
  };
}
