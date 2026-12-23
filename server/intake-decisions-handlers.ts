import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type {
  ExternalScanSummary,
  IntakeAnswerPreview,
  IntakeDecisionItem,
  IntakeDecisionOption,
  MetaEvolutionHumanDecision,
  MetaEvolutionOwnerBatch,
  MetaEvolutionSummary,
  SignalAuditSummary,
  manageIntakeDecisionsRpc,
} from "../shared/intake-decisions-contracts";
import { readJsonFileCached } from "./agent-index-cache";

const execFileAsync = promisify(execFile);

export type IntakeCliExec = (
  args: string[],
  opts?: { timeoutMs?: number },
) => Promise<{ stdout: string; stderr?: string }>;

export interface IntakeDecisionHandlerDeps {
  exec?: IntakeCliExec;
  homeDir?: string;
  intakeHome?: string;
}

type Json = Record<string, unknown>;

const isRecord = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const asString = (v: unknown, fallback = ""): string => (typeof v === "string" ? v : fallback);
const asNumber = (v: unknown, fallback = 0): number =>
  typeof v === "number" && Number.isFinite(v) ? v : fallback;

function shortenHome(rawPath: string, homeDir: string): string {
  const root = homeDir.replace(/\/+$/, "");
  return root && rawPath.startsWith(`${root}/`) ? `~${rawPath.slice(root.length)}` : rawPath;
}

async function pathExistsAsync(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function defaultCliPathAsync(homeDir: string): Promise<string> {
  const envBin = process.env.PASEO_INTAKE_CLI;
  if (envBin && envBin.trim()) return envBin.trim();
  const localBin = path.join(homeDir, ".local", "bin", "antigravity-ops");
  return (await pathExistsAsync(localBin)) ? localBin : "antigravity-ops";
}

function createDefaultExec(homeDir: string): IntakeCliExec {
  let resolvedBinPromise: Promise<string> | null = null;
  return async (args: string[], opts?: { timeoutMs?: number }) => {
    resolvedBinPromise ??= defaultCliPathAsync(homeDir);
    const bin = await resolvedBinPromise;
    const { stdout, stderr } = await execFileAsync(bin, ["intake", ...args], {
      timeout: opts?.timeoutMs ?? 25_000,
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

async function readJsonFileAsync(filePath: string): Promise<Json | null> {
  const parsed = await readJsonFileCached<unknown>(filePath, { statTtlMs: 1_000 });
  return isRecord(parsed) ? parsed : null;
}

function mapOption(raw: unknown, idx: number): IntakeDecisionOption | null {
  if (!isRecord(raw)) return null;
  const label = asString(raw.label).trim();
  if (!label) return null;
  return {
    index: asNumber(raw.index, idx + 1),
    label,
    recommended: Boolean(raw.recommended),
  };
}

function mapDecisionItem(raw: unknown, homeDir: string): IntakeDecisionItem | null {
  if (!isRecord(raw)) return null;
  const taskId = asString(raw.task_id).trim();
  const shortId = asString(raw.short_id).trim();
  if (!taskId || !shortId) return null;
  const rawOpts = Array.isArray(raw.options) ? raw.options : [];
  const options = rawOpts
    .map((o, i) => mapOption(o, i))
    .filter((o): o is IntakeDecisionOption => o !== null);
  const checkpoints = Array.isArray(raw.checkpoints)
    ? raw.checkpoints.filter((c): c is string => typeof c === "string")
    : [];
  const agentId = asString(raw.agent_id).trim() || null;
  const workspaceId = asString(raw.workspace_id).trim() || null;
  return {
    taskId,
    shortId,
    state: asString(raw.state, "blocked"),
    title: asString(raw.title),
    priority: asString(raw.priority, "Do Next"),
    kind: asString(raw.kind, "other"),
    profile: asString(raw.profile, "-"),
    agentId,
    workspaceId,
    agentLiveStatus: asString(raw.agent_live_status, agentId ? "unknown" : "missing"),
    resumable: Boolean(raw.resumable ?? Boolean(agentId)),
    decisionRounds: asNumber(raw.decision_rounds, 0),
    finishedAt: asString(raw.finished_at) || null,
    url: asString(raw.url),
    report: shortenHome(asString(raw.report), homeDir),
    summary: asString(raw.summary),
    checkpoints,
    options,
    bucket: asString(raw.bucket, "product_or_scope_decision"),
  };
}

function flattenDigestItems(digest: Json, homeDir: string): IntakeDecisionItem[] {
  const buckets = isRecord(digest.buckets) ? digest.buckets : {};
  const order = [
    "spend_or_purchase",
    "external_outreach",
    "credentials_or_auth",
    "product_or_scope_decision",
  ];
  const seen = new Set<string>();
  const out: IntakeDecisionItem[] = [];
  for (const key of order) {
    const arr = Array.isArray(buckets[key]) ? buckets[key] : [];
    for (const entry of arr) {
      const item = mapDecisionItem(entry, homeDir);
      if (item && !seen.has(item.taskId)) {
        seen.add(item.taskId);
        out.push(item);
      }
    }
  }
  for (const [key, val] of Object.entries(buckets)) {
    if (order.includes(key) || !Array.isArray(val)) continue;
    for (const entry of val) {
      const item = mapDecisionItem(entry, homeDir);
      if (item && !seen.has(item.taskId)) {
        seen.add(item.taskId);
        out.push(item);
      }
    }
  }
  return out;
}

const DEFAULT_INCLUDE_SOURCES = [
  "slack",
  "email triage cadence",
  "github comment intake",
  "github ci intake",
  "meta cadence evolution",
];

async function readLocalIntakeConfig(intakeHome: string): Promise<{
  maxDecisionRounds: number;
  maxConcurrent: number;
  externalScanEnabled: boolean;
  includeSources: string[];
  includeHumanCreated: boolean;
  slackIntakePolicy: string;
  slackReplyVerbosity: string;
  githubScanIntervalMinutes: number;
  emailScanIntervalMinutes: number;
  githubOssTriggerPolicy: string;
  githubPrBotMinSeverity: string;
  githubEmailOssFallback: boolean;
  metaEvolutionEnabled: boolean;
  maxOpenMetaTasks: number;
  metaEvolutionWindowDays: number;
  metaEvolutionCooldownDays: number;
  lastExternalScanAt: string | null;
}> {
  const [rawCfg, rawState] = await Promise.all([
    readJsonFileAsync(path.join(intakeHome, "config.json")),
    readJsonFileAsync(path.join(intakeHome, "state.json")),
  ]);
  const raw = rawCfg ?? {};
  const stateRaw = rawState ?? {};
  const extMeta = isRecord(stateRaw.external_scan) ? stateRaw.external_scan : null;
  const includeSources = Array.isArray(raw.include_sources)
    ? raw.include_sources.filter((s): s is string => typeof s === "string")
    : DEFAULT_INCLUDE_SOURCES;
  return {
    maxDecisionRounds: asNumber(raw.max_decision_rounds, 8),
    maxConcurrent: asNumber(raw.max_concurrent, 4),
    externalScanEnabled:
      typeof raw.external_scan_enabled === "boolean" ? raw.external_scan_enabled : true,
    includeSources,
    includeHumanCreated:
      typeof raw.include_human_created === "boolean" ? raw.include_human_created : false,
    slackIntakePolicy: asString(raw.slack_intake_policy, "explicit_opt_in"),
    slackReplyVerbosity: asString(raw.slack_reply_verbosity, "compact"),
    githubScanIntervalMinutes: asNumber(raw.github_scan_interval_minutes, 15),
    emailScanIntervalMinutes: asNumber(raw.email_scan_interval_minutes, 120),
    githubOssTriggerPolicy: asString(raw.github_oss_trigger_policy, "strict_actionable"),
    githubPrBotMinSeverity: asString(raw.github_pr_bot_min_severity, "p2"),
    githubEmailOssFallback:
      typeof raw.github_email_oss_fallback === "boolean" ? raw.github_email_oss_fallback : false,
    metaEvolutionEnabled:
      typeof raw.meta_evolution_enabled === "boolean" ? raw.meta_evolution_enabled : true,
    maxOpenMetaTasks: asNumber(raw.max_open_meta_tasks, 4),
    metaEvolutionWindowDays: asNumber(raw.meta_evolution_window_days, 30),
    metaEvolutionCooldownDays: asNumber(raw.meta_evolution_cooldown_days, 7),
    lastExternalScanAt:
      asString(extMeta?.last_run_at) || asString(extMeta?.last_github_at) || null,
  };
}

function mapMetaEvolutionSummary(raw: Json | null): MetaEvolutionSummary | null {
  if (!raw) return null;
  const byLayer = isRecord(raw.by_layer) ? raw.by_layer : {};
  const rawBatches = Array.isArray(raw.owner_batches) ? raw.owner_batches : [];
  const parsedBatches: MetaEvolutionOwnerBatch[] = rawBatches
    .map((entry): MetaEvolutionOwnerBatch | null => {
      if (!isRecord(entry)) return null;
      const ownerKey = asString(entry.owner_key).trim();
      if (!ownerKey) return null;
      const titles = Array.isArray(entry.titles)
        ? entry.titles.filter((t): t is string => typeof t === "string").slice(0, 4)
        : [];
      return {
        ownerKey,
        ownerLabel: asString(entry.owner_label).trim() || ownerKey,
        count: asNumber(entry.count, 0),
        maxSeverity: asString(entry.max_severity, "MEDIUM"),
        status: asString(entry.status, "ready_to_dispatch"),
        cooldownUntil: asString(entry.cooldown_until) || null,
        titles,
      };
    })
    .filter((entry): entry is MetaEvolutionOwnerBatch => entry !== null);
  const readyBatchesCount = parsedBatches.filter((b) => b.status === "ready_to_dispatch").length;

  const rawHuman = Array.isArray(raw.human_decisions) ? raw.human_decisions : [];
  const parsedHuman: MetaEvolutionHumanDecision[] = rawHuman
    .map((entry): MetaEvolutionHumanDecision | null => {
      if (!isRecord(entry)) return null;
      const id = asString(entry.id).trim();
      const title = asString(entry.title).trim();
      if (!id && !title) return null;
      return {
        id: id || title,
        ownerKey: asString(entry.owner_key).trim(),
        severity: asString(entry.severity, "MEDIUM"),
        title: title || id,
        reason: asString(entry.reason),
      };
    })
    .filter((entry): entry is MetaEvolutionHumanDecision => entry !== null);

  const maxOpenMetaTasks = asNumber(raw.max_open_meta_tasks, 4);
  const openMetaTasksCount = asNumber(raw.open_meta_tasks_count, 0);
  const availableSlots = asNumber(
    raw.available_slots,
    Math.max(0, maxOpenMetaTasks - openMetaTasksCount),
  );
  const dispatched = Array.isArray(raw.dispatched) ? raw.dispatched : [];
  const errors = Array.isArray(raw.errors)
    ? raw.errors.filter((x): x is string => typeof x === "string")
    : [];

  return {
    generatedAt: asString(raw.generated_at) || null,
    dryRun: Boolean(raw.dry_run),
    windowDays: asNumber(raw.window_days, 30),
    hotDays: asNumber(raw.hot_days, 7),
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : true,
    maxOpenMetaTasks,
    cooldownDays: asNumber(raw.cooldown_days, 7),
    openMetaTasksCount,
    availableSlots,
    candidatesTotal: asNumber(raw.candidates_total, 0),
    safeAutoHealCount: asNumber(byLayer.safe_auto_heal, 0),
    autoDispatchEngineeringCount: asNumber(byLayer.auto_dispatch_engineering, 0),
    humanDecisionCount: asNumber(byLayer.human_decision, parsedHuman.length),
    ownerBatchesCount: parsedBatches.length,
    readyBatchesCount,
    ownerBatches: parsedBatches.slice(0, 12),
    humanDecisions: parsedHuman.slice(0, 8),
    dispatchedCount: dispatched.length,
    errors,
  };
}

function mapSignalAuditSummary(raw: Json | null): SignalAuditSummary | null {
  if (!raw) return null;
  const oss = isRecord(raw.oss) ? raw.oss : {};
  const ci = isRecord(raw.ci) ? raw.ci : {};
  const rawActors = Array.isArray(oss.top_noise_actors) ? oss.top_noise_actors : [];
  const topNoiseActors = rawActors
    .map((entry) => {
      if (!isRecord(entry)) return null;
      const actor = asString(entry.actor).trim();
      if (!actor) return null;
      return { actor, count: asNumber(entry.count, 0) };
    })
    .filter((entry): entry is { actor: string; count: number } => entry !== null)
    .slice(0, 6);
  const recs = Array.isArray(raw.recommendations) ? raw.recommendations : [];
  const applied = Array.isArray(raw.applied) ? raw.applied : [];
  return {
    generatedAt: asString(raw.generated_at) || null,
    windowDays: asNumber(raw.window_days, 14),
    needsAttention: Boolean(raw.needs_attention),
    ossTotal: asNumber(oss.total, 0),
    ossSpawned: asNumber(oss.spawned, 0),
    ossProductive: asNumber(oss.productive, 0),
    ossNoopWaste: asNumber(oss.noop_waste, 0),
    ossWasteRate: asNumber(oss.waste_rate, 0),
    ossSuppressedHigh: asNumber(oss.suppressed_high_signal, 0),
    ciBillingLocked: asNumber(ci.billing_locked, 0),
    topNoiseActors,
    recommendationsCount: recs.length,
    appliedCount: applied.length,
  };
}

function mapExternalScanSummary(raw: Json): ExternalScanSummary {
  const gh = isRecord(raw.github) ? raw.github : {};
  const em = isRecord(raw.email) ? raw.email : {};
  const ghCreated = Array.isArray(gh.created) ? gh.created : [];
  const ghResolved = Array.isArray(gh.auto_resolved) ? gh.auto_resolved : [];
  const ghSkipped = Array.isArray(gh.skipped) ? gh.skipped : [];
  const items: ExternalScanSummary["items"] = [];
  for (const row of ghCreated.slice(0, 8)) {
    if (!isRecord(row)) continue;
    items.push({
      target: asString(row.target),
      subtype: asString(row.subtype) || undefined,
      title: asString(row.title),
      url: asString(row.url) || undefined,
      reason: asString(row.reason) || undefined,
    });
  }
  return {
    at: asString(raw.at) || null,
    dryRun: Boolean(raw.dry_run),
    ran: Array.isArray(raw.ran) ? raw.ran.filter((x): x is string => typeof x === "string") : [],
    githubNotifications: asNumber(gh.notifications_fetched, 0),
    githubCreated: ghCreated.length,
    githubAutoResolved: ghResolved.length,
    githubSkipped: ghSkipped.length,
    emailScanned: asNumber(em.scanned, 0),
    emailTier1: asNumber(em.tier1_count, 0),
    emailSpawned: asNumber(em.spawned_count, 0),
    errors: Array.isArray(raw.errors) ? raw.errors.filter((x): x is string => typeof x === "string") : [],
    items,
  };
}

function digestHasStructuredOptions(digest: Json): boolean {
  const buckets = isRecord(digest.buckets) ? digest.buckets : {};
  for (const val of Object.values(buckets)) {
    if (Array.isArray(val) && val.length > 0 && isRecord(val[0])) {
      return Object.prototype.hasOwnProperty.call(val[0], "options");
    }
  }
  return true;
}

function mapPreview(raw: Json, homeDir: string): IntakeAnswerPreview {
  return {
    mode: asString(raw.mode, "unknown"),
    taskId: asString(raw.task_id),
    shortId: asString(raw.short_id),
    title: asString(raw.title),
    agentId: asString(raw.agent_id) || null,
    agentStatus: asString(raw.agent_status) || null,
    workspaceId: asString(raw.workspace_id) || null,
    profile: asString(raw.profile) || null,
    round: typeof raw.round === "number" ? raw.round : null,
    maxDecisionRounds: typeof raw.max_decision_rounds === "number" ? raw.max_decision_rounds : null,
    decisionText: asString(raw.decision_text),
    nextReport: raw.next_report ? shortenHome(asString(raw.next_report), homeDir) : null,
    promptPreview: raw.prompt_preview ? shortenHome(asString(raw.prompt_preview), homeDir) : null,
  };
}

export async function handleManageIntakeDecisions(
  input: RpcInput<typeof manageIntakeDecisionsRpc>,
  deps: IntakeDecisionHandlerDeps = {},
): Promise<RpcOutput<typeof manageIntakeDecisionsRpc>> {
  const started = Date.now();
  const homeDir = deps.homeDir ?? os.homedir();
  const intakeHome =
    deps.intakeHome ??
    process.env.PASEO_INTAKE_HOME ??
    path.join(homeDir, ".paseo", "vec-intake");
  const exec = deps.exec ?? createDefaultExec(homeDir);
  const action = input.action ?? "list";

  const loadSnapshot = async (forceRefresh: boolean): Promise<{ available: boolean; digest: Json | null }> => {
    const queueFile = path.join(intakeHome, "review_queue.json");
    if (!forceRefresh) {
      const cached = await readJsonFileAsync(queueFile);
      if (cached && digestHasStructuredOptions(cached)) {
        return { available: true, digest: cached };
      }
    }
    try {
      const { stdout } = await exec(["review", "--json"]);
      const fresh = parseJsonObject(stdout);
      if (fresh) return { available: true, digest: fresh };
    } catch {
      const fallback = await readJsonFileAsync(queueFile);
      if (fallback) return { available: true, digest: fallback };
    }
    return { available: await pathExistsAsync(intakeHome), digest: null };
  };

  let preview: IntakeAnswerPreview | null = null;
  let externalScan: ExternalScanSummary | null = null;
  let signalAudit: SignalAuditSummary | null = null;
  let metaEvolution: MetaEvolutionSummary | null = null;
  let actionMessage = "";
  let actionOk = true;

  if (action === "meta_evolve") {
    const dryRun = input.dryRun !== false;
    const args = ["meta-evolve", dryRun ? "--dry-run" : "--execute"];
    if (input.windowDays !== undefined) {
      args.push("--window-days", String(input.windowDays));
    }
    args.push("--json");
    const timeoutMs = dryRun ? 35_000 : 90_000;
    try {
      const { stdout } = await exec(args, { timeoutMs });
      const parsed = parseJsonObject(stdout);
      if (parsed) {
        metaEvolution = mapMetaEvolutionSummary(parsed);
        actionOk = (metaEvolution?.errors.length ?? 0) === 0;
        const prefix = dryRun ? "Dry-run meta-evolution" : "Meta-evolution";
        actionMessage = `${prefix} (${metaEvolution?.windowDays ?? 30}d): ${metaEvolution?.openMetaTasksCount ?? 0}/${metaEvolution?.maxOpenMetaTasks ?? 4} open (${metaEvolution?.availableSlots ?? 0} slots), ${metaEvolution?.ownerBatchesCount ?? 0} batches, ${metaEvolution?.humanDecisionCount ?? 0} human decisions`;
      } else {
        actionOk = false;
        actionMessage = "Failed to parse meta-evolution output";
      }
    } catch (err) {
      actionOk = false;
      actionMessage = err instanceof Error ? err.message : String(err);
    }
  } else if (action === "audit_signals") {
    const days = input.days ?? 14;
    const args = ["audit", "--days", String(days), "--json"];
    if (input.applySafe) args.push("--apply-safe");
    try {
      const { stdout } = await exec(args, { timeoutMs: 20_000 });
      const parsed = parseJsonObject(stdout);
      if (parsed) {
        signalAudit = mapSignalAuditSummary(parsed);
        const pct = Math.round((signalAudit?.ossWasteRate ?? 0) * 100);
        actionMessage = `Signal audit (${days}d): OSS ${signalAudit?.ossProductive ?? 0}/${signalAudit?.ossSpawned ?? 0} productive, waste ${pct}%, recs ${signalAudit?.recommendationsCount ?? 0}`;
      } else {
        actionOk = false;
        actionMessage = "Failed to parse intake signal audit output";
      }
    } catch (err) {
      actionOk = false;
      actionMessage = err instanceof Error ? err.message : String(err);
    }
  } else if (action === "scan_external") {
    const sources = (input.sources ?? "github").trim() || "github";
    const dryRun = input.dryRun !== false;
    const args = ["scan-external", "--sources", sources, "--json"];
    if (dryRun) args.push("--dry-run");
    if (input.force !== false) args.push("--force");
    const timeoutMs = sources.includes("email") ? 150_000 : 45_000;
    try {
      const { stdout } = await exec(args, { timeoutMs });
      const parsed = parseJsonObject(stdout);
      if (parsed) {
        externalScan = mapExternalScanSummary(parsed);
        actionOk = externalScan.errors.length === 0;
        const prefix = dryRun ? "Dry-run scan" : "Live scan";
        actionMessage = `${prefix}: GitHub +${externalScan.githubCreated}/-${externalScan.githubAutoResolved}, Email scanned=${externalScan.emailScanned} (+${externalScan.emailSpawned})`;
      } else {
        actionOk = false;
        actionMessage = "Failed to parse external scan output";
      }
    } catch (err) {
      actionOk = false;
      actionMessage = err instanceof Error ? err.message : String(err);
    }
  } else if (action === "tune_config") {
    const cfgAct = input.configAction ?? "show";
    const args = ["config", cfgAct];
    if (cfgAct === "set" && input.configKey && input.configValue !== undefined) {
      args.push(input.configKey, input.configValue);
    } else if (cfgAct === "reset" && input.configKey) {
      args.push(input.configKey);
    }
    args.push("--json");
    try {
      const { stdout } = await exec(args);
      const parsed = parseJsonObject(stdout);
      actionOk = Boolean(parsed);
      actionMessage = actionOk ? `Updated intake config (${cfgAct})` : "Failed to parse intake config output";
    } catch (err) {
      actionOk = false;
      actionMessage = err instanceof Error ? err.message : String(err);
    }
  } else if (action === "preview_answer" || action === "answer" || action === "resolve_done") {
    const target = (input.taskId ?? "").trim();
    if (!target) {
      const fallbackCfg = await readLocalIntakeConfig(intakeHome);
      return {
        ok: false,
        available: true,
        action,
        totalTasks: 0,
        actionableBlockedCount: 0,
        supersededDuplicateCount: 0,
        concernsCount: 0,
        doneCount: 0,
        maxDecisionRounds: fallbackCfg.maxDecisionRounds,
        maxConcurrent: fallbackCfg.maxConcurrent,
        externalScanEnabled: fallbackCfg.externalScanEnabled,
        includeSources: fallbackCfg.includeSources,
        includeHumanCreated: fallbackCfg.includeHumanCreated,
        slackIntakePolicy: fallbackCfg.slackIntakePolicy,
        slackReplyVerbosity: fallbackCfg.slackReplyVerbosity,
        githubScanIntervalMinutes: fallbackCfg.githubScanIntervalMinutes,
        emailScanIntervalMinutes: fallbackCfg.emailScanIntervalMinutes,
        githubOssTriggerPolicy: fallbackCfg.githubOssTriggerPolicy,
        githubPrBotMinSeverity: fallbackCfg.githubPrBotMinSeverity,
        githubEmailOssFallback: fallbackCfg.githubEmailOssFallback,
        metaEvolutionEnabled: fallbackCfg.metaEvolutionEnabled,
        maxOpenMetaTasks: fallbackCfg.maxOpenMetaTasks,
        metaEvolutionWindowDays: fallbackCfg.metaEvolutionWindowDays,
        metaEvolutionCooldownDays: fallbackCfg.metaEvolutionCooldownDays,
        lastExternalScanAt: fallbackCfg.lastExternalScanAt,
        externalScan: null,
        signalAudit: null,
        metaEvolution: null,
        items: [],
        preview: null,
        message: "Missing taskId",
        durationMs: Date.now() - started,
      };
    }
    const args = ["answer", target, "--json"];
    if (action === "preview_answer") args.push("--dry-run");
    if (action === "resolve_done") args.push("--resolve-only");
    if (input.choice !== undefined) args.push("--choice", String(input.choice));
    if (input.text && input.text.trim()) args.push("--text", input.text.trim());
    try {
      const { stdout } = await exec(args);
      const parsed = parseJsonObject(stdout);
      if (parsed && parsed.ok !== false) {
        preview = mapPreview(parsed, homeDir);
        actionMessage =
          action === "preview_answer"
            ? `Preview ready (${preview.mode})`
            : action === "resolve_done"
              ? `Resolved ${preview.shortId} as Done`
              : `Resumed ${preview.shortId} (${preview.mode})`;
      } else {
        actionOk = false;
        actionMessage = asString(parsed?.error, "Intake answer command failed");
      }
    } catch (err) {
      const errObj = err as { stdout?: unknown; message?: string };
      const parsedErr = typeof errObj?.stdout === "string" ? parseJsonObject(errObj.stdout) : null;
      actionOk = false;
      actionMessage = asString(parsedErr?.error, errObj?.message ?? String(err));
    }
  }

  const shouldRefresh = Boolean(input.refresh) || action === "answer" || action === "resolve_done";
  const [{ available, digest }, cfg, cachedAuditRaw, cachedMetaRaw] = await Promise.all([
    loadSnapshot(shouldRefresh),
    readLocalIntakeConfig(intakeHome),
    signalAudit ? Promise.resolve(null) : readJsonFileAsync(path.join(intakeHome, "signal_audit.json")),
    metaEvolution
      ? Promise.resolve(null)
      : readJsonFileAsync(path.join(intakeHome, "meta_evolution_state.json")),
  ]);
  const resolvedAudit = signalAudit ?? mapSignalAuditSummary(cachedAuditRaw);
  const resolvedMeta = metaEvolution ?? mapMetaEvolutionSummary(cachedMetaRaw);

  if (!digest) {
    return {
      ok: action === "list" ? true : actionOk,
      available,
      action,
      generatedAt: null,
      totalTasks: 0,
      actionableBlockedCount: 0,
      supersededDuplicateCount: 0,
      concernsCount: 0,
      doneCount: 0,
      maxDecisionRounds: cfg.maxDecisionRounds,
      maxConcurrent: cfg.maxConcurrent,
      externalScanEnabled: cfg.externalScanEnabled,
      includeSources: cfg.includeSources,
      includeHumanCreated: cfg.includeHumanCreated,
      slackIntakePolicy: cfg.slackIntakePolicy,
      slackReplyVerbosity: cfg.slackReplyVerbosity,
      githubScanIntervalMinutes: cfg.githubScanIntervalMinutes,
      emailScanIntervalMinutes: cfg.emailScanIntervalMinutes,
      githubOssTriggerPolicy: cfg.githubOssTriggerPolicy,
      githubPrBotMinSeverity: cfg.githubPrBotMinSeverity,
      githubEmailOssFallback: cfg.githubEmailOssFallback,
      metaEvolutionEnabled: cfg.metaEvolutionEnabled,
      maxOpenMetaTasks: cfg.maxOpenMetaTasks,
      metaEvolutionWindowDays: cfg.metaEvolutionWindowDays,
      metaEvolutionCooldownDays: cfg.metaEvolutionCooldownDays,
      lastExternalScanAt: cfg.lastExternalScanAt,
      externalScan,
      signalAudit: resolvedAudit,
      metaEvolution: resolvedMeta,
      items: [],
      preview,
      message: actionMessage || (available ? "Decision queue empty" : "Intake router not configured on this host"),
      durationMs: Date.now() - started,
    };
  }

  const items = flattenDigestItems(digest, homeDir);
  const counts = isRecord(digest.counts_by_state) ? digest.counts_by_state : {};
  const actionableCount = asNumber(digest.actionable_blocked_count, items.length);

  return {
    ok: actionOk,
    available: true,
    action,
    generatedAt: asString(digest.generated_at) || null,
    totalTasks: asNumber(digest.total_tasks, 0),
    actionableBlockedCount: actionableCount,
    supersededDuplicateCount: asNumber(digest.superseded_duplicate_count, 0),
    concernsCount: asNumber(digest.concerns_count, 0),
    doneCount: asNumber(counts.done, 0),
    maxDecisionRounds: cfg.maxDecisionRounds,
    maxConcurrent: cfg.maxConcurrent,
    externalScanEnabled: cfg.externalScanEnabled,
    includeSources: cfg.includeSources,
    includeHumanCreated: cfg.includeHumanCreated,
    slackIntakePolicy: cfg.slackIntakePolicy,
    slackReplyVerbosity: cfg.slackReplyVerbosity,
    githubScanIntervalMinutes: cfg.githubScanIntervalMinutes,
    emailScanIntervalMinutes: cfg.emailScanIntervalMinutes,
    githubOssTriggerPolicy: cfg.githubOssTriggerPolicy,
    githubPrBotMinSeverity: cfg.githubPrBotMinSeverity,
    githubEmailOssFallback: cfg.githubEmailOssFallback,
    metaEvolutionEnabled: cfg.metaEvolutionEnabled,
    maxOpenMetaTasks: cfg.maxOpenMetaTasks,
    metaEvolutionWindowDays: cfg.metaEvolutionWindowDays,
    metaEvolutionCooldownDays: cfg.metaEvolutionCooldownDays,
    lastExternalScanAt: cfg.lastExternalScanAt,
    externalScan,
    signalAudit: resolvedAudit,
    metaEvolution: resolvedMeta,
    items,
    preview,
    message: actionMessage || `${actionableCount} pending decisions`,
    durationMs: Date.now() - started,
  };
}
