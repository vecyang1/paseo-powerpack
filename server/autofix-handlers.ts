import * as os from "node:os";
import * as path from "node:path";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type {
  AutofixCodeOrigin,
  AutofixDiagnoseResult,
  AutofixStats,
  AutofixTaskItem,
  inspectAutofixControlRpc,
} from "../shared/autofix-contracts";
import type { ModelRoutingRuntime } from "../shared/model-routing-contracts";
import {
  handleManageModelRouting,
  type ModelRoutingHandlerDeps,
} from "./model-routing-handlers";

type Json = Record<string, unknown>;

export type AutofixFetchFn = (
  url: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
}>;

export interface AutofixHandlerDeps {
  hubUrl?: string;
  homeDir?: string;
  fetchFn?: AutofixFetchFn;
  routingDeps?: ModelRoutingHandlerDeps;
}

const isRecord = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const asString = (v: unknown, fallback = ""): string =>
  typeof v === "string" ? v : fallback;
const asNumber = (v: unknown, fallback = 0): number =>
  typeof v === "number" && Number.isFinite(v) ? v : fallback;
const asBool = (v: unknown, fallback = false): boolean =>
  typeof v === "boolean" ? v : fallback;

function shortenHome(rawPath: string, homeDir: string): string {
  const clean = rawPath.trim();
  if (!clean) return "";
  const root = homeDir.replace(/\/+$/, "");
  return root && clean.startsWith(`${root}/`)
    ? `~${clean.slice(root.length)}`
    : clean;
}

function normalizeRuntime(raw: unknown): ModelRoutingRuntime {
  const val = asString(raw).trim().toLowerCase();
  if (val === "antigravity_ide" || val === "auto" || val === "paseo") {
    return val;
  }
  return "paseo";
}

function resolveHubUrl(override?: string): string {
  const raw =
    override ||
    process.env.PASEO_AUTOFIX_HUB_URL ||
    process.env.WEBHOOK_HUB_URL ||
    "http://127.0.0.1:9423";
  return raw.replace(/\/+$/, "");
}

function parseJsonSafe(raw: string): Json | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function mapStats(raw: unknown): AutofixStats {
  const obj = isRecord(raw) ? raw : {};
  return {
    totalReceived: asNumber(obj.total_received, 0),
    verified: asNumber(obj.verified, 0),
    authFailed: asNumber(obj.auth_failed, 0),
    suppressedNoise: asNumber(obj.suppressed_noise, 0),
    autoHealedBenign: asNumber(obj.auto_healed_benign, 0),
    coalescedWorkspace: asNumber(obj.coalesced_workspace, 0),
    dispatchedTasks: asNumber(obj.dispatched_tasks, 0),
    ignoredEvents: asNumber(obj.ignored_events, 0),
    deduplicated: asNumber(obj.deduplicated, 0),
  };
}

function mapTasks(raw: unknown, homeDir: string): AutofixTaskItem[] {
  if (!Array.isArray(raw)) return [];
  const items: AutofixTaskItem[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const taskId = asString(entry.task_id).trim();
    if (!taskId) continue;
    const ws = asString(entry.workspace_path);
    items.push({
      taskId,
      status: asString(entry.status, "unknown"),
      createdAt: asString(entry.created_at),
      completedAt:
        typeof entry.completed_at === "string" && entry.completed_at
          ? entry.completed_at
          : null,
      project: asString(entry.project, "unknown"),
      issueId: asString(entry.issue_id),
      shortId: asString(entry.short_id),
      title: asString(entry.title),
      culprit: asString(entry.culprit),
      url: asString(entry.url),
      workspacePath: ws,
      displayWorkspacePath: shortenHome(ws, homeDir),
      modelTier: asString(entry.model_tier),
      runtime: asString(entry.runtime, "antigravity_ide"),
      agentId:
        typeof entry.agent_id === "string" && entry.agent_id
          ? entry.agent_id
          : null,
      conversationId:
        typeof entry.conversation_id === "string" && entry.conversation_id
          ? entry.conversation_id
          : null,
      filterNoul:
        typeof entry.filter_noul === "number" && Number.isFinite(entry.filter_noul)
          ? entry.filter_noul
          : null,
      filterReason:
        typeof entry.filter_reason === "string" && entry.filter_reason
          ? entry.filter_reason
          : null,
      error:
        typeof entry.error === "string" && entry.error ? entry.error : null,
    });
  }
  return items;
}

function mapCodeOrigins(raw: unknown, homeDir: string): AutofixCodeOrigin[] {
  if (!Array.isArray(raw)) return [];
  const origins: AutofixCodeOrigin[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const id = asString(entry.id).trim();
    const filePath = asString(entry.path).trim();
    if (!id || !filePath) continue;
    origins.push({
      id,
      role: asString(entry.role, id),
      path: filePath,
      displayPath: shortenHome(filePath, homeDir),
      endpoint: asString(entry.endpoint),
    });
  }
  return origins;
}

function fallbackCodeOrigins(homeDir: string): AutofixCodeOrigin[] {
  const routingScript = path.join(
    homeDir,
    ".gemini",
    "antigravity",
    "scripts",
    "paseo_model_routing.py",
  );
  const routingConfig = path.join(homeDir, ".paseo", "vec-model-routing.json");
  return [
    {
      id: "model_routing_ssot",
      role: "Unified Task-Lane Model Routing Engine",
      path: routingScript,
      displayPath: shortenHome(routingScript, homeDir),
      endpoint: "antigravity-ops routing {status,set,simulate,sync,reset}",
    },
    {
      id: "model_routing_config",
      role: "Persisted Model & Runtime Routing SSOT JSON",
      path: routingConfig,
      displayPath: shortenHome(routingConfig, homeDir),
      endpoint: "lanes.bug_fix (model, effort, runtime, dedup, escalation)",
    },
  ];
}

async function fetchJsonWithTimeout(
  fetchFn: AutofixFetchFn,
  url: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  },
  timeoutMs = 5_000,
): Promise<{ ok: boolean; status: number; data: Json | null; error: string | null }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(url, {
      ...init,
      signal: controller.signal,
    });
    const text = await res.text();
    const data = parseJsonSafe(text);
    if (!res.ok) {
      const msg =
        (data && (asString(data.message) || asString(data.error))) ||
        `HTTP ${res.status}`;
      return { ok: false, status: res.status, data, error: msg };
    }
    return { ok: true, status: res.status, data, error: null };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, status: 0, data: null, error: msg };
  } finally {
    clearTimeout(timer);
  }
}

export async function handleInspectAutofixControl(
  input: RpcInput<typeof inspectAutofixControlRpc>,
  deps: AutofixHandlerDeps = {},
): Promise<RpcOutput<typeof inspectAutofixControlRpc>> {
  const started = Date.now();
  const homeDir = deps.homeDir ?? os.homedir();
  const hubUrl = resolveHubUrl(deps.hubUrl);
  const fetchFn: AutofixFetchFn =
    deps.fetchFn ?? ((url, init) => globalThis.fetch(url, init));
  const action = input.action ?? "overview";
  const limit = input.limit ?? 25;

  const [routingSnap, metricsRes] = await Promise.all([
    handleManageModelRouting({ action: "status" }, deps.routingDeps),
    fetchJsonWithTimeout(
      fetchFn,
      `${hubUrl}/api/sentry/metrics?limit=${encodeURIComponent(String(limit))}`,
    ),
  ]);

  let diagnoseResult: AutofixDiagnoseResult | null = null;
  let diagnoseError: string | null = null;

  if (action === "diagnose") {
    const projectSlug = (input.sampleProject || "sample-service").trim();
    const sampleTitle = (
      input.sampleTitle || "TypeError: Cannot read properties of undefined"
    ).trim();
    const sampleCulprit = (input.sampleCulprit || "src/api/handler.ts").trim();
    const sampleLevel = input.sampleLevel || "error";
    const payload = {
      action: "created",
      data: {
        issue: {
          id: "dry-run-probe",
          shortId: `${projectSlug.toUpperCase()}-DRY`,
          title: sampleTitle,
          culprit: sampleCulprit,
          level: sampleLevel,
          project: { slug: projectSlug },
        },
      },
    };
    const diagRes = await fetchJsonWithTimeout(
      fetchFn,
      `${hubUrl}/api/sentry/diagnose`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      },
      10_000,
    );
    if (diagRes.ok && diagRes.data) {
      const parsed = isRecord(diagRes.data.parsed_defect)
        ? diagRes.data.parsed_defect
        : {};
      const flt = isRecord(diagRes.data.filter_evaluation)
        ? diagRes.data.filter_evaluation
        : {};
      const ws = asString(parsed.workspace_path);
      diagnoseResult = {
        project: asString(parsed.project, projectSlug),
        workspacePath: ws,
        displayWorkspacePath: shortenHome(ws, homeDir),
        resolvedModel: asString(
          diagRes.data.resolved_model,
          routingSnap.lanes.bug_fix.model,
        ),
        resolvedTarget: asString(
          diagRes.data.resolved_target,
          routingSnap.lanes.bug_fix.target,
        ),
        resolvedDisplayLabel: asString(
          diagRes.data.resolved_display_label,
          routingSnap.lanes.bug_fix.displayLabel,
        ),
        resolvedEffort: asString(
          diagRes.data.resolved_effort,
          routingSnap.lanes.bug_fix.effort,
        ),
        resolvedRuntime: normalizeRuntime(
          diagRes.data.resolved_runtime ?? routingSnap.lanes.bug_fix.runtime,
        ),
        benignAutoHealReason:
          typeof diagRes.data.benign_auto_heal_reason === "string"
            ? diagRes.data.benign_auto_heal_reason
            : null,
        filterIsCritical: asBool(flt.is_critical, false),
        filterNoul:
          typeof flt.noul === "number" && Number.isFinite(flt.noul)
            ? flt.noul
            : null,
        filterReason: asString(flt.reason),
        dedupPerWorkspace: asBool(
          diagRes.data.dedup_per_workspace,
          routingSnap.lanes.bug_fix.dedupPerWorkspace,
        ),
        dedupCooldownMinutes: asNumber(
          diagRes.data.dedup_cooldown_minutes,
          routingSnap.lanes.bug_fix.dedupCooldownMinutes,
        ),
        wouldDispatch: asBool(diagRes.data.would_dispatch, false),
      };
    } else {
      diagnoseError = diagRes.error || "Dry-run diagnose request failed";
    }
  }

  const metricsData = metricsRes.ok ? metricsRes.data : null;
  const hubReachable = metricsRes.ok && metricsData !== null;
  const stats = mapStats(metricsData?.stats ?? metricsData?.metrics);
  const recentTasks = mapTasks(metricsData?.recent_tasks, homeDir);
  const mappedOrigins = mapCodeOrigins(metricsData?.code_origins, homeDir);
  const codeOrigins =
    mappedOrigins.length > 0 ? mappedOrigins : fallbackCodeOrigins(homeDir);
  const configuredSecret = asBool(metricsData?.configured_secret, false);
  const hubError = diagnoseError || (hubReachable ? null : metricsRes.error);

  const bugFix = routingSnap.lanes.bug_fix;
  const message =
    action === "diagnose" && diagnoseResult
      ? `Dry-run: ${diagnoseResult.wouldDispatch ? "dispatch" : "skip"} -> ${diagnoseResult.resolvedDisplayLabel} (${diagnoseResult.resolvedRuntime})`
      : hubReachable
        ? `Auto-Fix: ${bugFix.displayLabel} (${bugFix.runtime ?? "paseo"}) · ${recentTasks.length} recent runs`
        : `Auto-Fix routing loaded (${bugFix.displayLabel}); hub offline (${hubError ?? "unreachable"})`;

  return {
    ok: routingSnap.ok || hubReachable,
    action,
    hubReachable,
    hubUrl,
    hubError,
    configuredSecret,
    checkedAt: new Date().toISOString(),
    stats,
    recentTasks,
    codeOrigins,
    routingOk: routingSnap.ok,
    configPath: routingSnap.configPath,
    decisionMode: routingSnap.decisionMode,
    lanes: routingSnap.lanes,
    presets: routingSnap.presets,
    scheduleAlignment: routingSnap.scheduleAlignment,
    diagnoseResult,
    message,
    durationMs: Date.now() - started,
  };
}
