/**
 * Native in-process Antigravity subagent tree inspector (`finder.manage_subagents`).
 *
 * Replaces spawning `python3 antigravity-ops subagents tree --json` (~17-20s latency
 * and ~561 MB RSS per invocation) with an async Node.js reader backed by:
 *   1. Shared two-level incremental `agent-index-cache.ts` (<1ms warm).
 *   2. `mtimeMs:size` cached `workspaces.json` and `swarm/members.json`.
 *   3. Chunked `Buffer.indexOf` marker pre-filtering (skips transcripts without
 *      `invoke_subagent` or `swarm/members.json` and caches negative hits).
 *   4. Per-transcript `mtimeMs:size` parsed cache (dynamic `ageSecs` / `status`
 *      recomputed in O(1) on every read so running -> completed transitions stay exact).
 *   5. Zero `*Sync` filesystem calls and zero Python subprocess spawns.
 */
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type {
  FlatSubagentNode,
  SubagentAgentTree,
  SubagentTimelineItem,
  SubagentTimerOrTaskNode,
  manageSubagentsRpc,
} from "../shared/contracts";
import {
  type SwarmBoardDoneState,
  type SwarmMemberRuntimeState,
  classifySwarmMemberRuntimeStatus,
  didSwarmTurnEnd,
  isSwarmSystemRoleWorker,
  parseSwarmBoardDoneState,
  summarizeSwarmLifecycle,
} from "../shared/swarm-sidebar-state";
import {
  type CachedAgentRecord,
  getAgentIndex,
  normalizeAgentWorkspaceKey,
  readJsonFileCached,
  runWithConcurrency,
} from "./agent-index-cache";
import { readAntigravityConversationTailStep } from "./antigravity-step-timestamps";
import {
  fileContainsAnyAsciiNeedle,
  resetTranscriptPathCacheForTesting,
  resolveAntigravityTranscriptPathFast,
} from "./transcript-tail";

const MAX_TRANSCRIPT_BYTES = 64 * 1024 * 1024;
const MAX_SUBAGENT_DEPTH = 5;
const PARSE_CACHE_MAX_ENTRIES = 512;
const MARKER_CACHE_MAX_ENTRIES = 1024;
const BATCH_SCAN_CONCURRENCY = 16;

interface RawSubagentCallMeta {
  childCid: string;
  toolCallId: string;
  stepIndex: number;
  subAgentType: string;
  role: string;
  provider?: string;
  model?: string;
  prompt: string;
  logUri: string;
  timestamp: string | null;
  swarmRawMember?: Record<string, unknown>;
  swarmRole?: string;
  swarmMembersMtimeMs?: number;
  swarmBoardDone?: SwarmBoardDoneState;
  isSystemRoleWorker?: boolean;
}

interface ParsedTranscriptStatic {
  conversationId: string;
  transcriptPath: string;
  mtimeMs: number;
  size: number;
  swarmMtimeMs: number;
  swarmSize: number;
  updatedAt: string;
  stepCount: number;
  toolCallCount: number;
  lastToolName: string;
  firstPromptPreview: string;
  lastMessagePreview: string;
  lastErrorText: string;
  hasUnsettledError: boolean;
  lastUserPos: number;
  lastReplyPos: number;
  lastStepHasTools: boolean;
  subagents: RawSubagentCallMeta[];
  timersAndTasks: SubagentTimerOrTaskNode[];
  completedChildren: string[];
  timeline: SubagentTimelineItem[];
  tailRows: Array<Record<string, unknown>>;
  hasSwarmMembers: boolean;
  swarmTitle: string | null;
  swarmBoardPostCount: number;
}

interface ParsedTranscriptResolved extends ParsedTranscriptStatic {
  mtimeAgeSeconds: number;
  status: "running" | "completed" | "failed";
  resolvedTimersAndTasks: SubagentTimerOrTaskNode[];
}

interface MarkerCacheEntry {
  mtimeMs: number;
  size: number;
  swarmMtimeMs: number;
  swarmSize: number;
  hasSubagentOrSwarm: boolean;
}

type TranscriptStaticOutcome =
  | { status: "found"; parsed: ParsedTranscriptStatic }
  | { status: "empty" }
  | { status: "read_error" };

type BuildTreeOutcome =
  | { status: "found"; tree: SubagentAgentTree }
  | { status: "empty" }
  | { status: "read_error" };

const transcriptParseCache = new Map<string, ParsedTranscriptStatic>();
const transcriptParseInFlight = new Map<string, Promise<TranscriptStaticOutcome>>();
const markerCache = new Map<string, MarkerCacheEntry>();

const nativeStats = {
  parseCacheHits: 0,
  parseCacheMisses: 0,
  markerCacheHits: 0,
  markerSkipCount: 0,
  spawns: 0,
};

export function getSubagentNativeStats() {
  return { ...nativeStats };
}

export function resetSubagentNativeCacheForTesting(): void {
  transcriptParseCache.clear();
  transcriptParseInFlight.clear();
  markerCache.clear();
  resetTranscriptPathCacheForTesting();
  nativeStats.parseCacheHits = 0;
  nativeStats.parseCacheMisses = 0;
  nativeStats.markerCacheHits = 0;
  nativeStats.markerSkipCount = 0;
  nativeStats.spawns = 0;
}

function unquoteJsonArg(val: unknown): unknown {
  if (typeof val !== "string") return val;
  const s = val.trim();
  if (
    (s.startsWith('"') && s.endsWith('"')) ||
    (s.startsWith("{") && s.endsWith("}")) ||
    (s.startsWith("[") && s.endsWith("]"))
  ) {
    try {
      return JSON.parse(s);
    } catch {
      return val;
    }
  }
  return val;
}

function cleanSubagentPrompt(rawTxt: string): string {
  let txt = rawTxt;
  const marker = "\n\n<!-- vec-slash-directive -->\n";
  const idx = txt.indexOf(marker);
  if (idx !== -1) txt = txt.slice(0, idx);
  if (txt.startsWith("\u200b/")) txt = txt.slice(1);
  return txt.trim();
}

function extractFastLineHeaderFields(line: string): { stepIndex: number | null; createdAt: string | null } {
  const head = line.length > 320 ? line.slice(0, 320) : line;
  let stepIndex: number | null = null;
  let createdAt: string | null = null;
  const sm = /"step_index"\s*:\s*(\d+)/.exec(head);
  if (sm) {
    const parsed = Number.parseInt(sm[1]!, 10);
    if (Number.isFinite(parsed)) stepIndex = parsed;
  }
  const cm = /"created_at"\s*:\s*"([^"]+)"/.exec(head);
  if (cm?.[1]) createdAt = cm[1];
  return { stepIndex, createdAt };
}

async function statSwarmMembers(transcriptPath: string): Promise<{
  path: string;
  exists: boolean;
  mtimeMs: number;
  size: number;
}> {
  const swarmMembersPath = path.join(path.dirname(path.dirname(transcriptPath)), "swarm", "members.json");
  try {
    const st = await fs.stat(swarmMembersPath);
    if (st.isFile()) {
      return { path: swarmMembersPath, exists: true, mtimeMs: st.mtimeMs, size: st.size };
    }
  } catch {
    // absent
  }
  return { path: swarmMembersPath, exists: false, mtimeMs: 0, size: 0 };
}

/**
 * Checks whether a non-empty JSONL transcript appears truncated mid-write by
 * inspecting its final non-empty line (reading at most the trailing 64 KB).
 * Returns `"clean"` when the tail ends with a complete JSON object,
 * `"truncated"` when the tail looks half-written, or `"read_error"` on I/O failure.
 */
async function inspectJsonlTranscriptTail(
  filePath: string,
  fileSize: number,
): Promise<"clean" | "truncated" | "read_error"> {
  if (fileSize <= 0) return "truncated";
  const TAIL_CAP = 64 * 1024;
  const start = Math.max(0, fileSize - TAIL_CAP);
  const length = fileSize - start;
  let fh: fs.FileHandle | null = null;
  try {
    fh = await fs.open(filePath, "r");
    const buf = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
      const { bytesRead } = await fh.read(buf, offset, length - offset, start + offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    if (offset <= 0) return "truncated";
    const text = buf.subarray(0, offset).toString("utf8");
    const parts = text.split(/\r?\n/);
    let lastIdx = parts.length - 1;
    while (lastIdx >= 0 && !parts[lastIdx]!.trim()) {
      lastIdx -= 1;
    }
    if (lastIdx < 0) return "truncated";
    const lastLine = parts[lastIdx]!.trim();
    if (start > 0 && lastIdx === 0) {
      // Single JSONL line larger than 64 KB: check whether it closes cleanly with `}`.
      return lastLine.endsWith("}") ? "clean" : "truncated";
    }
    try {
      const parsed = JSON.parse(lastLine) as unknown;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? "clean" : "truncated";
    } catch {
      return "truncated";
    }
  } catch {
    return "read_error";
  } finally {
    await fh?.close();
  }
}

/**
 * Fast async check for whether a transcript has `invoke_subagent`, `swarm`, or `swarm/members.json`.
 * Uses chunked `Buffer.indexOf` + `mtimeMs:size` caching so large transcripts without subagents
 * never allocate full-file V8 strings.
 */
export async function transcriptHasSubagentOrSwarmActivity(
  conversationId: string,
  homeDir = os.homedir(),
): Promise<boolean> {
  const cid = conversationId.trim();
  if (!cid || !/^[A-Za-z0-9-]+$/.test(cid)) return false;

  const tPath = await resolveAntigravityTranscriptPathFast(cid, homeDir, {
    preferCompact: true,
    maxBytes: MAX_TRANSCRIPT_BYTES,
  });
  if (!tPath) return false;

  const [tStat, swarmStat] = await Promise.all([
    fs.stat(tPath).catch(() => null),
    statSwarmMembers(tPath),
  ]);
  if (!tStat || !tStat.isFile()) return false;

  const cached = markerCache.get(tPath);
  if (
    cached &&
    cached.mtimeMs === tStat.mtimeMs &&
    cached.size === tStat.size &&
    cached.swarmMtimeMs === swarmStat.mtimeMs &&
    cached.swarmSize === swarmStat.size
  ) {
    nativeStats.markerCacheHits += 1;
    return cached.hasSubagentOrSwarm;
  }

  let hasActivity = swarmStat.exists;
  if (!hasActivity) {
    const scan = await fileContainsAnyAsciiNeedle(
      tPath,
      ['"invoke_subagent"', '"swarm"'],
      MAX_TRANSCRIPT_BYTES,
    );
    // N3: never cache a negative marker when the file could not be read or is truncated mid-write.
    if (scan === null) return false;
    if (!scan.found) {
      const tailState = await inspectJsonlTranscriptTail(tPath, tStat.size);
      if (tailState !== "clean") return false;
    }
    hasActivity = scan.found;
  }

  if (markerCache.size >= MARKER_CACHE_MAX_ENTRIES) {
    const oldest = markerCache.keys().next().value;
    if (oldest !== undefined) markerCache.delete(oldest);
  }
  markerCache.set(tPath, {
    mtimeMs: tStat.mtimeMs,
    size: tStat.size,
    swarmMtimeMs: swarmStat.mtimeMs,
    swarmSize: swarmStat.size,
    hasSubagentOrSwarm: hasActivity,
  });
  return hasActivity;
}

async function parseSingleTranscriptStatic(
  cid: string,
  options: {
    homeDir: string;
    isChild: boolean;
    includeTimeline: boolean;
    maxTimelineItems: number;
    requireSubagentMarker: boolean;
  },
): Promise<TranscriptStaticOutcome> {
  const tPath = await resolveAntigravityTranscriptPathFast(cid, options.homeDir, {
    preferCompact: true,
    maxBytes: MAX_TRANSCRIPT_BYTES,
  });
  if (!tPath) return { status: "read_error" };

  const [tStat, swarmStat] = await Promise.all([
    fs.stat(tPath).catch(() => null),
    options.isChild
      ? Promise.resolve({ path: "", exists: false, mtimeMs: 0, size: 0 })
      : statSwarmMembers(tPath),
  ]);
  if (!tStat || !tStat.isFile() || tStat.size <= 0 || tStat.size > MAX_TRANSCRIPT_BYTES) {
    return { status: "read_error" };
  }

  // Negative marker fast-skip before parsing
  if (options.requireSubagentMarker) {
    const cachedMarker = markerCache.get(tPath);
    if (
      cachedMarker &&
      cachedMarker.mtimeMs === tStat.mtimeMs &&
      cachedMarker.size === tStat.size &&
      cachedMarker.swarmMtimeMs === swarmStat.mtimeMs &&
      cachedMarker.swarmSize === swarmStat.size
    ) {
      nativeStats.markerCacheHits += 1;
      if (!cachedMarker.hasSubagentOrSwarm) {
        nativeStats.markerSkipCount += 1;
        return { status: "empty" };
      }
    } else if (!swarmStat.exists) {
      const scan = await fileContainsAnyAsciiNeedle(
        tPath,
        ['"invoke_subagent"'],
        MAX_TRANSCRIPT_BYTES,
      );
      // N3: read error must NOT write markerCache and must return read_error (never empty).
      if (scan === null) {
        return { status: "read_error" };
      }
      if (!scan.found) {
        const tailState = await inspectJsonlTranscriptTail(tPath, tStat.size);
        if (tailState !== "clean") {
          return { status: "read_error" };
        }
      }
      const found = scan.found;
      if (markerCache.size >= MARKER_CACHE_MAX_ENTRIES) {
        const oldest = markerCache.keys().next().value;
        if (oldest !== undefined) markerCache.delete(oldest);
      }
      markerCache.set(tPath, {
        mtimeMs: tStat.mtimeMs,
        size: tStat.size,
        swarmMtimeMs: swarmStat.mtimeMs,
        swarmSize: swarmStat.size,
        hasSubagentOrSwarm: found,
      });
      if (!found) {
        nativeStats.markerSkipCount += 1;
        return { status: "empty" };
      }
    }
  }

  const cacheKey = `${tPath}|${options.isChild ? "c" : "r"}|${options.includeTimeline ? `t${options.maxTimelineItems}` : "s"}`;
  const existing = transcriptParseCache.get(cacheKey);
  if (
    existing &&
    existing.mtimeMs === tStat.mtimeMs &&
    existing.size === tStat.size &&
    existing.swarmMtimeMs === swarmStat.mtimeMs &&
    existing.swarmSize === swarmStat.size
  ) {
    nativeStats.parseCacheHits += 1;
    return { status: "found", parsed: existing };
  }

  const flightKey = `${cacheKey}@${tStat.mtimeMs}:${tStat.size}:${swarmStat.mtimeMs}:${swarmStat.size}`;
  const active = transcriptParseInFlight.get(flightKey);
  if (active) {
    return active;
  }

  const work = (async (): Promise<TranscriptStaticOutcome> => {
    nativeStats.parseCacheMisses += 1;
    let rawContent = "";
    try {
      rawContent = await fs.readFile(tPath, "utf8");
    } catch {
      return { status: "read_error" };
    }

    if (options.requireSubagentMarker && !rawContent.includes('"invoke_subagent"') && !swarmStat.exists) {
      const checkLines = rawContent.split(/\r?\n/);
      let lastNonEmpty = "";
      for (let li = checkLines.length - 1; li >= 0; li -= 1) {
        const t = checkLines[li]!.trim();
        if (t) {
          lastNonEmpty = t;
          break;
        }
      }
      if (!lastNonEmpty) return { status: "read_error" };
      try {
        const p = JSON.parse(lastNonEmpty) as unknown;
        if (!p || typeof p !== "object" || Array.isArray(p)) return { status: "read_error" };
      } catch {
        return { status: "read_error" };
      }
      return { status: "empty" };
    }

    const lines = rawContent.split(/\r?\n/);
    const subagents: RawSubagentCallMeta[] = [];
    const timersAndTasks: SubagentTimerOrTaskNode[] = [];
    const taskMap = new Map<string, SubagentTimerOrTaskNode>();
    const completedChildren = new Set<string>();
    const timelineItems: SubagentTimelineItem[] = [];

    let stepCount = 0;
    let toolCallCount = 0;
    let lastToolName = "";
    let lastMessagePreview = "";
    let firstPromptPreview = "";
    let lastUserPos = -1;
    let lastReplyPos = -1;
    let lastErrPos = -1;
    let lastErrText = "";
    let lastStepHasTools = false;
    let lastUpdatedAt = "";

    for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
      const line = lines[lineIdx]!;
      if (!line || !line.trim()) continue;

      const isRelevant =
        line.includes('"PLANNER_RESPONSE"') ||
        line.includes('"USER_INPUT"') ||
        line.includes('"SYSTEM_MESSAGE"') ||
        line.includes('"ERROR_MESSAGE"');

      if (!isRelevant) {
        const fast = extractFastLineHeaderFields(line);
        if (fast.stepIndex !== null && fast.stepIndex + 1 > stepCount) {
          stepCount = fast.stepIndex + 1;
        }
        if (fast.createdAt) {
          lastUpdatedAt = fast.createdAt;
        }
        continue;
      }

      let row: Record<string, unknown>;
      try {
        const parsed = JSON.parse(line) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
        row = parsed as Record<string, unknown>;
      } catch {
        continue;
      }

      const rStep = typeof row.step_index === "number" ? row.step_index : null;
      if (rStep !== null && rStep + 1 > stepCount) stepCount = rStep + 1;
      const rCreated = typeof row.created_at === "string" && row.created_at ? row.created_at : null;
      if (rCreated) lastUpdatedAt = rCreated;
      const rType = row.type;
      const rSrc = row.source;
      const rContent = typeof row.content === "string" ? row.content : "";

      if (rType === "ERROR_MESSAGE") {
        lastErrPos = lineIdx;
        const errRaw = String(row.error ?? rContent ?? "Interrupted").trim();
        if (errRaw) lastErrText = errRaw;
        continue;
      }

      if (rType === "SYSTEM_MESSAGE" && rSrc === "SYSTEM" && rContent) {
        if (rContent.toLowerCase().includes("subagents and background tasks have been stopped")) {
          for (const prevS of subagents) completedChildren.add(prevS.childCid);
          for (const existingT of taskMap.values()) {
            if (existingT.status === "running") existingT.status = "completed";
          }
        }
        const mIdle = /Subagent\s+([A-Za-z0-9-]+)\s+has gone idle/i.exec(rContent);
        if (mIdle?.[1]) completedChildren.add(mIdle[1]);

        const mMsg = /\[Message\]\s+timestamp=(\S+)\s+sender=([^\s]+)\s+priority=\S+\s+content=([\s\S]*?)(?:<\/SYSTEM_MESSAGE>|$)/.exec(
          rContent,
        );
        if (mMsg) {
          const tsVal = mMsg[1] ?? "";
          const sender = mMsg[2] ?? "";
          const body = mMsg[3] ?? "";
          const isInternalTaskOrSelf =
            sender === cid ||
            sender.includes("/") ||
            /^Task id\s+"[^"]+"\s+(?:finished|was canceled|failed)\s+with result:/i.test(body.trim());

          if (isInternalTaskOrSelf) {
            const taskEntry = taskMap.get(sender);
            if (taskEntry && taskEntry.status === "running") {
              taskEntry.status = body.toLowerCase().includes("was canceled") ? "canceled" : "completed";
            }
          } else if (sender && sender !== "system") {
            completedChildren.add(sender);
            const taskEntry = taskMap.get(sender);
            if (taskEntry && taskEntry.status === "running") {
              taskEntry.status = "completed";
            }
            const isNestedChildReport = subagents.some((s) => s.childCid === sender);
            if (options.isChild && !isNestedChildReport) {
              const cleaned = cleanSubagentPrompt(body);
              if (cleaned) {
                lastUserPos = lineIdx;
                if (!firstPromptPreview) firstPromptPreview = cleaned.slice(0, 260);
                if (options.includeTimeline) {
                  const disp =
                    timelineItems.length === 0 ? cleaned : `[From ${sender.slice(0, 8)}]\n${cleaned}`;
                  timelineItems.push({
                    id: `${cid}:step:${rStep ?? lineIdx}`,
                    stepIndex: rStep ?? lineIdx,
                    type: "user_message",
                    sender,
                    text: disp.slice(0, 8000),
                    timestamp: rCreated ?? tsVal,
                  });
                }
              }
            }
          } else if (options.isChild && sender === "system" && !mIdle) {
            const cleanedSys = cleanSubagentPrompt(body);
            if (cleanedSys && !cleanedSys.toLowerCase().includes("periodic system reminder")) {
              if (lastUserPos < 0) lastUserPos = lineIdx;
              if (!firstPromptPreview) firstPromptPreview = cleanedSys.slice(0, 260);
            }
          }
        }
        continue;
      }

      if (rType === "USER_INPUT" && rSrc === "USER_EXPLICIT" && rContent) {
        lastUserPos = lineIdx;
        for (const prevS of subagents) completedChildren.add(prevS.childCid);
        const mReq = /<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/.exec(rContent);
        const cleaned = cleanSubagentPrompt(mReq?.[1] ?? rContent);
        if (cleaned) {
          if (!firstPromptPreview) firstPromptPreview = cleaned.slice(0, 260);
          if (options.includeTimeline) {
            timelineItems.push({
              id: `${cid}:step:${rStep ?? lineIdx}`,
              stepIndex: rStep ?? lineIdx,
              type: "user_message",
              text: cleaned.slice(0, 8000),
              timestamp: rCreated,
            });
          }
        }
        continue;
      }

      if (rType === "PLANNER_RESPONSE") {
        const txt = rContent.trim();
        if (txt) {
          lastReplyPos = lineIdx;
          lastMessagePreview = txt.slice(0, 360);
          if (options.includeTimeline) {
            timelineItems.push({
              id: `${cid}:step:${rStep ?? lineIdx}:msg`,
              stepIndex: rStep ?? lineIdx,
              type: "assistant_message",
              text: txt.slice(0, 8000),
              timestamp: rCreated,
            });
          }
        }
        const tcs = Array.isArray(row.tool_calls) ? row.tool_calls : [];
        lastStepHasTools = tcs.length > 0;
        const claimedSubagentLines = new Set<number>();
        const claimedSubagentCids = new Set<string>();

        for (let ti = 0; ti < tcs.length; ti += 1) {
          const rawTc = tcs[ti];
          if (!rawTc || typeof rawTc !== "object" || Array.isArray(rawTc)) continue;
          const tc = rawTc as Record<string, unknown>;
          const tcName = String(tc.name ?? "tool");
          toolCallCount += 1;
          lastToolName = tcName;
          const rawArgs =
            tc.args && typeof tc.args === "object" && !Array.isArray(tc.args)
              ? (tc.args as Record<string, unknown>)
              : {};
          const args: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(rawArgs)) {
            args[k] = unquoteJsonArg(v);
          }

          const stepNum = rStep ?? lineIdx;
          const tcId = `vec-replay:${cid}:${stepNum}:tc:${ti}`;
          let childCid = "";
          let childLog = String(args.LogUri ?? "");
          let timerInfo: SubagentTimerOrTaskNode | null = null;

          if (tcName === "invoke_subagent") {
            const subType = String(args.TypeName ?? "subagent");
            const roleStr = String(args.Role ?? "").trim();
            const promptStr = String(args.Prompt ?? "").trim();
            const lookEnd = Math.min(lines.length, lineIdx + tcs.length + 7);
            for (let look = lineIdx + 1; look < lookEnd; look += 1) {
              if (claimedSubagentLines.has(look)) continue;
              const lLine = lines[look]!;
              if (lLine.includes('"PLANNER_RESPONSE"')) break;
              if (!lLine.includes('"GENERIC"') || !lLine.includes("conversationId")) continue;
              let candCid = "";
              let candLog = "";
              try {
                const gRow = JSON.parse(lLine) as Record<string, unknown>;
                const gContent = String(gRow.content ?? "");
                const cm = /"conversationId"\s*:\s*"([A-Za-z0-9-]+)"/.exec(gContent);
                const lm = /"logAbsoluteUri"\s*:\s*"([^"]+)"/.exec(gContent);
                if (cm?.[1]) candCid = cm[1];
                if (lm?.[1]) candLog = lm[1];
              } catch {
                const cm = /\\"conversationId\\"\s*:\s*\\"([A-Za-z0-9-]+)\\"/.exec(lLine);
                if (cm?.[1]) candCid = cm[1];
              }
              if (candCid && !claimedSubagentCids.has(candCid)) {
                childCid = candCid;
                if (candLog) childLog = candLog;
                claimedSubagentLines.add(look);
                claimedSubagentCids.add(candCid);
                break;
              }
            }
            if (childCid) {
              const rawSubModel = String(args.Model ?? args.model ?? "").trim();
              const subModel =
                rawSubModel && rawSubModel.toLowerCase() !== "inherit"
                  ? rawSubModel
                  : undefined;
              subagents.push({
                childCid,
                toolCallId: tcId,
                stepIndex: stepNum,
                subAgentType: subType,
                role: roleStr,
                ...(subModel ? { model: subModel } : {}),
                prompt: promptStr.slice(0, 300),
                logUri: childLog,
                timestamp: rCreated,
              });
            }
          } else if (tcName === "schedule") {
            const durVal = args.DurationSeconds;
            const cronVal = args.CronExpression;
            const condVal = String(args.TimerCondition ?? "never");
            const promptVal = String(args.Prompt ?? "").trim();
            let tTaskId = `${cid}/timer-${stepNum}`;
            let tStatus: "running" | "completed" | "canceled" = "completed";
            const lookEnd = Math.min(lines.length, lineIdx + tcs.length + 3);
            for (let look = lineIdx + 1; look < lookEnd; look += 1) {
              const lLine = lines[look]!;
              if (lLine.includes('"PLANNER_RESPONSE"')) break;
              if (!lLine.includes('"GENERIC"')) continue;
              try {
                const gRow = JSON.parse(lLine) as Record<string, unknown>;
                const gC = String(gRow.content ?? "");
                const gSt = String(gRow.status ?? "");
                const mTid = /task id:\s*([^\s\n]+)/.exec(gC);
                if (mTid?.[1]) tTaskId = mTid[1];
                if (gC.includes("Wait cancelled") || gC.toLowerCase().includes("cancelled")) {
                  tStatus = "canceled";
                } else if (gSt === "RUNNING" || gC.includes("running as a background task")) {
                  tStatus = "running";
                }
              } catch {
                // ignore
              }
              break;
            }
            const parsedDur =
              typeof durVal === "number" && Number.isFinite(durVal)
                ? Math.round(durVal)
                : typeof durVal === "string" && /^\d+$/.test(durVal.trim())
                  ? Number.parseInt(durVal.trim(), 10)
                  : null;
            timerInfo = {
              id: tcId,
              taskId: tTaskId,
              kind: "timer",
              stepIndex: stepNum,
              durationSeconds: parsedDur,
              cronExpression: cronVal ? String(cronVal) : null,
              timerCondition: condVal || null,
              prompt: promptVal.slice(0, 240),
              status: tStatus,
              timestamp: rCreated,
            };
            timersAndTasks.push(timerInfo);
            taskMap.set(tTaskId, timerInfo);
          } else if (tcName === "run_command") {
            const lookEnd = Math.min(lines.length, lineIdx + tcs.length + 2);
            for (let look = lineIdx + 1; look < lookEnd; look += 1) {
              const lLine = lines[look]!;
              if (lLine.includes('"PLANNER_RESPONSE"')) break;
              if (!lLine.includes('"GENERIC"') || !lLine.includes("background task")) continue;
              try {
                const gRow = JSON.parse(lLine) as Record<string, unknown>;
                const gC = String(gRow.content ?? "");
                const gSt = String(gRow.status ?? "");
                const mTid = /task id:\s*([^\s\n]+)/.exec(gC);
                if (mTid?.[1]) {
                  const bTid = mTid[1];
                  const bInfo: SubagentTimerOrTaskNode = {
                    id: tcId,
                    taskId: bTid,
                    kind: "background_task",
                    stepIndex: stepNum,
                    durationSeconds: null,
                    cronExpression: null,
                    timerCondition: null,
                    prompt: String(args.toolSummary ?? args.CommandLine ?? "").slice(0, 240),
                    status: gSt === "RUNNING" ? "running" : "completed",
                    timestamp: rCreated,
                  };
                  timersAndTasks.push(bInfo);
                  taskMap.set(bTid, bInfo);
                }
              } catch {
                // ignore
              }
              break;
            }
          } else if (tcName === "manage_task") {
            const actVal = String(args.Action ?? "status");
            const tidVal = String(args.TaskId ?? "");
            const lookEnd = Math.min(lines.length, lineIdx + tcs.length + 2);
            for (let look = lineIdx + 1; look < lookEnd; look += 1) {
              const lLine = lines[look]!;
              if (lLine.includes('"PLANNER_RESPONSE"')) break;
              if (!lLine.includes('"GENERIC"')) continue;
              try {
                const gRow = JSON.parse(lLine) as Record<string, unknown>;
                const gC = String(gRow.content ?? "");
                if (tidVal && taskMap.has(tidVal)) {
                  const entry = taskMap.get(tidVal)!;
                  if (gC.toLowerCase().includes("cancelled") || actVal === "kill") {
                    entry.status = "canceled";
                  } else if (gC.includes("Status: DONE") || gC.includes("Status: COMPLETED")) {
                    entry.status = "completed";
                  } else if (gC.includes("Status: RUNNING")) {
                    entry.status = "running";
                  }
                }
                if (gC.includes("No background tasks are currently running")) {
                  for (const existingT of taskMap.values()) {
                    if (existingT.status === "running") existingT.status = "completed";
                  }
                }
              } catch {
                // ignore
              }
              break;
            }
          } else if (tcName === "send_message") {
            const recCid = String(args.Recipient ?? "").trim();
            if (recCid) childCid = recCid;
          }

          if (options.includeTimeline) {
            let summaryTarget = "";
            if (tcName === "schedule" && timerInfo) {
              const durLbl = timerInfo.durationSeconds
                ? `${timerInfo.durationSeconds}s`
                : (timerInfo.cronExpression ?? "timer");
              const condLbl = timerInfo.timerCondition
                ? ` · cond=${timerInfo.timerCondition.slice(0, 12)}`
                : "";
              summaryTarget = `Timer (${durLbl}${condLbl}): ${timerInfo.prompt}`;
            } else if (tcName === "manage_task") {
              summaryTarget = `${String(args.Action ?? "status")} ${String(args.TaskId ?? "")}`.trim();
            } else if (tcName === "send_message") {
              const recS = String(args.Recipient ?? "").slice(0, 8);
              const msgS = String(args.Message ?? "").trim().slice(0, 220);
              summaryTarget = recS ? `To ${recS}: ${msgS}` : msgS;
            } else {
              summaryTarget = String(
                args.CommandLine ??
                  args.Path ??
                  args.AbsolutePath ??
                  args.TargetFile ??
                  args.Role ??
                  args.TypeName ??
                  args.query ??
                  args.Prompt ??
                  "",
              );
            }
            timelineItems.push({
              id: tcId,
              stepIndex: stepNum,
              type: "tool_call",
              name: tcName,
              summary: summaryTarget.slice(0, 300),
              childConversationId: childCid || null,
              subAgentType: tcName === "invoke_subagent" ? String(args.TypeName ?? "") : null,
              timestamp: rCreated,
            });
          }
        }

        if (options.isChild && (lastToolName === "send_message" || lastToolName === "swarm_wait")) {
          lastStepHasTools = false;
          lastReplyPos = lineIdx;
        }
      }
    }

    // Capture tail parsed JSONL rows (last 40 non-empty lines, incl. GENERIC tool results)
    // so Swarm `didSwarmTurnEnd` / `classifySwarmMemberRuntimeStatus` has exact official parity.
    const tailRows: Array<Record<string, unknown>> = [];
    for (let ti = lines.length - 1; ti >= 0 && tailRows.length < 40; ti -= 1) {
      const tLine = lines[ti]!;
      if (!tLine || !tLine.trim()) continue;
      try {
        const parsedTail = JSON.parse(tLine) as unknown;
        if (parsedTail && typeof parsedTail === "object" && !Array.isArray(parsedTail)) {
          tailRows.unshift(parsedTail as Record<string, unknown>);
        }
      } catch {
        // ignore torn final line
      }
    }

    // Include native Swarm workers from `.system_generated/swarm/members.json`
    let hasSwarmMembers = false;
    let swarmTitle: string | null = null;
    let swarmBoardPostCount = 0;
    if (!options.isChild && swarmStat.exists) {
      try {
        const mDoc = await readJsonFileCached<{
          title?: string;
          members?: Record<string, Record<string, unknown>>;
        }>(swarmStat.path, { statTtlMs: 1_000, maxBytes: 1024 * 1024 });
        const mMap = mDoc?.members;
        if (mMap && typeof mMap === "object") {
          hasSwarmMembers = true;
          if (typeof mDoc?.title === "string" && mDoc.title.trim()) {
            swarmTitle = mDoc.title.trim();
          }
          const boardPath = path.join(path.dirname(swarmStat.path), "board.jsonl");
          let swarmBoardDone: SwarmBoardDoneState | undefined;
          try {
            const bStat = await fs.stat(boardPath);
            if (bStat.isFile() && bStat.size > 0 && bStat.size <= 4 * 1024 * 1024) {
              const bTxt = await fs.readFile(boardPath, "utf8");
              for (const bLn of bTxt.split("\n")) {
                if (bLn.trim()) swarmBoardPostCount += 1;
              }
              swarmBoardDone = parseSwarmBoardDoneState(bTxt);
            }
          } catch {
            // board.jsonl optional
          }
          const existingCids = new Set(subagents.map((s) => s.childCid));
          for (const [mName, mInfo] of Object.entries(mMap)) {
            if (!mInfo || typeof mInfo !== "object") continue;
            const mCid = String(mInfo.conversation_id ?? "").trim();
            if (!mCid || mCid === cid || existingCids.has(mCid)) continue;
            existingCids.add(mCid);
            const rawRole = typeof mInfo.role === "string" ? mInfo.role : "worker";
            const rawMemberModel =
              typeof mInfo.model === "string" ? mInfo.model.trim() : "";
            const rawMemberProvider =
              typeof mInfo.provider === "string" ? mInfo.provider.trim() : "";
            subagents.push({
              childCid: mCid,
              toolCallId: `vec-swarm-member:${mName}`,
              stepIndex: -1,
              subAgentType: "Swarm Worker",
              role: mName,
              ...(rawMemberProvider ? { provider: rawMemberProvider } : {}),
              ...(rawMemberModel ? { model: rawMemberModel } : {}),
              prompt: "",
              logUri: "",
              timestamp: lastUpdatedAt || null,
              swarmRawMember: mInfo,
              swarmRole: rawRole,
              swarmMembersMtimeMs: swarmStat.mtimeMs,
              ...(swarmBoardDone ? { swarmBoardDone } : {}),
              isSystemRoleWorker: isSwarmSystemRoleWorker(mName, rawRole),
            });
            const phase = String(mInfo.phase ?? "").toUpperCase();
            const desiredState = String(mInfo.desired_state ?? "").toUpperCase();
            if (mInfo.killed === true || phase === "KILLED" || desiredState === "KILLED") {
              completedChildren.add(mCid);
            }
          }
        }
      } catch {
        // ignore unreadable members.json
      }
    }

    const hasUnsettledError =
      lastUserPos >= 0 && lastErrPos > lastUserPos && lastErrPos > lastReplyPos;

    const result: ParsedTranscriptStatic = {
      conversationId: cid,
      transcriptPath: tPath,
      mtimeMs: tStat.mtimeMs,
      size: tStat.size,
      swarmMtimeMs: swarmStat.mtimeMs,
      swarmSize: swarmStat.size,
      updatedAt: lastUpdatedAt || new Date(tStat.mtimeMs).toISOString(),
      stepCount,
      toolCallCount,
      lastToolName,
      firstPromptPreview,
      lastMessagePreview,
      lastErrorText: hasUnsettledError ? lastErrText : "",
      hasUnsettledError,
      lastUserPos,
      lastReplyPos,
      lastStepHasTools,
      subagents,
      timersAndTasks,
      completedChildren: Array.from(completedChildren),
      timeline: options.includeTimeline ? timelineItems.slice(-options.maxTimelineItems) : [],
      tailRows,
      hasSwarmMembers,
      swarmTitle,
      swarmBoardPostCount,
    };

    if (transcriptParseCache.size >= PARSE_CACHE_MAX_ENTRIES) {
      const oldest = transcriptParseCache.keys().next().value;
      if (oldest !== undefined) transcriptParseCache.delete(oldest);
    }
    transcriptParseCache.set(cacheKey, result);
    return { status: "found", parsed: result };
  })().finally(() => {
    if (transcriptParseInFlight.get(flightKey) === work) {
      transcriptParseInFlight.delete(flightKey);
    }
  });

  transcriptParseInFlight.set(flightKey, work);
  return work;
}

function resolveTranscriptDynamicStatus(
  parsed: ParsedTranscriptStatic,
  isChild: boolean,
  nowMs: number,
): ParsedTranscriptResolved {
  const ageSecs = Math.max(0, (nowMs - parsed.mtimeMs) / 1000);
  const completedSet = new Set(parsed.completedChildren);
  const hasUncompletedSubagents = parsed.subagents.some((s) => !completedSet.has(s.childCid));
  const activeWindowSecs = isChild && !hasUncompletedSubagents ? 90 : 600;

  let status: "running" | "completed" | "failed" = "completed";
  if (parsed.hasUnsettledError && ageSecs > 10) {
    status = "failed";
  } else if (
    (parsed.lastStepHasTools ||
      (parsed.lastUserPos >= 0 && parsed.lastReplyPos < parsed.lastUserPos) ||
      (parsed.lastReplyPos < 0 && parsed.stepCount <= 3) ||
      hasUncompletedSubagents ||
      /(awaiting|waiting for).*(report|subagent|completion|worker|response)/i.test(
        parsed.lastMessagePreview,
      )) &&
    ageSecs < activeWindowSecs
  ) {
    status = "running";
  } else if (
    ageSecs < 15 &&
    (parsed.lastStepHasTools || parsed.lastReplyPos < parsed.lastUserPos || parsed.lastReplyPos < 0)
  ) {
    status = "running";
  }

  const resolvedTimersAndTasks = parsed.timersAndTasks.map((t) =>
    t.status === "running" && (status !== "running" || ageSecs >= 600)
      ? { ...t, status: "completed" as const }
      : t,
  );

  return {
    ...parsed,
    mtimeAgeSeconds: Math.round(ageSecs * 10) / 10,
    status,
    resolvedTimersAndTasks,
  };
}

interface RecursiveSubagentNode extends FlatSubagentNode {
  children: RecursiveSubagentNode[];
}

async function buildRecursiveSubagentNode(
  subMeta: RawSubagentCallMeta,
  parentCid: string,
  parentCompleted: boolean,
  depth: number,
  visited: Set<string>,
  options: { homeDir: string; includeTimeline: boolean; nowMs: number; rootSettled?: boolean },
): Promise<RecursiveSubagentNode> {
  const childCid = subMeta.childCid;
  const isSwarmWorker = Boolean(subMeta.swarmRawMember);
  if (depth > MAX_SUBAGENT_DEPTH || visited.has(childCid)) {
    const st: "running" | "completed" = parentCompleted ? "completed" : "running";
    return {
      conversationId: childCid,
      parentConversationId: parentCid,
      depth,
      toolCallId: subMeta.toolCallId || null,
      stepIndex: subMeta.stepIndex,
      subAgentType: subMeta.subAgentType || "subagent",
      role: subMeta.role || "",
      ...(subMeta.provider ? { provider: subMeta.provider } : {}),
      ...(subMeta.model ? { model: subMeta.model } : {}),
      promptPreview: subMeta.prompt || "",
      status: st,
      ...(isSwarmWorker
        ? {
            swarmMemberState: (parentCompleted ? "killed" : "working") as SwarmMemberRuntimeState,
            isSystemRoleWorker: Boolean(subMeta.isSystemRoleWorker),
          }
        : {}),
      badge: st === "running" ? "[Running]" : "[Done]",
      stepCount: 0,
      toolCallCount: 0,
      lastToolName: "",
      lastMessagePreview: "",
      lastErrorText: "",
      updatedAt: "",
      mtimeAgeSeconds: 0,
      transcriptPath: "",
      nestedSubagentCount: 0,
      nestedRunningCount: 0,
      timersAndTasks: [],
      timeline: [],
      children: [],
    };
  }

  const nextVisited = new Set(visited);
  nextVisited.add(childCid);

  const staticOutcome = await parseSingleTranscriptStatic(childCid, {
    homeDir: options.homeDir,
    isChild: true,
    includeTimeline: options.includeTimeline,
    maxTimelineItems: 160,
    requireSubagentMarker: false,
  });
  const staticParsed = staticOutcome.status === "found" ? staticOutcome.parsed : null;

  if (!staticParsed) {
    if (isSwarmWorker && subMeta.swarmRawMember) {
      const classified = classifySwarmMemberRuntimeStatus({
        rawMember: subMeta.swarmRawMember,
        transcriptRows: null,
        transcriptMtimeMs: null,
        membersFileMtimeMs: subMeta.swarmMembersMtimeMs ?? null,
        rootSettled: Boolean(options.rootSettled),
        nowMs: options.nowMs,
      });
      const stateWord =
        classified.subagentStatus === "running"
          ? "Active · Starting"
          : classified.memberState === "waiting"
            ? "Standby"
            : classified.subagentStatus === "failed"
              ? "Failed"
              : "Done";
      return {
        conversationId: childCid,
        parentConversationId: parentCid,
        depth,
        toolCallId: subMeta.toolCallId || null,
        stepIndex: subMeta.stepIndex,
        subAgentType: subMeta.subAgentType || "Swarm Worker",
        role: subMeta.role || "",
        ...(subMeta.provider ? { provider: subMeta.provider } : {}),
        ...(subMeta.model ? { model: subMeta.model } : {}),
        promptPreview: subMeta.prompt || "",
        status: classified.subagentStatus,
        swarmMemberState: classified.memberState,
        isSystemRoleWorker: Boolean(subMeta.isSystemRoleWorker),
        badge: `[${stateWord}]`,
        stepCount: 0,
        toolCallCount: 0,
        lastToolName: "",
        lastMessagePreview: "",
        lastErrorText: classified.errorText ?? "",
        updatedAt: "",
        mtimeAgeSeconds: 0,
        transcriptPath: "",
        nestedSubagentCount: 0,
        nestedRunningCount: 0,
        timersAndTasks: [],
        timeline: [],
        children: [],
      };
    }
    const st: "running" | "completed" = parentCompleted ? "completed" : "running";
    return {
      conversationId: childCid,
      parentConversationId: parentCid,
      depth,
      toolCallId: subMeta.toolCallId || null,
      stepIndex: subMeta.stepIndex,
      subAgentType: subMeta.subAgentType || "subagent",
      role: subMeta.role || "",
      ...(subMeta.provider ? { provider: subMeta.provider } : {}),
      ...(subMeta.model ? { model: subMeta.model } : {}),
      promptPreview: subMeta.prompt || "",
      status: st,
      badge: st === "running" ? "[Running · Starting]" : "[Done]",
      stepCount: 0,
      toolCallCount: 0,
      lastToolName: "",
      lastMessagePreview: "",
      lastErrorText: "",
      updatedAt: "",
      mtimeAgeSeconds: 0,
      transcriptPath: "",
      nestedSubagentCount: 0,
      nestedRunningCount: 0,
      timersAndTasks: [],
      timeline: [],
      children: [],
    };
  }

  const parsed = resolveTranscriptDynamicStatus(staticParsed, true, options.nowMs);
  const doneSet = new Set(parsed.completedChildren);
  const childrenNodes = await Promise.all(
    parsed.subagents.map((nestedSub) =>
      buildRecursiveSubagentNode(
        nestedSub,
        childCid,
        parentCompleted || doneSet.has(nestedSub.childCid),
        depth + 1,
        nextVisited,
        options,
      ),
    ),
  );

  let nestedTotal = 0;
  let nestedRunning = 0;
  for (const cNode of childrenNodes) {
    nestedTotal += 1 + (cNode.nestedSubagentCount ?? 0);
    if (cNode.status === "running") nestedRunning += 1;
  }

  let status = parsed.status;
  let swarmMemberState: SwarmMemberRuntimeState | undefined;
  let liveActivity: string | undefined;
  let lastErrorText = parsed.lastErrorText;

  if (isSwarmWorker && subMeta.swarmRawMember) {
    const rawM = subMeta.swarmRawMember;
    const rawPhase = String(rawM.phase ?? "").toUpperCase();
    const rawDesired = String(rawM.desired_state ?? "").toUpperCase();
    const isKilledOrStopped = rawM.killed === true || rawPhase === "KILLED" || rawDesired === "KILLED" || rawPhase === "STOPPED";
    const looksMidTurn = !isKilledOrStopped && !Boolean(options.rootSettled) && !didSwarmTurnEnd(staticParsed.tailRows);
    const dbTail = looksMidTurn ? readAntigravityConversationTailStep(childCid, options.homeDir) : null;
    const roleKey = String(subMeta.role || "").trim().toLowerCase();
    const coordinatorDoneWithoutRematch = Boolean(
      subMeta.swarmBoardDone?.hasDone && !subMeta.swarmBoardDone.mentionedAfterDone.has(roleKey),
    );
    const classified = classifySwarmMemberRuntimeStatus({
      rawMember: subMeta.swarmRawMember,
      transcriptRows: staticParsed.tailRows,
      transcriptMtimeMs: staticParsed.mtimeMs,
      membersFileMtimeMs: subMeta.swarmMembersMtimeMs ?? null,
      rootSettled: Boolean(options.rootSettled),
      dbTailAborted: dbTail?.isAborted,
      dbTailError: dbTail?.isError,
      dbTailCompletedReply: dbTail?.isCompletedReply,
      coordinatorDoneWithoutRematch,
      nowMs: options.nowMs,
    });
    swarmMemberState = classified.memberState;
    liveActivity = classified.activity;
    status = classified.subagentStatus;
    if (classified.errorText && !lastErrorText) {
      lastErrorText = classified.errorText;
    }
    if (nestedRunning > 0 && swarmMemberState !== "killed") {
      status = "running";
      swarmMemberState = "working";
    }
  } else {
    if (nestedRunning > 0) {
      status = "running";
    } else if (parentCompleted) {
      status = parsed.status === "failed" ? "failed" : "completed";
    }
  }

  const runningTimers = parsed.resolvedTimersAndTasks.filter((t) => t.status === "running").length;
  const stateWord =
    status === "running"
      ? isSwarmWorker
        ? "Active"
        : "Running"
      : status === "failed"
        ? "Failed"
        : swarmMemberState === "waiting"
          ? "Standby"
          : "Done";
  const stepPart = parsed.stepCount > 0 ? ` · ${parsed.stepCount} steps` : "";
  let extraPart =
    nestedTotal > 0 && nestedRunning > 0
      ? ` · ${nestedTotal} subagents (${nestedRunning} running)`
      : nestedTotal > 0
        ? ` · ${nestedTotal} subagents`
        : liveActivity
          ? ` · ${liveActivity}`
          : parsed.lastToolName
            ? ` · ${parsed.lastToolName}`
            : "";
  if (runningTimers > 0) {
    extraPart += ` · ${runningTimers} timer/task`;
  }

  return {
    conversationId: childCid,
    parentConversationId: parentCid,
    depth,
    toolCallId: subMeta.toolCallId || null,
    stepIndex: subMeta.stepIndex,
    subAgentType: subMeta.subAgentType || "subagent",
    role: subMeta.role || "",
    ...(subMeta.provider ? { provider: subMeta.provider } : {}),
    ...(subMeta.model ? { model: subMeta.model } : {}),
    promptPreview: (subMeta.prompt || parsed.firstPromptPreview || "").slice(0, 280),
    status,
    ...(swarmMemberState ? { swarmMemberState } : {}),
    ...(isSwarmWorker ? { isSystemRoleWorker: Boolean(subMeta.isSystemRoleWorker) } : {}),
    ...(liveActivity ? { liveActivity } : {}),
    badge: `[${stateWord}${stepPart}${extraPart}]`,
    stepCount: parsed.stepCount,
    toolCallCount: parsed.toolCallCount,
    lastToolName: parsed.lastToolName,
    lastMessagePreview: parsed.lastMessagePreview,
    lastErrorText,
    updatedAt: parsed.updatedAt,
    mtimeAgeSeconds: parsed.mtimeAgeSeconds,
    transcriptPath: parsed.transcriptPath,
    nestedSubagentCount: nestedTotal,
    nestedRunningCount: nestedRunning,
    timersAndTasks: parsed.resolvedTimersAndTasks,
    timeline: options.includeTimeline ? parsed.timeline : [],
    children: childrenNodes,
  };
}

/**
 * Give every node the model it actually runs on, so the sidebar never shows a blank capsule.
 * `invoke_subagent` with an empty / `inherit` Model runs on its parent's model; Swarm members in
 * `members.json` often omit `provider`. Both inherit from the nearest ancestor (the root session
 * record for depth 1). Aliases such as `pro` / `flash` stay as written and are formatted by
 * `formatCompactSidebarModelBadge`. `default` is never inherited (it names nothing).
 */
export function fillInheritedSubagentModels(
  nodes: readonly FlatSubagentNode[],
  root: { provider?: string | null; model?: string | null },
): FlatSubagentNode[] {
  const known = (v: string | null | undefined): string => {
    const t = typeof v === "string" ? v.trim() : "";
    return t && !/^(default|inherit|auto)$/i.test(t) ? t : "";
  };
  const rootInfo = { provider: known(root.provider), model: known(root.model) };
  const byCid = new Map<string, { provider: string; model: string }>();
  const norm = (cid: string) => cid.replace(/^vec-subagent:/i, "").trim();
  return nodes.map((node) => {
    const parent = byCid.get(norm(node.parentConversationId)) ?? rootInfo;
    const model = known(node.model) || parent.model;
    const provider = known(node.provider) || parent.provider;
    byCid.set(norm(node.conversationId), { provider, model });
    if (model === (node.model ?? "") && provider === (node.provider ?? "")) return node;
    return {
      ...node,
      ...(provider ? { provider } : {}),
      ...(model ? { model } : {}),
    };
  });
}

function flattenSubagentNodes(nodes: RecursiveSubagentNode[]): FlatSubagentNode[] {
  const flat: FlatSubagentNode[] = [];
  for (const n of nodes) {
    const { children, ...rest } = n;
    flat.push(rest);
    if (children.length > 0) {
      flat.push(...flattenSubagentNodes(children));
    }
  }
  return flat;
}

function toSingleConversationFlatNode(
  parsed: ParsedTranscriptResolved,
  nestedTotal: number,
  nestedRunning: number,
  includeTimeline: boolean,
): FlatSubagentNode {
  const stateWord =
    parsed.status === "running" ? "Running" : parsed.status === "failed" ? "Failed" : "Done";
  return {
    conversationId: parsed.conversationId,
    parentConversationId: "",
    depth: 1,
    toolCallId: null,
    stepIndex: null,
    subAgentType: "subagent",
    role: "",
    promptPreview: parsed.firstPromptPreview.slice(0, 280),
    status: parsed.status,
    badge: `[${stateWord}]`,
    stepCount: parsed.stepCount,
    toolCallCount: parsed.toolCallCount,
    lastToolName: parsed.lastToolName,
    lastMessagePreview: parsed.lastMessagePreview,
    lastErrorText: parsed.lastErrorText,
    updatedAt: parsed.updatedAt,
    mtimeAgeSeconds: parsed.mtimeAgeSeconds,
    transcriptPath: parsed.transcriptPath,
    nestedSubagentCount: nestedTotal,
    nestedRunningCount: nestedRunning,
    timersAndTasks: parsed.resolvedTimersAndTasks,
    timeline: includeTimeline ? parsed.timeline : [],
  };
}

async function loadWorkspaceMetadataMap(homeDir: string): Promise<{
  wsNames: Map<string, string>;
  wsArchived: Map<string, boolean>;
}> {
  const wsNames = new Map<string, string>();
  const wsArchived = new Map<string, boolean>();
  const candidates = [
    path.join(homeDir, ".paseo", "projects", "workspaces.json"),
    path.join(homeDir, ".paseo", "workspaces.json"),
  ];
  for (const wsPath of candidates) {
    const doc = await readJsonFileCached<unknown>(wsPath, { statTtlMs: 2_000 });
    if (!doc) continue;
    const list = Array.isArray(doc)
      ? doc
      : Array.isArray((doc as { workspaces?: unknown }).workspaces)
        ? ((doc as { workspaces: unknown[] }).workspaces)
        : [];
    for (const raw of list) {
      if (!raw || typeof raw !== "object") continue;
      const w = raw as Record<string, unknown>;
      const wid = String(w.workspaceId ?? w.id ?? "").trim();
      if (!wid) continue;
      wsNames.set(wid, String(w.name ?? w.title ?? wid));
      wsArchived.set(wid, Boolean(w.archivedAt) && !Boolean(w.pinnedAt));
    }
  }
  return { wsNames, wsArchived };
}

export async function executeManageSubagentsNative(
  input: RpcInput<typeof manageSubagentsRpc>,
  startMs: number,
  options?: { homeDir?: string; nowMs?: () => number },
): Promise<RpcOutput<typeof manageSubagentsRpc>> {
  const homeDir = options?.homeDir ?? os.homedir();
  const nowFn = options?.nowMs ?? Date.now;
  const nowMs = nowFn();
  const action = input.action ?? "status";
  const targetAgentId = input.agentId?.trim() || null;
  const targetConversationId = input.conversationId?.trim() || null;
  const normWs = normalizeAgentWorkspaceKey(input.workspaceId);
  const includeWsList = Array.from(
    new Set(
      (input.includeWorkspaceIds ?? [])
        .map((w) => normalizeAgentWorkspaceKey(w))
        .filter((w): w is string => Boolean(w)),
    ),
  ).slice(0, 60);
  const includeWsSet = includeWsList.length > 0 ? new Set(includeWsList) : null;
  const limitTrees = Math.max(1, input.limit ?? 25);

  const [agentIndex, { wsNames, wsArchived }] = await Promise.all([
    getAgentIndex({ homeDir }),
    loadWorkspaceMetadataMap(homeDir),
  ]);

  const wantTimeline =
    Boolean(input.includeTimeline) ||
    action === "inspect" ||
    action === "timeline" ||
    Boolean(targetConversationId);

  const isCompactSidebarList =
    action === "tree" && !wantTimeline && Array.isArray(input.includeWorkspaceIds);

  const isUnscopedTreeScan = !targetAgentId && !normWs && !targetConversationId;

  // Filter candidate Antigravity agents (already sorted newest-first by updatedAtMs).
  // For unscoped tree scans, skip archived workspaces/agents.
  const candidates: CachedAgentRecord[] = [];
  for (const rec of agentIndex.antigravityRecords) {
    if (!rec.conversationId) continue;
    const wsId = rec.workspaceId ?? "";
    const isArchived = rec.archived || (wsId ? Boolean(wsArchived.get(wsId)) : false);
    if (isUnscopedTreeScan && isArchived) continue;
    if (normWs && !rec.normalizedWorkspaceId.startsWith(normWs) && !wsId.startsWith(normWs)) {
      continue;
    }
    if (
      targetAgentId &&
      !rec.id.startsWith(targetAgentId) &&
      !rec.conversationId.startsWith(targetAgentId)
    ) {
      continue;
    }
    candidates.push(rec);
  }

  let matchedSingleConversation: FlatSubagentNode | null = null;
  if (targetConversationId) {
    const singleOutcome = await parseSingleTranscriptStatic(targetConversationId, {
      homeDir,
      isChild: true,
      includeTimeline: true,
      maxTimelineItems: 250,
      requireSubagentMarker: false,
    });
    if (singleOutcome.status === "found") {
      const singleResolved = resolveTranscriptDynamicStatus(singleOutcome.parsed, true, nowMs);
      const doneSet = new Set(singleResolved.completedChildren);
      const childNodes = await Promise.all(
        singleResolved.subagents.map((sm) =>
          buildRecursiveSubagentNode(
            sm,
            targetConversationId,
            doneSet.has(sm.childCid),
            1,
            new Set([targetConversationId]),
            { homeDir, includeTimeline: true, nowMs },
          ),
        ),
      );
      let nestedTotal = 0;
      let nestedRunning = 0;
      for (const cn of childNodes) {
        nestedTotal += 1 + (cn.nestedSubagentCount ?? 0);
        if (cn.status === "running") nestedRunning += 1;
      }
      matchedSingleConversation = toSingleConversationFlatNode(
        singleResolved,
        nestedTotal,
        nestedRunning,
        true,
      );
    }
  }

  const buildTreeForAgent = async (rec: CachedAgentRecord): Promise<BuildTreeOutcome> => {
    const cid = rec.conversationId!;
    const wsId = rec.workspaceId ?? "";
    const isArchived = rec.archived || (wsId ? Boolean(wsArchived.get(wsId)) : false);
    const directTargetMatch = Boolean(
      targetAgentId || normWs || (targetConversationId && cid.startsWith(targetConversationId)),
    );
    const passTimeline = directTargetMatch ? wantTimeline : false;

    const rootOutcome = await parseSingleTranscriptStatic(cid, {
      homeDir,
      isChild: false,
      includeTimeline: passTimeline,
      maxTimelineItems: 200,
      requireSubagentMarker: true,
    });
    if (rootOutcome.status === "read_error") return { status: "read_error" };
    if (rootOutcome.status === "empty") return { status: "empty" };
    const rootStatic = rootOutcome.parsed;
    if (rootStatic.subagents.length === 0) return { status: "empty" };

    let parsedRoot = resolveTranscriptDynamicStatus(rootStatic, false, nowMs);
    const doneSet = new Set(parsedRoot.completedChildren);
    const rootIsSettled =
      isArchived || String(rec.lastStatus ?? "").toLowerCase() === "closed";

    let rootChildren = await Promise.all(
      parsedRoot.subagents.map((sm) =>
        buildRecursiveSubagentNode(
          sm,
          cid,
          rootIsSettled || doneSet.has(sm.childCid),
          1,
          new Set([cid]),
          { homeDir, includeTimeline: passTimeline, nowMs, rootSettled: rootIsSettled },
        ),
      ),
    );
    let flatNodes = flattenSubagentNodes(rootChildren);

    if (targetConversationId && !cid.startsWith(targetConversationId)) {
      if (!flatNodes.some((fn) => fn.conversationId.startsWith(targetConversationId))) {
        return { status: "empty" };
      }
      if (wantTimeline && !passTimeline) {
        const hydratedOutcome = await parseSingleTranscriptStatic(cid, {
          homeDir,
          isChild: false,
          includeTimeline: true,
          maxTimelineItems: 200,
          requireSubagentMarker: false,
        });
        if (hydratedOutcome.status === "found") {
          parsedRoot = resolveTranscriptDynamicStatus(hydratedOutcome.parsed, false, nowMs);
          rootChildren = await Promise.all(
            parsedRoot.subagents.map((sm) =>
              buildRecursiveSubagentNode(
                sm,
                cid,
                rootIsSettled || doneSet.has(sm.childCid),
                1,
                new Set([cid]),
                { homeDir, includeTimeline: true, nowMs, rootSettled: rootIsSettled },
              ),
            ),
          );
          flatNodes = flattenSubagentNodes(rootChildren);
        }
      }
    }

    if (targetConversationId && !matchedSingleConversation) {
      const hitChild = flatNodes.find((fn) => fn.conversationId.startsWith(targetConversationId));
      if (hitChild) {
        const focusedOutcome = await parseSingleTranscriptStatic(hitChild.conversationId, {
          homeDir,
          isChild: true,
          includeTimeline: true,
          maxTimelineItems: 250,
          requireSubagentMarker: false,
        });
        if (focusedOutcome.status === "found") {
          const focusedResolved = resolveTranscriptDynamicStatus(focusedOutcome.parsed, true, nowMs);
          matchedSingleConversation = toSingleConversationFlatNode(
            focusedResolved,
            hitChild.nestedSubagentCount ?? 0,
            hitChild.nestedRunningCount ?? 0,
            true,
          );
        }
      }
    }

    flatNodes = fillInheritedSubagentModels(flatNodes, { provider: rec.provider, model: rec.model });

    let runningCnt = 0;
    let completedCnt = 0;
    let failedCnt = 0;
    let totalSubSteps = 0;
    let maxDepth = 0;
    for (const fn of flatNodes) {
      if (fn.status === "running") runningCnt += 1;
      else if (fn.status === "failed") failedCnt += 1;
      else completedCnt += 1;
      totalSubSteps += fn.stepCount;
      if (fn.depth > maxDepth) maxDepth = fn.depth;
    }

    const swarmWorkerNodes = flatNodes.filter((fn) => Boolean(fn.swarmMemberState));
    const swarmMeta =
      parsedRoot.hasSwarmMembers && swarmWorkerNodes.length > 0
        ? summarizeSwarmLifecycle({
            swarmId: cid,
            title: parsedRoot.swarmTitle || rec.title || rec.shortId || "Swarm",
            boardPostCount: parsedRoot.swarmBoardPostCount,
            rootSettled: rootIsSettled,
            members: swarmWorkerNodes.map((fn) => ({
              name: fn.role || fn.subAgentType,
              role: "worker",
              memberState: fn.swarmMemberState!,
              subagentStatus: fn.status,
              isSystemRoleWorker: fn.isSystemRoleWorker,
            })),
          })
        : undefined;

    const outputFlatNodes: FlatSubagentNode[] = isCompactSidebarList
      ? flatNodes.map((fn) => ({
          conversationId: fn.conversationId,
          parentConversationId: fn.parentConversationId,
          depth: fn.depth,
          subAgentType: fn.subAgentType,
          role: fn.role,
          ...(fn.provider ? { provider: fn.provider } : {}),
          ...(fn.model ? { model: fn.model } : {}),
          status: fn.status,
          ...(fn.swarmMemberState ? { swarmMemberState: fn.swarmMemberState } : {}),
          ...(fn.isSystemRoleWorker ? { isSystemRoleWorker: true } : {}),
          ...(fn.liveActivity ? { liveActivity: fn.liveActivity } : {}),
          stepCount: fn.stepCount,
          toolCallCount: fn.toolCallCount,
          updatedAt: fn.updatedAt,
          ...(fn.nestedSubagentCount ? { nestedSubagentCount: fn.nestedSubagentCount } : {}),
        }))
      : flatNodes;

    if (isCompactSidebarList) {
      return {
        status: "found",
        tree: {
          agentId: rec.id,
          workspaceId: wsId,
          workspaceName: wsNames.get(wsId) ?? wsId,
          title: rec.title || rec.shortId,
          model: rec.model ?? "default",
          agentStatus:
            runningCnt > 0 || swarmMeta?.inProgress ? "running" : (rec.lastStatus ?? parsedRoot.status),
          archived: isArchived,
          rootConversationId: cid,
          rootStepCount: parsedRoot.stepCount,
          rootToolCallCount: parsedRoot.toolCallCount,
          updatedAt: rec.updatedAt ?? parsedRoot.updatedAt,
          subagentSummary: {
            total: flatNodes.length,
            running: runningCnt,
            completed: completedCnt,
            failed: failedCnt,
            maxDepth,
            totalSubagentSteps: totalSubSteps,
          },
          ...(swarmMeta ? { swarmMeta } : {}),
          flatSubagents: outputFlatNodes,
        },
      };
    }

    return {
      status: "found",
      tree: {
        agentId: rec.id,
        workspaceId: wsId,
        workspaceName: wsNames.get(wsId) ?? wsId,
        title: rec.title || rec.shortId,
        cwd: rec.cwd ?? "",
        model: rec.model ?? "default",
        agentStatus:
          runningCnt > 0 || swarmMeta?.inProgress ? "running" : (rec.lastStatus ?? parsedRoot.status),
        archived: isArchived,
        rootConversationId: cid,
        rootStepCount: parsedRoot.stepCount,
        rootToolCallCount: parsedRoot.toolCallCount,
        rootLastMessagePreview: parsedRoot.lastMessagePreview,
        rootTimersAndTasks: parsedRoot.resolvedTimersAndTasks,
        updatedAt: rec.updatedAt ?? parsedRoot.updatedAt,
        subagentSummary: {
          total: flatNodes.length,
          running: runningCnt,
          completed: completedCnt,
          failed: failedCnt,
          maxDepth,
          totalSubagentSteps: totalSubSteps,
        },
        ...(swarmMeta ? { swarmMeta } : {}),
        flatSubagents: outputFlatNodes,
        rootTimeline: wantTimeline ? parsedRoot.timeline : [],
      },
    };
  };

  // Phase 1: Scan newest-first candidates up to `limitTrees` (exact same global top-N semantics).
  const trees: SubagentAgentTree[] = [];
  const seenAgentIds = new Set<string>();
  const coveredIncludeWorkspaces = new Set<string>();
  const scannedAgentOutcomeById = new Map<string, "found" | "empty" | "read_error">();
  let globalScanEnd = 0;
  for (let i = 0; i < candidates.length && trees.length < limitTrees; i += BATCH_SCAN_CONCURRENCY) {
    const batch = candidates.slice(i, i + BATCH_SCAN_CONCURRENCY);
    globalScanEnd = i + batch.length;
    const batchResults = await runWithConcurrency(batch, BATCH_SCAN_CONCURRENCY, buildTreeForAgent);
    for (let bi = 0; bi < batch.length; bi += 1) {
      const rec = batch[bi]!;
      const outcome = batchResults[bi]!;
      scannedAgentOutcomeById.set(rec.id, outcome.status);
    }
    for (const outcome of batchResults) {
      if (outcome.status === "found") {
        const tr = outcome.tree;
        if (seenAgentIds.has(tr.agentId)) continue;
        seenAgentIds.add(tr.agentId);
        const wsKey = normalizeAgentWorkspaceKey(tr.workspaceId);
        if (includeWsSet && wsKey && includeWsSet.has(wsKey)) {
          coveredIncludeWorkspaces.add(wsKey);
        }
        trees.push(tr);
        if (trees.length >= limitTrees) {
          // R1: rewind Phase 2 start to the beginning of this batch so any remaining
          // requested `includeWorkspaceIds` in the same batch are never dropped.
          globalScanEnd = i;
          break;
        }
      }
    }
  }

  // Phase 2: If `includeWorkspaceIds` was requested, resolve any remaining requested workspaces
  // in the same RPC (at most 1 newest subagent tree per requested workspace) without re-scanning
  // records already evaluated in Phase 1.
  if (includeWsSet && includeWsSet.size > coveredIncludeWorkspaces.size && isUnscopedTreeScan) {
    const extraCandidates: CachedAgentRecord[] = [];
    for (let i = globalScanEnd; i < candidates.length; i += 1) {
      const rec = candidates[i]!;
      const wsKey = rec.normalizedWorkspaceId;
      const rawWs = rec.workspaceId ?? "";
      if (!includeWsSet.has(wsKey) && !includeWsSet.has(rawWs)) continue;
      if (coveredIncludeWorkspaces.has(wsKey) || (rawWs && coveredIncludeWorkspaces.has(rawWs))) {
        continue;
      }
      extraCandidates.push(rec);
    }

    for (
      let i = 0;
      i < extraCandidates.length && coveredIncludeWorkspaces.size < includeWsSet.size;
      i += BATCH_SCAN_CONCURRENCY
    ) {
      const batch = extraCandidates
        .slice(i, i + BATCH_SCAN_CONCURRENCY)
        .filter((rec) => !coveredIncludeWorkspaces.has(rec.normalizedWorkspaceId));
      if (batch.length === 0) continue;
      const batchResults = await runWithConcurrency(batch, BATCH_SCAN_CONCURRENCY, buildTreeForAgent);
      for (let bi = 0; bi < batch.length; bi += 1) {
        const rec = batch[bi]!;
        const outcome = batchResults[bi]!;
        scannedAgentOutcomeById.set(rec.id, outcome.status);
      }
      for (const outcome of batchResults) {
        if (outcome.status !== "found") continue;
        const tr = outcome.tree;
        if (seenAgentIds.has(tr.agentId)) continue;
        const wsKey = normalizeAgentWorkspaceKey(tr.workspaceId);
        if (wsKey && coveredIncludeWorkspaces.has(wsKey)) continue;
        if (wsKey) coveredIncludeWorkspaces.add(wsKey);
        seenAgentIds.add(tr.agentId);
        trees.push(tr);
      }
    }
  }

  // N3: `checkedWorkspaceIds` ONLY lists requested rows with a definitive conclusion:
  //   1. A tree was found for that workspace in this scan, OR
  //   2. The local agent index read cleanly (no unreadable dir / corrupt agent JSON),
  //      the workspace has at least one known non-internal agent record on this host
  //      (so other-host rows and unknown workspaces are NOT listed), AND every unarchived
  //      Antigravity record for that workspace had a conversationId and was read cleanly
  //      as `"empty"` (archived agents count as conclusive).
  let conclusiveCheckedWorkspaceIds: string[] | undefined;
  if (Array.isArray(input.includeWorkspaceIds)) {
    conclusiveCheckedWorkspaceIds = [];
    for (const ws of includeWsList) {
      if (coveredIncludeWorkspaces.has(ws)) {
        conclusiveCheckedWorkspaceIds.push(ws);
        continue;
      }
      if (agentIndex.hasReadErrors) continue;
      const wsAllRecords = (agentIndex.byNormalizedWorkspaceId.get(ws) ?? []).filter(
        (r) => !r.internal && !r.isTitleGenerator,
      );
      if (wsAllRecords.length === 0) continue;

      let wsConclusive = true;
      for (const rec of wsAllRecords) {
        if (rec.provider !== "antigravity") continue;
        const wsId = rec.workspaceId ?? "";
        const isArchived = rec.archived || (wsId ? Boolean(wsArchived.get(wsId)) : false);
        if (isArchived) continue;
        if (!rec.conversationId) {
          wsConclusive = false;
          break;
        }
        const outcome = scannedAgentOutcomeById.get(rec.id);
        if (outcome !== "empty") {
          wsConclusive = false;
          break;
        }
      }
      if (wsConclusive) {
        conclusiveCheckedWorkspaceIds.push(ws);
      }
    }
  }

  let totalSubagents = 0;
  let runningSubagents = 0;
  let completedSubagents = 0;
  let failedSubagents = 0;
  for (const t of trees) {
    totalSubagents += t.subagentSummary.total;
    runningSubagents += t.subagentSummary.running;
    completedSubagents += t.subagentSummary.completed;
    failedSubagents += t.subagentSummary.failed;
  }

  const scannedAtMs = nowFn();
  const durationMs = Math.max(0, scannedAtMs - startMs);
  return {
    ok: true,
    action,
    targetAgentId,
    targetWorkspaceId: normWs || null,
    targetConversationId,
    summary: {
      agentsWithSubagents: trees.length,
      totalSubagents,
      runningSubagents,
      completedSubagents,
      failedSubagents,
    },
    trees,
    ...(conclusiveCheckedWorkspaceIds !== undefined
      ? { checkedWorkspaceIds: conclusiveCheckedWorkspaceIds }
      : {}),
    scannedAtMs,
    singleConversation: matchedSingleConversation,
    message: `Subagent Tree: ${trees.length} session(s) · ${totalSubagents} subagents (Running=${runningSubagents}, Done=${completedSubagents}, Failed=${failedSubagents})`,
    durationMs,
  };
}
