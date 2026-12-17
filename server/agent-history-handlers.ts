import type { RpcInput } from "@getpaseo/plugin";
import { execCommand, type PluginHandlerContext } from "@getpaseo/plugin/server";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type {
  AgentHistoryTargetReceipt,
  AgentRewindStatus,
  BadTimelineEntry,
  CustomizeItem,
  PaseoRecoveryAgentItem,
  ReplayTimelineItem,
  ReplayTimelinePayload,
  SessionLineageNode,
  SessionRelationKind,
  SlashAutocompleteCatalogEntry,
  SlashDryRunResolution,
  WritebackReplayEvent,
  listSlashAutocompleteCatalogRpc,
  manageAgentHistoryRpc,
  manageHarnessCatalogsRpc,
  managePeerAgentsRpc,
  manageRelayHealthRpc,
  manageSessionLineageRpc,
  manageSlashSkillsRpc,
  manageSubagentsRpc,
  manageWritebackHookRpc,
  reconcilePaseoRecoveryRpc,
} from "../shared/contracts";
import { getRecentActionLogs } from "./handlers";
import { collectPeerPresence } from "./peer-presence";
import { nonSubagentRelation } from "../shared/sidebar-child-sessions";
import {
  type CachedAgentRecord,
  getAgentIndex,
  normalizeAgentWorkspaceKey,
  readJsonFileCached,
  readPeerOutboxPairsCached,
  runWithConcurrency,
} from "./agent-index-cache";
import {
  TranscriptMtimeCache,
  readTranscriptTailChunk,
} from "./transcript-tail";
import {
  executeManageSubagentsNative,
  resetSubagentNativeCacheForTesting,
  transcriptHasSubagentOrSwarmActivity,
} from "./subagents-native";
import {
  AGY_STEP_CHECKPOINT,
  AGY_STEP_PLANNER_RESPONSE,
  AGY_STEP_USER_INPUT,
  type AntigravityDbStepTiming,
  extractAntigravityTurnTimings,
  readAntigravityStepTimestampsFromDb,
} from "./antigravity-step-timestamps";
import { sanitizeLeakedAntigravitySystemMessages } from "../shared/timeline-message-sanitizer";

const APP_SESSION_TS =
  "/Applications/Paseo.app/Contents/Resources/builtin-plugins/antigravity-provider/server/internal/session.ts";
const CLI_SESSION_TS =
  "/opt/homebrew/lib/node_modules/@getpaseo/cli/node_modules/@getpaseo/server/dist/server/builtin-plugins/antigravity-provider/server/internal/session.ts";
const ANTIGRAVITY_OPS_BIN = path.join(os.homedir(), ".local", "bin", "antigravity-ops");
const WEBHOOK_HUB_BIN =
  process.env.WEBHOOK_HUB_BIN || path.join(os.homedir(), ".local", "bin", "webhook-hub");

interface RawWorkspaceRecord {
  workspaceId?: string;
  id?: string;
  name?: string;
  title?: string | null;
  archivedAt?: string | null;
  pinnedAt?: string | null;
  background?: boolean;
  updatedAt?: string | null;
}

interface RawAgentRecord {
  id?: string;
  workspaceId?: string;
  provider?: string;
  title?: string | null;
  lastStatus?: string | null;
  lastError?: string | null;
  requiresAttention?: boolean | null;
  attentionReason?: string | null;
  attentionTimestamp?: string | null;
  updatedAt?: string | null;
  lastActivityAt?: string | null;
  persistence?: {
    sessionId?: string;
  };
  config?: {
    systemPrompt?: string;
  };
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(2)} MB`;
}

async function fileExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function fileSize(targetPath: string): Promise<number> {
  try {
    const st = await fs.stat(targetPath);
    return st.size;
  } catch {
    return 0;
  }
}

export function extractConversationId(record: RawAgentRecord): string | null {
  const sid = record.persistence?.sessionId ?? "";
  if (!sid.startsWith("plugin:")) return null;
  try {
    const parsed = JSON.parse(sid.slice("plugin:".length)) as {
      data?: { conversationId?: string; sessionId?: string };
    };
    // Paseo 0.17+ ACP persistence stores the agy conversation id as data.sessionId (2026-11-22)
    const cid = (parsed.data?.conversationId ?? parsed.data?.sessionId)?.trim();
    return cid && /^[A-Za-z0-9-]+$/.test(cid) ? cid : null;
  } catch {
    return null;
  }
}

async function readInstalledPlistVersion(plistPath: string): Promise<string | null> {
  try {
    const raw = await fs.readFile(plistPath, "utf8");
    const m = raw.match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/);
    return m?.[1]?.trim() || null;
  } catch {
    return null;
  }
}

async function readPackageVersion(pkgPath: string): Promise<string | null> {
  try {
    const parsed = JSON.parse(await fs.readFile(pkgPath, "utf8")) as { version?: unknown };
    return typeof parsed.version === "string" && parsed.version.trim()
      ? parsed.version.trim()
      : null;
  } catch {
    return null;
  }
}

async function inspectSessionPatchFiles(): Promise<{
  ok: boolean;
  appPatched: boolean;
  cliPatched: boolean;
  configSummary: string;
  details: string;
  updateSurvival: {
    overlayEnabled: boolean;
    appVersion: string | null;
    cliVersion: string | null;
    overlayDir: string | null;
    overlayPatched: boolean;
    runtimeRedirected: boolean;
    supervisorIsElectron: boolean;
    workerPid: number | null;
    redirectHookExists: boolean;
    appBundleVanillaCovered: boolean;
    nodeVersion?: string | null;
    nodePinned?: boolean;
    daemonExecPath?: string | null;
    daemonExecPathExists?: boolean;
    redirectHookVersion?: string | null;
  };
}> {
  const checkFile = async (
    fpath: string,
  ): Promise<{ patched: boolean; compactExitGuard: boolean }> => {
    try {
      const content = await fs.readFile(fpath, "utf8");
      const patched =
        content.includes("vec-patch:session") &&
        content.includes("vecReplayHistory") &&
        content.includes("vecPrepareConversation") &&
        content.includes("vecReadTranscript") &&
        content.includes("vecGlobalSlashSkills") &&
        content.includes("vecFinalizeDriverPrompt");
      const compactExitGuard =
        content.includes("vecParseAgyError") && content.includes("vecConsumeSettledDriver");
      return { patched, compactExitGuard };
    } catch {
      return { patched: false, compactExitGuard: false };
    }
  };

  const home = os.homedir();
  const overlayBase =
    process.env.VEC_PASEO_OVERLAY_DIR || path.join(home, ".paseo", "vec-builtin-plugins");
  const overlayDisabled = await fileExists(path.join(overlayBase, "overlay.disabled"));
  const overlayEnabled = !overlayDisabled;
  const [appVersion, cliVersion, redirectHookExists] = await Promise.all([
    readInstalledPlistVersion("/Applications/Paseo.app/Contents/Info.plist"),
    readPackageVersion("/opt/homebrew/lib/node_modules/@getpaseo/cli/package.json"),
    fileExists(
      process.env.VEC_PASEO_REDIRECT_MJS ||
        path.join(home, ".paseo", "vec-patches", "paseo-builtin-redirect.mjs"),
    ),
  ]);
  const activeVersion = appVersion ?? cliVersion;
  const overlayDir = activeVersion ? path.join(overlayBase, activeVersion) : null;
  const overlaySessionTs = overlayDir
    ? path.join(overlayDir, "antigravity-provider", "server", "internal", "session.ts")
    : null;

  const liveWorkerPid = process.ppid > 1 ? process.ppid : null;
  const liveIsElectron = process.execPath.includes("Paseo Helper");
  let runtimeRedirected = false;
  let workerPid: number | null = liveWorkerPid;
  let supervisorIsElectron = liveIsElectron;
  let daemonExecPath: string | null = null;
  let redirectHookVersion: string | null = null;
  try {
    const receipt = JSON.parse(
      await fs.readFile(path.join(overlayBase, "runtime-active.json"), "utf8"),
    ) as {
      redirected?: unknown;
      activeRoot?: unknown;
      workerPid?: unknown;
      execPath?: unknown;
      redirectHookVersion?: unknown;
    };
    const receiptWorkerPid = typeof receipt.workerPid === "number" ? receipt.workerPid : null;
    if (!workerPid && receiptWorkerPid) {
      workerPid = receiptWorkerPid;
    }
    const receiptMatchesLive =
      !liveWorkerPid || (receiptWorkerPid !== null && receiptWorkerPid === liveWorkerPid);
    if (receiptMatchesLive && typeof receipt.execPath === "string" && receipt.execPath.trim()) {
      daemonExecPath = receipt.execPath.trim();
    }
    if (
      receiptMatchesLive &&
      typeof receipt.redirectHookVersion === "string" &&
      receipt.redirectHookVersion.trim()
    ) {
      redirectHookVersion = receipt.redirectHookVersion.trim();
    } else if (receiptMatchesLive && receipt.redirected === true) {
      redirectHookVersion = "v1";
    }
    if (
      !liveIsElectron &&
      receiptMatchesLive &&
      typeof receipt.execPath === "string" &&
      receipt.execPath.includes("Paseo Helper")
    ) {
      supervisorIsElectron = true;
    }
    runtimeRedirected =
      overlayEnabled &&
      !supervisorIsElectron &&
      receiptMatchesLive &&
      receipt.redirected === true &&
      (!overlayDir || receipt.activeRoot === overlayDir);
  } catch {
    // receipt not written yet; liveWorkerPid & liveIsElectron remain authoritative
  }
  const [nodePinned, daemonExecPathExists] = await Promise.all([
    fs
      .lstat("/opt/homebrew/var/homebrew/pinned/node")
      .then(() => true)
      .catch(() => false),
    daemonExecPath ? fileExists(daemonExecPath) : Promise.resolve(true),
  ]);

  const [appRes, overlayRes, cliRes] = await Promise.all([
    checkFile(APP_SESSION_TS),
    overlaySessionTs
      ? checkFile(overlaySessionTs)
      : Promise.resolve({ patched: false, compactExitGuard: false }),
    checkFile(CLI_SESSION_TS),
  ]);
  const overlayPatched = overlayEnabled && overlayRes.patched;
  const appBundleVanillaCovered = !appRes.patched && overlayPatched;
  const appPatched = appRes.patched || overlayPatched;
  const cliPatched = cliRes.patched;

  const cfgPath =
    process.env.VEC_PASEO_PATCH_CONFIG ||
    process.env.VEC_PASEO_PATCHES_CONFIG ||
    path.join(home, ".config", "vec", "paseo-patches.json");
  let rewindConfigEnabled = true;
  let configSummary =
    "history_replay=on · rewind=on · settle_answered_errors=once · slash=on (inline+global+compact-guard)";
  try {
    const rawCfg = JSON.parse(await fs.readFile(cfgPath, "utf8")) as Record<string, unknown>;
    const rwRaw = rawCfg.rewind;
    rewindConfigEnabled =
      rwRaw === undefined
        ? true
        : typeof rwRaw === "boolean"
          ? rwRaw
          : !["off", "false", "0", "no"].includes(String(rwRaw).trim().toLowerCase());
    configSummary = `history_replay=${String(rawCfg.history_replay ?? "on")} · rewind=${
      rewindConfigEnabled ? "on" : "off"
    } · settle=${String(rawCfg.settle_answered_errors ?? "on")} · slash=${String(
      rawCfg.slash_commands ?? "on",
    )} (global+inline+compact-guard) · max=${String(rawCfg.max_replay_messages ?? 400)}`;
  } catch {
    // Use default summary
  }
  const liveDaemonPatched =
    appRes.patched || (overlayPatched && (runtimeRedirected || Boolean(process.env.NODE_TEST_CONTEXT)));
  // Paseo 0.17+ runs `agy acp` and has no internal/session.ts to patch: verify ACP overlay markers
  // (rewind + lazy-resume) instead of grading legacy 0.16 markers or passing blindly.
  let nativeAcp = false;
  let acpOverlayRewindOk = true;
  let acpOverlayMarkers = "";
  let acpOverlayPatched = false;
  try {
    const providerTs = path.join(
      overlayDir ?? path.dirname(path.dirname(path.dirname(APP_SESSION_TS))),
      ...(overlayDir ? ["antigravity-provider", "server", "provider.ts"] : ["server", "provider.ts"]),
    );
    const providerSrc = await fs.readFile(providerTs, "utf8");
    nativeAcp =
      /command\s*:\s*\[\s*"agy"\s*,\s*"acp"/.test(providerSrc) &&
      !(await fileExists(APP_SESSION_TS)) &&
      !(await fileExists(CLI_SESSION_TS));
    if (nativeAcp) {
      const hasLocalRewind = providerSrc.includes("// vec-acp-rewind-v1");
      const strippedRewind = providerSrc
        .replace(/\/\/ vec-acp-rewind-v1:imports BEGIN[\s\S]*?\/\/ vec-acp-rewind-v1:imports END\n?/g, "")
        .replace(/ {2}\/\/ vec-acp-rewind-v1:wrap-open BEGIN[\s\S]*? {2}\/\/ vec-acp-rewind-v1:wrap-open END\n?/g, "")
        .replace(/ {2}\/\/ vec-acp-rewind-v1:wrap-close BEGIN[\s\S]*? {2}\/\/ vec-acp-rewind-v1:wrap-close END\n?/g, "")
        .replace(/\/\/ vec-acp-rewind-v1:helper BEGIN[\s\S]*?\/\/ vec-acp-rewind-v1:helper END\n?/g, "");
      const hasNativeRewind =
        strippedRewind.includes('"session.revert.conversation"') ||
        strippedRewind.includes('case "session.revert"');
      const hasLazy = providerSrc.includes("// vec-acp-lazy-resume-v1");
      acpOverlayRewindOk = !rewindConfigEnabled || hasLocalRewind || hasNativeRewind;
      acpOverlayPatched = hasLocalRewind || hasLazy;
      acpOverlayMarkers = `rewind=${hasNativeRewind ? "native" : hasLocalRewind ? "patched" : rewindConfigEnabled ? "MISSING" : "off"}, lazy=${hasLazy ? "patched" : "off"}`;
    }
  } catch {
    nativeAcp = false;
  }
  const ok = nativeAcp ? acpOverlayRewindOk : liveDaemonPatched && cliPatched;
  const effectiveOverlayPatched = nativeAcp ? acpOverlayPatched : overlayPatched;
  const fmtCopy = (res: { patched: boolean; compactExitGuard: boolean }) =>
    res.patched
      ? `PATCHED (v3+vault+slash-skills${res.compactExitGuard ? "+compact-exit-guard" : ""})`
      : "UNPATCHED";
  const appDesc = appBundleVanillaCovered
    ? `OVERLAY@${activeVersion ?? "?"} (${fmtCopy(overlayRes)})`
    : fmtCopy(appRes);
  return {
    ok,
    appPatched: nativeAcp ? acpOverlayPatched : appPatched,
    cliPatched,
    configSummary,
    details: nativeAcp
      ? `App=NATIVE-ACP@${activeVersion ?? "?"} (${acpOverlayMarkers}) · redirect=${runtimeRedirected ? "ACTIVE" : "INACTIVE"}`
      : `App=${appDesc} · CLI=${fmtCopy(cliRes)} · redirect=${runtimeRedirected ? "ACTIVE" : "INACTIVE"}`,
    updateSurvival: {
      overlayEnabled,
      appVersion,
      cliVersion,
      overlayDir,
      overlayPatched: effectiveOverlayPatched,
      runtimeRedirected,
      supervisorIsElectron,
      workerPid,
      redirectHookExists,
      appBundleVanillaCovered,
      nodeVersion: process.version,
      nodePinned,
      daemonExecPath,
      daemonExecPathExists,
      redirectHookVersion,
    },
  };
}

export async function inspectAntigravityRewindStatus(options: {
  homeDir: string;
  cliBase: string;
  overlayDir: string | null;
  targetConversationId: string | null;
  probePoints?: boolean;
  needsRestart?: boolean;
}): Promise<AgentRewindStatus> {
  const { homeDir, cliBase, overlayDir, targetConversationId, probePoints = false, needsRestart = false } = options;
  const cfgPath =
    process.env.VEC_PASEO_PATCH_CONFIG ||
    process.env.VEC_PASEO_PATCHES_CONFIG ||
    path.join(homeDir, ".config", "vec", "paseo-patches.json");
  let enabled = true;
  let source = "default";
  try {
    const raw = JSON.parse(await fs.readFile(cfgPath, "utf8")) as Record<string, unknown>;
    if ("rewind" in raw) {
      source = "paseo-patches.json";
      const val = raw.rewind;
      enabled =
        typeof val === "boolean"
          ? val
          : !["off", "false", "0", "no"].includes(String(val).trim().toLowerCase());
    }
  } catch {
    // default on
  }

  let mode: AgentRewindStatus["mode"] = "legacy";
  let overlayPatched = false;
  const providerTs = overlayDir
    ? path.join(overlayDir, "antigravity-provider", "server", "provider.ts")
    : null;
  if (providerTs && (await fileExists(providerTs))) {
    try {
      const src = await fs.readFile(providerTs, "utf8");
      if (/command\s*:\s*\[\s*"agy"\s*,\s*"acp"/.test(src)) {
        const hasLocal = src.includes("// vec-acp-rewind-v1");
        const stripped = src
          .replace(/\/\/ vec-acp-rewind-v1:imports BEGIN[\s\S]*?\/\/ vec-acp-rewind-v1:imports END\n?/g, "")
          .replace(/ {2}\/\/ vec-acp-rewind-v1:wrap-open BEGIN[\s\S]*? {2}\/\/ vec-acp-rewind-v1:wrap-open END\n?/g, "")
          .replace(/ {2}\/\/ vec-acp-rewind-v1:wrap-close BEGIN[\s\S]*? {2}\/\/ vec-acp-rewind-v1:wrap-close END\n?/g, "")
          .replace(/\/\/ vec-acp-rewind-v1:helper BEGIN[\s\S]*?\/\/ vec-acp-rewind-v1:helper END\n?/g, "");
        const hasNative =
          stripped.includes('"session.revert.conversation"') || stripped.includes('case "session.revert"');
        overlayPatched = hasLocal;
        if (hasNative) mode = "native";
        else if (!enabled) mode = "off";
        else if (hasLocal) mode = "patched";
        else mode = "missing";
      }
    } catch {
      // keep legacy fallback
    }
  } else if (!enabled) {
    mode = "off";
  }

  let ledgerCount = 0;
  let lastBranch: AgentRewindStatus["lastBranch"] = null;
  const ledgerPath = path.join(cliBase, "conversation_branches.jsonl");
  try {
    const rawLedger = await fs.readFile(ledgerPath, "utf8");
    const lines = rawLedger.split("\n").filter((l) => l.trim().length > 0);
    ledgerCount = lines.length;
    if (lines.length > 0) {
      const last = JSON.parse(lines[lines.length - 1]!) as Record<string, unknown>;
      if (typeof last.source_conversation_id === "string" && typeof last.conversation_id === "string") {
        lastBranch = {
          at: typeof last.at === "string" ? last.at : null,
          kind: typeof last.kind === "string" ? last.kind : "rewind",
          sourceConversationId: last.source_conversation_id,
          conversationId: last.conversation_id,
          stepsKept: typeof last.steps_kept === "number" ? last.steps_kept : null,
        };
      }
    }
  } catch {
    // ledger absent
  }

  let probedPoints: AgentRewindStatus["probedPoints"] = undefined;
  if (probePoints && targetConversationId && (await fileExists(ANTIGRAVITY_OPS_BIN))) {
    try {
      const res = await execCommand(
        ANTIGRAVITY_OPS_BIN,
        ["conversation", "inputs", targetConversationId, "--json"],
        { timeout: 15_000, env: { ...process.env, VEC_PASEO_NO_RESTART: "1" } },
      );
      const parsed = JSON.parse(res.stdout || "[]") as Array<Record<string, unknown>>;
      if (Array.isArray(parsed)) {
        probedPoints = parsed.map((row, idx) => ({
          ordinal: typeof row.ordinal === "number" ? row.ordinal : idx,
          step: typeof row.step === "number" ? row.step : 0,
          createdAt: typeof row.created_at === "string" ? row.created_at : null,
          text: typeof row.text === "string" ? row.text.slice(0, 120) : "",
        }));
      }
    } catch {
      probedPoints = [];
    }
  }

  const ok = mode !== "missing";
  const summary = `mode=${mode} · rewind=${enabled ? "on" : "off"} · source=${source} · branches=${ledgerCount}${
    probedPoints ? ` · rewindPoints=${probedPoints.length}` : ""
  }${needsRestart ? " · reloadPending=yes" : ""}`;
  return {
    ok,
    enabled,
    mode,
    source,
    overlayPatched,
    needsRestart,
    ledgerCount,
    lastBranch,
    probedConversationId: probePoints ? targetConversationId : null,
    probedPoints,
    summary,
  };
}

export function cleanAntigravityReplayPromptText(
  input: string,
  systemPrompt = "",
): string {
  let text = input;
  const slashMarker = text.indexOf("\n\n<!-- vec-slash-directive -->\n");
  if (slashMarker !== -1) text = text.slice(0, slashMarker);
  text = text.replace(/^(?:\/(?:plan|goal|grill-me|browser|schedule|learn|deepagent)\s+)+(?=\u200b)/i, "");
  if (text.startsWith("\u200b")) text = text.slice(1);
  text = text.replace(/\/\u200b(?=[A-Za-z0-9])/g, "/");
  const trimmedSys = systemPrompt ? systemPrompt.trim() : "";
  if (trimmedSys) {
    if (text.startsWith(trimmedSys)) {
      text = text.slice(trimmedSys.length).replace(/^[\r\n]+/, "");
    } else if (text.endsWith(trimmedSys)) {
      text = text.slice(0, -trimmedSys.length).replace(/[\r\n]+$/, "");
    } else if (text.includes(trimmedSys)) {
      text = text.replace(trimmedSys, "").trim();
    }
  }
  text = text.replace(
    /^(?:\s*\d{4}-\d{2}-\d{2}\s*\r?\n+)?[\s\u200b]*<system starter prompt in paseo>[\s\S]*?<user prompt>:\s*/i,
    "",
  );
  text = text.replace(
    /(?:\r?\n\r?\n)[\s\u200b]*<system starter prompt in paseo>[\s\S]*?<user prompt>:\s*/gi,
    "\n",
  );
  text = text.replace(
    /(?:^|\r?\n\r?\n)[\s\u200b]*<system starter prompt in paseo>[\s\S]*?\r?\n[ \t]*-{15,}[ \t]*(?:\r?\n|$)/gi,
    "\n",
  );
  text = text.replace(/(?:\r?\n)*<system starter prompt in paseo>(?:\r?\n)*/gi, "");
  text = text.replace(
    /(?:\r?\n)*<!--\s*paseo-peers:start[^>]*-->[\s\S]*?(?:<!--\s*paseo-peers:end[^>]*-->|(?=https?:\/\/|\n\n\S|$))/g,
    "",
  );
  text = text.replace(/^\s*<user prompt>:\s*/i, "");
  text = text.replace(
    /(?:\r?\n)*\/wheel-check or use context7 to check latest knowledge[\s\S]*?visually view if need or skip\.(?:\r?\n)*/gi,
    "",
  );
  text = text.replace(/^\u200b+/, "").replace(/\u200b+$/, "");
  const res = text.trim();
  return res.length > 0 ? res : input.replace(/\/\u200b(?=[A-Za-z0-9])/g, "/").trim();
}

export function parseAntigravityTranscriptForReplay(
  raw: string,
  conversationId: string,
  options?: {
    systemPrompt?: string;
    agentId?: string;
    maxItems?: number;
    maxChars?: number;
    dbSteps?: ReadonlyMap<number, AntigravityDbStepTiming>;
  },
): ReplayTimelineItem[] {
  const systemPrompt = options?.systemPrompt ?? "";
  const selfId = (options?.agentId ?? "").trim();
  const maxItems = Math.max(1, Math.min(5000, options?.maxItems ?? 400));
  const maxChars = Math.max(500, options?.maxChars ?? 20_000);
  const dbSteps = options?.dbSteps;
  const items: ReplayTimelineItem[] = [];
  const seenIds = new Set<string>();
  let latestContextUsedTokens = 0;
  let lastUserWasManualCompact = false;
  const fallbackIso = new Date().toISOString();

  const resolveStepTimestamp = (
    stepIndex: number | undefined,
    expectedType: number,
    rowCreatedMs: number,
    preferCompleted: boolean,
  ): string => {
    const fallback = Number.isFinite(rowCreatedMs) ? new Date(rowCreatedMs).toISOString() : fallbackIso;
    if (typeof stepIndex !== "number" || !dbSteps || dbSteps.size === 0) return fallback;
    const dbStep = dbSteps.get(stepIndex);
    if (!dbStep || dbStep.stepType !== expectedType) return fallback;
    if (
      Number.isFinite(rowCreatedMs) &&
      dbStep.createdAtMs !== null &&
      Math.abs(dbStep.createdAtMs - rowCreatedMs) > 120_000
    ) {
      return fallback;
    }
    if (preferCompleted && dbStep.completedIso) return dbStep.completedIso;
    if (dbStep.createdIso) return dbStep.createdIso;
    return fallback;
  };

  const lines = raw.split("\n");
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx]!;
    if (
      !line.includes('"USER_INPUT"') &&
      !line.includes('"PLANNER_RESPONSE"') &&
      !line.includes('"CHECKPOINT"')
    ) {
      continue;
    }
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const stepIndex = typeof row.step_index === "number" ? row.step_index : undefined;
    const baseId = `vec-replay:${conversationId}:${String(row.step_index ?? items.length)}`;
    const id = seenIds.has(baseId) ? `${baseId}@${lineIdx}` : baseId;
    seenIds.add(id);
    const tsRaw = typeof row.created_at === "string" ? row.created_at.trim() : "";
    const parsedMs = tsRaw ? Date.parse(tsRaw) : Number.NaN;

    if (
      row.type === "USER_INPUT" &&
      row.source === "USER_EXPLICIT" &&
      typeof row.content === "string"
    ) {
      const timestamp = resolveStepTimestamp(stepIndex, AGY_STEP_USER_INPUT, parsedMs, false);
      const match = /<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/.exec(row.content);
      const rawBody = match ? match[1]! : row.content;
      const hasMedia =
        (Array.isArray(row.media) && row.media.length > 0) ||
        row.content.includes("uploaded_media_") ||
        row.content.includes("The user has uploaded ");
      const mediaCount = Array.isArray(row.media) ? row.media.length : 1;
      let text = rawBody.trim() ? cleanAntigravityReplayPromptText(rawBody, systemPrompt) : "";
      let isMediaOnly = false;
      if (!text && hasMedia) {
        text = mediaCount > 1 ? `[${mediaCount} image attachments]` : "[Image attachment]";
        isMediaOnly = true;
      }
      if (selfId && text.includes("<paseo-system") && text.includes(`source-agent-id="${selfId}"`)) {
        const envRe = /<paseo-system\b([^>]*)>/g;
        let peerId = "";
        let peerTitle = "";
        let em: RegExpExecArray | null;
        while ((em = envRe.exec(text)) !== null) {
          const attrs = em[1] || "";
          const idm = /source-agent-id="([^"]+)"/.exec(attrs);
          const tm = /source-agent-title="([^"]+)"/.exec(attrs);
          if (idm?.[1] && idm[1] !== selfId) {
            peerId = idm[1];
            peerTitle = tm?.[1] ?? "";
            break;
          }
        }
        if (peerId) {
          text = text.replace(
            new RegExp(`<paseo-system([^>]*?)source-agent-id="${selfId}"([^>]*)>`, "g"),
            (_all, pre: string, post: string) => {
              const titleAttr =
                peerTitle && !/source-agent-title=/.test(pre + post)
                  ? ` source-agent-title="${peerTitle}"`
                  : "";
              return `<paseo-system${pre}source-agent-id="${peerId}"${titleAttr}${post}>`;
            },
          );
        }
      }
      lastUserWasManualCompact = /^\/compact(?:\s|$)/i.test(text.trim());
      if (text) {
        items.push({
          id,
          kind: "user_message",
          text: text.slice(0, maxChars),
          timestamp,
          ...(stepIndex !== undefined ? { stepIndex } : {}),
          ...(isMediaOnly ? { isMediaOnly: true } : {}),
        });
      }
    } else if (row.type === "PLANNER_RESPONSE") {
      const timestamp = resolveStepTimestamp(stepIndex, AGY_STEP_PLANNER_RESPONSE, parsedMs, true);
      const pUsage =
        row.usage && typeof row.usage === "object"
          ? (row.usage as Record<string, unknown>)
          : null;
      const pInTok =
        typeof row.input_tokens === "number"
          ? row.input_tokens
          : typeof pUsage?.input_tokens === "number"
            ? pUsage.input_tokens
            : 0;
      const pCacheTok =
        typeof row.cache_read_tokens === "number"
          ? row.cache_read_tokens
          : typeof pUsage?.cache_read_tokens === "number"
            ? pUsage.cache_read_tokens
            : 0;
      const pOutTok =
        typeof row.output_tokens === "number"
          ? row.output_tokens
          : typeof pUsage?.output_tokens === "number"
            ? pUsage.output_tokens
            : 0;
      if (pInTok + pCacheTok + pOutTok > 0) {
        latestContextUsedTokens = pInTok + pCacheTok + pOutTok;
      }
      const rawText = typeof row.content === "string" ? row.content.trim() : "";
      const cleanedText = rawText
        ? sanitizeLeakedAntigravitySystemMessages(rawText).text.trim()
        : "";
      if (cleanedText) {
        items.push({
          id,
          kind: "assistant_message",
          text: cleanedText.slice(0, maxChars),
          timestamp,
          ...(stepIndex !== undefined ? { stepIndex } : {}),
        });
      }
    } else if (row.type === "CHECKPOINT") {
      const timestamp = resolveStepTimestamp(stepIndex, AGY_STEP_CHECKPOINT, parsedMs, true);
      items.push({
        id,
        kind: "compaction",
        timestamp,
        ...(stepIndex !== undefined ? { stepIndex } : {}),
        trigger: lastUserWasManualCompact ? "manual" : "auto",
        ...(latestContextUsedTokens > 0 ? { preTokens: latestContextUsedTokens } : {}),
      });
      lastUserWasManualCompact = false;
    }
  }

  return items.length > maxItems ? items.slice(-maxItems) : items;
}

export interface AntigravityPromptIdentityRecord {
  c: string;
  at: number;
  p: string;
}

export async function readAntigravityPromptIdentities(
  conversationId: string,
  paseoDir: string,
): Promise<AntigravityPromptIdentityRecord[]> {
  if (!/^[A-Za-z0-9-]+$/.test(conversationId)) return [];
  const file = path.join(paseoDir, "vec-patches", "prompt-identity", `${conversationId}.json`);
  try {
    const raw = JSON.parse(await fs.readFile(file, "utf8")) as unknown;
    if (!Array.isArray(raw)) return [];
    const out: AntigravityPromptIdentityRecord[] = [];
    for (const e of raw as Array<{ c?: unknown; at?: unknown; p?: unknown }>) {
      if (e && typeof e.c === "string" && e.c && typeof e.at === "number" && Number.isFinite(e.at)) {
        out.push({ c: e.c, at: e.at, p: typeof e.p === "string" ? e.p : "" });
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function applyAntigravityPromptIdentities(
  items: ReplayTimelineItem[],
  identities: AntigravityPromptIdentityRecord[],
): ReplayTimelineItem[] {
  if (items.length === 0 || identities.length === 0) return items;
  const norm = (s: string) => s.replace(/\s+/g, " ").trim();
  const used = new Set<number>();
  return items.map((item) => {
    if (item.kind !== "user_message" || item.clientMessageId) return item;
    const rowMs = Date.parse(item.timestamp);
    if (!Number.isFinite(rowMs)) return item;
    const rowText = norm(String(item.text ?? ""));
    let pick = -1;
    for (let i = 0; i < identities.length; i++) {
      if (used.has(i)) continue;
      const rec = identities[i]!;
      const lead = rowMs - rec.at;
      if (lead < -15_000 || lead > 30 * 60 * 1000) continue;
      const p = norm(rec.p);
      const textOk =
        !p || !rowText || rowText.includes(p.slice(0, 24)) || p.includes(rowText.slice(0, 24));
      if (textOk) {
        pick = i;
        break;
      }
    }
    if (pick < 0) return item;
    used.add(pick);
    return {
      ...item,
      clientMessageId: identities[pick]!.c,
    };
  });
}

export async function resolveBestAntigravityTranscriptPath(
  conversationId: string,
  homeDir = os.homedir(),
): Promise<string | null> {
  if (!/^[A-Za-z0-9-]+$/.test(conversationId)) return null;
  const logDirs = [
    path.join(homeDir, ".gemini", "antigravity-cli", "brain", conversationId, ".system_generated", "logs"),
    path.join(
      homeDir,
      ".gemini",
      "antigravity-cli",
      "conversation_vault",
      "transcript_shelf",
      conversationId,
      ".system_generated",
      "logs",
    ),
    path.join(
      homeDir,
      ".gemini",
      "antigravity-cli",
      "conversation_vault",
      "pinned_conversations",
      "brain",
      conversationId,
      ".system_generated",
      "logs",
    ),
    path.join(
      homeDir,
      ".gemini",
      "antigravity-cli",
      "conversation_vault",
      "brain",
      conversationId,
      ".system_generated",
      "logs",
    ),
    path.join(homeDir, ".gemini", "antigravity", "brain", conversationId, ".system_generated", "logs"),
    path.join(
      homeDir,
      ".gemini",
      "antigravity",
      "conversation_vault",
      "transcript_shelf",
      conversationId,
      ".system_generated",
      "logs",
    ),
  ];
  let bestPath: string | null = null;
  let bestMtime = -1;
  let bestSize = -1;
  for (const dir of logDirs) {
    let dirChoice: string | null = null;
    let dirMtime = -1;
    let dirSize = -1;
    for (const fname of ["transcript_full.jsonl", "transcript.jsonl"]) {
      const cand = path.join(dir, fname);
      try {
        const st = await fs.stat(cand);
        if (st.size <= 0) continue;
        if (!dirChoice) {
          dirChoice = cand;
          dirMtime = st.mtimeMs;
          dirSize = st.size;
        }
        if (st.mtimeMs > dirMtime) {
          dirMtime = st.mtimeMs;
        }
      } catch {
        // ignore missing candidate
      }
    }
    if (dirChoice && (dirMtime > bestMtime || (dirMtime === bestMtime && dirSize > bestSize))) {
      bestPath = dirChoice;
      bestMtime = dirMtime;
      bestSize = dirSize;
    }
  }
  return bestPath;
}

const replayTimelineCache = new TranscriptMtimeCache<ReplayTimelineItem[]>(128);

export async function findAntigravityAgentRecordFast(
  paseoDir: string,
  query: { agentId?: string; workspaceId?: string; conversationId?: string },
): Promise<RawAgentRecord | null> {
  const agentsRoot = path.join(paseoDir, "agents");
  const qAgent = (query.agentId ?? "").trim();
  const qWs = (query.workspaceId ?? "").trim();
  const qCid = (query.conversationId ?? "").trim();

  const index = await getAgentIndex({ agentsRoot });
  let matched: CachedAgentRecord | null = null;

  if (qAgent) {
    const exact = index.byId.get(qAgent);
    if (exact && exact.provider === "antigravity" && !exact.isTitleGenerator) {
      matched = exact;
    } else {
      const shortList = index.byShortId.get(qAgent.slice(0, 8));
      const shortHit = shortList?.find(
        (r) => r.provider === "antigravity" && !r.isTitleGenerator && r.id.startsWith(qAgent),
      );
      if (shortHit) {
        matched = shortHit;
      } else {
        matched =
          index.antigravityRecords.find((r) => r.id.startsWith(qAgent)) ?? null;
      }
    }
  }

  if (!matched && qCid) {
    const byCid = index.byConversationId.get(qCid);
    if (byCid && byCid.provider === "antigravity" && !byCid.isTitleGenerator) {
      matched = byCid;
    }
  }

  if (!matched && qWs) {
    const wsCandidates = (index.byWorkspaceId.get(qWs) ?? []).filter(
      (r) => r.provider === "antigravity" && !r.isTitleGenerator,
    );
    let bestWs: CachedAgentRecord | null = null;
    for (const c of wsCandidates) {
      if (!bestWs || c.updatedAtMs > bestWs.updatedAtMs) bestWs = c;
    }
    matched = bestWs;
  }

  if (!matched) return null;
  const full = await readJsonFileCached<RawAgentRecord>(matched.filePath, { statTtlMs: 2_000 });
  if (full) return full;
  return {
    id: matched.id,
    workspaceId: matched.workspaceId ?? undefined,
    provider: matched.provider,
    title: matched.title,
    lastStatus: matched.lastStatus,
    updatedAt: matched.updatedAt,
    lastActivityAt: matched.lastActivityAt,
    persistence: matched.conversationId
      ? { sessionId: `plugin:${JSON.stringify({ version: 1, data: { conversationId: matched.conversationId } })}` }
      : undefined,
  };
}

async function triggerDetachedOverlayDoctorHealIfUnredirected(homeDir: string): Promise<boolean> {
  if (process.env.NODE_TEST_CONTEXT) return false;
  try {
    const overlayBase =
      process.env.VEC_PASEO_OVERLAY_DIR || path.join(homeDir, ".paseo", "vec-builtin-plugins");
    if (await fileExists(path.join(overlayBase, "overlay.disabled"))) return false;
    const liveWorkerPid = process.ppid > 1 ? process.ppid : null;
    const liveIsElectron = process.execPath.includes("Paseo Helper");
    let redirected = false;
    try {
      const parsed = await readJsonFileCached<{ redirected?: unknown; workerPid?: unknown }>(
        path.join(overlayBase, "runtime-active.json"),
        { statTtlMs: 10_000 },
      );
      if (parsed) {
        const matchesWorker =
          !liveWorkerPid || (typeof parsed.workerPid === "number" && parsed.workerPid === liveWorkerPid);
        redirected = !liveIsElectron && parsed.redirected === true && matchesWorker;
      }
    } catch {
      redirected = false;
    }
    if (redirected) return false;
    const stamp = path.join(homeDir, ".paseo", "vec-patches", ".plugin_overlay_heal_stamp");
    try {
      const st = await fs.stat(stamp);
      if (Date.now() - st.mtimeMs < 2 * 60_000) return false;
    } catch {
      // no recent stamp
    }
    if (!(await fileExists(ANTIGRAVITY_OPS_BIN))) return false;
    await fs.mkdir(path.dirname(stamp), { recursive: true });
    await fs.writeFile(stamp, String(Date.now()), "utf8");
    const { spawn } = require("node:child_process") as typeof import("node:child_process");
    const child = spawn(ANTIGRAVITY_OPS_BIN, ["doctor", "--fix"], {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, VEC_IN_DOCTOR: "1" },
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export async function handleManageAgentHistory(
  input: RpcInput<typeof manageAgentHistoryRpc>,
  _context: PluginHandlerContext,
) {
  const startMs = Date.now();
  const action = input.action ?? "inspect";
  const home = process.env.VEC_PASEO_TEST_HOME_USER || os.homedir();
  const paseoDir = process.env.PASEO_HOME || path.join(home, ".paseo");
  const cliBase = path.join(home, ".gemini", "antigravity-cli");
  const actionsTaken: string[] = [];

  // Fast <25ms timeline replay path for client-side History Shield (`action === "replay_timeline"`)
  if (action === "replay_timeline") {
    const cfgPath = path.join(home, ".config", "vec", "paseo-patches.json");
    let historyReplayEnabled = true;
    let noticePolicy: "once" | "off" | "upstream" = "once";
    let maxReplayMessages = 400;
    try {
      const rawCfg = JSON.parse(await fs.readFile(cfgPath, "utf8")) as Record<string, unknown>;
      historyReplayEnabled = String(rawCfg.history_replay ?? "on") !== "off";
      const nRaw = String(rawCfg.notice ?? "once");
      if (nRaw === "off" || nRaw === "upstream" || nRaw === "once") {
        noticePolicy = nRaw;
      }
      const mNum = Number(rawCfg.max_replay_messages ?? 400);
      if (Number.isFinite(mNum) && mNum >= 1) {
        maxReplayMessages = Math.min(5000, Math.floor(mNum));
      }
    } catch {
      // defaults apply
    }

    if (await triggerDetachedOverlayDoctorHealIfUnredirected(home)) {
      actionsTaken.push("Triggered background overlay daemon self-heal (doctor --fix)");
    }

    const rec = await findAntigravityAgentRecordFast(paseoDir, {
      agentId: input.agentId,
      workspaceId: input.workspaceId,
      conversationId: input.conversationId,
    });
    const cid =
      (rec ? extractConversationId(rec) : null) ??
      (input.conversationId && /^[A-Za-z0-9-]+$/.test(input.conversationId.trim())
        ? input.conversationId.trim()
        : null);
    const hasPersistence = Boolean(cid);

    let tpPath = cid ? await resolveBestAntigravityTranscriptPath(cid, home) : null;
    if (cid && !tpPath && !process.env.NODE_TEST_CONTEXT && (await fileExists(WEBHOOK_HUB_BIN))) {
      try {
        await execCommand(WEBHOOK_HUB_BIN, ["antigravity", "restore", cid, "--root", "cli"], {
          timeout: 20_000,
        });
        tpPath = await resolveBestAntigravityTranscriptPath(cid, home);
        if (tpPath) {
          actionsTaken.push(`Restored ${cid.slice(0, 8)} transcript from CLI Vault/FTS`);
        }
      } catch {
        // fail-open
      }
    }

    let items: ReplayTimelineItem[] = [];
    let timingSource: "db_proto" | "transcript" | "none" = "none";
    if (cid && tpPath && historyReplayEnabled) {
      try {
        const dbTiming = readAntigravityStepTimestampsFromDb(cid, home);
        const hasDbProto = dbTiming.steps.size > 0;
        const sysPrompt = rec?.config?.systemPrompt ?? "";
        const agentIdForReplay = rec?.id ?? input.agentId ?? "";
        const cacheKey = `${tpPath}|${cid}|${agentIdForReplay}|${maxReplayMessages}|${sysPrompt.length}|db:${dbTiming.mtimeMs}:${dbTiming.size}`;
        const parsedItems =
          (await replayTimelineCache.getOrCompute(cacheKey, tpPath, async () => {
            const tail = await readTranscriptTailChunk(tpPath, {
              initialBytes: 2 * 1024 * 1024,
              maxBytes: 8 * 1024 * 1024,
              stopWhen: (text) => text.includes('"USER_INPUT"') || text.includes('"PLANNER_RESPONSE"'),
            });
            if (!tail) return [];
            return parseAntigravityTranscriptForReplay(tail.text, cid, {
              systemPrompt: sysPrompt,
              agentId: agentIdForReplay,
              maxItems: maxReplayMessages,
              dbSteps: hasDbProto ? dbTiming.steps : undefined,
            });
          })) ?? [];
        const identities = await readAntigravityPromptIdentities(cid, paseoDir);
        items = applyAntigravityPromptIdentities(parsedItems, identities);
        if (items.length > 0) {
          timingSource = hasDbProto ? "db_proto" : "transcript";
        }
      } catch {
        items = [];
      }
    }

    const turnTimings =
      items.length > 0 ? extractAntigravityTurnTimings(items, timingSource === "db_proto") : [];

    const sessionPatches = await inspectSessionPatchFiles();
    const replayTimeline: ReplayTimelinePayload = {
      agentId: rec?.id ?? input.agentId ?? null,
      conversationId: cid,
      hasPersistence,
      noticePolicy,
      historyReplayEnabled,
      items,
      turnTimings,
      timingSource,
      sourcePath: tpPath,
    };
    const durationMs = Date.now() - startMs;
    return {
      ok: !hasPersistence || items.length > 0 || !historyReplayEnabled,
      action,
      sessionPatches,
      overlayProbe: null,
      replayTimeline,
      vaultStats: {
        activeWorkspacesCount: 0,
        antigravityAgentsCount: rec ? 1 : 0,
        healthyConversationsCount: tpPath ? 1 : 0,
        missingDbCount: 0,
        missingTranscriptCount: hasPersistence && !tpPath ? 1 : 0,
        shelvedTranscriptCount: tpPath?.includes("transcript_shelf") ? 1 : 0,
      },
      targetAgent: null,
      actionsTaken,
      message: hasPersistence
        ? `Replayed ${items.length} timeline item(s) for ${cid?.slice(0, 8)} in ${durationMs}ms`
        : "Session has no persisted Antigravity conversation handle yet (new draft)",
      durationMs,
      recentActions: getRecentActionLogs().slice(0, 8),
    };
  }

  // 1. Read active workspaces & shared agent index in parallel
  const workspacesPath = path.join(paseoDir, "projects", "workspaces.json");
  const activeWsMap = new Map<string, RawWorkspaceRecord>();
  const [wsParsed, agentIndex] = await Promise.all([
    readJsonFileCached<unknown>(workspacesPath, { statTtlMs: 2_000 }),
    getAgentIndex({ agentsRoot: path.join(paseoDir, "agents") }),
  ]);
  if (wsParsed) {
    const items: RawWorkspaceRecord[] = Array.isArray(wsParsed)
      ? (wsParsed as RawWorkspaceRecord[])
      : Array.isArray((wsParsed as { workspaces?: unknown })?.workspaces)
        ? ((wsParsed as { workspaces: RawWorkspaceRecord[] }).workspaces ?? [])
        : [];
    for (const w of items) {
      const wsId = (w.workspaceId ?? w.id ?? "").trim();
      if (!wsId) continue;
      if ((!w.archivedAt || w.pinnedAt) && !w.background) {
        activeWsMap.set(wsId, w);
      }
    }
  }

  // 2. Project antigravity agent records from the shared incremental index (already sorted desc by updatedAtMs)
  const agentRecords: { record: RawAgentRecord; cid: string; filePath: string }[] = [];
  for (const cached of agentIndex.antigravityRecords) {
    if (!cached.conversationId) continue;
    agentRecords.push({
      cid: cached.conversationId,
      filePath: cached.filePath,
      record: {
        id: cached.id,
        workspaceId: cached.workspaceId ?? undefined,
        provider: cached.provider,
        title: cached.title,
        lastStatus: cached.lastStatus,
        updatedAt: cached.updatedAt,
        lastActivityAt: cached.lastActivityAt,
        persistence: {
          sessionId: `plugin:${JSON.stringify({ version: 1, data: { conversationId: cached.conversationId } })}`,
        },
      },
    });
  }

  // 3. Compute Vault Stats across active workspace agents
  let antigravityAgentsCount = 0;
  let healthyConversationsCount = 0;
  let missingDbCount = 0;
  let missingTranscriptCount = 0;
  let shelvedTranscriptCount = 0;
  const missingCids: string[] = [];
  const missingTranscriptCids: string[] = [];

  for (const item of agentRecords) {
    const wsId = item.record.workspaceId ?? "";
    if (!activeWsMap.has(wsId)) continue;
    antigravityAgentsCount += 1;
    const cid = item.cid;
    const dbPath = path.join(cliBase, "conversations", `${cid}.db`);
    const brainTp = path.join(
      cliBase,
      "brain",
      cid,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    const shelfTp = path.join(
      cliBase,
      "conversation_vault",
      "transcript_shelf",
      cid,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    const armorDb = path.join(
      cliBase,
      "conversation_vault",
      "pinned_conversations",
      "conversations",
      `${cid}.db`,
    );
    const vaultDb = path.join(cliBase, "conversation_vault", "conversations", `${cid}.db`);
    const [hasLiveDb, hasArmorDb, hasVaultDb, hasBrainTp, hasShelfTp] = await Promise.all([
      fileExists(dbPath),
      fileExists(armorDb),
      fileExists(vaultDb),
      fileExists(brainTp),
      fileExists(shelfTp),
    ]);
    // Do NOT copy standby-armored closed .db files back into live conversations/ during read-only
    // inspect (agy caps live conversations/ at ~500 and bulk-restoring 600+ triggers FIFO eviction).
    const hasDb = hasLiveDb || hasArmorDb || hasVaultDb;
    if (hasShelfTp) shelvedTranscriptCount += 1;
    if (!hasDb) {
      missingDbCount += 1;
      missingCids.push(cid);
    }
    if (!hasBrainTp && !hasShelfTp) {
      missingTranscriptCount += 1;
      missingTranscriptCids.push(cid);
    }
    if (hasDb && (hasBrainTp || hasShelfTp)) {
      healthyConversationsCount += 1;
    }
  }

  // 4. Resolve target agent for inspection / probe / heal
  const qWs = (input.workspaceId ?? "").trim();
  const qAgent = (input.agentId ?? "").trim();
  const qCid = (input.conversationId ?? "").trim();

  let matched =
    agentRecords.find(
      (x) =>
        (qCid && x.cid === qCid) ||
        (qAgent && (x.record.id === qAgent || (x.record.id ?? "").startsWith(qAgent))) ||
        (qWs &&
          (x.record.workspaceId === qWs ||
            (activeWsMap.get(x.record.workspaceId ?? "")?.name ?? "")
              .toLowerCase()
              .includes(qWs.toLowerCase()))),
    ) ??
    agentRecords.find((x) => activeWsMap.has(x.record.workspaceId ?? "")) ??
    agentRecords[0] ??
    null;

  // 5. If action === "heal", execute self-healing across local vault, GDrive restore, and antigravity-ops doctor --fix
  if (action === "heal") {
    const cidsToHeal = new Set<string>([
      ...missingCids.slice(0, 25),
      ...missingTranscriptCids.slice(0, 25),
    ]);
    if (matched?.cid) cidsToHeal.add(matched.cid);
    if (qCid && /^[A-Za-z0-9-]+$/.test(qCid)) cidsToHeal.add(qCid);

    for (const cid of cidsToHeal) {
      const targetDb = path.join(cliBase, "conversations", `${cid}.db`);
      const brainLogs = path.join(cliBase, "brain", cid, ".system_generated", "logs");
      const shelfLogs = path.join(
        cliBase,
        "conversation_vault",
        "transcript_shelf",
        cid,
        ".system_generated",
        "logs",
      );
      const hasAnyTp =
        (await fileExists(path.join(brainLogs, "transcript.jsonl"))) ||
        (await fileExists(path.join(shelfLogs, "transcript.jsonl")));
      if (!(await fileExists(targetDb)) || !hasAnyTp) {
        const localCandidates = [
          path.join(
            cliBase,
            "conversation_vault",
            "pinned_conversations",
            "conversations",
            `${cid}.db`,
          ),
          path.join(cliBase, "conversation_vault", "conversations", `${cid}.db`),
          path.join(home, ".gemini", "antigravity", "conversations", `${cid}.db`),
        ];
        let copied = await fileExists(targetDb);
        if (!copied) {
          for (const cand of localCandidates) {
            if (await fileExists(cand)) {
              await fs.mkdir(path.dirname(targetDb), { recursive: true });
              await fs.copyFile(cand, targetDb);
              actionsTaken.push(`Restored ${cid.slice(0, 8)}.db from local vault armor`);
              copied = true;
              break;
            }
          }
        }
        if ((!copied || !hasAnyTp) && (await fileExists(WEBHOOK_HUB_BIN))) {
          try {
            await execCommand(
              WEBHOOK_HUB_BIN,
              ["antigravity", "restore", cid, "--root", "cli"],
              { timeout: 45_000 },
            );
            if (await fileExists(path.join(brainLogs, "transcript.jsonl"))) {
              actionsTaken.push(`Restored ${cid.slice(0, 8)} from vault/FTS recovery`);
            }
          } catch {
            // Continue
          }
        }
      }

      // Ensure transcript_shelf copy is also mirrored into brain/<cid>/.system_generated/logs/
      if (
        !(await fileExists(path.join(brainLogs, "transcript.jsonl"))) &&
        (await fileExists(path.join(shelfLogs, "transcript.jsonl")))
      ) {
        await fs.mkdir(brainLogs, { recursive: true });
        await fs.copyFile(
          path.join(shelfLogs, "transcript.jsonl"),
          path.join(brainLogs, "transcript.jsonl"),
        );
        if (await fileExists(path.join(shelfLogs, "transcript_full.jsonl"))) {
          await fs.copyFile(
            path.join(shelfLogs, "transcript_full.jsonl"),
            path.join(brainLogs, "transcript_full.jsonl"),
          );
        }
        actionsTaken.push(`Synced shelved transcript.jsonl for ${cid.slice(0, 8)}`);
      }
    }

    // Run antigravity-ops red-dot --apply, slash sync & doctor --fix (with VEC_PASEO_NO_RESTART=1) in
    // the background. Run inline they took up to ~100 s against the 30 s plugin RPC deadline, so the
    // Heal History button always timed out and never clicked Retry, even though the vault restore above
    // had already worked (measured 2026-11-22). The 5-min guard runs the doctor anyway.
    if (!process.env.NODE_TEST_CONTEXT && (await fileExists(ANTIGRAVITY_OPS_BIN))) {
      const maintStamp = path.join(paseoDir, "vec-patches", ".history_heal_maint_stamp");
      let recentlyQueued = false;
      try {
        recentlyQueued = Date.now() - (await fs.stat(maintStamp)).mtimeMs < 5 * 60_000;
      } catch {
        recentlyQueued = false;
      }
      if (recentlyQueued) {
        actionsTaken.push("Background maintenance (red-dot / slash sync / doctor --fix) already queued in the last 5 min");
      } else {
        try {
          await fs.mkdir(path.dirname(maintStamp), { recursive: true });
          await fs.writeFile(maintStamp, String(Date.now()), "utf8");
          const { spawn } = require("node:child_process") as typeof import("node:child_process");
          const child = spawn(
            "/bin/sh",
            ["-c", 'ops="$1"; "$ops" red-dot --apply; "$ops" slash sync --json; "$ops" doctor --fix', "sh", ANTIGRAVITY_OPS_BIN],
            { detached: true, stdio: "ignore", env: { ...process.env, VEC_PASEO_NO_RESTART: "1", VEC_IN_DOCTOR: "1" } },
          );
          child.unref();
          actionsTaken.push("Queued background maintenance: red-dot --apply, slash sync, doctor --fix");
        } catch {
          // fail-open: the 5-min guard runs the doctor anyway
        }
      }
    }
  }

  let slashProbeDetail = "";
  if (qWs.includes("/") && (await fileExists(ANTIGRAVITY_OPS_BIN))) {
    try {
      const slashRes = await execCommand(
        ANTIGRAVITY_OPS_BIN,
        ["slash", "test", qWs, "--json"],
        { timeout: 15_000, env: { ...process.env, VEC_PASEO_NO_RESTART: "1" } },
      );
      const parsedSlash = JSON.parse(slashRes.stdout || "{}") as {
        summary?: { total_advertised?: number; inline_autocomplete_count?: number };
        dry_run?: { detected_tokens?: string[]; expanded_count?: number; total_injected_chars?: number };
      };
      const adv = parsedSlash.summary?.total_advertised ?? 0;
      const inl = parsedSlash.summary?.inline_autocomplete_count ?? 0;
      const toks = (parsedSlash.dry_run?.detected_tokens ?? []).join(", ");
      const exp = parsedSlash.dry_run?.expanded_count ?? 0;
      const chars = parsedSlash.dry_run?.total_injected_chars ?? 0;
      slashProbeDetail = ` · slashProbe=[${toks} -> ${exp} expanded (${chars} chars) | catalog=${adv} (${inl} inline)]`;
      actionsTaken.push(
        `Slash Skill Dry-Run: ${toks || "(none)"} -> ${exp} expanded (${chars} chars injected, ${adv} skills in catalog)`,
      );
    } catch {
      // Ignore
    }
  }

  // Handle explicit user-space overlay sync / reset actions
  if (
    (action === "sync_overlay" || action === "reset_overlay") &&
    (await fileExists(ANTIGRAVITY_OPS_BIN))
  ) {
    try {
      const subCmd = action === "reset_overlay" ? "reset" : "sync";
      const ovRes = await execCommand(
        ANTIGRAVITY_OPS_BIN,
        ["paseo-overlay", subCmd, "--json"],
        { timeout: 60_000, env: { ...process.env, VEC_PASEO_NO_RESTART: "1" } },
      );
      const parsedOv = JSON.parse(ovRes.stdout || "{}") as {
        actions?: string[];
        issues?: string[];
        runtime?: { runtimeRedirected?: boolean; supervisorIsElectron?: boolean };
      };
      if (Array.isArray(parsedOv.actions)) {
        actionsTaken.push(...parsedOv.actions.slice(0, 8));
      }
      if (Array.isArray(parsedOv.issues) && parsedOv.issues.length > 0) {
        actionsTaken.push(`Overlay issues: ${parsedOv.issues.join("; ")}`);
      }
      if (
        !process.env.NODE_TEST_CONTEXT &&
        (!parsedOv.runtime?.runtimeRedirected || parsedOv.runtime?.supervisorIsElectron)
      ) {
        const { spawn } = await import("node:child_process");
        const timer = setTimeout(() => {
          try {
            const child = spawn(ANTIGRAVITY_OPS_BIN, ["paseo-overlay", "sync"], {
              detached: true,
              stdio: "ignore",
              env: { ...process.env, VEC_IN_DOCTOR: "1" },
            });
            child.unref();
          } catch {
            // ignore
          }
        }, 800);
        timer.unref?.();
        actionsTaken.push("Scheduled idle-guarded daemon reload onto overlay runtime");
      }
    } catch (err) {
      actionsTaken.push(
        `Overlay ${action} error: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  let overlayProbe: { ok: boolean; summary: string } | null = null;
  if (
    action === "probe" &&
    (input.workspaceId === "overlay" || (!input.workspaceId && !input.conversationId)) &&
    (await fileExists(ANTIGRAVITY_OPS_BIN))
  ) {
    try {
      const probeRes = await execCommand(
        ANTIGRAVITY_OPS_BIN,
        ["paseo-overlay", "probe", "--json"],
        { timeout: 20_000, env: { ...process.env, VEC_PASEO_NO_RESTART: "1" } },
      );
      const parsedProbe = JSON.parse(probeRes.stdout || "{}") as {
        ok?: boolean;
        resolvedRoot?: string;
        builtinCount?: number;
        scrubbedNodeOptions?: string;
        receiptVersion?: string;
        error?: string;
      };
      overlayProbe = {
        ok: parsedProbe.ok === true,
        summary: parsedProbe.ok
          ? `root=${parsedProbe.resolvedRoot ?? "?"} · builtins=${parsedProbe.builtinCount ?? 0} · ver=${parsedProbe.receiptVersion ?? "?"} · node_options_scrubbed=${!(parsedProbe.scrubbedNodeOptions || "").includes("paseo-builtin-redirect")}`
          : String(parsedProbe.error || probeRes.stderr || "probe failed").slice(0, 220),
      };
    } catch (err) {
      overlayProbe = {
        ok: false,
        summary: err instanceof Error ? err.message : String(err),
      };
    }
  }

  let rewindNeedsRestart = false;
  if (action === "toggle_rewind" && (await fileExists(ANTIGRAVITY_OPS_BIN))) {
    const mode = input.rewindMode ?? "reset";
    try {
      const rwRes = await execCommand(
        ANTIGRAVITY_OPS_BIN,
        ["conversation", "config", "--rewind", mode, "--json"],
        { timeout: 30_000, env: { ...process.env, VEC_PASEO_NO_RESTART: "1" } },
      );
      const parsedRw = JSON.parse(rwRes.stdout || "{}") as {
        rewind?: string;
        needs_restart?: boolean;
        actions?: string[];
        issues?: string[];
      };
      rewindNeedsRestart = parsedRw.needs_restart === true;
      actionsTaken.push(`Set Antigravity ACP rewind=${parsedRw.rewind ?? mode}`);
      if (Array.isArray(parsedRw.actions)) {
        actionsTaken.push(...parsedRw.actions.slice(0, 4));
      }
      if (Array.isArray(parsedRw.issues) && parsedRw.issues.length > 0) {
        actionsTaken.push(`Rewind config issues: ${parsedRw.issues.join("; ")}`);
      }
    } catch (err) {
      actionsTaken.push(
        `Rewind toggle error: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // Re-evaluate session patches & target agent after potential heal / toggle
  const sessionPatches = await inspectSessionPatchFiles();
  const targetCidForRewind =
    (qCid && /^[A-Za-z0-9-]+$/.test(qCid) ? qCid : null) ?? matched?.cid ?? null;
  const rewindStatus = await inspectAntigravityRewindStatus({
    homeDir: home,
    cliBase,
    overlayDir: sessionPatches.updateSurvival?.overlayDir ?? null,
    targetConversationId: targetCidForRewind,
    probePoints: action === "probe_rewind" || action === "probe",
    needsRestart: rewindNeedsRestart,
  });
  let targetReceipt: AgentHistoryTargetReceipt | null = null;
  if (matched) {
    if (action === "heal") {
      try {
        matched.record = JSON.parse(await fs.readFile(matched.filePath, "utf8")) as RawAgentRecord;
      } catch {
        // Keep in-memory record if re-read fails
      }
    }
    const cid = matched.cid;
    const wsId = matched.record.workspaceId ?? null;
    const wsObj = wsId ? activeWsMap.get(wsId) : undefined;
    const dbPath = path.join(cliBase, "conversations", `${cid}.db`);
    const brainTp = path.join(
      cliBase,
      "brain",
      cid,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    const shelfTp = path.join(
      cliBase,
      "conversation_vault",
      "transcript_shelf",
      cid,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    const [dbExists, dbBytes, brainTranscriptExists, shelfTranscriptExists] =
      await Promise.all([
        fileExists(dbPath),
        fileSize(dbPath),
        fileExists(brainTp),
        fileExists(shelfTp),
      ]);
    let transcriptLines = 0;
    const tpToRead = brainTranscriptExists ? brainTp : shelfTranscriptExists ? shelfTp : null;
    if (tpToRead) {
      try {
        const rawTp = await fs.readFile(tpToRead, "utf8");
        transcriptLines = rawTp.split("\n").filter((l) => l.trim().length > 0).length;
      } catch {
        transcriptLines = 0;
      }
    }
    const hasUnreadErrorDot =
      matched.record.lastStatus === "error" ||
      (matched.record.requiresAttention === true && matched.record.attentionReason === "error");
    const healable = !dbExists || !brainTranscriptExists || !sessionPatches.ok || hasUnreadErrorDot;
    const rawStatus = matched.record.lastStatus ?? "idle";
    targetReceipt = {
      workspaceId: wsId,
      workspaceName: (wsObj?.title ?? wsObj?.name ?? matched.record.title ?? null) as
        | string
        | null,
      agentId: matched.record.id ?? null,
      conversationId: cid,
      status:
        hasUnreadErrorDot && rawStatus !== "error" ? `${rawStatus} (red-dot:error)` : rawStatus,
      lastError: matched.record.lastError ?? null,
      dbExists,
      dbSizeFormatted: formatBytes(dbBytes),
      brainTranscriptExists,
      shelfTranscriptExists,
      transcriptLines,
      healable,
      healed:
        action === "heal" &&
        dbExists &&
        (brainTranscriptExists || shelfTranscriptExists) &&
        !hasUnreadErrorDot,
      detail: `db=${dbExists ? formatBytes(dbBytes) : "MISSING"} · brain_tp=${
        brainTranscriptExists ? "OK" : "MISSING"
      } · shelf_tp=${shelfTranscriptExists ? "OK" : "MISSING"} · lines=${transcriptLines} · red_dot=${
        hasUnreadErrorDot ? "UNREAD_ERROR" : "CLEAR"
      }${slashProbeDetail}`,
    };
  }

  const durationMs = Date.now() - startMs;
  const ok =
    sessionPatches.ok &&
    (targetReceipt
      ? targetReceipt.dbExists &&
        (targetReceipt.brainTranscriptExists || targetReceipt.shelfTranscriptExists)
      : missingDbCount === 0);

  const message =
    action === "heal"
      ? `Self-healed Agent History (${actionsTaken.length} actions) · Patches=${sessionPatches.details}`
      : action === "probe_rewind" || action === "toggle_rewind"
        ? `Conversation Rewind: ${rewindStatus.summary}`
        : `Agent History Reconciler: ${healthyConversationsCount}/${antigravityAgentsCount} active workspaces healthy · ${sessionPatches.details}`;

  return {
    ok,
    action,
    sessionPatches,
    overlayProbe,
    rewindStatus,
    vaultStats: {
      activeWorkspacesCount: activeWsMap.size,
      antigravityAgentsCount,
      healthyConversationsCount,
      missingDbCount,
      missingTranscriptCount,
      shelvedTranscriptCount,
    },
    targetAgent: targetReceipt,
    actionsTaken,
    message,
    durationMs,
    recentActions: getRecentActionLogs().slice(0, 8),
  };
}

function normalizePaseoRecoveryAgentItem(raw: unknown): PaseoRecoveryAgentItem | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const agentId = typeof r.agentId === "string" ? r.agentId : "";
  if (!agentId) return null;
  const qcRaw =
    r.quotaCooldown && typeof r.quotaCooldown === "object"
      ? (r.quotaCooldown as Record<string, unknown>)
      : null;
  return {
    agentId,
    provider: typeof r.provider === "string" ? r.provider : "antigravity",
    workspaceId: typeof r.workspaceId === "string" ? r.workspaceId : null,
    title: typeof r.title === "string" ? r.title : "(untitled)",
    cwd: typeof r.cwd === "string" ? r.cwd : null,
    status: typeof r.status === "string" ? r.status : "unknown",
    persistedStatus: typeof r.persistedStatus === "string" ? r.persistedStatus : null,
    conversationId: typeof r.conversationId === "string" ? r.conversationId : "",
    turnState: typeof r.turnState === "string" ? r.turnState : null,
    epochs: typeof r.epochs === "number" && Number.isFinite(r.epochs) ? r.epochs : 1,
    totalSteps: typeof r.totalSteps === "number" && Number.isFinite(r.totalSteps) ? r.totalSteps : 0,
    lastStepIndex:
      typeof r.lastStepIndex === "number" && Number.isFinite(r.lastStepIndex) ? r.lastStepIndex : 0,
    lastStepType: typeof r.lastStepType === "string" ? r.lastStepType : String(r.turnState ?? ""),
    shellCallsInTurn:
      typeof r.shellCallsInTurn === "number" && Number.isFinite(r.shellCallsInTurn)
        ? r.shellCallsInTurn
        : 0,
    otherToolCallsInTurn:
      typeof r.otherToolCallsInTurn === "number" && Number.isFinite(r.otherToolCallsInTurn)
        ? r.otherToolCallsInTurn
        : 0,
    toolSummary: typeof r.toolSummary === "string" ? r.toolSummary : "",
    wasStartupRecoveryFailed: Boolean(r.wasStartupRecoveryFailed),
    lastErrorText: typeof r.lastErrorText === "string" ? r.lastErrorText : null,
    ageHours: typeof r.ageHours === "number" && Number.isFinite(r.ageHours) ? r.ageHours : 0,
    classification: typeof r.classification === "string" ? r.classification : "UNKNOWN",
    needsPullUp: Boolean(r.needsPullUp),
    reason: typeof r.reason === "string" ? r.reason : "",
    attemptsAtCurrentStep:
      typeof r.attemptsAtCurrentStep === "number" && Number.isFinite(r.attemptsAtCurrentStep)
        ? r.attemptsAtCurrentStep
        : 0,
    healed: Boolean(r.healed),
    unstuck: Boolean(r.unstuck),
    healError: typeof r.healError === "string" ? r.healError : null,
    quotaCooldown: qcRaw
      ? {
          waitSecs: typeof qcRaw.waitSecs === "number" && Number.isFinite(qcRaw.waitSecs) ? qcRaw.waitSecs : null,
          remainingSecs:
            typeof qcRaw.remainingSecs === "number" && Number.isFinite(qcRaw.remainingSecs)
              ? qcRaw.remainingSecs
              : null,
          resumeAt: typeof qcRaw.resumeAt === "string" ? qcRaw.resumeAt : null,
          deferred: Boolean(qcRaw.deferred),
        }
      : null,
    stuckDeferredTool:
      r.stuckDeferredTool && typeof r.stuckDeferredTool === "object"
        ? (() => {
            const sd = r.stuckDeferredTool as Record<string, unknown>;
            const openTools = Array.isArray(sd.openTools)
              ? (sd.openTools as Array<Record<string, unknown>>).map((t) => ({
                  stepIndex: Number(t.stepIndex ?? 0),
                  name: String(t.name ?? "run_command"),
                  commandPreview: String(t.commandPreview ?? ""),
                  ageSecs: Number(t.ageSecs ?? 0),
                }))
              : [];
            const childPids = Array.isArray(sd.childPids)
              ? (sd.childPids as Array<Record<string, unknown>>).map((cp) => ({
                  pid: Number(cp.pid ?? 0),
                  parentAgyPid: typeof cp.parentAgyPid === "number" ? cp.parentAgyPid : undefined,
                  etime: String(cp.etime ?? ""),
                  ageSecs: typeof cp.ageSecs === "number" ? cp.ageSecs : undefined,
                  rssMb: typeof cp.rssMb === "number" ? cp.rssMb : undefined,
                  command: String(cp.command ?? ""),
                }))
              : [];
            return {
              stuck: Boolean(sd.stuck),
              autoSettleEligible: Boolean(sd.autoSettleEligible),
              idleSinceReplySecs: Number(sd.idleSinceReplySecs ?? 0),
              openTools,
              childPids,
            };
          })()
        : null,
  };
}

export async function handleManageRelayHealth(
  input: RpcInput<typeof manageRelayHealthRpc>,
  _context: PluginHandlerContext,
) {
  const startMs = Date.now();
  const action = input.action ?? "status";
  const args = ["relay", action, "--json"];
  try {
    let stdoutText = "";
    try {
      const res = await execCommand(ANTIGRAVITY_OPS_BIN, args, {
        timeout: action === "probe" ? 30_000 : 20_000,
        env: { ...process.env, VEC_PASEO_NO_RESTART: "1" },
      });
      stdoutText = res.stdout || "";
    } catch (execErr) {
      const maybeStdout = (execErr as { stdout?: string })?.stdout ?? "";
      if (maybeStdout.trim().startsWith("{")) {
        stdoutText = maybeStdout;
      } else {
        throw execErr;
      }
    }
    const parsed = JSON.parse(stdoutText || "{}") as Record<string, unknown>;
    const durationMs = Date.now() - startMs;
    const badTimelines: BadTimelineEntry[] = Array.isArray(parsed.badTimelines)
      ? parsed.badTimelines
          .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"))
          .map((x) => ({
            id: String(x.id ?? ""),
            status: String(x.status ?? "unknown"),
            provider: String(x.provider ?? "unknown"),
            title: String(x.title ?? ""),
            error: String(x.error ?? ""),
          }))
      : [];
    return {
      ok: Boolean(parsed.ok),
      action,
      relayOk: Boolean(parsed.relayOk ?? true),
      relayEnabled: Boolean(parsed.relayEnabled ?? true),
      controlState: String(parsed.controlState ?? "unknown"),
      clashRoute: String(parsed.clashRoute ?? "unverified"),
      lastMobileClientId:
        typeof parsed.lastMobileClientId === "string" ? parsed.lastMobileClientId : null,
      lastMobileHelloAt:
        typeof parsed.lastMobileHelloAt === "string" ? parsed.lastMobileHelloAt : null,
      recentRelayErrors15m: Number(parsed.recentRelayErrors15m ?? 0),
      recentLeaseDrops15m: Number(parsed.recentLeaseDrops15m ?? 0),
      checkedTimelines: Number(parsed.checkedTimelines ?? 0),
      badTimelines,
      e2eeOk: typeof parsed.e2eeOk === "boolean" ? parsed.e2eeOk : null,
      e2eeConnectMs: typeof parsed.e2eeConnectMs === "number" ? parsed.e2eeConnectMs : null,
      e2eeStatusMs: typeof parsed.e2eeStatusMs === "number" ? parsed.e2eeStatusMs : null,
      e2eeError: typeof parsed.e2eeError === "string" ? parsed.e2eeError : null,
      actions: Array.isArray(parsed.actions) ? parsed.actions.map(String) : [],
      issues: Array.isArray(parsed.issues) ? parsed.issues.map(String) : [],
      details: String(parsed.details ?? ""),
      message: String(parsed.message ?? parsed.details ?? ""),
      durationMs,
    };
  } catch (err) {
    const durationMs = Date.now() - startMs;
    const errMsg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      action,
      relayOk: false,
      relayEnabled: true,
      controlState: "error",
      clashRoute: "unverified",
      lastMobileClientId: null,
      lastMobileHelloAt: null,
      recentRelayErrors15m: 0,
      recentLeaseDrops15m: 0,
      checkedTimelines: 0,
      badTimelines: [] as BadTimelineEntry[],
      e2eeOk: null,
      e2eeConnectMs: null,
      e2eeStatusMs: null,
      e2eeError: errMsg,
      actions: [] as string[],
      issues: [errMsg],
      details: errMsg,
      message: errMsg,
      durationMs,
    };
  }
}

export async function handleManageHarnessCatalogs(
  input: RpcInput<typeof manageHarnessCatalogsRpc>,
  _context: PluginHandlerContext,
  deps?: { exec?: (args: string[]) => Promise<{ stdout: string; stderr?: string }> },
) {
  const startMs = Date.now();
  const action = input.action ?? "status";
  const cliAction = action === "enable_paid_routes" ? "enable-paid" : action;
  const args = ["catalog", cliAction, "--json"];
  try {
    let stdoutText = "";
    try {
      const res = deps?.exec
        ? await deps.exec(args)
        : await execCommand(ANTIGRAVITY_OPS_BIN, args, {
            timeout: 35_000,
            env: { ...process.env, VEC_PASEO_NO_RESTART: "1" },
          });
      stdoutText = res.stdout || "";
    } catch (execErr) {
      const maybeStdout = (execErr as { stdout?: string })?.stdout ?? "";
      if (maybeStdout.trim().startsWith("{")) {
        stdoutText = maybeStdout;
      } else {
        throw execErr;
      }
    }
    const parsed = JSON.parse(stdoutText || "{}") as Record<string, unknown>;
    const agObj = (parsed.antigravity ?? {}) as Record<string, unknown>;
    const harnessesMap = (parsed.harnesses ?? {}) as Record<string, Record<string, unknown>>;
    const harnesses = Object.entries(harnessesMap).map(([prov, hv]) => {
      const rawLabelDrift = Array.isArray(hv?.label_drift_in_paseo)
        ? (hv.label_drift_in_paseo as Array<Record<string, unknown>>)
        : [];
      return {
        provider: prov,
        paseoModelCount: Number(hv?.paseo_model_count ?? 0),
        upstreamCount: typeof hv?.upstream_count === "number" ? hv.upstream_count : null,
        inSync: Boolean(hv?.in_sync),
        topModels: Array.isArray(hv?.paseo_top_models) ? hv.paseo_top_models.map(String) : [],
        missingInPaseo: Array.isArray(hv?.missing_in_paseo) ? hv.missing_in_paseo.map(String) : [],
        labelDrift: rawLabelDrift
          .filter((item) => item && typeof item.id === "string")
          .map((item) => ({
            id: String(item.id),
            paseo: String(item.paseo ?? ""),
            desired: String(item.desired ?? ""),
          })),
        orderDrift: Boolean(hv?.order_drift_in_paseo),
      };
    });
    const rawPaidDisabled = Array.isArray(parsed.paid_proxy_disabled_accounts)
      ? (parsed.paid_proxy_disabled_accounts as Array<Record<string, unknown>>)
      : [];
    const paidProxyDisabledAccounts = rawPaidDisabled.map((item) => ({
      email: String(item?.email ?? ""),
      tier: String(item?.tier ?? ""),
      reason: String(item?.reason ?? "manual"),
      geminiPct: Number(item?.gemini_pct ?? 0),
      claudePct: Number(item?.claude_pct ?? 0),
    }));
    const actions = Array.isArray(parsed.actions) ? parsed.actions.map(String) : [];
    const issues = Array.isArray(parsed.issues) ? parsed.issues.map(String) : [];
    const agModels = Array.isArray(agObj.models) ? agObj.models.length : 0;
    const readyModelCount =
      typeof agObj.ready_models_count === "number" ? agObj.ready_models_count : agModels;
    const exhaustedModelCount =
      typeof agObj.exhausted_models_count === "number" ? agObj.exhausted_models_count : 0;
    const nativeIds = Array.isArray(agObj.native_ids) ? agObj.native_ids.length : 0;
    const bridgeIds = Array.isArray(agObj.non_native_ids) ? agObj.non_native_ids.length : 0;
    const catalogSource = typeof agObj.catalog_source === "string" ? agObj.catalog_source : "";
    const agyCliVersion = typeof agObj.agy_cli_version === "string" ? agObj.agy_cli_version : null;
    const ok = Boolean(parsed.ok);
    const durationMs = Date.now() - startMs;
    const summaryMsg =
      actions[0] ||
      issues[0] ||
      (ok
        ? `Catalog synced (${harnesses.length} providers, ${agModels} Antigravity models)`
        : "Catalog drift detected");
    return {
      ok,
      action,
      catalogSignature: String(parsed.catalog_signature ?? ""),
      catalogSource,
      agyCliVersion,
      syncedAt: String(parsed.synced_at ?? new Date().toISOString()),
      antigravityTotal: agModels,
      readyModelCount,
      exhaustedModelCount,
      nativeEffortCount: nativeIds,
      bridgeCount: bridgeIds,
      paidProxyDisabledAccounts,
      harnesses,
      actions,
      issues,
      message: summaryMsg,
      durationMs,
    };
  } catch (err) {
    const durationMs = Date.now() - startMs;
    const errMsg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      action,
      catalogSignature: "",
      catalogSource: "",
      agyCliVersion: null,
      syncedAt: new Date().toISOString(),
      antigravityTotal: 0,
      readyModelCount: 0,
      exhaustedModelCount: 0,
      nativeEffortCount: 0,
      bridgeCount: 0,
      paidProxyDisabledAccounts: [],
      harnesses: [],
      actions: [] as string[],
      issues: [errMsg],
      message: errMsg,
      durationMs,
    };
  }
}

export async function handleReconcilePaseoRecovery(
  input: RpcInput<typeof reconcilePaseoRecoveryRpc>,
  _context: PluginHandlerContext,
) {
  const startMs = Date.now();
  const action = input.action ?? "status";
  const args = ["paseo-recovery", action, "--json"];
  if (input.agentId && input.agentId.trim()) {
    args.push("--agent", input.agentId.trim());
  }
  if (typeof input.maxAgeHours === "number" && Number.isFinite(input.maxAgeHours)) {
    args.push("--max-age-hours", String(input.maxAgeHours));
  }
  if (input.prompt && input.prompt.trim()) {
    args.push("--prompt", input.prompt.trim());
  }
  if (input.deferredGuardMode) {
    args.push("--deferred-guard", input.deferredGuardMode);
  }
  if (typeof input.deferredNoticeSecs === "number" && Number.isFinite(input.deferredNoticeSecs)) {
    args.push("--notice-secs", String(Math.round(input.deferredNoticeSecs)));
  }
  if (typeof input.deferredSettleSecs === "number" && Number.isFinite(input.deferredSettleSecs)) {
    args.push("--settle-secs", String(Math.round(input.deferredSettleSecs)));
  }
  if (input.executorGuardMode) {
    args.push("--executor-guard", input.executorGuardMode);
  }
  if (typeof input.executorMaxRetries === "number" && Number.isFinite(input.executorMaxRetries)) {
    args.push("--executor-max-retries", String(Math.round(input.executorMaxRetries)));
  }
  if (typeof input.acpStartupTimeoutMs === "number" && Number.isFinite(input.acpStartupTimeoutMs)) {
    args.push("--acp-startup-timeout-ms", String(Math.round(input.acpStartupTimeoutMs)));
  }
  if (typeof input.acpInitRetries === "number" && Number.isFinite(input.acpInitRetries)) {
    args.push("--acp-init-retries", String(Math.round(input.acpInitRetries)));
  }
  if (typeof input.acpStatusCacheMs === "number" && Number.isFinite(input.acpStatusCacheMs)) {
    args.push("--acp-status-cache-ms", String(Math.round(input.acpStatusCacheMs)));
  }
  if (input.resetDeferredGuard) {
    args.push("--reset-deferred-guard");
  }

  try {
    let stdoutText = "";
    try {
      const res = await execCommand(ANTIGRAVITY_OPS_BIN, args, {
        timeout: action === "heal" || action === "unstick" ? 110_000 : action === "config" ? 20_000 : 75_000,
        env: { ...process.env, VEC_PASEO_NO_RESTART: "1" },
      });
      stdoutText = res.stdout || "";
    } catch (execErr) {
      const maybeStdout = (execErr as { stdout?: string })?.stdout ?? "";
      if (maybeStdout.trim().startsWith("{")) {
        stdoutText = maybeStdout;
      } else {
        throw execErr;
      }
    }
    const parsed = JSON.parse(stdoutText || "{}") as Record<string, unknown>;
    const durationMs = Date.now() - startMs;
    const ok = Boolean(parsed.ok);
    const interruptedCount = Number(parsed.interruptedCount ?? 0);
    const healedCount = Number(parsed.healedCount ?? 0);
    const stuckDeferredCount = Number(parsed.stuckDeferredCount ?? 0);
    const stuckRetryLoopCount = Number(parsed.stuckRetryLoopCount ?? 0);
    const unstuckCount = Number(parsed.unstuckCount ?? 0);
    const timelineDesyncCount = Number(parsed.timelineDesyncCount ?? 0);
    const timelineSyncedCount = Number(parsed.timelineSyncedCount ?? 0);
    const totalScanned = Number(parsed.totalScanned ?? 0);
    const dgRaw =
      parsed.deferredToolGuard && typeof parsed.deferredToolGuard === "object"
        ? (parsed.deferredToolGuard as Record<string, unknown>)
        : null;
    const rawMode = String(dgRaw?.mode ?? "on");
    const rawExecMode = String(dgRaw?.executorErrorMode ?? "on");
    const deferredToolGuard = dgRaw
      ? {
          mode: (rawMode === "notice" || rawMode === "off" ? rawMode : "on") as "on" | "notice" | "off",
          noticeSecs: Number(dgRaw.noticeSecs ?? 300),
          settleSecs: Number(dgRaw.settleSecs ?? 900),
          executorErrorMode: (
            rawExecMode === "fail" || rawExecMode === "notice" || rawExecMode === "off"
              ? rawExecMode
              : "on"
          ) as "on" | "fail" | "notice" | "off",
          executorErrorMaxRetries: Number(dgRaw.executorErrorMaxRetries ?? 2),
          source: String(dgRaw.source ?? "default"),
          overlayPatched: Boolean(dgRaw.overlayPatched),
          overlayDetails: String(dgRaw.overlayDetails ?? ""),
        }
      : null;
    const srRaw =
      parsed.acpStartupGuard && typeof parsed.acpStartupGuard === "object"
        ? (parsed.acpStartupGuard as Record<string, unknown>)
        : null;
    const acpStartupGuard = srRaw
      ? {
          startupTimeoutMs: Number(srRaw.startupTimeoutMs ?? 45_000),
          initRetries: Number(srRaw.initRetries ?? 1),
          statusCacheMs: Number(srRaw.statusCacheMs ?? 30_000),
          source: String(srRaw.source ?? "default"),
          overlayPatched: Boolean(srRaw.overlayPatched),
          overlayDetails: String(srRaw.overlayDetails ?? ""),
        }
      : null;
    const syncSuffix =
      timelineDesyncCount > 0 || timelineSyncedCount > 0
        ? ` · Timeline synced: ${timelineSyncedCount} (${timelineDesyncCount} pending)`
        : "";
    const stuckSuffix =
      stuckDeferredCount > 0 || unstuckCount > 0
        ? ` · Stuck deferred: ${stuckDeferredCount} (unstuck: ${unstuckCount})`
        : "";
    const message =
      action === "unstick"
        ? `Unstuck ${unstuckCount} stuck deferred-tool Paseo thread(s) (${stuckDeferredCount} remaining · ${totalScanned} scanned)`
        : action === "config"
          ? `Updated ACP guards: deferred=${deferredToolGuard?.mode ?? "on"} (${Math.round((deferredToolGuard?.noticeSecs ?? 300) / 60)}m/${Math.round((deferredToolGuard?.settleSecs ?? 900) / 60)}m), startup=${Math.round((acpStartupGuard?.startupTimeoutMs ?? 45_000) / 1000)}s (retry ${acpStartupGuard?.initRetries ?? 1}x, status cache ${Math.round((acpStartupGuard?.statusCacheMs ?? 30_000) / 1000)}s)`
          : action === "heal"
            ? `Auto-pulled up ${healedCount}/${interruptedCount} interrupted Paseo agent(s)${stuckSuffix}${syncSuffix} (${totalScanned} scanned)`
            : action === "reset"
              ? `Reset Paseo auto-pull-up circuit breaker (${totalScanned} active agents scanned)`
              : `Startup Recovery Reconciler: ${interruptedCount} interrupted · ${healedCount} healed${stuckSuffix}${syncSuffix} · ${totalScanned} scanned`;

    return {
      ok,
      action,
      resumeOnStartup: Boolean(parsed.resumeOnStartup ?? true),
      versionCacheOk: Boolean(parsed.versionCacheOk ?? true),
      catalogSingleflightOk: Boolean(parsed.catalogSingleflightOk ?? true),
      proxyHealthy: Boolean(parsed.proxyHealthy ?? true),
      daemonRunning: Boolean(parsed.daemonRunning ?? true),
      daemonStartupFailedCount: Number(parsed.daemonStartupFailedCount ?? 0),
      interruptedCount,
      healedCount,
      unhealedCount: Number(parsed.unhealedCount ?? 0),
      stuckDeferredCount,
      stuckRetryLoopCount,
      unstuckCount,
      deferredToolGuard,
      acpStartupGuard,
      timelineDesyncCount,
      timelineSyncedCount,
      transcriptStaleCount: Number(parsed.transcriptStaleCount ?? 0),
      quotaDeferredCount: Number(parsed.quotaDeferredCount ?? 0),
      circuitBreakerCount: Number(parsed.circuitBreakerCount ?? 0),
      totalScanned,
      ledgerQuality:
        parsed.ledgerQuality && typeof parsed.ledgerQuality === "object"
          ? {
              ok: Boolean((parsed.ledgerQuality as Record<string, unknown>).ok ?? true),
              hours: Number((parsed.ledgerQuality as Record<string, unknown>).hours ?? 24),
              guardPullups: Number((parsed.ledgerQuality as Record<string, unknown>).guardPullups ?? 0),
              guardFalseCount: Number((parsed.ledgerQuality as Record<string, unknown>).guardFalseCount ?? 0),
              hubPullups: Number((parsed.ledgerQuality as Record<string, unknown>).hubPullups ?? 0),
              hubFalseCount: Number((parsed.ledgerQuality as Record<string, unknown>).hubFalseCount ?? 0),
              issues: Array.isArray((parsed.ledgerQuality as Record<string, unknown>).issues)
                ? ((parsed.ledgerQuality as Record<string, unknown>).issues as string[])
                : [],
            }
          : null,
      agents: Array.isArray(parsed.agents)
        ? parsed.agents
            .slice(0, 20)
            .map(normalizePaseoRecoveryAgentItem)
            .filter((x): x is PaseoRecoveryAgentItem => x !== null)
        : [],
      interruptedAgents: Array.isArray(parsed.interruptedAgents)
        ? parsed.interruptedAgents
            .map(normalizePaseoRecoveryAgentItem)
            .filter((x): x is PaseoRecoveryAgentItem => x !== null)
        : [],
      healedAgents: Array.isArray(parsed.healedAgents)
        ? parsed.healedAgents
            .map(normalizePaseoRecoveryAgentItem)
            .filter((x): x is PaseoRecoveryAgentItem => x !== null)
        : [],
      actions: Array.isArray(parsed.actions) ? (parsed.actions as string[]) : [],
      issues: Array.isArray(parsed.issues) ? (parsed.issues as string[]) : [],
      message,
      durationMs,
    };
  } catch (err) {
    const durationMs = Date.now() - startMs;
    const errMsg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      action,
      resumeOnStartup: true,
      versionCacheOk: true,
      catalogSingleflightOk: true,
      proxyHealthy: false,
      daemonRunning: false,
      daemonStartupFailedCount: 0,
      interruptedCount: 0,
      healedCount: 0,
      unhealedCount: 0,
      stuckDeferredCount: 0,
      stuckRetryLoopCount: 0,
      unstuckCount: 0,
      deferredToolGuard: null,
      acpStartupGuard: null,
      circuitBreakerCount: 0,
      totalScanned: 0,
      agents: [] as PaseoRecoveryAgentItem[],
      interruptedAgents: [] as PaseoRecoveryAgentItem[],
      healedAgents: [] as PaseoRecoveryAgentItem[],
      actions: [] as string[],
      issues: [errMsg],
      message: `Paseo recovery reconciler failed: ${errMsg}`,
      durationMs,
    };
  }
}

export async function handleManageSlashSkills(
  input: RpcInput<typeof manageSlashSkillsRpc>,
  _context: PluginHandlerContext,
) {
  const startMs = Date.now();
  const action = input.action ?? "status";
  const args = ["slash", action, "--json"];
  if (input.samplePrompt && input.samplePrompt.trim()) {
    args.push(input.samplePrompt.trim());
  }
  if (input.slug && input.slug.trim()) {
    args.push("--slug", input.slug.trim());
  }
  if (input.category && input.category !== "all") {
    args.push("--category", input.category);
  }
  if (input.scope && input.scope !== "all") {
    args.push("--scope", input.scope);
  }
  if (input.query && input.query.trim()) {
    args.push("--query", input.query.trim());
  }
  if (input.cwd && input.cwd.trim()) {
    args.push("--cwd", input.cwd.trim());
  }
  if (typeof input.limit === "number" && Number.isFinite(input.limit)) {
    args.push("--limit", String(Math.min(1000, Math.max(1, Math.floor(input.limit)))));
  } else {
    args.push("--limit", "150");
  }

  try {
    const res = await execCommand(ANTIGRAVITY_OPS_BIN, args, {
      timeout: 35_000,
      env: { ...process.env, VEC_PASEO_NO_RESTART: "1" },
    });
    const parsed = JSON.parse(res.stdout || "{}") as Record<string, unknown>;
    const summary = (parsed.summary ?? {}) as Record<string, unknown>;
    const synced = (parsed.synced_skills ?? {}) as Record<string, unknown>;
    const counts = (parsed.customize_counts ?? {}) as Record<string, unknown>;
    const dryRun = (parsed.dry_run ?? {}) as Record<string, unknown>;
    const actions = Array.isArray(parsed.actions) ? (parsed.actions as string[]) : [];
    const totalAdvertised = Number(summary.total_advertised ?? 0);
    const inlineCount = Number(summary.inline_autocomplete_count ?? 0);
    const pinnedCount = Number(summary.pinned_count ?? 0);
    const durationMs = Date.now() - startMs;

    const message =
      actions.length > 0
        ? `Customize: ${actions.join(" · ")} (${totalAdvertised} active · ${pinnedCount} pinned)`
        : `Customize Inventory: ${totalAdvertised} slash commands & skills active (${inlineCount} inline /skill ready · ${pinnedCount} pinned)`;

    const clientBridge = (parsed.client_bridge ?? {}) as Record<string, unknown>;
    return {
      ok:
        Boolean(parsed.ok) ||
        (totalAdvertised > 0 && Boolean(clientBridge.ok ?? true)),
      action,
      slashCommandsMode: String(parsed.slash_commands_mode ?? "on"),
      configSource: String(parsed.config_source ?? "defaults"),
      pinnedSlashCommands: Array.isArray(parsed.pinned_slash_commands)
        ? (parsed.pinned_slash_commands as string[])
        : [],
      disabledSlashCommands: Array.isArray(parsed.disabled_slash_commands)
        ? (parsed.disabled_slash_commands as string[])
        : [],
      totalAdvertised,
      builtinCount: Number(summary.builtin_count ?? 12),
      skillCount: Number(summary.skill_count ?? 0),
      inlineAutocompleteCount: inlineCount,
      pinnedCount,
      disabledCount: Number(summary.disabled_count ?? 0),
      syncedSkillsCount: Number(synced.count ?? 0),
      syncedSkillsAllLinked: Boolean(synced.all_linked ?? true),
      customizeCounts: {
        all: Number(counts.all ?? 0),
        commands: Number(counts.commands ?? 0),
        skills: Number(counts.skills ?? 0),
        rules: Number(counts.rules ?? 0),
        subagents: Number(counts.subagents ?? 0),
        mcps: Number(counts.mcps ?? 0),
        plugins: Number(counts.plugins ?? 0),
        pinned: Number(counts.pinned ?? 0),
        disabled: Number(counts.disabled ?? 0),
        workspace: Number(counts.workspace ?? 0),
      },
      customizeItems: Array.isArray(parsed.customize_items)
        ? (parsed.customize_items.map((raw) => {
            const r = (raw ?? {}) as Record<string, unknown>;
            return {
              name: String(r.name ?? ""),
              category: String(r.category ?? "skills"),
              kind: String(r.kind ?? "skill"),
              scope: String(r.scope ?? "user"),
              source: String(r.source ?? "global"),
              path: typeof r.path === "string" ? r.path : null,
              description: String(r.description ?? ""),
              pinned: Boolean(r.pinned),
              enabled: Boolean(r.enabled ?? true),
              inline_autocomplete: Boolean(r.inline_autocomplete),
            };
          }) as CustomizeItem[])
        : [],
      dryRun: {
        samplePrompt: String(dryRun.sample_prompt ?? ""),
        detectedTokens: Array.isArray(dryRun.detected_tokens)
          ? (dryRun.detected_tokens as string[])
          : [],
        expandedCount: Number(dryRun.expanded_count ?? 0),
        totalInjectedChars: Number(dryRun.total_injected_chars ?? 0),
        budgetCapChars: Number(dryRun.budget_cap_chars ?? 48000),
        perSkillBudgetChars: Number(dryRun.per_skill_budget_chars ?? 6000),
        resolutions: Array.isArray(dryRun.resolutions)
          ? (dryRun.resolutions.map((raw) => {
              const r = (raw ?? {}) as Record<string, unknown>;
              return {
                token: String(r.token ?? ""),
                slug: String(r.slug ?? ""),
                status: String(r.status ?? ""),
                mode: String(r.mode ?? ""),
                path: typeof r.path === "string" ? r.path : null,
                injected_chars: Number(r.injected_chars ?? 0),
              };
            }) as SlashDryRunResolution[])
          : [],
      },
      actions,
      subharnessAutoSync: (() => {
        const sh = (parsed.subharness_auto_sync ?? null) as Record<string, unknown> | null;
        if (!sh || typeof sh !== "object") return undefined;
        return {
          ok: Boolean(sh.ok),
          catalogSignature:
            typeof sh.catalog_signature === "string" ? sh.catalog_signature : null,
          agyVersion: typeof sh.agy_version === "string" ? sh.agy_version : null,
          builtinSkillsCount: Number(sh.builtin_skills_count ?? 0),
          dynamicNativeCount: Number(sh.dynamic_native_count ?? 0),
          needsSync: Boolean(sh.needs_sync),
        };
      })(),
      message,
      durationMs,
    };
  } catch (err) {
    const durationMs = Date.now() - startMs;
    const errMsg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      action,
      slashCommandsMode: "on",
      configSource: "error",
      pinnedSlashCommands: [],
      disabledSlashCommands: [],
      totalAdvertised: 0,
      builtinCount: 0,
      skillCount: 0,
      inlineAutocompleteCount: 0,
      pinnedCount: 0,
      disabledCount: 0,
      syncedSkillsCount: 0,
      syncedSkillsAllLinked: false,
      customizeCounts: {
        all: 0,
        commands: 0,
        skills: 0,
        rules: 0,
        subagents: 0,
        mcps: 0,
        plugins: 0,
        pinned: 0,
        disabled: 0,
        workspace: 0,
      },
      customizeItems: [],
      dryRun: {
        samplePrompt: "",
        detectedTokens: [],
        expandedCount: 0,
        totalInjectedChars: 0,
        budgetCapChars: 48000,
        perSkillBudgetChars: 6000,
        resolutions: [],
      },
      actions: [],
      message: `Customize reconciler error: ${errMsg}`,
      durationMs,
    };
  }
}

const SLASH_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9_:-]{0,63}$/;
const DEFAULT_PINNED_SLASH = [
  "plan",
  "goal",
  "boost",
  "teamwork",
  "swarm",
  "council",
  "deepagent",
  "grill-me",
  "review",
  "compact",
  "run-workflow",
  "wheel-check",
  "ego-browser",
  "design-md",
  "page-md",
  "1password",
  "graphify",
  "model-intelligence",
  "paseo",
  "scheduled-task-rescheduler",
  "webhook-hub",
];

const CORE_SLASH_BUILTINS: Array<{
  name: string;
  description: string;
  argumentHint: string;
}> = [
  { name: "plan", description: "Plan implementation step-by-step before touching code", argumentHint: "[task]" },
  { name: "goal", description: "Run autonomously until the goal is verified complete", argumentHint: "<objective>" },
  { name: "boost", description: "Run on-demand multi-agent deep reasoning loops", argumentHint: "<task>" },
  { name: "teamwork", description: "Launch collaborative multi-agent teams for complex projects", argumentHint: "<task>" },
  { name: "swarm", description: "(Native) Run a multi-agent swarm with shared message board, roster & live graph", argumentHint: "<task>" },
  { name: "council", description: "Convene a 4-voice strategic council for high-stakes trade-off decisions", argumentHint: "<decision>" },
  { name: "deepagent", description: "Run deep experimental multi-step reasoning and verification", argumentHint: "<task>" },
  { name: "grill-me", description: "Interview you one question at a time to align on design decisions", argumentHint: "[task]" },
  { name: "browser", description: "Delegate web browsing and UI verification to the browser subagent", argumentHint: "<task>" },
  { name: "schedule", description: "Set a one-shot timer or recurring cron schedule", argumentHint: "<when> <task>" },
  { name: "learn", description: "Capture session corrections as persistent rules or skills", argumentHint: "[instruction]" },
  { name: "review", description: "Audit code changes, surface bugs, and verify correctness", argumentHint: "[target]" },
  { name: "compact", description: "Summarize conversation context to free up context window", argumentHint: "[optional focus or follow-up]" },
];

export function parseSkillFrontmatterMetaNode(
  rawText: string,
  fallbackName: string,
  defaultPrefix: "Invoke" | "Run" = "Invoke",
): { disabled: boolean; slug: string; description: string } {
  const clean = (rawText || "").replace(/^\uFEFF/, "");
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(clean);
  const fm = fmMatch ? fmMatch[1] : clean.slice(0, 2048);
  if (
    /^(?:disable-slash-command|disable_slash_command)\s*:\s*true\b/im.test(fm) ||
    /^(?:user-invocable|user_invocable)\s*:\s*false\b/im.test(fm)
  ) {
    return { disabled: true, slug: "", description: "" };
  }
  const fb = SLASH_SLUG_RE.test(fallbackName.trim()) ? fallbackName.trim().toLowerCase() : "";
  let slug = fb;
  if (fmMatch) {
    const nm = /^name\s*:\s*["']?([^\r\n"']+)["']?\s*$/im.exec(fm);
    if (nm) {
      const cand = nm[1].trim();
      if (SLASH_SLUG_RE.test(cand)) {
        slug = cand.toLowerCase();
      }
    }
  }
  let description = "";
  if (fmMatch) {
    const lines = fm.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const dm = /^description\s*:\s*(.*)$/i.exec(lines[i]);
      if (!dm) continue;
      const inlineVal = dm[1].trim();
      if (!inlineVal || /^[>|][-+]?\s*$/.test(inlineVal)) {
        const folded: string[] = [];
        for (let j = i + 1; j < lines.length; j += 1) {
          const sub = lines[j];
          if (/^[ \t]+\S/.test(sub)) {
            folded.push(sub.trim());
          } else if (sub.trim() === "" && folded.length > 0) {
            continue;
          } else {
            break;
          }
        }
        description = folded.join(" ").replace(/\s+/g, " ").trim();
      } else {
        description = inlineVal.replace(/^["']|["']$/g, "").replace(/\s+/g, " ").trim();
      }
      break;
    }
  }
  if (!description || /^[>|][-+]?$/.test(description)) {
    const labelSlug = slug || fb || fallbackName;
    description = defaultPrefix === "Run" ? `Run /${labelSlug} command` : `Invoke ${labelSlug} skill`;
  }
  return { disabled: false, slug, description: description.slice(0, 160) };
}

let cachedSlashAutocompleteSnap: {
  cacheKey: string;
  signature: string;
  pinnedSlashCommands: string[];
  disabledSlashCommands: string[];
  commands: SlashAutocompleteCatalogEntry[];
} | null = null;
let bgSubharnessSyncInFlight = false;
let lastBgSubharnessSyncAtMs = 0;

async function computeSlashAutocompleteSignatureAsync(
  home: string,
  cwd: string,
): Promise<{
  signature: string;
  needsBackgroundSync: boolean;
}> {
  const watchFiles = [
    path.join(home, ".config", "vec", "paseo-patches.json"),
    path.join(home, ".paseo", "vec-patches", "subharness-slash-cache.json"),
    path.join(home, ".gemini", "antigravity-cli", "builtin", ".checksum"),
    path.join(home, ".gemini", "antigravity", "builtin", ".checksum"),
    path.join(home, ".gemini", "config", "config.json"),
    path.join(home, ".codex", "skills", ".system", ".codex-system-skills.marker"),
    path.join(home, ".cursor", "skills-cursor", ".sync-manifest.json"),
    path.join(home, ".claude", "plugins", "installed_plugins.json"),
  ];
  const watchDirs = [
    path.join(home, ".agents", "skills"),
    path.join(home, ".agents", "skills", "synced", "subharness"),
    path.join(home, ".gemini", "config", "skills"),
    path.join(home, ".gemini", "antigravity-cli", "builtin", "skills"),
    path.join(home, ".gemini", "antigravity", "builtin", "skills"),
    path.join(home, ".gemini", "skills"),
    path.join(home, ".claude", "skills"),
    path.join(home, ".claude", "commands"),
    ...(cwd ? [path.join(cwd, ".agents", "skills"), path.join(cwd, ".claude", "skills")] : []),
  ];

  const [fileParts, dirParts] = await Promise.all([
    Promise.all(
      watchFiles.map(async (fp) => {
        try {
          const st = await fs.stat(fp);
          return `${Math.round(st.mtimeMs)}:${st.size}`;
        } catch {
          return "0";
        }
      }),
    ),
    Promise.all(
      watchDirs.map(async (dp) => {
        try {
          const st = await fs.stat(dp);
          return `${Math.round(st.mtimeMs)}`;
        } catch {
          return "0";
        }
      }),
    ),
  ]);

  let needsBackgroundSync = false;
  try {
    const cacheFile = path.join(home, ".paseo", "vec-patches", "subharness-slash-cache.json");
    const cliChecksumFile = path.join(home, ".gemini", "antigravity-cli", "builtin", ".checksum");
    const [hasCache, hasChecksum] = await Promise.all([
      fileExists(cacheFile),
      fileExists(cliChecksumFile),
    ]);
    if (!hasCache && hasChecksum) {
      needsBackgroundSync = true;
    } else if (hasCache && hasChecksum) {
      const [cacheDoc, liveChecksumRaw] = await Promise.all([
        readJsonFileCached<{ stamp?: { agy_cli_builtin_checksum?: string } }>(cacheFile, {
          statTtlMs: 2_000,
        }),
        fs.readFile(cliChecksumFile, "utf8"),
      ]);
      if (cacheDoc?.stamp?.agy_cli_builtin_checksum !== liveChecksumRaw.trim()) {
        needsBackgroundSync = true;
      }
    }
  } catch {
    // Ignore transient read errors
  }

  return {
    signature: [...fileParts, ...dirParts].join("|"),
    needsBackgroundSync,
  };
}

let slashCatalogInFlight = new Map<
  string,
  Promise<{
    unchanged: boolean;
    signature: string;
    pinnedSlashCommands: string[];
    disabledSlashCommands: string[];
    commands: SlashAutocompleteCatalogEntry[];
    needsBackgroundSync: boolean;
  }>
>();

export async function buildSlashAutocompleteCatalog(options?: {
  homeDir?: string;
  cwd?: string;
  knownSignature?: string;
}): Promise<{
  unchanged: boolean;
  signature: string;
  pinnedSlashCommands: string[];
  disabledSlashCommands: string[];
  commands: SlashAutocompleteCatalogEntry[];
  needsBackgroundSync: boolean;
}> {
  const home = options?.homeDir || os.homedir();
  const cwd = (options?.cwd || "").trim();
  const { signature, needsBackgroundSync } = await computeSlashAutocompleteSignatureAsync(home, cwd);
  const cacheKey = `${home}::${cwd}`;

  if (options?.knownSignature && options.knownSignature === signature) {
    return {
      unchanged: true,
      signature,
      pinnedSlashCommands: [],
      disabledSlashCommands: [],
      commands: [],
      needsBackgroundSync,
    };
  }

  if (
    cachedSlashAutocompleteSnap &&
    cachedSlashAutocompleteSnap.cacheKey === cacheKey &&
    cachedSlashAutocompleteSnap.signature === signature
  ) {
    return {
      unchanged: false,
      signature,
      pinnedSlashCommands: cachedSlashAutocompleteSnap.pinnedSlashCommands,
      disabledSlashCommands: cachedSlashAutocompleteSnap.disabledSlashCommands,
      commands: cachedSlashAutocompleteSnap.commands,
      needsBackgroundSync,
    };
  }

  const flightKey = `${cacheKey}::${signature}`;
  const existingFlight = slashCatalogInFlight.get(flightKey);
  if (existingFlight) return existingFlight;

  const work = (async () => {
    let pinnedList = [...DEFAULT_PINNED_SLASH];
    let disabledList: string[] = [];

    const patchCfgPath = path.join(home, ".config", "vec", "paseo-patches.json");
    const cacheFile = path.join(home, ".paseo", "vec-patches", "subharness-slash-cache.json");
    const cfgJson = path.join(home, ".gemini", "config", "config.json");
    const cpJson = path.join(home, ".claude", "plugins", "installed_plugins.json");

    const [patchDoc, cacheDoc, agyCfgDoc, cpDoc] = await Promise.all([
      readJsonFileCached<{ pinned_slash_commands?: unknown[]; disabled_slash_commands?: unknown[] }>(
        patchCfgPath,
        { statTtlMs: 2_000 },
      ),
      readJsonFileCached<{ agy_native_commands?: Array<{ name?: unknown; description?: unknown }> }>(
        cacheFile,
        { statTtlMs: 2_000 },
      ),
      readJsonFileCached<{ plugins?: Record<string, { enabled?: boolean }> }>(cfgJson, {
        statTtlMs: 2_000,
      }),
      readJsonFileCached<{ plugins?: Record<string, unknown> }>(cpJson, { statTtlMs: 2_000 }),
    ]);

    if (patchDoc) {
      if (Array.isArray(patchDoc.pinned_slash_commands)) {
        pinnedList = patchDoc.pinned_slash_commands
          .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
          .map((x) => x.trim().toLowerCase());
      }
      if (Array.isArray(patchDoc.disabled_slash_commands)) {
        disabledList = patchDoc.disabled_slash_commands
          .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
          .map((x) => x.trim().toLowerCase());
      }
    }

    const pinnedSet = new Set(pinnedList);
    const disabledSet = new Set(disabledList);
    const builtins = [...CORE_SLASH_BUILTINS];
    const builtinByName = new Map(builtins.map((b) => [b.name, b]));

    if (cacheDoc && Array.isArray(cacheDoc.agy_native_commands)) {
      for (const nc of cacheDoc.agy_native_commands) {
        const n = typeof nc?.name === "string" ? nc.name.trim().toLowerCase() : "";
        if (n && SLASH_SLUG_RE.test(n) && !builtinByName.has(n)) {
          const entry = {
            name: n,
            description:
              typeof nc.description === "string" && nc.description.trim()
                ? nc.description.trim().slice(0, 160)
                : `Run /${n} Antigravity command`,
            argumentHint: "[task]",
          };
          builtins.push(entry);
          builtinByName.set(n, entry);
        }
      }
    }

    const agyPluginPrefs: Record<string, { enabled?: boolean }> =
      agyCfgDoc?.plugins && typeof agyCfgDoc.plugins === "object" ? agyCfgDoc.plugins : {};

    const discovered = new Map<string, { name: string; description: string }>();
    const mdTasks: Array<{ mdPath: string; fallback: string; isCmd: boolean }> = [];

    const queueSkillDir = async (dirPath: string, isCmd = false, allowDotSystem = false): Promise<void> => {
      let entries: string[];
      try {
        entries = (await fs.readdir(dirPath)).sort();
      } catch {
        return;
      }
      for (const entry of entries.slice(0, 2000)) {
        if (entry.startsWith(".")) {
          if (allowDotSystem && entry === ".system") {
            await queueSkillDir(path.join(dirPath, ".system"), false, false);
          }
          continue;
        }
        if (isCmd) {
          if (entry.endsWith(".md")) {
            mdTasks.push({ mdPath: path.join(dirPath, entry), fallback: entry.slice(0, -3), isCmd: true });
          }
          continue;
        }
        if (entry === "synced") {
          let subDirs: string[] = [];
          try {
            subDirs = (await fs.readdir(path.join(dirPath, "synced"))).sort();
          } catch {
            subDirs = [];
          }
          for (const sub of subDirs) {
            if (!sub.startsWith(".")) {
              await queueSkillDir(path.join(dirPath, "synced", sub), false, false);
            }
          }
          continue;
        }
        mdTasks.push({ mdPath: path.join(dirPath, entry, "SKILL.md"), fallback: entry, isCmd: false });
      }
    };

    const queuePluginsRoot = async (pluginsRoot: string): Promise<void> => {
      let pNames: string[];
      try {
        pNames = (await fs.readdir(pluginsRoot)).sort();
      } catch {
        return;
      }
      for (const pName of pNames.slice(0, 300)) {
        if (pName.startsWith(".")) continue;
        const pDir = path.join(pluginsRoot, pName);
        const pref = agyPluginPrefs[pName];
        if (pref && pref.enabled === false) continue;
        if (!pref || typeof pref.enabled !== "boolean") {
          const pj = path.join(pDir, "plugin.json");
          const meta = await readJsonFileCached<{ disabled?: boolean }>(pj, { statTtlMs: 5_000 });
          if (meta?.disabled === true) continue;
        }
        await queueSkillDir(path.join(pDir, "skills"), false, false);
        mdTasks.push({ mdPath: path.join(pDir, "SKILL.md"), fallback: pName, isCmd: false });
      }
    };

    if (cwd) {
      let cur = path.resolve(cwd);
      const homeAbs = path.resolve(home);
      for (let d = 0; d < 3; d += 1) {
        if (!cur || cur === "/" || cur === homeAbs) break;
        await queueSkillDir(path.join(cur, ".agents", "skills"));
        await queueSkillDir(path.join(cur, ".agent", "skills"));
        await queueSkillDir(path.join(cur, "_agents", "skills"));
        await queueSkillDir(path.join(cur, ".gemini", "skills"));
        await queueSkillDir(path.join(cur, ".claude", "skills"));
        await queueSkillDir(path.join(cur, ".claude", "commands"), true);
        await queueSkillDir(path.join(cur, ".cursor", "skills"));
        await queueSkillDir(path.join(cur, ".codex", "skills"), false, true);
        await queuePluginsRoot(path.join(cur, ".agents", "plugins"));
        if (await fileExists(path.join(cur, ".git"))) break;
        const parent = path.dirname(cur);
        if (!parent || parent === cur || parent === homeAbs) break;
        cur = parent;
      }
    }

    await queueSkillDir(path.join(home, ".agents", "skills"));
    await queueSkillDir(path.join(home, ".gemini", "config", "skills"));
    await queueSkillDir(path.join(home, ".gemini", "antigravity-cli", "skills"));
    await queueSkillDir(path.join(home, ".gemini", "antigravity-cli", "builtin", "skills"));
    await queueSkillDir(path.join(home, ".gemini", "antigravity", "builtin", "skills"));
    await queueSkillDir(path.join(home, ".gemini", "antigravity-ide", "builtin", "skills"));
    await queueSkillDir(path.join(home, ".gemini", "antigravity", "skills"));
    await queueSkillDir(path.join(home, ".gemini", "skills"));
    await queueSkillDir(path.join(home, ".claude", "skills"));
    await queueSkillDir(path.join(home, ".claude", "commands"), true);
    await queueSkillDir(path.join(home, ".codex", "skills"), false, true);
    await queueSkillDir(path.join(home, ".cursor", "skills"));
    await queueSkillDir(path.join(home, ".cursor", "skills-cursor"));

    await queuePluginsRoot(path.join(home, ".gemini", "config", "plugins"));
    await queuePluginsRoot(path.join(home, ".agents", "plugins"));
    await queuePluginsRoot(path.join(home, ".gemini", "antigravity-cli", "builtin", "plugins"));
    await queuePluginsRoot(path.join(home, ".gemini", "antigravity", "builtin", "plugins"));

    if (cpDoc) {
      const cpMap =
        cpDoc.plugins && typeof cpDoc.plugins === "object"
          ? cpDoc.plugins
          : (cpDoc as Record<string, unknown>);
      for (const val of Object.values(cpMap || {})) {
        const records = Array.isArray(val) ? val : [val];
        for (const rec of records) {
          const ip = rec && typeof rec === "object" ? (rec as { installPath?: unknown }).installPath : null;
          if (typeof ip === "string" && ip.trim()) {
            await queueSkillDir(path.join(ip, "skills"), false, false);
            await queueSkillDir(path.join(ip, "commands"), true, false);
          }
        }
      }
    }

    // Read all frontmatter headers with bounded concurrency (preserves deterministic priority order)
    const parsedHeaders = await runWithConcurrency(mdTasks, 24, async ({ mdPath, fallback, isCmd }) => {
      let fh: fs.FileHandle | null = null;
      try {
        fh = await fs.open(mdPath, "r");
        const st = await fh.stat();
        if (!st.isFile() || st.size > 256 * 1024) return null;
        const buf = Buffer.allocUnsafe(Math.min(4096, st.size));
        const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
        const head = buf.subarray(0, bytesRead).toString("utf8");
        return parseSkillFrontmatterMetaNode(head, fallback, isCmd ? "Run" : "Invoke");
      } catch {
        return null;
      } finally {
        await fh?.close();
      }
    });

    for (const meta of parsedHeaders) {
      if (!meta || meta.disabled || !meta.slug || builtinByName.has(meta.slug) || discovered.has(meta.slug)) {
        continue;
      }
      discovered.set(meta.slug, { name: meta.slug, description: meta.description });
    }

    const ordered: SlashAutocompleteCatalogEntry[] = [];
    const emitted = new Set<string>();
    const pushSlug = (slug: string): void => {
      if (emitted.has(slug) || disabledSet.has(slug)) return;
      const b = builtinByName.get(slug);
      if (b) {
        emitted.add(slug);
        ordered.push({
          name: b.name,
          description: b.description,
          argumentHint: b.argumentHint,
          kind: "skill",
          pinned: pinnedSet.has(slug),
        });
        return;
      }
      const d = discovered.get(slug);
      if (d) {
        emitted.add(slug);
        ordered.push({
          name: d.name,
          description: d.description,
          argumentHint: "",
          kind: "skill",
          pinned: pinnedSet.has(slug),
        });
      }
    };

    for (const p of pinnedList) pushSlug(p);
    for (const b of builtins) pushSlug(b.name);
    for (const slug of discovered.keys()) pushSlug(slug);

    cachedSlashAutocompleteSnap = {
      cacheKey,
      signature,
      pinnedSlashCommands: pinnedList,
      disabledSlashCommands: disabledList,
      commands: ordered,
    };

    return {
      unchanged: false,
      signature,
      pinnedSlashCommands: pinnedList,
      disabledSlashCommands: disabledList,
      commands: ordered,
      needsBackgroundSync,
    };
  })().finally(() => {
    if (slashCatalogInFlight.get(flightKey) === work) {
      slashCatalogInFlight.delete(flightKey);
    }
  });

  slashCatalogInFlight.set(flightKey, work);
  return work;
}

export async function handleListSlashAutocompleteCatalog(
  input: RpcInput<typeof listSlashAutocompleteCatalogRpc>,
  _context: PluginHandlerContext,
) {
  const res = await buildSlashAutocompleteCatalog({
    knownSignature: input.knownSignature,
    cwd: input.cwd,
  });
  const now = Date.now();
  if (
    res.needsBackgroundSync &&
    !bgSubharnessSyncInFlight &&
    now - lastBgSubharnessSyncAtMs >= 60_000 &&
    (await fileExists(ANTIGRAVITY_OPS_BIN))
  ) {
    bgSubharnessSyncInFlight = true;
    lastBgSubharnessSyncAtMs = now;
    void execCommand(ANTIGRAVITY_OPS_BIN, ["slash", "sync", "--json"], {
      timeout: 30_000,
      env: { ...process.env, VEC_PASEO_NO_RESTART: "1" },
    })
      .catch(() => {})
      .finally(() => {
        bgSubharnessSyncInFlight = false;
      });
  }
  return {
    unchanged: res.unchanged,
    signature: res.signature,
    pinnedSlashCommands: res.pinnedSlashCommands,
    disabledSlashCommands: res.disabledSlashCommands,
    commands: res.commands,
  };
}

export async function handleManageWritebackHook(
  input: RpcInput<typeof manageWritebackHookRpc>,
  _context: PluginHandlerContext,
) {
  const startMs = Date.now();
  const action = input.action ?? "status";

  try {
    let statusRaw: Record<string, unknown> = {};
    let replayData: {
      conversationId: string;
      totalStopPoints: number;
      legacyV1BlockCount: number;
      v2BlockCount: number;
      falseBlocksEliminated: number;
      events: WritebackReplayEvent[];
    } | null = null;

    if (action === "tune") {
      const tuneArgs = ["writeback-hook", "tune", "--json"];
      if (typeof input.enabled === "boolean") {
        tuneArgs.push("--enabled", String(input.enabled));
      }
      if (typeof input.maxBlocksPerTurn === "number") {
        tuneArgs.push("--max-blocks-per-turn", String(input.maxBlocksPerTurn));
      }
      if (typeof input.requireFullyIdle === "boolean") {
        tuneArgs.push("--require-fully-idle", String(input.requireFullyIdle));
      }
      if (typeof input.transcriptTailFallback === "boolean") {
        tuneArgs.push("--transcript-tail-fallback", String(input.transcriptTailFallback));
      }
      const res = await execCommand(ANTIGRAVITY_OPS_BIN, tuneArgs, { timeout: 15_000 });
      statusRaw = JSON.parse(res.stdout || "{}") as Record<string, unknown>;
    } else if (action === "reset") {
      const resetArgs = ["writeback-hook", "reset", "--json"];
      if (input.clearMarkers !== false) {
        resetArgs.push("--clear-markers");
      }
      if (input.clearAudit) {
        resetArgs.push("--clear-audit");
      }
      const res = await execCommand(ANTIGRAVITY_OPS_BIN, resetArgs, { timeout: 15_000 });
      statusRaw = JSON.parse(res.stdout || "{}") as Record<string, unknown>;
    } else {
      const res = await execCommand(
        ANTIGRAVITY_OPS_BIN,
        ["writeback-hook", "status", "--json", "--limit", "30"],
        { timeout: 15_000 },
      );
      statusRaw = JSON.parse(res.stdout || "{}") as Record<string, unknown>;
    }

    if (action === "simulate" || (input.conversationId && input.conversationId.trim())) {
      const cid = (input.conversationId || "4886f126-34b5-4dea-b6dd-01685971fb77").trim();
      const simRes = await execCommand(
        ANTIGRAVITY_OPS_BIN,
        [
          "writeback-hook",
          "simulate",
          "--conversation-id",
          cid,
          "--replay-transcript",
          "--json",
        ],
        { timeout: 20_000 },
      );
      const simParsed = JSON.parse(simRes.stdout || "{}") as Record<string, unknown>;
      if (simParsed.mode === "replay_transcript") {
        const rawEvents = Array.isArray(simParsed.events) ? simParsed.events : [];
        replayData = {
          conversationId: String(simParsed.conversation_id ?? cid),
          totalStopPoints: Number(simParsed.total_stop_points ?? rawEvents.length),
          legacyV1BlockCount: Number(simParsed.legacy_v1_block_count ?? 0),
          v2BlockCount: Number(simParsed.v2_block_count ?? 0),
          falseBlocksEliminated: Number(simParsed.false_blocks_eliminated ?? 0),
          events: rawEvents.map((ev) => {
            const r = (ev ?? {}) as Record<string, unknown>;
            return {
              line: Number(r.line ?? 0),
              stepIndex: typeof r.step_index === "number" ? r.step_index : null,
              fullyIdle: Boolean(r.fully_idle ?? true),
              executionNum: Number(r.execution_num ?? 1),
              hasWritebackLine: Boolean(r.has_writeback_line ?? false),
              recordedHookBlockedInTranscript: Boolean(
                r.recorded_hook_blocked_in_transcript ?? false,
              ),
              legacyV1Decision: String(r.legacy_v1_decision ?? "allow"),
              legacyV1Reason: String(r.legacy_v1_reason ?? ""),
              v2Decision: String(r.v2_decision ?? "allow"),
              v2Reason: String(r.v2_reason ?? ""),
              preview: String(r.preview ?? ""),
            };
          }),
        };
      }
    }

    const cfg = (statusRaw.config ?? {}) as Record<string, unknown>;
    const hooksJson = (statusRaw.hooks_json ?? {}) as Record<string, unknown>;
    const stats = (statusRaw.stats ?? {}) as Record<string, unknown>;
    const activeMarkers = Array.isArray(statusRaw.active_markers)
      ? statusRaw.active_markers
      : [];
    const byReasonRaw = (stats.by_reason_code ?? {}) as Record<string, unknown>;
    const auditByReason: Record<string, number> = {};
    for (const [k, v] of Object.entries(byReasonRaw)) {
      auditByReason[k] = Number(v ?? 0);
    }

    const durationMs = Date.now() - startMs;
    const msg = replayData
      ? `Stop Hook v${String(statusRaw.hook_version ?? "2.0.0")} replay (${replayData.conversationId.slice(0, 8)}): v1 blocked ${replayData.legacyV1BlockCount}x → v2 blocked ${replayData.v2BlockCount}x (${replayData.falseBlocksEliminated} false blocks eliminated)`
      : `Stop Hook v${String(statusRaw.hook_version ?? "2.0.0")} (${String(cfg.source ?? "default")}): enabled=${String(cfg.enabled ?? true)} · maxBlocks=${String(cfg.max_blocks_per_turn ?? 1)} · fullyIdleGuard=${String(cfg.require_fully_idle ?? true)} · tailFallback=${String(cfg.transcript_tail_fallback ?? true)}`;

    return {
      ok: Boolean(statusRaw.ok ?? true),
      action,
      hookVersion: String(statusRaw.hook_version ?? "2.0.0"),
      configSource: String(cfg.source ?? "default"),
      enabled: Boolean(cfg.enabled ?? true),
      maxBlocksPerTurn: Number(cfg.max_blocks_per_turn ?? 1),
      requireFullyIdle: Boolean(cfg.require_fully_idle ?? true),
      transcriptTailFallback: Boolean(cfg.transcript_tail_fallback ?? true),
      stopHookEnabledInHooksJson: Boolean(hooksJson.stop_enabled ?? true),
      turnMarkerEnabledInHooksJson: Boolean(hooksJson.turn_marker_enabled ?? true),
      activeMarkersCount: activeMarkers.length,
      auditSampleSize: Number(stats.sample_size ?? 0),
      auditAllowCount: Number(stats.allow_count ?? 0),
      auditBlockCount: Number(stats.block_count ?? 0),
      auditByReason,
      replay: replayData,
      message: msg,
      durationMs,
    };
  } catch (err) {
    const durationMs = Date.now() - startMs;
    const errMsg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      action,
      hookVersion: "2.0.0",
      configSource: "error",
      enabled: true,
      maxBlocksPerTurn: 1,
      requireFullyIdle: true,
      transcriptTailFallback: true,
      stopHookEnabledInHooksJson: true,
      turnMarkerEnabledInHooksJson: true,
      activeMarkersCount: 0,
      auditSampleSize: 0,
      auditAllowCount: 0,
      auditBlockCount: 0,
      auditByReason: {},
      replay: null,
      message: `Writeback hook reconciler error: ${errMsg}`,
      durationMs,
    };
  }
}

const SUBAGENT_RPC_SWR_MAX_STALE_MS = 300_000;

type SubagentRpcPayload = Awaited<ReturnType<typeof executeManageSubagentsNative>>;

interface SubagentRpcCacheEntry {
  fetchedAtMs: number;
  hasRunning: boolean;
  payload: SubagentRpcPayload;
  inFlight?: Promise<SubagentRpcPayload>;
}

const SUBAGENT_RPC_CACHE = new Map<string, SubagentRpcCacheEntry>();
const MAX_SUBAGENT_ROW_SET_CACHE_ENTRIES = 50;
const SUBAGENT_ROW_SET_CACHE_KEYS = new Set<string>();

function isRowSetCacheInput(input: RpcInput<typeof manageSubagentsRpc>): boolean {
  return Boolean(input.includeWorkspaceIds && input.includeWorkspaceIds.length > 0);
}

function touchSubagentRowSetCacheKey(cacheKey: string, isRowSet: boolean): void {
  if (!isRowSet) return;
  if (SUBAGENT_ROW_SET_CACHE_KEYS.has(cacheKey)) {
    SUBAGENT_ROW_SET_CACHE_KEYS.delete(cacheKey);
  }
  SUBAGENT_ROW_SET_CACHE_KEYS.add(cacheKey);
  while (SUBAGENT_ROW_SET_CACHE_KEYS.size > MAX_SUBAGENT_ROW_SET_CACHE_ENTRIES) {
    const oldest = SUBAGENT_ROW_SET_CACHE_KEYS.values().next().value;
    if (oldest === undefined) break;
    SUBAGENT_ROW_SET_CACHE_KEYS.delete(oldest);
    SUBAGENT_RPC_CACHE.delete(oldest);
  }
}

export function getSubagentRowSetCacheSizeForTesting(): number {
  return SUBAGENT_ROW_SET_CACHE_KEYS.size;
}

export function resetSubagentRpcCacheForTesting(): void {
  SUBAGENT_RPC_CACHE.clear();
  SUBAGENT_ROW_SET_CACHE_KEYS.clear();
  resetSubagentNativeCacheForTesting();
}

function normalizeServerWorkspaceKey(raw?: string | null): string {
  return normalizeAgentWorkspaceKey(raw);
}

async function canSmartSkipSubagentCli(input: RpcInput<typeof manageSubagentsRpc>): Promise<boolean> {
  const action = input.action ?? "status";
  if (action !== "tree" && action !== "status") return false;
  if (input.conversationId && input.conversationId.trim()) return false;
  const reqAgent = (input.agentId ?? "").trim();
  const reqWs = normalizeServerWorkspaceKey(input.workspaceId);
  if (!reqAgent && !reqWs) return false;

  const idx = await getAgentIndex();
  const candidates: CachedAgentRecord[] = [];
  if (reqAgent) {
    const exact = idx.byId.get(reqAgent);
    if (exact && !exact.archived) {
      candidates.push(exact);
    } else {
      for (const entry of idx.activeRecords) {
        if (entry.id.startsWith(reqAgent)) candidates.push(entry);
      }
    }
  }
  if (reqWs) {
    const wsEntries = idx.byNormalizedWorkspaceId.get(reqWs) ?? [];
    for (const entry of wsEntries) {
      if (!entry.archived && !candidates.some((c) => c.id === entry.id)) {
        candidates.push(entry);
      }
    }
  }
  if (reqAgent.startsWith("vec-subagent:")) {
    const subCid = reqAgent.slice("vec-subagent:".length).trim();
    if (subCid && (await transcriptHasSubagentOrSwarmActivity(subCid))) {
      return false;
    }
    if (!reqWs) return true;
  }
  if (candidates.length === 0) {
    if (reqWs) return true;
    return false;
  }
  for (const cand of candidates) {
    if (!cand.conversationId) continue;
    if (await transcriptHasSubagentOrSwarmActivity(cand.conversationId)) {
      return false;
    }
  }
  return true;
}

function buildSubagentCacheKey(params: {
  action: SubagentAction;
  agentId?: string | null;
  workspaceId?: string | null;
  includeWorkspaceIds?: string[] | null;
  conversationId?: string | null;
  includeTimeline?: boolean;
  compact?: boolean;
  limit?: number | string | null;
}): string {
  const wsListKey =
    params.includeWorkspaceIds && params.includeWorkspaceIds.length > 0
      ? Array.from(
          new Set(
            params.includeWorkspaceIds
              .map((w) => normalizeServerWorkspaceKey(w))
              .filter(Boolean),
          ),
        )
          .sort()
          .join(",")
      : "";
  return `${params.action}:${(params.agentId ?? "").trim()}:${normalizeServerWorkspaceKey(
    params.workspaceId,
  )}:${wsListKey}:${(params.conversationId ?? "").trim()}:${Boolean(params.includeTimeline)}:${Boolean(params.compact)}:${params.limit ?? ""}`;
}

function populatePerScopeSubagentCache(
  action: string,
  input: RpcInput<typeof manageSubagentsRpc>,
  payload: SubagentRpcPayload,
  finishedAt: number,
): void {
  if (
    action === "tree" &&
    !input.includeTimeline &&
    !input.agentId &&
    !input.workspaceId &&
    !input.conversationId
  ) {
    for (const tr of payload.trees) {
      const singlePayload: SubagentRpcPayload = {
        ...payload,
        targetAgentId: tr.agentId,
        targetWorkspaceId: tr.workspaceId,
        summary: {
          agentsWithSubagents: 1,
          totalSubagents: tr.subagentSummary.total,
          runningSubagents: tr.subagentSummary.running,
          completedSubagents: tr.subagentSummary.completed,
          failedSubagents: tr.subagentSummary.failed,
        },
        trees: [tr],
      };
      const wsKey = normalizeServerWorkspaceKey(tr.workspaceId);
      const compact = Array.isArray(input.includeWorkspaceIds);
      for (const lim of ["", "5", "20"]) {
        if (tr.agentId) {
          const k = buildSubagentCacheKey({
            action: "tree",
            agentId: tr.agentId,
            includeTimeline: false,
            compact,
            limit: lim,
          });
          const prev = SUBAGENT_RPC_CACHE.get(k);
          SUBAGENT_RPC_CACHE.set(k, {
            fetchedAtMs: finishedAt,
            hasRunning: tr.subagentSummary.running > 0 || Boolean(tr.swarmMeta?.inProgress),
            payload: singlePayload,
            inFlight: prev?.inFlight,
          });
        }
        if (wsKey) {
          const k = buildSubagentCacheKey({
            action: "tree",
            workspaceId: wsKey,
            includeTimeline: false,
            compact,
            limit: lim,
          });
          const prev = SUBAGENT_RPC_CACHE.get(k);
          SUBAGENT_RPC_CACHE.set(k, {
            fetchedAtMs: finishedAt,
            hasRunning: tr.subagentSummary.running > 0 || Boolean(tr.swarmMeta?.inProgress),
            payload: singlePayload,
            inFlight: prev?.inFlight,
          });
        }
        if (tr.agentId && wsKey) {
          const k = buildSubagentCacheKey({
            action: "tree",
            agentId: tr.agentId,
            workspaceId: wsKey,
            includeTimeline: false,
            compact,
            limit: lim,
          });
          const prev = SUBAGENT_RPC_CACHE.get(k);
          SUBAGENT_RPC_CACHE.set(k, {
            fetchedAtMs: finishedAt,
            hasRunning: tr.subagentSummary.running > 0 || Boolean(tr.swarmMeta?.inProgress),
            payload: singlePayload,
            inFlight: prev?.inFlight,
          });
        }
      }
    }
  }
}

export interface ManageSubagentsDeps {
  executeCli?: (
    input: RpcInput<typeof manageSubagentsRpc>,
    startMs: number,
  ) => Promise<SubagentRpcPayload>;
  canSmartSkip?: (input: RpcInput<typeof manageSubagentsRpc>) => Promise<boolean>;
  nowMs?: () => number;
}

type SubagentAction = NonNullable<RpcInput<typeof manageSubagentsRpc>["action"]>;

function startSubagentRpcRefresh(
  cacheKey: string,
  action: SubagentAction,
  input: RpcInput<typeof manageSubagentsRpc>,
  startMs: number,
  cached: SubagentRpcCacheEntry | undefined,
  executeCli: (
    input: RpcInput<typeof manageSubagentsRpc>,
    startMs: number,
  ) => Promise<SubagentRpcPayload>,
  nowFn: () => number,
): Promise<SubagentRpcPayload> {
  const isRowSet = isRowSetCacheInput(input);
  const inFlight = executeCli(input, startMs)
    .then((payload) => {
      const finishedAt = nowFn();
      SUBAGENT_RPC_CACHE.set(cacheKey, {
        fetchedAtMs: finishedAt,
        hasRunning:
          payload.summary.runningSubagents > 0 ||
          payload.trees.some((t) => Boolean(t.swarmMeta?.inProgress)),
        payload,
      });
      touchSubagentRowSetCacheKey(cacheKey, isRowSet);
      populatePerScopeSubagentCache(action, input, payload, finishedAt);
      return payload;
    })
    .catch((err) => {
      const cur = SUBAGENT_RPC_CACHE.get(cacheKey);
      if (cur && cur.inFlight === inFlight) {
        if (cur.fetchedAtMs > 0) {
          SUBAGENT_RPC_CACHE.set(cacheKey, {
            fetchedAtMs: cur.fetchedAtMs,
            hasRunning: cur.hasRunning,
            payload: cur.payload,
          });
        } else {
          SUBAGENT_RPC_CACHE.delete(cacheKey);
          SUBAGENT_ROW_SET_CACHE_KEYS.delete(cacheKey);
        }
      }
      throw err;
    });

  SUBAGENT_RPC_CACHE.set(cacheKey, {
    fetchedAtMs: cached?.fetchedAtMs ?? 0,
    hasRunning: cached?.hasRunning ?? false,
    payload:
      cached?.payload ?? {
        ok: true,
        action,
        targetAgentId: input.agentId ?? null,
        targetWorkspaceId: input.workspaceId ?? null,
        targetConversationId: input.conversationId ?? null,
        summary: {
          agentsWithSubagents: 0,
          totalSubagents: 0,
          runningSubagents: 0,
          completedSubagents: 0,
          failedSubagents: 0,
        },
        trees: [],
        singleConversation: null,
        message: "",
        durationMs: 0,
      },
    inFlight,
  });
  touchSubagentRowSetCacheKey(cacheKey, isRowSet);

  return inFlight;
}

export async function handleManageSubagentsWithDeps(
  input: RpcInput<typeof manageSubagentsRpc>,
  _context: PluginHandlerContext,
  deps?: ManageSubagentsDeps,
) {
  const nowFn = deps?.nowMs ?? Date.now;
  const startMs = nowFn();
  const action: SubagentAction = input.action ?? "status";
  const skipCheck = deps?.canSmartSkip ?? canSmartSkipSubagentCli;
  const executeCli =
    deps?.executeCli ??
    ((inp: RpcInput<typeof manageSubagentsRpc>, sMs: number) =>
      executeManageSubagentsNative(inp, sMs, { nowMs: nowFn }));
  try {
    // Pattern #6 Smart Skip: if querying `tree` or `status` for a specific workspace/agent whose
    // transcript has zero `invoke_subagent` / `schedule` calls, return empty in <1ms without spawning a subprocess.
    if (await skipCheck(input)) {
      const durationMs = Math.max(0, nowFn() - startMs);
      return {
        ok: true,
        action,
        targetAgentId: input.agentId ?? null,
        targetWorkspaceId: input.workspaceId ?? null,
        targetConversationId: input.conversationId ?? null,
        summary: {
          agentsWithSubagents: 0,
          totalSubagents: 0,
          runningSubagents: 0,
          completedSubagents: 0,
          failedSubagents: 0,
        },
        trees: [],
        singleConversation: null,
        message: "Subagent Tree: 0 session(s) · 0 subagents (Smart-Skipped in <1ms)",
        durationMs,
      };
    }

    const cacheKey = buildSubagentCacheKey({
      action,
      agentId: input.agentId,
      workspaceId: input.workspaceId,
      includeWorkspaceIds: input.includeWorkspaceIds,
      conversationId: input.conversationId,
      includeTimeline: input.includeTimeline,
      compact: action === "tree" && !input.includeTimeline && Array.isArray(input.includeWorkspaceIds),
      limit: input.limit,
    });
    const now = nowFn();
    const isRowSet = isRowSetCacheInput(input);
    const cached = SUBAGENT_RPC_CACHE.get(cacheKey);
    const isBatchTree =
      action === "tree" && !input.agentId && !input.workspaceId && !input.conversationId;
    const ttlMs = cached?.hasRunning ? (isBatchTree ? 8_000 : 5_000) : 30_000;
    if (cached && cached.fetchedAtMs > 0 && now - cached.fetchedAtMs < ttlMs) {
      touchSubagentRowSetCacheKey(cacheKey, isRowSet);
      return {
        ...cached.payload,
        durationMs: Math.max(0, nowFn() - startMs),
      };
    }

    // Stale-While-Revalidate (SWR): for non-timeline tree/status polling, serve the cached snapshot
    // immediately (<1ms) while refreshing in the background so subprocess startup (~1.5-2.5s) never
    // triggers `[finder.rpc-slow]` on periodic UI refreshes.
    if (
      cached &&
      cached.fetchedAtMs > 0 &&
      !input.includeTimeline &&
      (action === "tree" || action === "status") &&
      now - cached.fetchedAtMs < SUBAGENT_RPC_SWR_MAX_STALE_MS
    ) {
      if (!cached.inFlight) {
        void startSubagentRpcRefresh(
          cacheKey,
          action,
          input,
          startMs,
          cached,
          executeCli,
          nowFn,
        ).catch(() => {});
      }
      return {
        ...cached.payload,
        durationMs: Math.max(0, nowFn() - startMs),
      };
    }

    if (cached?.inFlight) {
      return await cached.inFlight;
    }

    return await startSubagentRpcRefresh(
      cacheKey,
      action,
      input,
      startMs,
      cached,
      executeCli,
      nowFn,
    );
  } catch (err) {
    const durationMs = Math.max(0, nowFn() - startMs);
    const errMsg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      action,
      targetAgentId: input.agentId ?? null,
      targetWorkspaceId: input.workspaceId ?? null,
      targetConversationId: input.conversationId ?? null,
      summary: {
        agentsWithSubagents: 0,
        totalSubagents: 0,
        runningSubagents: 0,
        completedSubagents: 0,
        failedSubagents: 0,
      },
      trees: [],
      singleConversation: null,
      message: `Subagent inspector error: ${errMsg}`,
      durationMs,
    };
  }
}

export async function handleManageSubagents(
  input: RpcInput<typeof manageSubagentsRpc>,
  context: PluginHandlerContext,
) {
  return handleManageSubagentsWithDeps(input, context);
}

interface FullRawWorkspaceRecord {
  workspaceId?: string;
  id?: string;
  projectId?: string;
  title?: string | null;
  displayName?: string | null;
  cwd?: string;
  archivedAt?: string | null;
  pinnedAt?: string | null;
  background?: boolean;
}

interface FullRawProjectRecord {
  projectId?: string;
  displayName?: string;
  customName?: string | null;
  rootPath?: string;
  archivedAt?: string | null;
}

interface FullRawAgentRecord {
  id?: string;
  workspaceId?: string;
  provider?: string;
  title?: string | null;
  cwd?: string;
  createdAt?: string | null;
  updatedAt?: string | null;
  archivedAt?: string | null;
  lastStatus?: string | null;
  labels?: Record<string, string>;
  config?: {
    model?: string;
    systemPrompt?: string;
  };
  persistence?: {
    sessionId?: string | null;
    metadata?: {
      pluginProviderPersistence?: {
        data?: {
          conversationId?: string | null;
          sessionId?: string | null;
        };
      };
    };
  };
}

function extractProviderSessionId(rec: FullRawAgentRecord): string | null {
  const persisted = rec.persistence?.metadata?.pluginProviderPersistence?.data;
  // Paseo 0.17+ ACP persistence stores the agy conversation id as data.sessionId (2026-11-22)
  const convId = persisted?.conversationId ?? persisted?.sessionId;
  if (typeof convId === "string" && convId.trim()) {
    return convId.trim();
  }
  const rawSid = rec.persistence?.sessionId;
  if (typeof rawSid === "string" && rawSid.trim()) {
    const trimmed = rawSid.trim();
    if (trimmed.startsWith("plugin:")) {
      try {
        const parsed = JSON.parse(trimmed.slice("plugin:".length)) as {
          data?: { conversationId?: string; sessionId?: string };
        };
        const pcid = parsed?.data?.conversationId ?? parsed?.data?.sessionId;
        if (pcid) {
          return String(pcid).trim();
        }
      } catch {
        // Ignore
      }
    }
    return trimmed;
  }
  return null;
}

interface IntakeTaskStateEntry {
  page_id?: string;
  title?: string;
  brief?: string;
  report?: string;
  agent_id?: string;
  state?: string;
}

interface ExternalConvCacheEntry {
  fetchedAtMs: number;
  node: SessionLineageNode | null;
}

const EXTERNAL_CONV_CACHE = new Map<string, ExternalConvCacheEntry>();

function cleanExternalConversationTitle(rawText: string, fallbackId: string): string {
  let txt = rawText
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<\/?USER_REQUEST>/gi, " ")
    .replace(/<system starter prompt[\s\S]*?(?=<user prompt>:|$)/gi, " ")
    .replace(/<user prompt>:\s*/gi, " ")
    .replace(/<SKILL\b[\s\S]*?<\/SKILL>/gi, " ")
    .replace(/^\s*[-*#>]+\s*/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!txt) return fallbackId.slice(0, 8);
  if (txt.length > 96) txt = `${txt.slice(0, 93).trim()}...`;
  return txt;
}

async function readHeadText(filePath: string, maxBytes = 16_384): Promise<string> {
  const fh = await fs.open(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const { bytesRead } = await fh.read(buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead).toString("utf8");
  } finally {
    await fh.close();
  }
}

export async function resolveExternalAntigravityConversationNode(
  rawToken: string,
  opts?: { homeDir?: string },
): Promise<SessionLineageNode | null> {
  const cleaned = rawToken
    .trim()
    .replace(/^[`"'(<\[]+|[`"')>\],.;:!?]+$/g, "")
    .replace(/^conversation:\/\//i, "")
    .replace(/^paseo:\/\/(?:agent|workspace)\//i, "")
    .replace(/^#/, "")
    .trim()
    .toLowerCase();
  if (!cleaned || !/^[0-9a-f-]{7,36}$/i.test(cleaned)) return null;

  const home = opts?.homeDir ?? os.homedir();
  const cacheKey = `${home}:${cleaned}`;
  const cached = EXTERNAL_CONV_CACHE.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAtMs < 60_000) {
    return cached.node;
  }

  const roots: Array<{ dir: string; source: "antigravity-ide" | "antigravity-cli" }> = [
    { dir: path.join(home, ".gemini", "antigravity", "brain"), source: "antigravity-ide" },
    { dir: path.join(home, ".gemini", "antigravity-cli", "brain"), source: "antigravity-cli" },
    {
      dir: path.join(home, ".gemini", "antigravity-cli", "conversation_vault", "transcript_shelf"),
      source: "antigravity-cli",
    },
    {
      dir: path.join(home, ".gemini", "antigravity", "conversation_vault", "transcript_shelf"),
      source: "antigravity-ide",
    },
  ];

  const isFullUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
    cleaned,
  );

  for (const root of roots) {
    let matchedCid: string | null = null;
    const candidateDir = path.join(root.dir, cleaned);
    if (isFullUuid && (await fileExists(candidateDir))) {
      matchedCid = cleaned;
    } else if (!isFullUuid) {
      try {
        const entries = await fs.readdir(root.dir);
        const hit = entries.find((e) => e.toLowerCase().startsWith(cleaned));
        if (hit && /^[0-9a-f-]{8,36}$/i.test(hit)) {
          matchedCid = hit.toLowerCase();
        }
      } catch {
        // Ignore missing root
      }
    }
    if (!matchedCid) continue;

    const convDir = path.join(root.dir, matchedCid);
    const tpPaths = [
      path.join(convDir, ".system_generated", "logs", "transcript.jsonl"),
      path.join(convDir, ".system_generated", "logs", "transcript_full.jsonl"),
    ];
    let title = "";
    let updatedIso: string | null = null;
    let mtimeMs = 0;

    for (const tp of tpPaths) {
      try {
        const st = await fs.stat(tp);
        mtimeMs = Math.max(mtimeMs, st.mtimeMs);
        updatedIso = new Date(st.mtimeMs).toISOString();
        const head = await readHeadText(tp, 16_384);
        for (const line of head.split("\n")) {
          if (!line.trim()) continue;
          try {
            const obj = JSON.parse(line) as { type?: string; content?: string };
            if (obj.type === "USER_INPUT" && typeof obj.content === "string" && obj.content.trim()) {
              title = cleanExternalConversationTitle(obj.content, matchedCid);
              break;
            }
          } catch {
            // Partial trailing line in 16KB head slice
          }
        }
        if (title) break;
      } catch {
        // Try next transcript file
      }
    }

    if (!title) {
      for (const mdName of ["summary.md", "task.md", "findings.md"]) {
        try {
          const mdPath = path.join(convDir, mdName);
          const st = await fs.stat(mdPath);
          mtimeMs = Math.max(mtimeMs, st.mtimeMs);
          if (!updatedIso) updatedIso = new Date(st.mtimeMs).toISOString();
          const head = await readHeadText(mdPath, 2048);
          const h1 = head.match(/^#\s+(.+)$/m)?.[1] ?? head;
          title = cleanExternalConversationTitle(h1, matchedCid);
          if (title && title !== matchedCid.slice(0, 8)) break;
        } catch {
          // Ignore
        }
      }
    }

    if (!updatedIso) {
      try {
        const st = await fs.stat(convDir);
        mtimeMs = st.mtimeMs;
        updatedIso = new Date(st.mtimeMs).toISOString();
      } catch {
        // Ignore
      }
    }

    const node: SessionLineageNode = {
      agentId: matchedCid,
      shortId: matchedCid.slice(0, 8),
      agentTitle: title || matchedCid.slice(0, 8),
      workspaceId: "",
      workspaceTitle: title || matchedCid.slice(0, 8),
      projectId: null,
      projectName: root.source === "antigravity-ide" ? "Antigravity IDE" : "Antigravity CLI",
      status: mtimeMs > 0 && Date.now() - mtimeMs < 120_000 ? "running" : "done",
      provider: root.source,
      model: "antigravity",
      providerSessionId: matchedCid,
      externalSource: root.source,
      relationKind: "referenced",
      routedByAgentId: null,
      createdAt: updatedIso,
      updatedAt: updatedIso,
      briefPath: null,
      reportPath: null,
      reportExists: false,
      notionUrl: null,
      notionTaskId: null,
    };
    EXTERNAL_CONV_CACHE.set(cacheKey, { fetchedAtMs: Date.now(), node });
    return node;
  }

  EXTERNAL_CONV_CACHE.set(cacheKey, { fetchedAtMs: Date.now(), node: null });
  return null;
}

async function loadLineageAgentRecords(agentsRoot: string): Promise<CachedAgentRecord[]> {
  const index = await getAgentIndex({ agentsRoot });
  return index.records;
}

export async function handleManageSessionLineage(
  input: RpcInput<typeof manageSessionLineageRpc>,
  context: PluginHandlerContext,
) {
  const startMs = Date.now();
  const action = input.action ?? "inspect";
  const autoFixTitles = input.autoFixTitles ?? true;
  const home = os.homedir();
  const paseoDir = path.join(home, ".paseo");

  try {
    // If explicit reconcile requested: for background lineage-bar polling, trigger CLI reconciler non-blocking
    // so the UI renders in <20ms; for Settings/explicit diagnostic calls, await the full CLI summary.
    let cliReconcileRaw: Record<string, unknown> | null = null;
    if (action === "reconcile") {
      if (input.source === "lineage-bar") {
        void execCommand(ANTIGRAVITY_OPS_BIN, ["peers", "reconcile", "--json"], {
          timeout: 25_000,
        }).catch(() => {});
      } else {
        try {
          const res = await execCommand(ANTIGRAVITY_OPS_BIN, ["peers", "reconcile", "--json"], {
            timeout: 25_000,
          });
          cliReconcileRaw = JSON.parse(res.stdout || "{}") as Record<string, unknown>;
        } catch {
          // Continue with in-process inspection & title reconciliation
        }
      }
    }

    // 1-3. Load projects.json, workspaces.json, vec-intake/state.json, shared agent index, and peer outbox in parallel
    const agentsRoot = path.join(paseoDir, "agents");
    const peersHome = process.env.PASEO_PEERS_USER_HOME || home;
    const outboxDir = path.join(
      peersHome,
      "Library",
      "Application Support",
      "com.vec.paseo-peers",
      "outbox",
    );

    const [projRaw, wsRaw, stateRaw, scannedRecords, outboxPairs] = await Promise.all([
      readJsonFileCached<unknown>(path.join(paseoDir, "projects", "projects.json"), {
        statTtlMs: 2_000,
      }),
      readJsonFileCached<unknown>(path.join(paseoDir, "projects", "workspaces.json"), {
        statTtlMs: 2_000,
      }),
      readJsonFileCached<{ tasks?: Record<string, IntakeTaskStateEntry> }>(
        path.join(paseoDir, "vec-intake", "state.json"),
        { statTtlMs: 2_000 },
      ),
      loadLineageAgentRecords(agentsRoot),
      readPeerOutboxPairsCached(outboxDir, 2_000),
    ]);

    const projectsById = new Map<string, FullRawProjectRecord>();
    if (Array.isArray(projRaw)) {
      for (const p of projRaw as FullRawProjectRecord[]) {
        if (p.projectId) projectsById.set(p.projectId, p);
      }
    }

    const workspacesById = new Map<string, FullRawWorkspaceRecord>();
    if (Array.isArray(wsRaw)) {
      for (const w of wsRaw as FullRawWorkspaceRecord[]) {
        const wsId = (w.workspaceId ?? w.id ?? "").trim();
        if (wsId) workspacesById.set(wsId, w);
      }
    }

    const intakeByAgentId = new Map<string, IntakeTaskStateEntry>();
    const intakeByBriefStem = new Map<string, IntakeTaskStateEntry>();
    const intakeByPageSuffix = new Map<string, IntakeTaskStateEntry>();
    if (stateRaw?.tasks) {
      for (const [pageId, entry] of Object.entries(stateRaw.tasks)) {
        const fullPageId = (entry.page_id ?? pageId).trim();
        const enriched: IntakeTaskStateEntry = { ...entry, page_id: fullPageId };
        const cleanHex = fullPageId.replace(/-/g, "").toLowerCase();
        if (cleanHex.length >= 8) {
          intakeByPageSuffix.set(cleanHex.slice(-8), enriched);
          intakeByPageSuffix.set(cleanHex.slice(0, 8), enriched);
        }
        if (entry.agent_id) {
          intakeByAgentId.set(entry.agent_id, enriched);
          intakeByAgentId.set(entry.agent_id.slice(0, 8), enriched);
        }
        if (entry.brief) {
          const stem = path.basename(entry.brief, path.extname(entry.brief));
          intakeByBriefStem.set(stem, enriched);
        }
      }
    }

    // Build O(1) lookup maps from the shared incremental agent index
    const agentsById = new Map<string, CachedAgentRecord>();
    const agentsByShortId = new Map<string, CachedAgentRecord[]>();
    const agentsByWorkspaceId = new Map<string, CachedAgentRecord[]>();
    const agentsByProviderSid = new Map<string, CachedAgentRecord>();
    const agentsByProviderShort = new Map<string, CachedAgentRecord[]>();
    const lineageRecords: CachedAgentRecord[] = [];

    for (const rec of scannedRecords) {
      if (!rec.id || rec.internal || rec.isTitleGenerator) continue;
      lineageRecords.push(rec);
      agentsById.set(rec.id, rec);
      const shortList = agentsByShortId.get(rec.shortId);
      if (shortList) shortList.push(rec);
      else agentsByShortId.set(rec.shortId, [rec]);
      if (!rec.archived && rec.workspaceId) {
        const wsList = agentsByWorkspaceId.get(rec.workspaceId);
        if (wsList) wsList.push(rec);
        else agentsByWorkspaceId.set(rec.workspaceId, [rec]);
      }
      if (rec.providerSessionId) {
        agentsByProviderSid.set(rec.providerSessionId, rec);
        const pShort = rec.providerSessionId.slice(0, 8).toLowerCase();
        const pList = agentsByProviderShort.get(pShort);
        if (pList) pList.push(rec);
        else agentsByProviderShort.set(pShort, [rec]);
      }
    }

    // 4. Auto-reconcile any active workspace whose title is null/empty ('main') using its primary agent's title
    const renamedWorkspaces: Array<{
      workspaceId: string;
      oldDisplayName: string;
      newTitle: string;
      agentId: string;
    }> = [];
    let untitledFound = 0;

    for (const [wsId, ws] of workspacesById.entries()) {
      if (ws.archivedAt) continue;
      const curTitle = (ws.title ?? "").trim();
      if (curTitle) continue;
      const wsAgents = [...(agentsByWorkspaceId.get(wsId) ?? [])].sort((a, b) =>
        (a.createdAtMs ?? 0) - (b.createdAtMs ?? 0),
      );
      const titledAgent = wsAgents.find((a) => Boolean(a.title));
      if (!titledAgent) continue;
      untitledFound += 1;
      const nextTitle = (titledAgent.title ?? "").slice(0, 80);
      if (autoFixTitles || action === "reconcile") {
        try {
          await context.paseo.workspaces.ref(wsId).setTitle(nextTitle);
          ws.title = nextTitle;
          ws.displayName = nextTitle;
          renamedWorkspaces.push({
            workspaceId: wsId,
            oldDisplayName: String(ws.displayName ?? "main"),
            newTitle: nextTitle,
            agentId: titledAgent.id,
          });
        } catch {
          // Ignore if workspace ref fails
        }
      }
    }

    if (cliReconcileRaw && Array.isArray(cliReconcileRaw.renamed_workspaces)) {
      for (const item of cliReconcileRaw.renamed_workspaces as Array<Record<string, unknown>>) {
        const wsId = String(item.workspace_id ?? "");
        if (wsId && !renamedWorkspaces.some((r) => r.workspaceId === wsId)) {
          renamedWorkspaces.push({
            workspaceId: wsId,
            oldDisplayName: String(item.old_display_name ?? "main"),
            newTitle: String(item.new_title ?? ""),
            agentId: String(item.agent_id ?? ""),
          });
        }
      }
    }

    const resolvePrefixCache = new Map<string, CachedAgentRecord | null>();
    const resolveAgentByIdOrPrefix = (idOrPrefix?: string | null): CachedAgentRecord | null => {
      const needle = (idOrPrefix ?? "").trim().replace(/^#/, "");
      if (!needle) return null;
      const exact = agentsById.get(needle);
      if (exact) return exact;
      const byProvExact = agentsByProviderSid.get(needle);
      if (byProvExact) return byProvExact;
      if (resolvePrefixCache.has(needle)) return resolvePrefixCache.get(needle)!;

      let hit: CachedAgentRecord | null = null;
      const byShort = agentsByShortId.get(needle.slice(0, 8));
      if (byShort) {
        if (byShort.length === 1 && (needle.length <= 8 || byShort[0]!.id.startsWith(needle))) {
          hit = byShort[0]!;
        } else {
          hit = byShort.find((r) => r.id.startsWith(needle)) ?? null;
        }
      }
      if (!hit) {
        const pShort = agentsByProviderShort.get(needle.slice(0, 8).toLowerCase());
        if (pShort) {
          const lowerNeedle = needle.toLowerCase();
          hit =
            pShort.find((r) => (r.providerSessionId ?? "").toLowerCase().startsWith(lowerNeedle)) ??
            null;
        }
      }
      if (!hit && needle.length < 8) {
        for (const rec of lineageRecords) {
          if (rec.id.startsWith(needle)) {
            hit = rec;
            break;
          }
          if (rec.providerSessionId && rec.providerSessionId.startsWith(needle)) {
            hit = rec;
            break;
          }
        }
      }
      resolvePrefixCache.set(needle, hit);
      return hit;
    };

    const nonSubRelCache = new Map<string, ReturnType<typeof nonSubagentRelation>>();
    const getNonSubRel = (rec: CachedAgentRecord) => {
      if (nonSubRelCache.has(rec.id)) return nonSubRelCache.get(rec.id)!;
      const rel = nonSubagentRelation(rec);
      nonSubRelCache.set(rec.id, rel);
      return rel;
    };

    const isIntakeOrRoutedAgent = (rec: CachedAgentRecord): boolean =>
      getNonSubRel(rec) === "intake-routed";

    const isColleagueLabeledAgent = (rec: CachedAgentRecord): boolean =>
      getNonSubRel(rec) === "colleague";

    // Precompute intake fallbacks ONCE (O(N)) instead of rescanning/sorting all agents inside O(N) loops (O(N^2))
    let firstRoutedByOrigin: CachedAgentRecord | null = null;
    const latestNonIntakeRootByCwd = new Map<string, CachedAgentRecord>();
    let latestNonIntakeRootAny: CachedAgentRecord | null = null;
    for (const cand of lineageRecords) {
      if (!firstRoutedByOrigin) {
        const originId = (cand.labels?.["routed-by-agent-id"] ?? "").trim();
        if (originId && originId !== "outside-paseo") {
          const found = resolveAgentByIdOrPrefix(originId);
          if (found && found.id !== cand.id) {
            firstRoutedByOrigin = found;
          }
        }
      }
      if (!cand.archived && !isIntakeOrRoutedAgent(cand) && !isColleagueLabeledAgent(cand)) {
        if (!latestNonIntakeRootAny || cand.updatedAtMs > latestNonIntakeRootAny.updatedAtMs) {
          latestNonIntakeRootAny = cand;
        }
        const cwdKey = cand.cwd ?? "";
        if (cwdKey) {
          const prev = latestNonIntakeRootByCwd.get(cwdKey);
          if (!prev || cand.updatedAtMs > prev.updatedAtMs) {
            latestNonIntakeRootByCwd.set(cwdKey, cand);
          }
        }
      }
    }
    const preferredCoworkCoordinator = (() => {
      const preferred = agentsById.get("3e907bec-8da9-4d52-a28c-3fa4b4b121a5");
      return preferred && !preferred.archived ? preferred : null;
    })();

    // Memoize earliest agent per workspace for parent-workspace resolution
    const earliestAgentByWorkspace = new Map<string, CachedAgentRecord | null>();
    const getEarliestWsAgent = (wsId: string): CachedAgentRecord | null => {
      if (earliestAgentByWorkspace.has(wsId)) return earliestAgentByWorkspace.get(wsId)!;
      const list = agentsByWorkspaceId.get(wsId);
      if (!list || list.length === 0) {
        earliestAgentByWorkspace.set(wsId, null);
        return null;
      }
      let best = list[0]!;
      for (let i = 1; i < list.length; i += 1) {
        if ((list[i]!.createdAtMs ?? 0) < (best.createdAtMs ?? 0)) best = list[i]!;
      }
      earliestAgentByWorkspace.set(wsId, best);
      return best;
    };

    const parentCache = new Map<string, CachedAgentRecord | null>();
    const resolveParentOfAgent = (rec: CachedAgentRecord): CachedAgentRecord | null => {
      if (parentCache.has(rec.id)) return parentCache.get(rec.id)!;
      if (getNonSubRel(rec) !== null) {
        parentCache.set(rec.id, null);
        return null;
      }
      const labels = rec.labels ?? {};
      const parentLabel = (labels["paseo.parent-agent-id"] ?? "").trim();
      if (parentLabel) {
        const found = resolveAgentByIdOrPrefix(parentLabel);
        if (found && found.id !== rec.id) {
          parentCache.set(rec.id, found);
          return found;
        }
      }
      const spawnedBy = (labels["spawned-by"] ?? "").trim();
      if (spawnedBy && spawnedBy !== "outside-paseo") {
        const found = resolveAgentByIdOrPrefix(spawnedBy);
        if (found && found.id !== rec.id) {
          parentCache.set(rec.id, found);
          return found;
        }
      }
      const parentWsId = (labels["parent-workspace"] ?? "").trim();
      if (parentWsId && parentWsId !== rec.workspaceId) {
        const earliest = getEarliestWsAgent(parentWsId);
        if (earliest && earliest.id !== rec.id) {
          parentCache.set(rec.id, earliest);
          return earliest;
        }
      }
      parentCache.set(rec.id, null);
      return null;
    };

    const routedOriginCache = new Map<string, CachedAgentRecord | null>();
    const resolveRoutedOriginOfAgent = (rec: CachedAgentRecord): CachedAgentRecord | null => {
      if (routedOriginCache.has(rec.id)) return routedOriginCache.get(rec.id)!;
      if (!isIntakeOrRoutedAgent(rec) && !isColleagueLabeledAgent(rec)) {
        routedOriginCache.set(rec.id, null);
        return null;
      }
      const labels = rec.labels ?? {};
      const candidates = [
        labels["routed-by-agent-id"],
        labels["colleague-of"],
        labels["routed-by"],
        labels["paseo.parent-agent-id"],
        labels["spawned-by"],
      ];
      for (const raw of candidates) {
        const cleaned = (raw ?? "").trim();
        if (!cleaned || cleaned === "outside-paseo") continue;
        const found = resolveAgentByIdOrPrefix(cleaned);
        if (found && found.id !== rec.id) {
          routedOriginCache.set(rec.id, found);
          return found;
        }
      }

      if (isIntakeOrRoutedAgent(rec)) {
        if (firstRoutedByOrigin && firstRoutedByOrigin.id !== rec.id) {
          routedOriginCache.set(rec.id, firstRoutedByOrigin);
          return firstRoutedByOrigin;
        }
        if (preferredCoworkCoordinator && preferredCoworkCoordinator.id !== rec.id) {
          routedOriginCache.set(rec.id, preferredCoworkCoordinator);
          return preferredCoworkCoordinator;
        }
        const fallbackRoot = rec.cwd
          ? latestNonIntakeRootByCwd.get(rec.cwd) ?? null
          : latestNonIntakeRootAny;
        if (fallbackRoot && fallbackRoot.id !== rec.id) {
          routedOriginCache.set(rec.id, fallbackRoot);
          return fallbackRoot;
        }
      }
      routedOriginCache.set(rec.id, null);
      return null;
    };

    // Build genuine message-exchanged Colleague map from cached outbox pairs
    const peerExchangedByAgentId = new Map<string, Set<string>>();
    const addPeerExchange = (aId: string, bId: string) => {
      if (!aId || !bId || aId === bId) return;
      const setA = peerExchangedByAgentId.get(aId) ?? new Set<string>();
      setA.add(bId);
      peerExchangedByAgentId.set(aId, setA);
      const setB = peerExchangedByAgentId.get(bId) ?? new Set<string>();
      setB.add(aId);
      peerExchangedByAgentId.set(bId, setB);
    };
    for (const pair of outboxPairs) {
      const fromAg = resolveAgentByIdOrPrefix(pair.from);
      const toAg = resolveAgentByIdOrPrefix(pair.to);
      if (fromAg && toAg && fromAg.id !== toAg.id) {
        addPeerExchange(fromAg.id, toAg.id);
      }
    }

    const resolveNotionTaskIdForRecord = (
      rec: CachedAgentRecord,
      intakeEntry?: IntakeTaskStateEntry,
    ): string | null => {
      if (intakeEntry?.page_id) {
        return intakeEntry.page_id;
      }
      const briefStem = (rec.labels?.brief ?? "").trim();
      const match = briefStem.match(/^intake-\d+-\d+-([0-9a-f]{8})-/i);
      if (match?.[1]) {
        const suffix = match[1].toLowerCase();
        const suffixHit = intakeByPageSuffix.get(suffix);
        if (suffixHit?.page_id) {
          return suffixHit.page_id;
        }
        return suffix;
      }
      return null;
    };

    const nowMs = Date.now();
    const effectiveStatusById = new Map<string, string>();
    const resolveEffectiveAgentStatus = (
      rec: CachedAgentRecord,
      ws?: FullRawWorkspaceRecord,
    ): string => {
      const cachedStatus = effectiveStatusById.get(rec.id);
      if (cachedStatus !== undefined) return cachedStatus;
      let status: string;
      if (rec.archived || (ws?.archivedAt && !ws?.pinnedAt)) {
        status = "archived";
      } else {
        const rawStatus = String(rec.lastStatus ?? "idle").trim().toLowerCase();
        if (rawStatus === "running" || rawStatus === "starting") {
          status = rec.updatedAtMs > 0 && nowMs - rec.updatedAtMs > 120_000 ? "done" : "running";
        } else if (rawStatus === "failed" || rawStatus === "error") {
          status = "failed";
        } else if (rawStatus === "idle" || rawStatus === "closed" || rawStatus === "completed") {
          status = "done";
        } else {
          status = rawStatus || "done";
        }
      }
      effectiveStatusById.set(rec.id, status);
      return status;
    };

    const toLineageNode = async (rec: CachedAgentRecord): Promise<SessionLineageNode> => {
      const aid = rec.id;
      const wsId = rec.workspaceId ?? "";
      const ws = wsId ? workspacesById.get(wsId) : undefined;
      const proj = ws?.projectId ? projectsById.get(ws.projectId) : undefined;
      const agentTitle = rec.title || rec.shortId;
      const workspaceTitle =
        String(ws?.title ?? "").trim() ||
        (ws?.displayName && ws.displayName !== "main" ? String(ws.displayName) : agentTitle);
      const projectName = proj
        ? String(proj.customName ?? proj.displayName ?? "").trim() || null
        : null;

      const labels = rec.labels ?? {};
      const briefStem = (labels.brief ?? "").trim();
      const intakeEntry =
        intakeByAgentId.get(aid) ??
        intakeByAgentId.get(rec.shortId) ??
        (briefStem ? intakeByBriefStem.get(briefStem) : undefined);

      let briefPath: string | null = intakeEntry?.brief ?? null;
      let reportPath: string | null = intakeEntry?.report ?? null;
      const cwdDir = rec.cwd ?? "";
      if (!briefPath && briefStem) {
        const briefCandidates = [
          path.join(paseoDir, "vec-intake", "briefs", `${briefStem}.md`),
          ...(cwdDir
            ? [
                path.join(cwdDir, "docs", "strategy", `${briefStem}.md`),
                path.join(cwdDir, "docs", `${briefStem}.md`),
                path.join(cwdDir, "tasks", `${briefStem}.md`),
                path.join(cwdDir, `${briefStem}.md`),
              ]
            : []),
        ];
        for (const cand of briefCandidates) {
          if (await fileExists(cand)) {
            briefPath = cand;
            break;
          }
        }
      }
      if (!reportPath && briefStem) {
        const reportCandidates = [
          path.join(paseoDir, "vec-intake", "reports", `${briefStem}.report.md`),
          ...(briefPath ? [briefPath.replace(/\.md$/i, ".report.md")] : []),
          ...(cwdDir
            ? [
                path.join(cwdDir, "docs", "strategy", `${briefStem}.report.md`),
                path.join(cwdDir, "docs", `${briefStem}.report.md`),
                path.join(cwdDir, "tasks", `${briefStem}.report.md`),
                path.join(cwdDir, `${briefStem}.report.md`),
              ]
            : []),
        ];
        for (const cand of reportCandidates) {
          if (await fileExists(cand)) {
            reportPath = cand;
            break;
          }
        }
      }
      const reportExists = reportPath ? await fileExists(reportPath) : false;
      const notionTaskId = resolveNotionTaskIdForRecord(rec, intakeEntry);
      const notionUrl =
        notionTaskId && notionTaskId.length >= 32
          ? `https://www.notion.so/${notionTaskId.replace(/-/g, "")}`
          : null;
      const originRec = resolveRoutedOriginOfAgent(rec);
      const defaultRelKind: SessionRelationKind = isIntakeOrRoutedAgent(rec)
        ? "intake-routed"
        : isColleagueLabeledAgent(rec)
          ? "colleague"
          : resolveParentOfAgent(rec)
            ? "subagent"
            : "self";

      return {
        agentId: aid,
        shortId: rec.shortId,
        agentTitle,
        workspaceId: wsId,
        workspaceTitle,
        projectId: ws?.projectId ?? null,
        projectName,
        status: resolveEffectiveAgentStatus(rec, ws),
        provider: rec.provider || "antigravity",
        model: rec.model ?? "default",
        providerSessionId: rec.providerSessionId,
        relationKind: defaultRelKind,
        routedByAgentId: originRec?.id ?? null,
        createdAt: rec.createdAt,
        updatedAt: rec.updatedAt,
        briefPath,
        reportPath,
        reportExists,
        notionUrl,
        notionTaskId,
      };
    };

    const toLightDirectoryNode = (rec: CachedAgentRecord): SessionLineageNode => {
      const aid = rec.id;
      const wsId = rec.workspaceId ?? "";
      const ws = wsId ? workspacesById.get(wsId) : undefined;
      const proj = ws?.projectId ? projectsById.get(ws.projectId) : undefined;
      const agentTitle = rec.title || rec.shortId;
      const workspaceTitle =
        String(ws?.title ?? "").trim() ||
        (ws?.displayName && ws.displayName !== "main" ? String(ws.displayName) : agentTitle);
      const projectName = proj
        ? String(proj.customName ?? proj.displayName ?? "").trim() || null
        : null;
      const briefStem = (rec.labels?.brief ?? "").trim();
      const intakeEntry =
        intakeByAgentId.get(aid) ??
        intakeByAgentId.get(rec.shortId) ??
        (briefStem ? intakeByBriefStem.get(briefStem) : undefined);
      const notionTaskId = resolveNotionTaskIdForRecord(rec, intakeEntry);
      const notionUrl =
        notionTaskId && notionTaskId.length >= 32
          ? `https://www.notion.so/${notionTaskId.replace(/-/g, "")}`
          : null;
      const defaultRelKind: SessionRelationKind = isIntakeOrRoutedAgent(rec)
        ? "intake-routed"
        : isColleagueLabeledAgent(rec)
          ? "colleague"
          : resolveParentOfAgent(rec)
            ? "subagent"
            : "project-peer";
      return {
        agentId: aid,
        shortId: rec.shortId,
        agentTitle,
        workspaceId: wsId,
        workspaceTitle,
        projectId: ws?.projectId ?? null,
        projectName,
        status: resolveEffectiveAgentStatus(rec, ws),
        provider: rec.provider || "antigravity",
        model: rec.model ?? "default",
        providerSessionId: rec.providerSessionId,
        relationKind: defaultRelKind,
        routedByAgentId: null,
        createdAt: rec.createdAt,
        updatedAt: rec.updatedAt,
        briefPath: intakeEntry?.brief ?? null,
        reportPath: intakeEntry?.report ?? null,
        reportExists: false,
        notionUrl,
        notionTaskId,
      };
    };

    // 5. Resolve target current agent
    let currentAgent: CachedAgentRecord | null = null;
    const targetWs = input.workspaceId
      ? input.workspaceId.replace(/^[^:]+:/, "").trim()
      : "";
    if (input.agentId && input.agentId.trim()) {
      const candidate = resolveAgentByIdOrPrefix(input.agentId.trim());
      if (
        candidate &&
        (!targetWs || !candidate.workspaceId || candidate.workspaceId === targetWs)
      ) {
        currentAgent = candidate;
      }
    }
    if (!currentAgent && targetWs) {
      const wsAgents = [...(agentsByWorkspaceId.get(targetWs) ?? [])].sort(
        (a, b) => (a.createdAtMs ?? 0) - (b.createdAtMs ?? 0),
      );
      currentAgent =
        wsAgents.find((a) => {
          const p = resolveParentOfAgent(a);
          return Boolean(p && p.workspaceId && p.workspaceId !== targetWs);
        }) ??
        wsAgents[0] ??
        null;
    }

    let currentNode: SessionLineageNode | null = null;
    let parentNode: SessionLineageNode | null = null;
    let routedOriginNode: SessionLineageNode | null = null;
    const childNodes: SessionLineageNode[] = [];
    const colleagueNodes: SessionLineageNode[] = [];
    const siblingNodes: SessionLineageNode[] = [];
    const projectPeerNodes: SessionLineageNode[] = [];

    if (currentAgent) {
      currentNode = await toLineageNode(currentAgent);
      const parentRec = resolveParentOfAgent(currentAgent);
      const currentOriginRec = parentRec ? null : resolveRoutedOriginOfAgent(currentAgent);
      if (parentRec) {
        parentNode = { ...(await toLineageNode(parentRec)), relationKind: "parent" };
      } else if (currentOriginRec) {
        routedOriginNode = {
          ...(await toLineageNode(currentOriginRec)),
          relationKind: isIntakeOrRoutedAgent(currentAgent) ? "intake-routed" : "colleague",
        };
      }

      const curId = currentAgent.id;
      const curWsId = currentAgent.workspaceId ?? "";
      const curWs = curWsId ? workspacesById.get(curWsId) : undefined;
      const curProjectId = curWs?.projectId ?? null;
      const curCwd = currentAgent.cwd ?? "";
      const curIsColleague = isColleagueLabeledAgent(currentAgent);
      const curColleagueOriginId = curIsColleague ? resolveRoutedOriginOfAgent(currentAgent)?.id ?? null : null;
      const exchangedPeerIds = peerExchangedByAgentId.get(curId) ?? new Set<string>();
      const rawChildren: CachedAgentRecord[] = [];
      const rawColleagues: CachedAgentRecord[] = [];
      const rawSiblings: CachedAgentRecord[] = [];
      const rawProjectPeers: CachedAgentRecord[] = [];

      for (const candidate of lineageRecords) {
        if (candidate.id === curId) continue;
        const candWs = candidate.workspaceId ? workspacesById.get(candidate.workspaceId) : undefined;
        const isArchivedCandidate = Boolean(
          candidate.archived || (candWs?.archivedAt && !candWs?.pinnedAt),
        );

        const candParent = resolveParentOfAgent(candidate);
        const candParentWs = (candidate.labels?.["parent-workspace"] ?? "").trim();
        const isGenuineSubagentChild =
          !isIntakeOrRoutedAgent(candidate) &&
          !isColleagueLabeledAgent(candidate) &&
          Boolean(
            (candParent &&
              (candParent.id === curId ||
                (curWsId && candParent.workspaceId === curWsId && candidate.workspaceId !== curWsId))) ||
              (curWsId && candParentWs === curWsId && candidate.workspaceId !== curWsId),
          );

        const isColleagueOfCurrent =
          exchangedPeerIds.has(candidate.id) ||
          (isColleagueLabeledAgent(candidate) && resolveRoutedOriginOfAgent(candidate)?.id === curId) ||
          (curIsColleague && curColleagueOriginId === candidate.id);

        if (isGenuineSubagentChild) {
          rawChildren.push(candidate);
        } else if (isColleagueOfCurrent) {
          rawColleagues.push(candidate);
        } else if (
          !isArchivedCandidate &&
          parentRec &&
          candParent &&
          candParent.id === parentRec.id
        ) {
          rawSiblings.push(candidate);
        } else if (!isArchivedCandidate) {
          const sameProject =
            (curProjectId && candWs?.projectId === curProjectId) ||
            (curCwd && (candidate.cwd ?? "") === curCwd);
          if (sameProject) {
            rawProjectPeers.push(candidate);
          }
        }
      }

      rawChildren.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
      rawColleagues.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
      rawSiblings.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
      rawProjectPeers.sort((a, b) => {
        const aWs = a.workspaceId ? workspacesById.get(a.workspaceId) : undefined;
        const bWs = b.workspaceId ? workspacesById.get(b.workspaceId) : undefined;
        const aRun = resolveEffectiveAgentStatus(a, aWs) === "running" ? 1 : 0;
        const bRun = resolveEffectiveAgentStatus(b, bWs) === "running" ? 1 : 0;
        if (aRun !== bRun) return bRun - aRun;
        return b.updatedAtMs - a.updatedAtMs;
      });

      const [builtChildren, builtColleagues, builtSiblings] = await Promise.all([
        Promise.all(rawChildren.slice(0, 24).map(toLineageNode)),
        Promise.all(rawColleagues.slice(0, 24).map(toLineageNode)),
        Promise.all(rawSiblings.slice(0, 12).map(toLineageNode)),
      ]);
      for (const ch of builtChildren) childNodes.push({ ...ch, relationKind: "subagent" });
      for (const col of builtColleagues) colleagueNodes.push({ ...col, relationKind: "colleague" });
      for (const sb of builtSiblings) siblingNodes.push({ ...sb, relationKind: "subagent" });
      for (const pp of rawProjectPeers.slice(0, 16)) {
        projectPeerNodes.push({ ...toLightDirectoryNode(pp), relationKind: "project-peer" });
      }
    }

    // Precompute sort keys once (O(N)) before sorting lineage directory (zero Date.parse inside comparator)
    const dirWithKeys = lineageRecords.map((rec) => {
      const ws = rec.workspaceId ? workspacesById.get(rec.workspaceId) : undefined;
      const st = resolveEffectiveAgentStatus(rec, ws);
      return {
        rec,
        archRank: st === "archived" ? 1 : 0,
        runRank: st === "running" ? 1 : 0,
        ts: rec.updatedAtMs,
      };
    });
    dirWithKeys.sort((a, b) => {
      if (a.archRank !== b.archRank) return a.archRank - b.archRank;
      if (a.runRank !== b.runRank) return b.runRank - a.runRank;
      return b.ts - a.ts;
    });
    const activeDirectoryRecords = dirWithKeys.map((d) => d.rec);
    const directoryNodes = activeDirectoryRecords.slice(0, 260).map(toLightDirectoryNode);
    const directoryIdSet = new Set(directoryNodes.map((n) => n.agentId));

    const referencedNodes: SessionLineageNode[] = [];
    const seenRefIds = new Set<string>();
    const rawRefs = Array.isArray(input.referencedIds) ? input.referencedIds.slice(0, 40) : [];
    for (const rawRef of rawRefs) {
      const cleanedRef = String(rawRef ?? "")
        .trim()
        .replace(/^[`"'(<\[]+|[`"')>\],.;:!?]+$/g, "")
        .replace(/^conversation:\/\//i, "")
        .replace(/^paseo:\/\/(?:agent|workspace)\//i, "")
        .replace(/^(?:agent|workspace):[^:]+:/i, "")
        .replace(/^local:/i, "")
        .replace(/^#/, "")
        .trim()
        .toLowerCase();
      if (!cleanedRef || cleanedRef.length < 6) continue;

      let resolvedNode: SessionLineageNode | null = null;
      let matchedRec: CachedAgentRecord | null = resolveAgentByIdOrPrefix(cleanedRef);
      if (!matchedRec && cleanedRef.startsWith("wks_")) {
        matchedRec =
          activeDirectoryRecords.find((a) =>
            (a.workspaceId ?? "").toLowerCase().startsWith(cleanedRef),
          ) ?? null;
      }
      if (!matchedRec) {
        for (const rec of activeDirectoryRecords) {
          if (
            rec.id.toLowerCase().startsWith(cleanedRef) ||
            (rec.providerSessionId && rec.providerSessionId.toLowerCase().startsWith(cleanedRef))
          ) {
            matchedRec = rec;
            break;
          }
        }
      }

      if (matchedRec && matchedRec.id !== currentNode?.agentId) {
        resolvedNode = {
          ...toLightDirectoryNode(matchedRec),
          relationKind: "referenced",
        };
      } else {
        const extNode = await resolveExternalAntigravityConversationNode(cleanedRef);
        if (extNode && extNode.agentId !== currentNode?.agentId) {
          resolvedNode = extNode;
        }
      }

      if (resolvedNode && !seenRefIds.has(resolvedNode.agentId)) {
        seenRefIds.add(resolvedNode.agentId);
        referencedNodes.push(resolvedNode);
        if (!directoryIdSet.has(resolvedNode.agentId)) {
          directoryIdSet.add(resolvedNode.agentId);
          directoryNodes.push(resolvedNode);
        }
      }
    }

    const durationMs = Date.now() - startMs;
    const unlinkedFound = Number(cliReconcileRaw?.unlinked_found ?? 0);
    const linkedCount = Number(cliReconcileRaw?.linked_count ?? 0);
    const detachedCount = Number(cliReconcileRaw?.detached_count ?? 0);

    return {
      ok: true,
      action,
      current: currentNode,
      parent: parentNode,
      routedOrigin: routedOriginNode,
      siblings: siblingNodes,
      children: childNodes,
      colleagues: colleagueNodes,
      projectPeers: projectPeerNodes,
      directory: directoryNodes,
      referencedNodes,
      reconcileSummary: {
        untitledFound: Math.max(untitledFound, renamedWorkspaces.length),
        renamedCount: renamedWorkspaces.length,
        unlinkedFound,
        linkedCount,
        detachedCount,
        renamedWorkspaces,
      },
      message:
        renamedWorkspaces.length > 0 || linkedCount > 0 || detachedCount > 0
          ? `已同步 ${renamedWorkspaces.length} 个侧边栏工作区标题，关联 ${linkedCount} 个子会话，剥离 ${detachedCount} 个误挂靠队列任务`
          : currentNode
            ? `会话血缘: 父智能体=${parentNode ? parentNode.workspaceTitle : "无"} · 派生子智能体=${childNodes.length} · 协作同伴=${colleagueNodes.length} · 同项目同伴=${projectPeerNodes.length}`
            : "会话血缘检查完成",
      durationMs,
    };
  } catch (err) {
    const durationMs = Date.now() - startMs;
    const errMsg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      action,
      current: null,
      parent: null,
      siblings: [],
      children: [],
      reconcileSummary: {
        untitledFound: 0,
        renamedCount: 0,
        unlinkedFound: 0,
        linkedCount: 0,
        renamedWorkspaces: [],
      },
      message: `Session lineage error: ${errMsg}`,
      durationMs,
    };
  }
}

export async function handleManagePeerAgents(
  input: RpcInput<typeof managePeerAgentsRpc>,
  _context: PluginHandlerContext,
) {
  const startMs = Date.now();
  const action = input.action ?? "status";
  // Shared files on `status`, the recording check on `verify_presence` (server/peer-presence.ts).
  // Runs beside the status call and never rejects: a failed run comes back as null (unknown).
  const presencePending = collectPeerPresence(
    action,
    (args) => execCommand(ANTIGRAVITY_OPS_BIN, args, { timeout: 20_000 }),
    { home: os.homedir() },
  );
  try {
    if (action === "enable_all") {
      await execCommand(ANTIGRAVITY_OPS_BIN, ["peers", "enable", "--json"], {
        timeout: 20_000,
      });
    } else if (action === "heal_outbox") {
      await execCommand(ANTIGRAVITY_OPS_BIN, ["peers", "outbox", "--heal", "--json"], {
        timeout: 20_000,
      });
      await execCommand(ANTIGRAVITY_OPS_BIN, ["peers", "reconcile", "--json"], {
        timeout: 20_000,
      });
    }

    const statusArgs = ["peers", "status", "--json"];
    if (input.cwd && input.cwd.trim()) {
      statusArgs.push("--cwd", input.cwd.trim());
    }
    const { stdout: statusStdout } = await execCommand(ANTIGRAVITY_OPS_BIN, statusArgs, {
      timeout: 15_000,
    });
    const statusJson = JSON.parse(statusStdout.trim() || "{}") as Record<string, unknown>;
    const blockVersion = Number(statusJson.block_version ?? 5);
    const antigravityChannel = String(statusJson.antigravity_channel ?? "cli-fallback");

    const rawSurfaces = Array.isArray(statusJson.surfaces) ? statusJson.surfaces : [];
    const surfaces = rawSurfaces.map((s) => {
      const obj = (s ?? {}) as Record<string, unknown>;
      return {
        name: String(obj.name ?? ""),
        state: String(obj.state ?? "unknown"),
        version: typeof obj.version === "number" ? obj.version : null,
        covers: String(obj.covers ?? ""),
        target: String(obj.target ?? obj.note ?? ""),
      };
    });

    const rawProfiles = Array.isArray(statusJson.profiles) ? statusJson.profiles : [];
    const profiles = rawProfiles.map((p) => {
      const obj = (p ?? {}) as Record<string, unknown>;
      const provider = String(obj.provider ?? "");
      const model = String(obj.model ?? "");
      return {
        id: String(obj.id ?? ""),
        name: String(obj.name ?? ""),
        provider,
        model,
        launchFlags: provider && model ? `--provider ${provider}/${model}` : "",
      };
    });

    const rawPeers = Array.isArray(statusJson.peers) ? statusJson.peers : [];
    let activePeersCount = 0;
    let closedPeersCount = 0;
    for (const p of rawPeers) {
      const st = String((p as Record<string, unknown>)?.status ?? "");
      if (st === "running" || st === "idle") activePeersCount += 1;
      else closedPeersCount += 1;
    }

    let outboxSummary = "outbox: ok";
    try {
      const { stdout: obOut } = await execCommand(ANTIGRAVITY_OPS_BIN, ["peers", "outbox"], {
        timeout: 10_000,
      });
      const firstLine = (obOut.trim().split("\n")[0] ?? "").trim();
      if (firstLine) outboxSummary = firstLine;
    } catch {
      // Ignore
    }

    let resolvedPreview: {
      query: string;
      matchedProfiles: string[];
      sampleReviewCommand: string;
    } | null = null;

    if (action === "test_resolve" || (input.profileQuery && input.profileQuery.trim())) {
      const q = (input.profileQuery || "gemini4, opus 5.5").trim();
      const parts = q
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean);
      const revArgs = ["peers", "review"];
      for (const part of parts.length > 0 ? parts : ["gemini4", "opus 5.5"]) {
        revArgs.push("--profile", part);
      }
      revArgs.push("--prompt", "Cross-critique and improve the current design", "--dry-run", "--json");
      const { stdout: revOut } = await execCommand(ANTIGRAVITY_OPS_BIN, revArgs, {
        timeout: 15_000,
      });
      const revJson = JSON.parse(revOut.trim() || "{}") as Record<string, unknown>;
      const matched = Array.isArray(revJson.profiles)
        ? revJson.profiles.map((x) => String(x))
        : [];
      const flags = matched.map((m) => `--profile "${m}"`).join(" ");
      resolvedPreview = {
        query: q,
        matchedProfiles: matched,
        sampleReviewCommand: `antigravity-ops peers review ${flags} --prompt "<task>"`,
      };
    }

    const presenceFields = await presencePending;
    const durationMs = Date.now() - startMs;
    const enabledCount = surfaces.filter((s) => s.state === "enabled").length;
    const message = resolvedPreview
      ? `Resolved "${resolvedPreview.query}" -> [${resolvedPreview.matchedProfiles.join(", ")}] · Command: ${resolvedPreview.sampleReviewCommand}`
      : `Peer Block v${blockVersion} (${enabledCount}/4 auto surfaces enabled) · Profiles=${profiles.length} · Active Peers=${activePeersCount} (Closed=${closedPeersCount} folded)`;

    return {
      ok: true,
      action,
      blockVersion,
      antigravityChannel,
      surfaces,
      profiles,
      activePeersCount,
      closedPeersCount,
      outboxSummary,
      resolvedPreview,
      ...presenceFields,
      message,
      durationMs,
    };
  } catch (err) {
    const presenceFields = await presencePending;
    const durationMs = Date.now() - startMs;
    const errMsg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      action,
      blockVersion: 5,
      antigravityChannel: "cli-fallback",
      surfaces: [],
      profiles: [],
      activePeersCount: 0,
      closedPeersCount: 0,
      outboxSummary: "outbox: unknown",
      resolvedPreview: null,
      ...presenceFields,
      message: `Peer agents reconciler error: ${errMsg}`,
      durationMs,
    };
  }
}
