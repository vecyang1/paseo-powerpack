import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { manageProxyTrafficRpc } from "../shared/proxy-traffic-contracts";

const execFileAsync = promisify(execFile);

export type ProxyTrafficCliExec = (
  args: string[],
  timeoutMs: number,
) => Promise<{ stdout: string; stderr?: string }>;

export interface ProxyTrafficHandlerDeps {
  exec?: ProxyTrafficCliExec;
  homeDir?: string;
}

type Json = Record<string, unknown>;
type Output = RpcOutput<typeof manageProxyTrafficRpc>;

const isRecord = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const asString = (v: unknown, fallback = ""): string =>
  typeof v === "string" ? v : fallback;
const asNullableString = (v: unknown): string | null =>
  typeof v === "string" && v.trim() ? v : null;
const asNumber = (v: unknown, fallback = 0): number =>
  typeof v === "number" && Number.isFinite(v) ? v : fallback;
const asBool = (v: unknown, fallback = false): boolean =>
  typeof v === "boolean" ? v : fallback;
const asNullableBool = (v: unknown): boolean | null =>
  typeof v === "boolean" ? v : null;
const asStringArray = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

function defaultCliPath(homeDir: string): string {
  const envBin = process.env.PASEO_PROXY_TRAFFIC_CLI;
  if (envBin && envBin.trim()) return envBin.trim();
  const localBin = path.join(homeDir, ".local", "bin", "antigravity-ops");
  return fs.existsSync(localBin) ? localBin : "antigravity-ops";
}

function createDefaultExec(homeDir: string): ProxyTrafficCliExec {
  const bin = defaultCliPath(homeDir);
  return async (args: string[], timeoutMs: number) => {
    const { stdout, stderr } = await execFileAsync(bin, ["traffic", ...args], {
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      env: {
        ...process.env,
        PATH: `${path.join(homeDir, ".local", "bin")}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`,
      },
    });
    return { stdout, stderr };
  };
}

function emptyOutput(
  action: Output["action"],
  modelFilter: string,
  hours: number,
  days: number,
  message: string,
  durationMs: number,
): Output {
  return {
    ok: false,
    action,
    checkedAt: new Date().toISOString(),
    modelFilter,
    hours,
    days,
    config: {
      enableLogging: true,
      maxBodyAgeHours: 24,
      maxRows: 100000,
      maxDiskMb: 512,
      matchingMappings: {},
    },
    history: {
      matchedRequests: 0,
      totalRequests: 0,
      requestSharePct: 0,
      matchedUncachedInputTokens: 0,
      totalUncachedInputTokens: 0,
      uncachedSharePct: 0,
      estimatedCostUsd: 0,
      matchedZeroTokenRequests: 0,
      firstSeen: null,
      lastSeen: null,
      todayRoutes: [],
    },
    liveWindow: {
      totalRowsInDb: 0,
      matchedRequests: 0,
      minTime: null,
      maxTime: null,
      callers: [],
      topSourceProjects: [],
    },
    sharedQuota: {
      checked: false,
      targetModel: null,
      sharedWithFlagship: null,
    },
    warmupErrorCount: 0,
    insights: [],
    message,
    durationMs,
  };
}

export async function handleManageProxyTraffic(
  input: RpcInput<typeof manageProxyTrafficRpc>,
  deps?: ProxyTrafficHandlerDeps,
): Promise<Output> {
  const started = Date.now();
  const homeDir = deps?.homeDir || os.homedir();
  const run = deps?.exec || createDefaultExec(homeDir);
  const action = input.action ?? "status";
  const model = (input.model || "3.8-flash-low").trim() || "*";
  const hours = typeof input.hours === "number" && input.hours > 0 ? input.hours : 24;
  const days = typeof input.days === "number" && input.days > 0 ? Math.round(input.days) : 7;

  try {
    let configActionMsg = "";
    if (action === "config" || action === "reset") {
      const cfgArgs = ["config", "--json"];
      if (action === "reset") {
        cfgArgs.push("--reset");
      } else {
        if (typeof input.retentionHours === "number" && Number.isFinite(input.retentionHours)) {
          cfgArgs.push("--retention-hours", String(Math.round(input.retentionHours)));
        }
        if (typeof input.enableLogging === "boolean") {
          cfgArgs.push("--enable-logging", input.enableLogging ? "on" : "off");
        }
      }
      const cfgOut = await run(cfgArgs, 15_000);
      const cfgParsed = JSON.parse(cfgOut.stdout.trim()) as unknown;
      if (isRecord(cfgParsed) && Array.isArray(cfgParsed.actions) && cfgParsed.actions.length > 0) {
        configActionMsg = String(cfgParsed.actions[0]);
      }
    }

    const traceArgs = [
      "trace",
      "--model",
      model,
      "--hours",
      String(hours),
      "--days",
      String(days),
      "--limit",
      "12",
      "--json",
    ];
    const { stdout } = await run(traceArgs, 25_000);
    const parsed = JSON.parse(stdout.trim()) as unknown;
    if (!isRecord(parsed)) {
      return emptyOutput(
        action,
        model,
        hours,
        days,
        "antigravity-ops traffic returned non-object JSON",
        Date.now() - started,
      );
    }

    const cfg = isRecord(parsed.config) ? parsed.config : {};
    const rawMaps = isRecord(cfg.matching_custom_mappings) ? cfg.matching_custom_mappings : {};
    const matchingMappings: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawMaps)) {
      if (typeof v === "string") matchingMappings[k] = v;
    }

    const hist = isRecord(parsed.history) ? parsed.history : {};
    const sum = isRecord(hist.summary) ? hist.summary : {};
    const lw = isRecord(parsed.live_window) ? parsed.live_window : {};
    const sq = isRecord(parsed.shared_quota) ? parsed.shared_quota : {};
    const warmErrs = Array.isArray(parsed.warmup_errors_tail) ? parsed.warmup_errors_tail : [];

    const todayRoutes = Array.isArray(hist.today_routes)
      ? hist.today_routes.filter(isRecord).map((r) => ({
          requestedModel: asString(r.requested_model),
          mappedModel: asString(r.mapped_model),
          mappingRule: asNullableString(r.mapping_rule),
          requests: asNumber(r.requests, 0),
          uncachedInputTokens: asNumber(r.uncached_input_tokens, 0),
          cachedTokens: asNumber(r.cached_tokens, 0),
          outputTokens: asNumber(r.output_tokens, 0),
          zeroTokenRequests: asNumber(r.zero_token_requests, 0),
          estimatedCostUsd: asNumber(r.estimated_cost_usd, 0),
        }))
      : [];

    const callers = Array.isArray(lw.callers)
      ? lw.callers.filter(isRecord).map((c) => ({
          caller: asString(c.caller),
          labelZh: asString(c.label_zh),
          labelEn: asString(c.label_en),
          shortZh: asString(c.short_zh),
          shortEn: asString(c.short_en),
          mode: asString(c.mode),
          requests: asNumber(c.requests, 0),
          sharePct: asNumber(c.share_pct, 0),
          inputTokens: asNumber(c.input_tokens, 0),
          cachedTokens: asNumber(c.cached_tokens, 0),
          uncachedInputTokens: asNumber(c.uncached_input_tokens, 0),
          outputTokens: asNumber(c.output_tokens, 0),
        }))
      : [];

    const topSourceProjects = Array.isArray(lw.top_source_projects)
      ? lw.top_source_projects.filter(isRecord).map((p) => ({
          project: asString(p.project),
          requests: asNumber(p.requests, 0),
        }))
      : [];

    const matchedLive = asNumber(lw.matched_requests, 0);
    const defaultMsg =
      configActionMsg ||
      `Matched ${asNumber(sum.matched_requests, 0)} historical (${asNumber(sum.uncached_share_pct, 0)}% uncached), ${matchedLive} live calls`;

    return {
      ok: asBool(parsed.ok, true),
      action,
      checkedAt: asString(parsed.checkedAt, new Date().toISOString()),
      modelFilter: asString(parsed.model_filter, model),
      hours: asNumber(parsed.hours, hours),
      days: asNumber(parsed.days, days),
      config: {
        enableLogging: asBool(cfg.enable_logging, true),
        maxBodyAgeHours: asNumber(cfg.max_body_age_hours, 24),
        maxRows: asNumber(cfg.max_rows, 100000),
        maxDiskMb: asNumber(cfg.max_disk_mb, 512),
        matchingMappings,
      },
      history: {
        matchedRequests: asNumber(sum.matched_requests, 0),
        totalRequests: asNumber(sum.total_requests, 0),
        requestSharePct: asNumber(sum.request_share_pct, 0),
        matchedUncachedInputTokens: asNumber(sum.matched_uncached_input_tokens, 0),
        totalUncachedInputTokens: asNumber(sum.total_uncached_input_tokens, 0),
        uncachedSharePct: asNumber(sum.uncached_share_pct, 0),
        estimatedCostUsd: asNumber(sum.estimated_cost_usd, 0),
        matchedZeroTokenRequests: asNumber(sum.matched_zero_token_requests, 0),
        firstSeen: asNullableString(sum.first_seen),
        lastSeen: asNullableString(sum.last_seen),
        todayRoutes,
      },
      liveWindow: {
        totalRowsInDb: asNumber(lw.total_rows_in_db, 0),
        matchedRequests: matchedLive,
        minTime: asNullableString(lw.min_time),
        maxTime: asNullableString(lw.max_time),
        callers,
        topSourceProjects,
      },
      sharedQuota: {
        checked: asBool(sq.checked, false),
        targetModel: asNullableString(sq.target_model),
        sharedWithFlagship: asNullableBool(sq.shared_with_flagship),
      },
      warmupErrorCount: warmErrs.length,
      insights: asStringArray(parsed.insights),
      message: defaultMsg,
      durationMs: Date.now() - started,
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return emptyOutput(action, model, hours, days, msg, Date.now() - started);
  }
}
