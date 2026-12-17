import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type {
  manageOrchestratorHarnessRpc,
  OrchestratorAcpCapabilities,
  OrchestratorAcpExtraControl,
  OrchestratorSettingsDrift,
} from "../shared/orchestrator-harness-contracts";

const execFileAsync = promisify(execFile);

export type OrchestratorHarnessCliExec = (
  args: string[],
  timeoutMs: number,
) => Promise<{ stdout: string; stderr?: string }>;

export interface OrchestratorHarnessHandlerDeps {
  exec?: OrchestratorHarnessCliExec;
  homeDir?: string;
}

type Json = Record<string, unknown>;
type Output = RpcOutput<typeof manageOrchestratorHarnessRpc>;

const isRecord = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const asString = (v: unknown, fallback = ""): string =>
  typeof v === "string" ? v : fallback;
const asNullableString = (v: unknown): string | null =>
  typeof v === "string" && v.trim() ? v : null;
const asNumber = (v: unknown, fallback = 0): number =>
  typeof v === "number" && Number.isFinite(v) ? v : fallback;
const asNullableNumber = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) ? v : null;
const asBool = (v: unknown, fallback = false): boolean =>
  typeof v === "boolean" ? v : fallback;
const asNullableBool = (v: unknown): boolean | null =>
  typeof v === "boolean" ? v : null;
const asStringArray = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

const asNullableControlValue = (v: unknown): string | null => {
  if (typeof v === "string") return v;
  if (typeof v === "boolean" || typeof v === "number") return String(v);
  return null;
};

function parseAcpExtraControls(raw: unknown): OrchestratorAcpExtraControl[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(isRecord).map((c) => ({
    id: asString(c.id),
    name: asString(c.name, asString(c.id)),
    category: asString(c.category),
    type: asString(c.type),
    currentValue: asNullableControlValue(c.currentValue),
    choiceCount: asNumber(c.choiceCount, 0),
  }));
}

function parseAcpCapabilities(
  raw: unknown,
  fallbackModel: string,
): OrchestratorAcpCapabilities | null {
  if (!isRecord(raw)) return null;
  return {
    ok: asBool(raw.ok, false),
    agyVersion: asString(raw.agyVersion),
    modelId: asString(raw.modelId, fallbackModel),
    exposedConfigIds: asStringArray(raw.exposedConfigIds),
    hasThoughtLevel: asBool(raw.hasThoughtLevel, false),
    thoughtLevels: asStringArray(raw.thoughtLevels),
    extraControls: parseAcpExtraControls(raw.extraControls),
    supportsPlannerEffort: asBool(raw.supportsPlannerEffort, false),
    supportsExecutorConfig: asBool(raw.supportsExecutorConfig, false),
    upstreamRefs: asStringArray(raw.upstreamRefs),
    error: asNullableString(raw.error),
  };
}

function parseSettingsDrift(raw: unknown): OrchestratorSettingsDrift | null {
  if (!isRecord(raw)) return null;
  return {
    configured: asBool(raw.configured, false),
    planner: asString(raw.planner),
    executor: asString(raw.executor),
    ignoredByAcp: asBool(raw.ignoredByAcp, true),
    settingsPath: asString(
      raw.settingsPath,
      path.join(os.homedir(), ".gemini", "antigravity-cli", "settings.json"),
    ),
    message: asString(raw.message),
  };
}

function defaultCliPath(homeDir: string): string {
  const envBin = process.env.PASEO_ORCHESTRATOR_CLI;
  if (envBin && envBin.trim()) return envBin.trim();
  const localBin = path.join(homeDir, ".local", "bin", "antigravity-ops");
  return fs.existsSync(localBin) ? localBin : "antigravity-ops";
}

function createDefaultExec(homeDir: string): OrchestratorHarnessCliExec {
  const bin = defaultCliPath(homeDir);
  return async (args: string[], timeoutMs: number) => {
    try {
      const { stdout, stderr } = await execFileAsync(bin, ["orchestrator", ...args], {
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        env: {
          ...process.env,
          PATH: `${path.join(homeDir, ".local", "bin")}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`,
        },
      });
      return { stdout, stderr };
    } catch (err: unknown) {
      // `antigravity-ops orchestrator` exits 1 when ok=false while still writing structured JSON to stdout.
      if (isRecord(err) && typeof err.stdout === "string" && err.stdout.trim().startsWith("{")) {
        return { stdout: err.stdout, stderr: asString(err.stderr) };
      }
      throw err;
    }
  };
}

function emptyOutput(
  action: Output["action"],
  message: string,
  durationMs: number,
  homeDir: string,
): Output {
  return {
    ok: false,
    action,
    checkedAt: new Date().toISOString(),
    route: "native",
    routeSource: "default",
    configPath: path.join(homeDir, ".config", "vec", "paseo-patches.json"),
    launcher: {
      path: path.join(homeDir, ".local", "bin", "agy"),
      exists: false,
      nativePassthrough: false,
      stripsEffort: false,
      normalizesG1Pro: false,
      respectsRouteConfig: false,
      hasNativeLauncherMarker: false,
      issues: [message],
    },
    nativeAuth: {
      tokenFileExists: false,
      email: null,
      authMethod: null,
      tokenExpired: null,
      tokenExpiry: null,
      tier: null,
      geminiPct: null,
      neonPct: null,
      carbonPct: null,
      argonPct: null,
      backupUltraAccounts: [],
    },
    models: [],
    recentSessions: {
      total: 0,
      nativePlanExecute: 0,
      nativeSinglePhase: 0,
      degradedByom: 0,
      sessions: [],
    },
    proxyThinkingBug: {
      dbExists: false,
      lookbackHours: 24,
      affectedCount: 0,
      affectedModels: [],
      bugPresent: false,
      detail: "",
    },
    acpCapabilities: null,
    settingsDrift: null,
    upstreamRefs: [],
    probe: null,
    issues: [message],
    warnings: [],
    message,
    durationMs,
  };
}

export async function handleManageOrchestratorHarness(
  input: RpcInput<typeof manageOrchestratorHarnessRpc>,
  deps?: OrchestratorHarnessHandlerDeps,
): Promise<Output> {
  const started = Date.now();
  const homeDir = deps?.homeDir || os.homedir();
  const run = deps?.exec || createDefaultExec(homeDir);
  const action = input.action ?? "status";
  const model = (input.model || "gemini-pro-orchestrator-neon").trim();

  let cliArgs: string[];
  let timeoutMs = 30_000;
  if (action === "probe") {
    cliArgs = ["probe", "--model", model, "--json"];
    timeoutMs = 75_000;
  } else if (action === "live_probe") {
    cliArgs = ["probe", "--model", model, "--live-turn", "--json"];
    timeoutMs = 135_000;
  } else if (action === "set_route") {
    const route = input.route === "proxy" ? "proxy" : "native";
    cliArgs = ["config", "--route", route, "--json"];
  } else if (action === "reset") {
    cliArgs = ["reset", "--json"];
  } else {
    cliArgs = ["status", "--json"];
  }

  try {
    const { stdout } = await run(cliArgs, timeoutMs);
    const parsed = JSON.parse(stdout.trim()) as unknown;
    if (!isRecord(parsed)) {
      return emptyOutput(
        action,
        "antigravity-ops orchestrator returned non-object JSON",
        Date.now() - started,
        homeDir,
      );
    }

    const lch = isRecord(parsed.launcher) ? parsed.launcher : {};
    const auth = isRecord(parsed.nativeAuth) ? parsed.nativeAuth : {};
    const sess = isRecord(parsed.recentSessions) ? parsed.recentSessions : {};
    const pbug = isRecord(parsed.proxyThinkingBug) ? parsed.proxyThinkingBug : {};
    const pr = isRecord(parsed.probe) ? parsed.probe : null;
    const acpCapabilities = parseAcpCapabilities(parsed.acpCapabilities, model);
    const settingsDrift = parseSettingsDrift(parsed.settingsDrift);
    const upstreamRefs = Array.isArray(parsed.upstreamRefs)
      ? asStringArray(parsed.upstreamRefs)
      : undefined;

    return {
      ok: asBool(parsed.ok, false),
      action,
      checkedAt: asString(parsed.checkedAt, new Date().toISOString()),
      route: asString(parsed.route) === "proxy" ? "proxy" : "native",
      routeSource: asString(parsed.routeSource, "default"),
      configPath: asString(
        parsed.configPath,
        path.join(homeDir, ".config", "vec", "paseo-patches.json"),
      ),
      launcher: {
        path: asString(lch.path, path.join(homeDir, ".local", "bin", "agy")),
        exists: asBool(lch.exists, false),
        nativePassthrough: asBool(lch.nativePassthrough, false),
        stripsEffort: asBool(lch.stripsEffort, false),
        normalizesG1Pro: asBool(lch.normalizesG1Pro, false),
        respectsRouteConfig: asBool(lch.respectsRouteConfig, false),
        hasNativeLauncherMarker: asBool(lch.hasNativeLauncherMarker, false),
        issues: asStringArray(lch.issues),
      },
      nativeAuth: {
        tokenFileExists: asBool(auth.tokenFileExists, false),
        email: asNullableString(auth.email),
        authMethod: asNullableString(auth.authMethod),
        tokenExpired: asNullableBool(auth.tokenExpired),
        tokenExpiry: asNullableString(auth.tokenExpiry),
        tier: asNullableString(auth.tier),
        geminiPct: asNullableNumber(auth.geminiPct),
        neonPct: asNullableNumber(auth.neonPct),
        carbonPct: asNullableNumber(auth.carbonPct),
        argonPct: asNullableNumber(auth.argonPct),
        backupUltraAccounts: Array.isArray(auth.backupUltraAccounts)
          ? auth.backupUltraAccounts
              .filter(isRecord)
              .map((b) => ({
                email: asString(b.email),
                geminiPct: asNullableNumber(b.geminiPct),
              }))
          : [],
      },
      models: Array.isArray(parsed.models)
        ? parsed.models.filter(isRecord).map((m) => ({
            id: asString(m.id),
            label: asString(m.label),
            plannerFamily: asString(m.plannerFamily),
            plannerEnum: asString(m.plannerEnum),
            thinkingLevel: asString(m.thinkingLevel),
            executorModel: asString(m.executorModel),
            executorLabel: asString(m.executorLabel),
            executorEnum: asString(m.executorEnum),
            nativeUltra: asBool(m.nativeUltra, false),
            ...(typeof m.normalizedNativeId === "string"
              ? { normalizedNativeId: m.normalizedNativeId }
              : {}),
            backingFamily: asString(m.backingFamily),
          }))
        : [],
      recentSessions: {
        total: asNumber(sess.total, 0),
        nativePlanExecute: asNumber(sess.nativePlanExecute, 0),
        nativeSinglePhase: asNumber(sess.nativeSinglePhase, 0),
        degradedByom: asNumber(sess.degradedByom, 0),
        sessions: Array.isArray(sess.sessions)
          ? sess.sessions.filter(isRecord).map((s) => ({
              conversationId: asString(s.conversationId),
              shortId: asString(s.shortId),
              updatedAt: asString(s.updatedAt),
              mode:
                s.mode === "native_planexecute" ||
                s.mode === "native_single_phase" ||
                s.mode === "degraded_byom"
                  ? s.mode
                  : "native_single_phase",
              models: asStringArray(s.models),
              plannerEnums: asStringArray(s.plannerEnums),
              executorCalls: asNumber(s.executorCalls, 0),
              hasExitPlanMode: asBool(s.hasExitPlanMode, false),
              plannerSteps: asNumber(s.plannerSteps, 0),
              thinkingSteps: asNumber(s.thinkingSteps, 0),
              totalModelCalls: asNumber(s.totalModelCalls, 0),
            }))
          : [],
      },
      proxyThinkingBug: {
        dbExists: asBool(pbug.dbExists, false),
        lookbackHours: asNumber(pbug.lookbackHours, 24),
        affectedCount: asNumber(pbug.affectedCount, 0),
        affectedModels: asStringArray(pbug.affectedModels),
        bugPresent: asBool(pbug.bugPresent, false),
        detail: asString(pbug.detail),
      },
      ...(acpCapabilities !== null ? { acpCapabilities } : {}),
      ...(settingsDrift !== null ? { settingsDrift } : {}),
      ...(upstreamRefs !== undefined ? { upstreamRefs } : {}),
      probe: pr
        ? {
            ok: asBool(pr.ok, false),
            model: asString(pr.model, model),
            liveTurn: asBool(pr.liveTurn, false),
            durationMs: asNumber(pr.durationMs, 0),
            checks: Array.isArray(pr.checks)
              ? pr.checks.filter(isRecord).map((c) => ({
                  name: asString(c.name),
                  ok: asBool(c.ok, false),
                  model: asString(c.model),
                  rc: asNumber(c.rc, -1),
                  detail: asString(c.detail),
                }))
              : [],
            liveReceipt: isRecord(pr.liveReceipt)
              ? {
                  ok: asBool(pr.liveReceipt.ok, false),
                  conversationId: asString(pr.liveReceipt.conversationId),
                  resultStatus: asString(pr.liveReceipt.resultStatus),
                  sawExitPlanMode: asBool(pr.liveReceipt.sawExitPlanMode, false),
                  plannerEnums: asStringArray(pr.liveReceipt.plannerEnums),
                  executorWorkerCalls: asNumber(pr.liveReceipt.executorWorkerCalls, 0),
                  thinkingTokens: asNumber(pr.liveReceipt.thinkingTokens, 0),
                  fileUpdated: asBool(pr.liveReceipt.fileUpdated, false),
                }
              : null,
          }
        : null,
      issues: asStringArray(parsed.issues),
      warnings: asStringArray(parsed.warnings),
      message: asString(parsed.message, "Orchestrator harness status loaded"),
      durationMs: Date.now() - started,
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return emptyOutput(action, msg, Date.now() - started, homeDir);
  }
}
