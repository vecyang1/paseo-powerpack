import type {
  ReplayTimelineItem,
  ReplayTimelinePayload,
  ReplayTurnTiming,
} from "../shared/contracts";
import { sanitizeLeakedAntigravitySystemMessages } from "../shared/timeline-message-sanitizer";
import {
  createVisibilityAwareInterval,
  type VisibilityAwareIntervalHandle,
} from "./dom-observer-bus";
import { requireMetroExport, resolveExplicitWebWindow, type MetroWindow } from "./metro-registry";
import { isRepairCollapsedTurnTimingsEnabled } from "./session-time-web";

const SANITIZE_LEAKED_SYSMSG_STORAGE_KEY = "paseo:finder:sanitize-leaked-system-messages:v1";

function readSanitizeLeakedSystemMessagesPref(win?: unknown): boolean {
  try {
    const target = resolveExplicitWebWindow<{ localStorage?: { getItem?: (k: string) => string | null } }>(
      win as never,
    );
    const raw = target?.localStorage?.getItem?.(SANITIZE_LEAKED_SYSMSG_STORAGE_KEY);
    if (raw === "0" || raw === "false") return false;
  } catch {
    // ignore storage access failures
  }
  return true;
}

export function isSanitizeLeakedSystemMessagesEnabled(win?: unknown): boolean {
  return readSanitizeLeakedSystemMessagesPref(win);
}

export function setSanitizeLeakedSystemMessagesEnabled(
  enabled: boolean | "reset",
  win?: unknown,
): boolean {
  try {
    const target = resolveExplicitWebWindow<{
      localStorage?: {
        setItem?: (k: string, v: string) => void;
        removeItem?: (k: string) => void;
      };
      __paseoFinderTimelineHistoryShield?: TimelineHistoryShieldHandle;
    }>(win as never);
    if (enabled === "reset") {
      target?.localStorage?.removeItem?.(SANITIZE_LEAKED_SYSMSG_STORAGE_KEY);
    } else {
      target?.localStorage?.setItem?.(SANITIZE_LEAKED_SYSMSG_STORAGE_KEY, enabled ? "1" : "0");
    }
    const effective = enabled === "reset" ? true : enabled;
    if (effective) {
      target?.__paseoFinderTimelineHistoryShield?.sanitizeLoadedTimelinesNow?.();
    }
    return effective;
  } catch {
    return enabled === "reset" ? true : enabled;
  }
}

export interface TimelineShieldStats {
  installed: boolean;
  preventedWipes: number;
  preservedPrefixes: number;
  dedupedReplayItems: number;
  suppressedFullAccessBanners: number;
  sanitizedSystemMessageLeaks: number;
  droppedEmptyLeakedMessages: number;
  lastSanitizedLeakAgentId: string | null;
  restoredSessions: number;
  restoredMessages: number;
  repairedTimingSessions: number;
  repairedTimingTurns: number;
  insertedMissingUserBoundaries: number;
  lastTimingRepairedAgentId: string | null;
  lastTimingSource: "db_proto" | "transcript" | "none" | null;
  lastRestoredAgentId: string | null;
  lastRestoredConversationId: string | null;
  lastRestoredCount: number;
  lastRestoredAt: string | null;
}

export interface TimelineShieldRpcResult {
  ok: boolean;
  replayTimeline?: ReplayTimelinePayload | null;
}

export type FetchReplayTimelineFn = (input: {
  agentId: string;
  workspaceId?: string;
}) => Promise<TimelineShieldRpcResult>;

export interface TimelineHistoryShieldHandle {
  installed: boolean;
  getStats: () => TimelineShieldStats;
  reconcileAgentNow: (agentId?: string, workspaceId?: string) => Promise<number>;
  reconcileActiveRouteNow: () => Promise<number>;
  sanitizeLoadedTimelinesNow: () => number;
  dispose: () => void;
}

interface AnyTimelineItem {
  id?: string;
  kind?: string;
  type?: string;
  text?: string;
  message?: string;
  title?: string;
  messageId?: string;
  clientMessageId?: string;
  timelineCursor?: unknown;
  timestamp?: Date | string;
  [key: string]: unknown;
}

export function isReplayTimelineItem(item: unknown): boolean {
  if (!item || typeof item !== "object") return false;
  return String((item as AnyTimelineItem).id ?? "").startsWith("vec-replay:");
}

export function isAntigravityFullAccessNoticeItem(item: unknown): boolean {
  if (!item || typeof item !== "object") return false;
  const it = item as AnyTimelineItem;
  const kind = it.kind ?? it.type ?? "";
  if (kind !== "notification" && kind !== "notice") return false;
  const combined = `${String(it.title ?? "")}\n${String(it.message ?? "")}\n${String(it.text ?? "")}`;
  return (
    combined.includes("Antigravity is running with full access") ||
    combined.includes("--dangerously-skip-permissions")
  );
}

export function isConversationTimelineItem(item: unknown): boolean {
  if (!item || typeof item !== "object") return false;
  const it = item as AnyTimelineItem;
  const kind = it.kind ?? it.type ?? "";
  if (!kind) return false;
  return kind !== "notification" && kind !== "notice";
}

export interface TimelineSystemMessageSanitizeResult {
  items: AnyTimelineItem[];
  sanitizedCount: number;
  droppedEmptyCount: number;
  changed: boolean;
}

/**
 * Strips leaked Antigravity `<SYSTEM_MESSAGE>` turn-boundary hallucinations from `assistant_message`
 * timeline items while preserving all metadata (`id`, `messageId`, `timestamp`, `timelineCursor`).
 * Drops items whose entire payload was a leaked `<SYSTEM_MESSAGE>` block so no empty bubble renders.
 */
export function sanitizeTimelineItemsSystemMessageLeaks(
  items: readonly AnyTimelineItem[],
): TimelineSystemMessageSanitizeResult {
  if (!Array.isArray(items) || items.length === 0) {
    return { items: [], sanitizedCount: 0, droppedEmptyCount: 0, changed: false };
  }
  let changed = false;
  let sanitizedCount = 0;
  let droppedEmptyCount = 0;
  const out: AnyTimelineItem[] = [];

  for (let i = 0; i < items.length; i += 1) {
    const it = items[i];
    if (!it || typeof it !== "object") {
      if (it !== undefined) out.push(it);
      continue;
    }
    const kind = String(it.kind ?? it.type ?? "");
    if (kind === "assistant_message" && typeof it.text === "string" && it.text.includes("SYSTEM_MESSAGE>")) {
      const res = sanitizeLeakedAntigravitySystemMessages(it.text);
      if (res.changed) {
        changed = true;
        sanitizedCount += res.strippedCount;
        if (!res.text.trim()) {
          droppedEmptyCount += 1;
          continue;
        }
        out.push({ ...it, text: res.text });
        continue;
      }
    }
    out.push(it);
  }

  return {
    items: changed ? out : [...items],
    sanitizedCount,
    droppedEmptyCount,
    changed,
  };
}

function normalizeMessageFingerprint(item: AnyTimelineItem): string {
  const kind = String(item.kind ?? item.type ?? "");
  const text = String(item.text ?? "").trim();
  return `${kind}:${text.slice(0, 240)}`;
}

function itemTimestampMs(item: AnyTimelineItem): number | null {
  const raw = item?.timestamp;
  if (raw instanceof Date) {
    const ms = raw.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw.trim()) {
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function normalizeTextForTimingMatch(text: unknown): string {
  return String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Detects timelines whose historical item timestamps collapsed onto the reload burst
 * (e.g. ACP `session/load` emitting zero timestamps so Paseo stamps `new Date()` onto
 * every replayed message, causing `Worked for 0s · <reload time>`).
 */
export function detectCollapsedReplayTimestamps(items: readonly AnyTimelineItem[]): boolean {
  if (!Array.isArray(items) || items.length < 2) return false;
  let userAt: number | null = null;
  let turnToolOrThoughtCount = 0;
  let turnAssistantCount = 0;
  let lastAssistantMs: number | null = null;
  const assistantTimestamps: number[] = [];
  const convTimestamps: number[] = [];

  for (const item of items) {
    if (!isConversationTimelineItem(item)) continue;
    const kind = String(item.kind ?? item.type ?? "");
    const ms = itemTimestampMs(item);
    if (ms !== null) convTimestamps.push(ms);

    if (kind === "user_message") {
      userAt = ms;
      turnToolOrThoughtCount = 0;
      turnAssistantCount = 0;
    } else if (kind === "tool_call" || kind === "thought" || kind === "reasoning") {
      turnToolOrThoughtCount += 1;
    } else if (kind === "assistant_message") {
      if (ms !== null) {
        assistantTimestamps.push(ms);
        if (turnAssistantCount >= 1 && lastAssistantMs !== null && Math.abs(ms - lastAssistantMs) <= 2_000) {
          return true;
        }
        if (userAt !== null) {
          const span = Math.max(0, ms - userAt);
          const textLen = String(item.text ?? "").trim().length;
          if (span <= 1_500 && (turnToolOrThoughtCount > 0 || textLen >= 40)) {
            return true;
          }
        }
        lastAssistantMs = ms;
      }
      turnAssistantCount += 1;
    }
  }

  if (assistantTimestamps.length >= 2 && convTimestamps.length >= 3) {
    const minTs = Math.min(...convTimestamps);
    const maxTs = Math.max(...convTimestamps);
    if (maxTs - minTs <= 5_000) {
      return true;
    }
  }
  return false;
}

function matchAssistantToTurnTiming(
  assistantText: string,
  turnTimings: readonly ReplayTurnTiming[],
  startIdx: number,
): number {
  const norm = normalizeTextForTimingMatch(assistantText);
  if (!norm) return -1;
  const head = norm.slice(0, 64);
  const tail = norm.slice(-80);
  for (let i = startIdx; i < turnTimings.length; i += 1) {
    const t = turnTimings[i]!;
    const fpHead = t.assistantTextFingerprint;
    const fpTail = t.assistantTailFingerprint;
    if (fpHead && norm === fpHead) return i;
    if (head.length >= 20 && fpHead && (fpHead.includes(head) || norm.includes(fpHead.slice(0, 64)))) {
      return i;
    }
    if (tail.length >= 24 && fpTail && (fpTail.includes(tail) || norm.endsWith(fpTail.slice(-64)))) {
      return i;
    }
  }
  return -1;
}

export interface TimelineTimingRepairResult {
  items: AnyTimelineItem[];
  repairedTurns: number;
  insertedMissingUserBoundaries: number;
  changed: boolean;
}

/**
 * Repairs collapsed ACP replay timestamps in place using authoritative conversation DB /
 * transcript turn timings without discarding live tool-call cards or healthy post-restart turns.
 * Also restores missing media-only `user_message` turn boundaries dropped by `agy acp session/load`.
 */
export function repairCollapsedTimelineItemsWithTurnTimings(
  items: readonly AnyTimelineItem[],
  turnTimings: readonly ReplayTurnTiming[],
): TimelineTimingRepairResult {
  if (!Array.isArray(items) || items.length === 0 || !Array.isArray(turnTimings) || turnTimings.length === 0) {
    return {
      items: Array.isArray(items) ? [...items] : [],
      repairedTurns: 0,
      insertedMissingUserBoundaries: 0,
      changed: false,
    };
  }

  // First pass: map each assistant_message item index to its matching disk turn (monotonic cursor).
  const assistantMatch = new Map<number, number>();
  let nextTurnCursor = 0;
  for (let i = 0; i < items.length; i += 1) {
    const it = items[i];
    if (!it) continue;
    const kind = String(it.kind ?? it.type ?? "");
    if (kind !== "assistant_message") continue;
    const matched = matchAssistantToTurnTiming(String(it.text ?? ""), turnTimings, nextTurnCursor);
    if (matched >= 0) {
      assistantMatch.set(i, matched);
      nextTurnCursor = matched + 1;
    }
  }

  if (assistantMatch.size === 0) {
    return {
      items: [...items],
      repairedTurns: 0,
      insertedMissingUserBoundaries: 0,
      changed: false,
    };
  }

  const out: AnyTimelineItem[] = items.map((it) => ({ ...it }));
  const insertions: Array<{ beforeIndex: number; item: AnyTimelineItem }> = [];
  let repairedTurns = 0;
  let insertedMissingUserBoundaries = 0;
  let changed = false;

  // Walk matched assistant replies in order and find each turn's boundaries.
  const matchedIndices = Array.from(assistantMatch.keys()).sort((a, b) => a - b);
  for (let m = 0; m < matchedIndices.length; m += 1) {
    const asstIdx = matchedIndices[m]!;
    const turnIdx = assistantMatch.get(asstIdx)!;
    const turn = turnTimings[turnIdx]!;
    const diskStartMs = Date.parse(turn.startedAt);
    const diskEndMs = Date.parse(turn.completedAt);
    if (!Number.isFinite(diskStartMs) || !Number.isFinite(diskEndMs)) continue;

    const prevAsstIdx = m > 0 ? matchedIndices[m - 1]! : -1;
    // Search backwards from asstIdx to prevAsstIdx+1 for the turn's user_message trigger.
    let userIdx = -1;
    for (let j = asstIdx - 1; j > prevAsstIdx; j -= 1) {
      const k = String(out[j]?.kind ?? out[j]?.type ?? "");
      if (k === "user_message") {
        userIdx = j;
        break;
      }
    }

    const needsSyntheticMediaUser = userIdx === -1 && Boolean(turn.isMediaOnlyUser);
    const liveEndMs = itemTimestampMs(out[asstIdx]!);
    const liveStartMs = userIdx >= 0 ? itemTimestampMs(out[userIdx]!) : null;
    const liveDurMs =
      liveStartMs !== null && liveEndMs !== null ? Math.max(0, liveEndMs - liveStartMs) : 0;
    const clockDrifted = liveEndMs !== null && Math.abs(liveEndMs - diskEndMs) > 60_000;
    const durationCollapsed = liveDurMs <= 1_500 && turn.durationMs >= 2_000;

    if (!needsSyntheticMediaUser && !clockDrifted && !durationCollapsed) {
      continue;
    }

    let segmentStartIdx = userIdx >= 0 ? userIdx + 1 : prevAsstIdx + 1;
    if (userIdx === -1) {
      while (segmentStartIdx < asstIdx && !isConversationTimelineItem(out[segmentStartIdx])) {
        segmentStartIdx += 1;
      }
    }
    if (userIdx >= 0) {
      out[userIdx] = { ...out[userIdx]!, timestamp: new Date(diskStartMs) };
    } else if (needsSyntheticMediaUser) {
      const syntheticId = `vec-replay:media-user:${turn.turnIndex}:${turn.userStepIndex ?? asstIdx}`;
      insertions.push({
        beforeIndex: segmentStartIdx,
        item: {
          id: syntheticId,
          kind: "user_message",
          messageId: syntheticId,
          text: turn.userLabel || "[Image attachment]",
          timestamp: new Date(diskStartMs),
        },
      });
      insertedMissingUserBoundaries += 1;
    }

    const intermediateCount = Math.max(0, asstIdx - segmentStartIdx);
    const spanMs = Math.max(0, diskEndMs - diskStartMs);
    for (let j = segmentStartIdx; j < asstIdx; j += 1) {
      const ratio = (j - segmentStartIdx + 1) / (intermediateCount + 1);
      const tsMs = diskStartMs + Math.round(spanMs * ratio);
      out[j] = { ...out[j]!, timestamp: new Date(tsMs) };
    }

    out[asstIdx] = { ...out[asstIdx]!, timestamp: new Date(diskEndMs) };
    repairedTurns += 1;
    changed = true;
  }

  if (insertions.length > 0) {
    // Insert from back to front so earlier indices stay valid.
    insertions.sort((a, b) => b.beforeIndex - a.beforeIndex);
    for (const ins of insertions) {
      out.splice(ins.beforeIndex, 0, ins.item);
    }
  }

  return {
    items: out,
    repairedTurns,
    insertedMissingUserBoundaries,
    changed,
  };
}

function buildFallbackStoreItems(items: ReplayTimelineItem[]): AnyTimelineItem[] {
  return items.map((it) => {
    const ts = new Date(it.timestamp);
    const validDate = Number.isFinite(ts.getTime()) ? ts : new Date();
    if (it.kind === "compaction") {
      return {
        id: it.id,
        kind: "compaction",
        status: "completed",
        timestamp: validDate,
        ...(it.trigger ? { trigger: it.trigger } : {}),
        ...(typeof it.preTokens === "number" ? { preTokens: it.preTokens } : {}),
      };
    }
    if (it.kind === "user_message") {
      return {
        id: it.id,
        kind: "user_message",
        messageId: it.id,
        ...(it.clientMessageId ? { clientMessageId: it.clientMessageId } : {}),
        text: it.text ?? "",
        timestamp: validDate,
      };
    }
    return {
      id: it.id,
      kind: "assistant_message",
      messageId: it.id,
      text: it.text ?? "",
      timestamp: validDate,
    };
  });
}

export function hydrateReplayItemsForStore(
  items: ReplayTimelineItem[],
  win?: MetroWindow | null,
): AnyTimelineItem[] {
  if (items.length === 0) return [];
  const hit = requireMetroExport("hydrateStreamState", win);
  const hydrateFn = hit?.exports?.hydrateStreamState;
  if (typeof hydrateFn === "function") {
    try {
      const canonicalEvents = items.map((it) => {
        const ts = new Date(it.timestamp);
        const validDate = Number.isFinite(ts.getTime()) ? ts : new Date();
        const wireItem =
          it.kind === "compaction"
            ? {
                type: "compaction" as const,
                id: it.id,
                status: "completed" as const,
                ...(it.trigger ? { trigger: it.trigger } : {}),
                ...(typeof it.preTokens === "number" ? { preTokens: it.preTokens } : {}),
              }
            : it.kind === "user_message"
              ? {
                  type: "user_message" as const,
                  id: it.id,
                  messageId: it.id,
                  ...(it.clientMessageId ? { clientMessageId: it.clientMessageId } : {}),
                  text: it.text ?? "",
                }
              : {
                  type: "assistant_message" as const,
                  id: it.id,
                  messageId: it.id,
                  text: it.text ?? "",
                };
        return {
          event: {
            type: "timeline" as const,
            provider: "antigravity" as const,
            item: wireItem,
          },
          timestamp: validDate,
        };
      });
      const hydrated = (
        hydrateFn as (events: unknown[], opts: { source: string }) => AnyTimelineItem[]
      )(canonicalEvents, { source: "canonical" });
      if (Array.isArray(hydrated) && hydrated.length > 0) {
        return hydrated;
      }
    } catch {
      // Fall back to direct ReplicaCache item construction
    }
  }
  return buildFallbackStoreItems(items);
}

function extractAgentRecord(sessionSlice: any, agentId: string): any {
  if (!sessionSlice) return null;
  const fromAgents = sessionSlice.agents?.get?.(agentId);
  if (fromAgents) return fromAgents.agent ?? fromAgents;
  const fromDetails = sessionSlice.agentDetails?.get?.(agentId);
  if (fromDetails) return fromDetails.agent ?? fromDetails;
  return null;
}

function isAntigravityAgent(sessionSlice: any, agentId: string, tail?: AnyTimelineItem[]): boolean {
  const agent = extractAgentRecord(sessionSlice, agentId);
  if (agent && typeof agent.provider === "string") {
    return agent.provider === "antigravity";
  }
  if (Array.isArray(tail) && tail.some((it) => isAntigravityFullAccessNoticeItem(it))) {
    return true;
  }
  return false;
}

function isExistingResumedSession(
  sessionSlice: any,
  agentId: string,
  prevTail: AnyTimelineItem[],
  nextTail: AnyTimelineItem[],
  confirmedPersisted: Set<string>,
  confirmedNewDrafts: Set<string>,
): boolean {
  if (confirmedPersisted.has(agentId)) return true;
  if (confirmedNewDrafts.has(agentId)) return false;
  const hasReplayId = [...prevTail, ...nextTail].some((it) =>
    String(it?.id ?? "").startsWith("vec-replay:"),
  );
  if (hasReplayId) return true;
  const hasAssistantReply = [...prevTail, ...nextTail].some(
    (it) => (it?.kind ?? it?.type) === "assistant_message",
  );
  if (hasAssistantReply) return true;

  const agent = extractAgentRecord(sessionSlice, agentId);
  if (agent) {
    if (agent.persistence) return true;
    const createdMs = typeof agent.createdAt === "string" ? Date.parse(agent.createdAt) : Number.NaN;
    const updatedMs =
      typeof agent.updatedAt === "string"
        ? Date.parse(agent.updatedAt)
        : typeof agent.lastActivityAt === "string"
          ? Date.parse(agent.lastActivityAt)
          : Number.NaN;
    if (Number.isFinite(createdMs) && Number.isFinite(updatedMs) && updatedMs - createdMs > 5_000) {
      return true;
    }
    const nextConvCount = nextTail.filter(isConversationTimelineItem).length;
    if (Number.isFinite(createdMs) && Date.now() - createdMs > 20_000 && nextConvCount === 0) {
      return true;
    }
  }
  return false;
}

function isAgentCurrentlyRunning(sessionSlice: any, agentId: string): boolean {
  const agent = extractAgentRecord(sessionSlice, agentId);
  if (!agent || typeof agent !== "object") return false;
  const status = String(agent.status ?? agent.lastStatus ?? agent.lifecycle ?? "").toLowerCase();
  if (status === "running" || status === "working" || status === "starting") return true;
  const turn = agent.turn;
  if (turn && typeof turn === "object") {
    const tState = String(turn.state ?? turn.status ?? "").toLowerCase();
    if (tState === "running" || tState === "active" || turn.active === true) return true;
  }
  return false;
}

function isAwaitingInitialAuthoritativeSync(sessionSlice: any, agentId: string): boolean {
  const appliedMap = sessionSlice?.agentAuthoritativeHistoryApplied;
  if (!(appliedMap instanceof Map)) return false;
  return appliedMap.get(agentId) !== true;
}

export function mergeReplayPrefixWithLiveTail(
  replayItems: AnyTimelineItem[],
  liveItems: AnyTimelineItem[],
  liveHeadItems: AnyTimelineItem[] = [],
): AnyTimelineItem[] {
  const cleanedLive = liveItems.filter((it) => !isAntigravityFullAccessNoticeItem(it));
  if (cleanedLive.length === 0) return replayItems;
  if (replayItems.length === 0) return cleanedLive;

  const liveAll = [...cleanedLive, ...liveHeadItems.filter((it) => !isAntigravityFullAccessNoticeItem(it))];
  const liveIds = new Set(liveAll.map((it) => String(it.id ?? "")).filter(Boolean));
  const liveClientIds = new Set(
    liveAll.map((it) => String(it.clientMessageId ?? "")).filter(Boolean),
  );
  const liveFps = new Set(liveAll.map(normalizeMessageFingerprint));

  const matchesLive = (it: AnyTimelineItem): boolean => {
    const id = String(it.id ?? "");
    if (id && liveIds.has(id)) return true;
    const cid = String(it.clientMessageId ?? "");
    if (cid && liveClientIds.has(cid)) return true;
    if (liveFps.has(normalizeMessageFingerprint(it))) return true;
    return false;
  };

  // Once the live daemon timeline overlaps any replay turn (e.g. live starts at turn k),
  // everything in replay from that overlapped item onward is superseded by the authoritative
  // live timeline (which includes tool calls and full streaming state).
  const firstOverlapIdx = replayItems.findIndex(matchesLive);
  const candidatePrefix =
    firstOverlapIdx >= 0 ? replayItems.slice(0, firstOverlapIdx) : replayItems;
  const prefix = candidatePrefix.filter((it) => !matchesLive(it));
  return [...prefix, ...cleanedLive];
}

export function dedupeHybridReplayAndLiveTail(
  items: AnyTimelineItem[],
  headItems: AnyTimelineItem[] = [],
): { items: AnyTimelineItem[]; removedCount: number } {
  const hasReplay = items.some(isReplayTimelineItem);
  if (!hasReplay) return { items, removedCount: 0 };
  const hasLiveConv = items.some((it) => isConversationTimelineItem(it) && !isReplayTimelineItem(it));
  if (!hasLiveConv) return { items, removedCount: 0 };

  const replayPart = items.filter(isReplayTimelineItem);
  const livePart = items.filter((it) => !isReplayTimelineItem(it));
  const merged = mergeReplayPrefixWithLiveTail(replayPart, livePart, headItems);
  const removedCount = Math.max(0, items.length - merged.length);
  if (removedCount === 0) return { items, removedCount: 0 };
  return { items: merged, removedCount };
}

function parseRouteTarget(pathname: string): { workspaceId?: string; agentId?: string } {
  const clean = String(pathname || "");
  const agentMatch = /\/agent\/([^/?#]+)/.exec(clean);
  if (agentMatch?.[1]) {
    const raw = decodeURIComponent(agentMatch[1]);
    const parts = raw.split(":");
    return { agentId: parts[parts.length - 1] || raw };
  }
  const wsMatch = /\/workspace\/([^/?#]+)/.exec(clean);
  if (wsMatch?.[1]) {
    const raw = decodeURIComponent(wsMatch[1]);
    const parts = raw.split(":");
    return { workspaceId: parts[parts.length - 1] || raw };
  }
  return {};
}

export function installAgentTimelineHistoryShield(options: {
  win?: unknown;
  fetchReplayTimeline: FetchReplayTimelineFn;
}): TimelineHistoryShieldHandle {
  const target = resolveExplicitWebWindow<
    Record<string, unknown> &
      MetroWindow & {
        location?: { pathname?: string };
        sessionStorage?: { getItem?: (k: string) => string | null; setItem?: (k: string, v: string) => void };
        addEventListener?: (type: string, fn: () => void) => void;
        removeEventListener?: (type: string, fn: () => void) => void;
      }
  >(options.win as never);

  const emptyStats: TimelineShieldStats = {
    installed: false,
    preventedWipes: 0,
    preservedPrefixes: 0,
    dedupedReplayItems: 0,
    suppressedFullAccessBanners: 0,
    sanitizedSystemMessageLeaks: 0,
    droppedEmptyLeakedMessages: 0,
    lastSanitizedLeakAgentId: null,
    restoredSessions: 0,
    restoredMessages: 0,
    repairedTimingSessions: 0,
    repairedTimingTurns: 0,
    insertedMissingUserBoundaries: 0,
    lastTimingRepairedAgentId: null,
    lastTimingSource: null,
    lastRestoredAgentId: null,
    lastRestoredConversationId: null,
    lastRestoredCount: 0,
    lastRestoredAt: null,
  };

  if (!target) {
    return {
      installed: false,
      getStats: () => ({ ...emptyStats }),
      reconcileAgentNow: async () => 0,
      reconcileActiveRouteNow: async () => 0,
      sanitizeLoadedTimelinesNow: () => 0,
      dispose: () => {},
    };
  }

  const prevHandle = target.__paseoFinderTimelineHistoryShield as
    | TimelineHistoryShieldHandle
    | undefined;
  if (prevHandle?.dispose) {
    try {
      prevHandle.dispose();
    } catch {
      // ignore stale dispose error
    }
  }

  const SESSION_STATS_KEY = "paseo:finder:timeline-shield-stats:v1";
  const stats: TimelineShieldStats = {
    ...emptyStats,
    installed: true,
  };
  try {
    const rawSaved = target.sessionStorage?.getItem?.(SESSION_STATS_KEY);
    if (rawSaved) {
      const saved = JSON.parse(rawSaved) as Partial<TimelineShieldStats>;
      if (typeof saved.preventedWipes === "number") stats.preventedWipes = saved.preventedWipes;
      if (typeof saved.preservedPrefixes === "number") stats.preservedPrefixes = saved.preservedPrefixes;
      if (typeof saved.dedupedReplayItems === "number") stats.dedupedReplayItems = saved.dedupedReplayItems;
      if (typeof saved.suppressedFullAccessBanners === "number") {
        stats.suppressedFullAccessBanners = saved.suppressedFullAccessBanners;
      }
      if (typeof saved.sanitizedSystemMessageLeaks === "number") {
        stats.sanitizedSystemMessageLeaks = saved.sanitizedSystemMessageLeaks;
      }
      if (typeof saved.droppedEmptyLeakedMessages === "number") {
        stats.droppedEmptyLeakedMessages = saved.droppedEmptyLeakedMessages;
      }
      if (typeof saved.lastSanitizedLeakAgentId === "string") {
        stats.lastSanitizedLeakAgentId = saved.lastSanitizedLeakAgentId;
      }
      if (typeof saved.restoredSessions === "number") stats.restoredSessions = saved.restoredSessions;
      if (typeof saved.restoredMessages === "number") stats.restoredMessages = saved.restoredMessages;
      if (typeof saved.repairedTimingSessions === "number") {
        stats.repairedTimingSessions = saved.repairedTimingSessions;
      }
      if (typeof saved.repairedTimingTurns === "number") {
        stats.repairedTimingTurns = saved.repairedTimingTurns;
      }
      if (typeof saved.insertedMissingUserBoundaries === "number") {
        stats.insertedMissingUserBoundaries = saved.insertedMissingUserBoundaries;
      }
      if (typeof saved.lastTimingRepairedAgentId === "string") {
        stats.lastTimingRepairedAgentId = saved.lastTimingRepairedAgentId;
      }
      if (
        saved.lastTimingSource === "db_proto" ||
        saved.lastTimingSource === "transcript" ||
        saved.lastTimingSource === "none"
      ) {
        stats.lastTimingSource = saved.lastTimingSource;
      }
      if (typeof saved.lastRestoredAgentId === "string") stats.lastRestoredAgentId = saved.lastRestoredAgentId;
      if (typeof saved.lastRestoredConversationId === "string") {
        stats.lastRestoredConversationId = saved.lastRestoredConversationId;
      }
      if (typeof saved.lastRestoredCount === "number") stats.lastRestoredCount = saved.lastRestoredCount;
      if (typeof saved.lastRestoredAt === "string") stats.lastRestoredAt = saved.lastRestoredAt;
    }
  } catch {
    // ignore storage errors
  }
  const persistStats = () => {
    try {
      target.sessionStorage?.setItem?.(SESSION_STATS_KEY, JSON.stringify(stats));
    } catch {
      // ignore
    }
  };
  const confirmedPersisted = new Set<string>();
  const confirmedNewDrafts = new Set<string>();
  const inFlightReconciles = new Map<string, Promise<number>>();
  const lastDiskCheckAt = new Map<string, number>();
  const repairedTimingSignatures = new Map<string, string>();
  const cachedTurnTimingsByAgent = new Map<
    string,
    { turnTimings: ReplayTurnTiming[]; timingSource: "db_proto" | "transcript" | "none" }
  >();
  const awaitingSyncSince = new Map<string, number>();
  const AWAITING_SYNC_GRACE_MS = 2_500;

  const computeTailTimingSignature = (
    tail: readonly AnyTimelineItem[],
    head: readonly AnyTimelineItem[] = [],
  ): string => {
    const combinedLen = tail.length + head.length;
    const first = tail[0] ?? head[0];
    const last = head.length > 0 ? head[head.length - 1] : tail[tail.length - 1];
    const firstTs = first ? itemTimestampMs(first) : 0;
    const lastTs = last ? itemTimestampMs(last) : 0;
    return `${combinedLen}:${firstTs ?? 0}:${lastTs ?? 0}`;
  };

  const applyTurnTimingRepairToSplit = (
    tail: readonly AnyTimelineItem[],
    head: readonly AnyTimelineItem[],
    turnTimings: readonly ReplayTurnTiming[],
  ): {
    nextTail: AnyTimelineItem[];
    nextHead: AnyTimelineItem[];
    repairedTurns: number;
    insertedMissingUserBoundaries: number;
    changed: boolean;
  } => {
    const combined = head.length > 0 ? [...tail, ...head] : [...tail];
    const res = repairCollapsedTimelineItemsWithTurnTimings(combined, turnTimings);
    if (!res.changed) {
      return {
        nextTail: [...tail],
        nextHead: [...head],
        repairedTurns: 0,
        insertedMissingUserBoundaries: 0,
        changed: false,
      };
    }
    if (head.length === 0) {
      return {
        nextTail: res.items,
        nextHead: [],
        repairedTurns: res.repairedTurns,
        insertedMissingUserBoundaries: res.insertedMissingUserBoundaries,
        changed: true,
      };
    }
    const nextHeadLen = head.length;
    const splitAt = Math.max(0, res.items.length - nextHeadLen);
    return {
      nextTail: res.items.slice(0, splitAt),
      nextHead: res.items.slice(splitAt),
      repairedTurns: res.repairedTurns,
      insertedMissingUserBoundaries: res.insertedMissingUserBoundaries,
      changed: true,
    };
  };

  const shouldDeferForInitialSync = (slice: any, serverId: string, agentId: string): boolean => {
    const key = `${serverId}:${agentId}`;
    if (!isAwaitingInitialAuthoritativeSync(slice, agentId)) {
      awaitingSyncSince.delete(key);
      return false;
    }
    if (isAgentCurrentlyRunning(slice, agentId)) {
      return true;
    }
    const now = Date.now();
    const firstSeen = awaitingSyncSince.get(key);
    if (firstSeen === undefined) {
      awaitingSyncSince.set(key, now);
      return true;
    }
    return now - firstSeen < AWAITING_SYNC_GRACE_MS;
  };
  let noticePolicy: "once" | "off" | "upstream" = "once";
  let inInternalMutation = false;
  let unsubStore: (() => void) | null = null;
  let retryInstallTimer: ReturnType<typeof setTimeout> | null = null;
  let routePollTimer: VisibilityAwareIntervalHandle | null = null;
  let lastObservedPath = "";

  const getUseSessionStore = (): any => {
    const hit = requireMetroExport("useSessionStore", target);
    return hit?.exports?.useSessionStore ?? null;
  };

  const commitTailAndHead = (
    useSessionStore: any,
    serverId: string,
    agentId: string,
    nextTail: AnyTimelineItem[],
    nextHead: AnyTimelineItem[],
  ) => {
    const state = useSessionStore.getState?.();
    const slice = state?.sessions?.[serverId];
    if (!slice) return;
    inInternalMutation = true;
    try {
      const currentRange = slice.agentTimelineCursor?.get?.(agentId) ?? null;
      const currentHasNewer = Boolean(slice.agentTimelineHasNewer?.get?.(agentId));
      if (typeof state.applyAgentTimelineResponseState === "function") {
        state.applyAgentTimelineResponseState(serverId, agentId, {
          items: nextTail,
          head: nextHead,
          range: currentRange,
          older: "unchanged",
          newer: currentHasNewer,
          synchronized: true,
          acknowledgedClientMessageIds: [],
        });
      } else if (typeof useSessionStore.setState === "function") {
        useSessionStore.setState((prev: any) => {
          const s = prev?.sessions?.[serverId];
          if (!s) return prev;
          const tailMap = new Map(s.agentStreamTail);
          tailMap.set(agentId, nextTail);
          const headMap = new Map(s.agentStreamHead);
          if (nextHead.length > 0) headMap.set(agentId, nextHead);
          else headMap.delete(agentId);
          return {
            ...prev,
            sessions: {
              ...prev.sessions,
              [serverId]: {
                ...s,
                agentStreamTail: tailMap,
                agentStreamHead: headMap,
              },
            },
          };
        });
      }
    } finally {
      inInternalMutation = false;
    }
  };

  const reconcileAgentFromDisk = (
    serverId: string,
    agentId: string,
    workspaceId?: string,
    force = false,
  ): Promise<number> => {
    if (!agentId) return Promise.resolve(0);
    const key = `${serverId}:${agentId}`;
    const existing = inFlightReconciles.get(key);
    if (existing) return existing;

    const now = Date.now();
    const prevCheck = lastDiskCheckAt.get(key) ?? 0;
    if (!force && now - prevCheck < 4_000) {
      return Promise.resolve(0);
    }
    lastDiskCheckAt.set(key, now);

    const job = (async () => {
      try {
        const res = await options.fetchReplayTimeline({ agentId, workspaceId });
        const payload = res?.replayTimeline;
        if (!payload) return 0;
        noticePolicy = payload.noticePolicy ?? "once";
        if (!payload.hasPersistence) {
          confirmedNewDrafts.add(agentId);
          if (noticePolicy === "off") {
            const useSessionStore = getUseSessionStore();
            const slice = useSessionStore?.getState?.()?.sessions?.[serverId];
            if (slice) {
              const curTail: AnyTimelineItem[] = slice.agentStreamTail?.get?.(agentId) ?? [];
              const curHead: AnyTimelineItem[] = slice.agentStreamHead?.get?.(agentId) ?? [];
              const filteredTail = curTail.filter((it) => !isAntigravityFullAccessNoticeItem(it));
              const filteredHead = curHead.filter((it) => !isAntigravityFullAccessNoticeItem(it));
              if (filteredTail.length !== curTail.length || filteredHead.length !== curHead.length) {
                stats.suppressedFullAccessBanners +=
                  curTail.length - filteredTail.length + (curHead.length - filteredHead.length);
                commitTailAndHead(useSessionStore, serverId, agentId, filteredTail, filteredHead);
              }
            }
          }
          return 0;
        }

        confirmedPersisted.add(agentId);
        confirmedNewDrafts.delete(agentId);

        const useSessionStore = getUseSessionStore();
        const slice = useSessionStore?.getState?.()?.sessions?.[serverId];
        if (!slice) return 0;

        const curTail: AnyTimelineItem[] = slice.agentStreamTail?.get?.(agentId) ?? [];
        const curHead: AnyTimelineItem[] = slice.agentStreamHead?.get?.(agentId) ?? [];
        const shouldStripNotice = noticePolicy !== "upstream";
        const cleanedTail = shouldStripNotice
          ? curTail.filter((it) => !isAntigravityFullAccessNoticeItem(it))
          : curTail;
        const cleanedHead = shouldStripNotice
          ? curHead.filter((it) => !isAntigravityFullAccessNoticeItem(it))
          : curHead;
        const removedBanners =
          curTail.length - cleanedTail.length + (curHead.length - cleanedHead.length);
        if (removedBanners > 0) {
          stats.suppressedFullAccessBanners += removedBanners;
        }

        const curConvCount = cleanedTail.filter(isConversationTimelineItem).length;
        const curHeadConvCount = cleanedHead.filter(isConversationTimelineItem).length;
        const hasLiveCanonicalItems =
          cleanedTail.some((it) => isConversationTimelineItem(it) && !isReplayTimelineItem(it)) ||
          curHeadConvCount > 0;
        const turnTimings = Array.isArray(payload.turnTimings) ? payload.turnTimings : [];

        // 0. Live canonical timeline with collapsed ACP replay timestamps (`Worked for 0s · <reload>`):
        // repair item timestamps in place from conversation DB / transcript truth without dropping tool cards.
        if (turnTimings.length > 0) {
          cachedTurnTimingsByAgent.set(agentId, {
            turnTimings,
            timingSource: payload.timingSource ?? (turnTimings[0]?.source ?? "transcript"),
          });
        }
        const combinedForCollapseCheck =
          cleanedHead.length > 0 ? [...cleanedTail, ...cleanedHead] : cleanedTail;
        if (
          hasLiveCanonicalItems &&
          isRepairCollapsedTurnTimingsEnabled() &&
          turnTimings.length > 0 &&
          (force || detectCollapsedReplayTimestamps(combinedForCollapseCheck))
        ) {
          const repaired = applyTurnTimingRepairToSplit(cleanedTail, cleanedHead, turnTimings);
          if (repaired.changed && repaired.repairedTurns > 0) {
            commitTailAndHead(useSessionStore, serverId, agentId, repaired.nextTail, repaired.nextHead);
            repairedTimingSignatures.set(
              key,
              computeTailTimingSignature(repaired.nextTail, repaired.nextHead),
            );
            stats.repairedTimingSessions += 1;
            stats.repairedTimingTurns += repaired.repairedTurns;
            stats.insertedMissingUserBoundaries += repaired.insertedMissingUserBoundaries;
            stats.lastTimingRepairedAgentId = agentId;
            stats.lastTimingSource = payload.timingSource ?? (turnTimings[0]?.source ?? "transcript");
            persistStats();
            return repaired.repairedTurns;
          }
          repairedTimingSignatures.set(key, computeTailTimingSignature(cleanedTail, cleanedHead));
        }

        // If the daemon's live timeline already arrived while this async disk check was in flight,
        // or a running agent is still awaiting its initial authoritative sync, do not inject
        // vec-replay items ahead of live items (prevents duplicate user bubbles).
        if (!force && (hasLiveCanonicalItems || shouldDeferForInitialSync(slice, serverId, agentId))) {
          if (removedBanners > 0) {
            persistStats();
            commitTailAndHead(useSessionStore, serverId, agentId, cleanedTail, cleanedHead);
          }
          return 0;
        }

        const hydratedDisk =
          payload.historyReplayEnabled && payload.items.length > 0
            ? hydrateReplayItemsForStore(payload.items, target)
            : [];

        if (hydratedDisk.length > 0 && (curConvCount === 0 || hydratedDisk.length > curConvCount)) {
          const mergedTail = mergeReplayPrefixWithLiveTail(hydratedDisk, cleanedTail, cleanedHead);
          commitTailAndHead(useSessionStore, serverId, agentId, mergedTail, cleanedHead);
          stats.restoredSessions += 1;
          stats.restoredMessages += hydratedDisk.length;
          stats.lastRestoredAgentId = agentId;
          stats.lastRestoredConversationId = payload.conversationId;
          stats.lastRestoredCount = hydratedDisk.length;
          stats.lastRestoredAt = new Date().toISOString();
          persistStats();
          return hydratedDisk.length;
        }

        if (removedBanners > 0) {
          persistStats();
          commitTailAndHead(useSessionStore, serverId, agentId, cleanedTail, cleanedHead);
        }
        return 0;
      } catch {
        return 0;
      } finally {
        inFlightReconciles.delete(key);
      }
    })();

    inFlightReconciles.set(key, job);
    return job;
  };

  const inspectSliceTransition = (useSessionStore: any, serverId: string, prevSlice: any, nextSlice: any) => {
    if (!nextSlice?.agentStreamTail) return;
    const nextTailMap: Map<string, AnyTimelineItem[]> = nextSlice.agentStreamTail;
    const prevTailMap: Map<string, AnyTimelineItem[]> | undefined = prevSlice?.agentStreamTail;
    const nextHeadMap: Map<string, AnyTimelineItem[]> | undefined = nextSlice.agentStreamHead;
    const prevHeadMap: Map<string, AnyTimelineItem[]> | undefined = prevSlice?.agentStreamHead;

    for (const [agentId, nextTailRaw] of nextTailMap.entries()) {
      const prevTailRaw = prevTailMap?.get(agentId);
      const nextHeadRaw = nextHeadMap?.get(agentId) ?? [];
      const prevHeadRaw = prevHeadMap?.get(agentId) ?? [];
      if (prevTailRaw === nextTailRaw && prevHeadRaw === nextHeadRaw) continue;
      if (!isAntigravityAgent(nextSlice, agentId, nextTailRaw)) continue;

      const prevTail = Array.isArray(prevTailRaw) ? prevTailRaw : [];
      const nextTail = Array.isArray(nextTailRaw) ? nextTailRaw : [];
      const nextHead = Array.isArray(nextHeadRaw) ? nextHeadRaw : [];

      // 0. Strip leaked Antigravity `<SYSTEM_MESSAGE>` turn-boundary dumps from live/cached
      // assistant messages synchronously before render & before timing-fingerprint matching.
      if (isSanitizeLeakedSystemMessagesEnabled(target)) {
        const cleanTailRes = sanitizeTimelineItemsSystemMessageLeaks(nextTail);
        const cleanHeadRes = sanitizeTimelineItemsSystemMessageLeaks(nextHead);
        if (cleanTailRes.changed || cleanHeadRes.changed) {
          stats.sanitizedSystemMessageLeaks +=
            cleanTailRes.sanitizedCount + cleanHeadRes.sanitizedCount;
          stats.droppedEmptyLeakedMessages +=
            cleanTailRes.droppedEmptyCount + cleanHeadRes.droppedEmptyCount;
          stats.lastSanitizedLeakAgentId = agentId;
          persistStats();
          commitTailAndHead(useSessionStore, serverId, agentId, cleanTailRes.items, cleanHeadRes.items);
          continue;
        }
      }

      const prevConv = prevTail.filter(isConversationTimelineItem);
      const nextConv = nextTail.filter(isConversationTimelineItem);
      const nextHeadConv = nextHead.filter(isConversationTimelineItem);

      const shouldStripBanner =
        noticePolicy === "off" ||
        (noticePolicy !== "upstream" &&
          isExistingResumedSession(
            nextSlice,
            agentId,
            prevTail,
            nextTail,
            confirmedPersisted,
            confirmedNewDrafts,
          ));

      // 1. Synchronous zero-frame anti-wipe when unredirected daemon responds with 0 messages / banner-only
      if (prevConv.length > 0 && nextConv.length === 0 && nextHeadConv.length === 0) {
        const cleanedHead = shouldStripBanner
          ? nextHead.filter((it) => !isAntigravityFullAccessNoticeItem(it))
          : nextHead;
        const bannerCount =
          nextTail.filter(isAntigravityFullAccessNoticeItem).length +
          (nextHead.length - cleanedHead.length);
        if (bannerCount > 0) stats.suppressedFullAccessBanners += bannerCount;
        stats.preventedWipes += 1;
        persistStats();
        commitTailAndHead(useSessionStore, serverId, agentId, prevConv, cleanedHead);
        const agent = extractAgentRecord(nextSlice, agentId);
        void reconcileAgentFromDisk(serverId, agentId, agent?.workspaceId);
        continue;
      }

      // 2. Preserve `vec-replay:` historical prefix across post-restart live follow-up fetches
      const prevReplayPrefix = prevConv.filter(isReplayTimelineItem);
      if (
        prevReplayPrefix.length > 0 &&
        nextConv.length > 0 &&
        !nextConv.some(isReplayTimelineItem)
      ) {
        const merged = mergeReplayPrefixWithLiveTail(prevReplayPrefix, nextTail, nextHead);
        const cleanedHead = shouldStripBanner
          ? nextHead.filter((it) => !isAntigravityFullAccessNoticeItem(it))
          : nextHead;
        stats.preservedPrefixes += 1;
        persistStats();
        commitTailAndHead(useSessionStore, serverId, agentId, merged, cleanedHead);
        continue;
      }

      // 2b. Deduplicate hybrid `[vec-replay:..., live:...]` tails when Paseo's incremental
      // timeline sync appends live items onto an already-present vec-replay prefix.
      const hybridDedupe = dedupeHybridReplayAndLiveTail(nextTail, nextHead);
      if (hybridDedupe.removedCount > 0) {
        const cleanedHead = shouldStripBanner
          ? nextHead.filter((it) => !isAntigravityFullAccessNoticeItem(it))
          : nextHead;
        const cleanedDeduped = shouldStripBanner
          ? hybridDedupe.items.filter((it) => !isAntigravityFullAccessNoticeItem(it))
          : hybridDedupe.items;
        const bannerCount =
          hybridDedupe.items.length - cleanedDeduped.length + (nextHead.length - cleanedHead.length);
        if (bannerCount > 0) stats.suppressedFullAccessBanners += bannerCount;
        stats.dedupedReplayItems += hybridDedupe.removedCount;
        persistStats();
        commitTailAndHead(useSessionStore, serverId, agentId, cleanedDeduped, cleanedHead);
        continue;
      }

      // 3. Strip redundant full-access warning popup on resumed sessions
      if (shouldStripBanner) {
        const filteredTail = nextTail.filter((it) => !isAntigravityFullAccessNoticeItem(it));
        const filteredHead = nextHead.filter((it) => !isAntigravityFullAccessNoticeItem(it));
        if (filteredTail.length !== nextTail.length || filteredHead.length !== nextHead.length) {
          stats.suppressedFullAccessBanners +=
            nextTail.length - filteredTail.length + (nextHead.length - filteredHead.length);
          persistStats();
          commitTailAndHead(useSessionStore, serverId, agentId, filteredTail, filteredHead);
        }
      }

      // 4. Cold / already-wiped timeline -> hydrate from disk transcript once initial sync settles;
      //    Collapsed live replay timestamps (`Worked for 0s`) -> repair synchronously from cache or RPC.
      const combinedNext = nextHead.length > 0 ? [...nextTail, ...nextHead] : nextTail;
      if (
        nextConv.length === 0 &&
        nextHeadConv.length === 0 &&
        !confirmedNewDrafts.has(agentId) &&
        !shouldDeferForInitialSync(nextSlice, serverId, agentId)
      ) {
        const agent = extractAgentRecord(nextSlice, agentId);
        void reconcileAgentFromDisk(serverId, agentId, agent?.workspaceId);
      } else if (
        nextConv.length + nextHeadConv.length >= 2 &&
        isRepairCollapsedTurnTimingsEnabled() &&
        !confirmedNewDrafts.has(agentId) &&
        detectCollapsedReplayTimestamps(combinedNext)
      ) {
        const sig = computeTailTimingSignature(nextTail, nextHead);
        const key = `${serverId}:${agentId}`;
        if (repairedTimingSignatures.get(key) !== sig) {
          const cached = cachedTurnTimingsByAgent.get(agentId);
          if (cached && cached.turnTimings.length > 0) {
            const repaired = applyTurnTimingRepairToSplit(nextTail, nextHead, cached.turnTimings);
            if (repaired.changed && repaired.repairedTurns > 0) {
              repairedTimingSignatures.set(
                key,
                computeTailTimingSignature(repaired.nextTail, repaired.nextHead),
              );
              stats.repairedTimingTurns += repaired.repairedTurns;
              stats.insertedMissingUserBoundaries += repaired.insertedMissingUserBoundaries;
              stats.lastTimingRepairedAgentId = agentId;
              stats.lastTimingSource = cached.timingSource;
              persistStats();
              commitTailAndHead(useSessionStore, serverId, agentId, repaired.nextTail, repaired.nextHead);
              continue;
            }
          }
          const agent = extractAgentRecord(nextSlice, agentId);
          void reconcileAgentFromDisk(serverId, agentId, agent?.workspaceId);
        }
      }
    }
  };

  const reconcileActiveRouteNow = async (force = false): Promise<number> => {
    const useSessionStore = getUseSessionStore();
    const sessions = useSessionStore?.getState?.()?.sessions;
    if (!sessions || typeof sessions !== "object") return 0;

    const route = parseRouteTarget(target.location?.pathname ?? "");
    let totalRestored = 0;

    for (const [serverId, slice] of Object.entries(sessions as Record<string, any>)) {
      if (!slice) continue;
      const candidates: { agentId: string; workspaceId?: string }[] = [];

      if (route.agentId) {
        if (isAntigravityAgent(slice, route.agentId, slice.agentStreamTail?.get?.(route.agentId))) {
          const ag = extractAgentRecord(slice, route.agentId);
          candidates.push({ agentId: route.agentId, workspaceId: ag?.workspaceId });
        }
      } else if (route.workspaceId && slice.agents?.values) {
        for (const entry of slice.agents.values() as Iterable<any>) {
          const ag = entry?.agent ?? entry;
          if (ag?.provider === "antigravity" && ag?.workspaceId === route.workspaceId && ag?.id) {
            candidates.push({ agentId: ag.id, workspaceId: route.workspaceId });
          }
        }
      }

      for (const cand of candidates) {
        const curTail: AnyTimelineItem[] = slice.agentStreamTail?.get?.(cand.agentId) ?? [];
        const curHead: AnyTimelineItem[] = slice.agentStreamHead?.get?.(cand.agentId) ?? [];
        const convCount =
          curTail.filter(isConversationTimelineItem).length +
          curHead.filter(isConversationTimelineItem).length;
        const hasBanner =
          curTail.some(isAntigravityFullAccessNoticeItem) ||
          curHead.some(isAntigravityFullAccessNoticeItem);
        const hasCollapsedTimings =
          isRepairCollapsedTurnTimingsEnabled() &&
          detectCollapsedReplayTimestamps(curHead.length > 0 ? [...curTail, ...curHead] : curTail);
        if (
          force ||
          hasCollapsedTimings ||
          ((convCount === 0 || hasBanner) && !shouldDeferForInitialSync(slice, serverId, cand.agentId))
        ) {
          totalRestored += await reconcileAgentFromDisk(
            serverId,
            cand.agentId,
            cand.workspaceId,
            force,
          );
        }
      }
    }
    return totalRestored;
  };

  const reconcileAgentNow = async (
    explicitAgentId?: string,
    explicitWorkspaceId?: string,
  ): Promise<number> => {
    if (!explicitAgentId && !explicitWorkspaceId) {
      return reconcileActiveRouteNow(true);
    }
    const useSessionStore = getUseSessionStore();
    const sessions = useSessionStore?.getState?.()?.sessions;
    if (!sessions || typeof sessions !== "object") return 0;

    let restored = 0;
    for (const [serverId, slice] of Object.entries(sessions as Record<string, any>)) {
      if (!slice) continue;
      if (explicitAgentId) {
        restored += await reconcileAgentFromDisk(
          serverId,
          explicitAgentId,
          explicitWorkspaceId,
          true,
        );
      } else if (explicitWorkspaceId && slice.agents?.values) {
        for (const entry of slice.agents.values() as Iterable<any>) {
          const ag = entry?.agent ?? entry;
          if (ag?.provider === "antigravity" && ag?.workspaceId === explicitWorkspaceId && ag?.id) {
            restored += await reconcileAgentFromDisk(serverId, ag.id, explicitWorkspaceId, true);
          }
        }
      }
    }
    return restored;
  };

  const tryAttachStore = () => {
    if (unsubStore) return true;
    const useSessionStore = getUseSessionStore();
    if (!useSessionStore || typeof useSessionStore.subscribe !== "function") {
      return false;
    }
    unsubStore = useSessionStore.subscribe((nextState: any, prevState: any) => {
      if (inInternalMutation) return;
      const nextSessions = nextState?.sessions;
      if (!nextSessions || typeof nextSessions !== "object") return;
      for (const [serverId, nextSlice] of Object.entries(nextSessions)) {
        const prevSlice = prevState?.sessions?.[serverId];
        if (prevSlice === nextSlice) continue;
        inspectSliceTransition(useSessionStore, serverId, prevSlice, nextSlice);
      }
    });
    // Initial pass over any already-loaded slices & active route
    const initSessions = useSessionStore.getState?.()?.sessions;
    if (initSessions && typeof initSessions === "object") {
      for (const [serverId, slice] of Object.entries(initSessions)) {
        inspectSliceTransition(useSessionStore, serverId, null, slice);
      }
    }
    void reconcileActiveRouteNow(false);
    return true;
  };

  if (!tryAttachStore()) {
    let attempts = 0;
    const pollAttach = () => {
      attempts += 1;
      if (tryAttachStore() || attempts >= 25) {
        retryInstallTimer = null;
        return;
      }
      retryInstallTimer = setTimeout(pollAttach, 400);
    };
    retryInstallTimer = setTimeout(pollAttach, 250);
  }

  const onRouteChange = () => {
    const curPath = target.location?.pathname ?? "";
    if (curPath && curPath !== lastObservedPath) {
      lastObservedPath = curPath;
      void reconcileActiveRouteNow(false);
    }
  };
  target.addEventListener?.("popstate", onRouteChange);
  target.addEventListener?.("hashchange", onRouteChange);
  routePollTimer = createVisibilityAwareInterval(
    "timeline-history-shield:route-poll",
    onRouteChange,
    1_500,
    {
      doc: (target as { document?: unknown }).document as never,
      win: target as never,
    },
  );

  const sanitizeLoadedTimelinesNow = (): number => {
    if (!isSanitizeLeakedSystemMessagesEnabled(target)) return 0;
    const useSessionStore = getUseSessionStore();
    const sessions = useSessionStore?.getState?.()?.sessions;
    if (!sessions || typeof sessions !== "object") return 0;
    let totalStripped = 0;
    for (const [serverId, slice] of Object.entries(sessions as Record<string, any>)) {
      if (!slice?.agentStreamTail) continue;
      for (const [agentId, rawTail] of slice.agentStreamTail.entries() as Iterable<[string, AnyTimelineItem[]]>) {
        if (!isAntigravityAgent(slice, agentId, rawTail)) continue;
        const tail = Array.isArray(rawTail) ? rawTail : [];
        const head: AnyTimelineItem[] = Array.isArray(slice.agentStreamHead?.get?.(agentId))
          ? slice.agentStreamHead.get(agentId)
          : [];
        const cleanTail = sanitizeTimelineItemsSystemMessageLeaks(tail);
        const cleanHead = sanitizeTimelineItemsSystemMessageLeaks(head);
        if (cleanTail.changed || cleanHead.changed) {
          const stripped = cleanTail.sanitizedCount + cleanHead.sanitizedCount;
          totalStripped += stripped;
          stats.sanitizedSystemMessageLeaks += stripped;
          stats.droppedEmptyLeakedMessages +=
            cleanTail.droppedEmptyCount + cleanHead.droppedEmptyCount;
          stats.lastSanitizedLeakAgentId = agentId;
          commitTailAndHead(useSessionStore, serverId, agentId, cleanTail.items, cleanHead.items);
        }
      }
    }
    if (totalStripped > 0) persistStats();
    return totalStripped;
  };

  const handle: TimelineHistoryShieldHandle = {
    installed: true,
    getStats: () => ({ ...stats }),
    reconcileAgentNow,
    reconcileActiveRouteNow: () => reconcileActiveRouteNow(true),
    sanitizeLoadedTimelinesNow,
    dispose: () => {
      if (unsubStore) {
        try {
          unsubStore();
        } catch {
          // ignore
        }
        unsubStore = null;
      }
      if (retryInstallTimer) {
        clearTimeout(retryInstallTimer);
        retryInstallTimer = null;
      }
      if (routePollTimer) {
        routePollTimer.stop();
        routePollTimer = null;
      }
      target.removeEventListener?.("popstate", onRouteChange);
      target.removeEventListener?.("hashchange", onRouteChange);
    },
  };

  target.__paseoFinderTimelineHistoryShield = handle;
  return handle;
}

export function getTimelineHistoryShieldStats(win?: unknown): TimelineShieldStats | null {
  const target = resolveExplicitWebWindow<Record<string, unknown>>(
    win as Record<string, unknown> | null | undefined,
  );
  const handle = target?.__paseoFinderTimelineHistoryShield as
    | TimelineHistoryShieldHandle
    | undefined;
  return handle ? handle.getStats() : null;
}
