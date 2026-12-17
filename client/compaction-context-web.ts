/**
 * Claude-parity ContextWindowMeter hydrator and compaction marker token enhancer for Antigravity
 * and Claude sessions in Paseo.
 *
 * 1. Hooks `getCompactionMarkerLabel` via `requireMetroExport` (never calling `window.__c`) so
 *    completed manual and automatic compactions display their compacted token volume instead of
 *    dropping `preTokens`. Auto-retires if upstream already formats the token count.
 * 2. Hydrates `agent.lastUsage.{contextWindowMaxTokens, contextWindowUsedTokens}` in Paseo's
 *    `useSessionStore` for Antigravity sessions so `<ContextWindowMeter>` renders live and updates
 *    after `/compact`, surviving Paseo Desktop auto-updates without touching `Paseo.app`.
 */
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { createVisibilityAwareInterval } from "./dom-observer-bus";
import {
  type AntigravityContextSnapshot,
  formatEnhancedCompactionLabel,
  inspectAntigravityContextRpc,
} from "../shared/compaction-context-contracts";
import {
  type MetroWindow,
  getMetroModuleMap,
  requireMetroExport,
  resolveExplicitWebWindow,
} from "./metro-registry";

export interface CompactionContextPrefs {
  enrichCompactionTokens: boolean;
  hydrateContextWindowMeter: boolean;
  useEffectiveAutoCompactCeiling: boolean;
}

export const DEFAULT_COMPACTION_CONTEXT_PREFS: CompactionContextPrefs = {
  enrichCompactionTokens: true,
  hydrateContextWindowMeter: true,
  useEffectiveAutoCompactCeiling: true,
};

export interface CompactionContextStatus {
  labelHook: { installed: boolean; moduleId: number | null };
  hydratedAgentsCount: number;
  knownCompactionPairsCount: number;
  lastHydratedAt: string | null;
  prefs: CompactionContextPrefs;
}

export type SessionStoreStateShape = {
  sessions?: Record<
    string,
    {
      agents?: Map<string, Record<string, unknown>>;
    }
  >;
  [key: string]: unknown;
};

export type SessionStoreShape = {
  getState: () => SessionStoreStateShape;
  setState?: (
    updater: (prev: SessionStoreStateShape) => SessionStoreStateShape,
  ) => void;
  subscribe?: (listener: () => void) => () => void;
};

const PREFS_KEY = "paseo:finder-plugin:compaction-context-prefs";

const runtimeState: {
  prefs: CompactionContextPrefs;
  labelHook: { installed: boolean; moduleId: number | null };
  hydratedAgentsCount: number;
  lastHydratedAt: string | null;
  getLocale: () => string;
} = {
  prefs: { ...DEFAULT_COMPACTION_CONTEXT_PREFS },
  labelHook: { installed: false, moduleId: null },
  hydratedAgentsCount: 0,
  lastHydratedAt: null,
  getLocale: () => "en",
};

function storage(): Storage | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

const postTokensByPreTokens = new Map<number, number>();
const postTokensByWorkspace = new Map<string, Array<{ preK: number; postK: number }>>();

export function recordCompactionPostTokens(snapshots: readonly AntigravityContextSnapshot[]): number {
  let added = 0;
  for (const snap of snapshots) {
    const list =
      snap.compactions && snap.compactions.length > 0
        ? snap.compactions
        : snap.lastCompaction
          ? [snap.lastCompaction]
          : [];
    if (list.length === 0) continue;
    const wsPairs: Array<{ preK: number; postK: number }> = [];
    for (const item of list) {
      if (
        typeof item.preTokens === "number" &&
        typeof item.postTokens === "number" &&
        item.preTokens > 0 &&
        item.postTokens > 0 &&
        item.postTokens < item.preTokens
      ) {
        if (postTokensByPreTokens.get(item.preTokens) !== item.postTokens) {
          postTokensByPreTokens.set(item.preTokens, item.postTokens);
          added += 1;
        }
        const preK = Math.max(1, Math.round(item.preTokens / 1000));
        const postK = Math.max(1, Math.round(item.postTokens / 1000));
        if (postK < preK) wsPairs.push({ preK, postK });
      }
    }
    if (snap.workspaceId && wsPairs.length > 0) {
      postTokensByWorkspace.set(snap.workspaceId, wsPairs);
    }
  }
  return added;
}

export function upgradeRenderedCompactionLabelsInDom(
  rootDoc?: Document | null,
  activeWorkspaceId?: string | null,
): number {
  if (!runtimeState.prefs.enrichCompactionTokens) return 0;
  const doc = rootDoc ?? (typeof document !== "undefined" ? document : null);
  if (!doc?.body) return 0;
  const wsPairs = activeWorkspaceId ? (postTokensByWorkspace.get(activeWorkspaceId) ?? []) : [];
  if (wsPairs.length === 0 && postTokensByPreTokens.size === 0) return 0;

  const roundedFallback = new Map<number, number>();
  for (const [pre, post] of postTokensByPreTokens.entries()) {
    const preK = Math.max(1, Math.round(pre / 1000));
    const postK = Math.max(1, Math.round(post / 1000));
    if (postK < preK && !roundedFallback.has(preK)) roundedFallback.set(preK, postK);
  }

  const labelRe =
    /^(Context (?:automatically|manually) compacted|Context compacted|已(?:自动|手动)压缩上下文|上下文已压缩) · (\d+)K (tokens|词元)$/;
  let upgraded = 0;
  let wsCursor = 0;
  const nodes = doc.body.querySelectorAll("div, span");
  for (let i = 0; i < nodes.length; i += 1) {
    const el = nodes[i];
    if (!el || el.children.length > 0) continue;
    const txt = el.textContent?.trim() ?? "";
    if (!txt || txt.includes("→")) continue;
    const m = labelRe.exec(txt);
    if (!m) continue;
    const prefix = m[1];
    const preK = Number(m[2]);
    const unit = m[3];
    let matchedPostK: number | undefined;
    for (let j = wsCursor; j < wsPairs.length; j += 1) {
      if (wsPairs[j]?.preK === preK) {
        matchedPostK = wsPairs[j]?.postK;
        wsCursor = j + 1;
        break;
      }
    }
    if (matchedPostK === undefined) {
      matchedPostK = roundedFallback.get(preK);
    }
    if (typeof matchedPostK === "number" && matchedPostK > 0 && matchedPostK < preK) {
      el.textContent = `${prefix} · ${preK}K → ${matchedPostK}K ${unit}`;
      upgraded += 1;
    }
  }
  return upgraded;
}

export function loadCompactionContextPrefs(): CompactionContextPrefs {
  const raw = storage()?.getItem(PREFS_KEY);
  if (!raw) return { ...DEFAULT_COMPACTION_CONTEXT_PREFS };
  try {
    const parsed = JSON.parse(raw) as Partial<CompactionContextPrefs>;
    return {
      enrichCompactionTokens: parsed.enrichCompactionTokens !== false,
      hydrateContextWindowMeter: parsed.hydrateContextWindowMeter !== false,
      useEffectiveAutoCompactCeiling: parsed.useEffectiveAutoCompactCeiling !== false,
    };
  } catch {
    return { ...DEFAULT_COMPACTION_CONTEXT_PREFS };
  }
}

export function syncCompactionContextPrefs(
  next: Partial<CompactionContextPrefs>,
): CompactionContextPrefs {
  runtimeState.prefs = { ...runtimeState.prefs, ...next };
  storage()?.setItem(PREFS_KEY, JSON.stringify(runtimeState.prefs));
  return { ...runtimeState.prefs };
}

export function getCompactionContextStatus(): CompactionContextStatus {
  return {
    labelHook: { ...runtimeState.labelHook },
    hydratedAgentsCount: runtimeState.hydratedAgentsCount,
    knownCompactionPairsCount: postTokensByPreTokens.size,
    lastHydratedAt: runtimeState.lastHydratedAt,
    prefs: { ...runtimeState.prefs },
  };
}

export function patchMetroCompactionMarkerLabel(
  win?: MetroWindow | null,
  getLocale?: () => string,
): { installed: boolean; moduleId: number | null } {
  if (getLocale) runtimeState.getLocale = getLocale;
  const hit = requireMetroExport("getCompactionMarkerLabel", win);
  if (!hit || typeof hit.exports.getCompactionMarkerLabel !== "function") {
    return runtimeState.labelHook;
  }
  const exp = hit.exports as Record<string, unknown>;
  if (!exp.__paseoFinderCompactionLabelPatched) {
    const origFn = exp.getCompactionMarkerLabel as (input: {
      status: "loading" | "completed";
      trigger?: "auto" | "manual";
      preTokens?: number;
      postTokens?: number;
    }) => string;

    Object.defineProperty(exp, "__paseoFinderCompactionLabelPatched", {
      value: true,
      configurable: true,
    });

    exp.getCompactionMarkerLabel = function patchedGetCompactionMarkerLabel(input: {
      status: "loading" | "completed";
      trigger?: "auto" | "manual";
      preTokens?: number;
      postTokens?: number;
    }): string {
      const baseLabel = origFn(input);
      if (!runtimeState.prefs.enrichCompactionTokens) return baseLabel;
      const postTokens =
        typeof input.postTokens === "number"
          ? input.postTokens
          : typeof input.preTokens === "number"
            ? postTokensByPreTokens.get(input.preTokens)
            : undefined;
      return formatEnhancedCompactionLabel({
        status: input.status,
        trigger: input.trigger,
        preTokens: input.preTokens,
        postTokens,
        baseLabel,
        locale: runtimeState.getLocale(),
      });
    };
  }

  runtimeState.labelHook = { installed: true, moduleId: hit.id };
  return { ...runtimeState.labelHook };
}

function resolveLiveSessionStore(win?: MetroWindow | null): SessionStoreShape | null {
  try {
    const map = getMetroModuleMap(win);
    if (map) {
      for (const m of map.values()) {
        const candidate = m?.isInitialized ? m.publicModule?.exports?.useSessionStore : null;
        if (
          candidate &&
          typeof (candidate as { getState?: unknown }).getState === "function" &&
          typeof (candidate as { setState?: unknown }).setState === "function"
        ) {
          return candidate as SessionStoreShape;
        }
      }
    }
    const hit = requireMetroExport("useSessionStore", win);
    const candidate = hit?.exports?.useSessionStore;
    if (
      candidate &&
      typeof (candidate as { getState?: unknown }).getState === "function" &&
      typeof (candidate as { setState?: unknown }).setState === "function"
    ) {
      return candidate as SessionStoreShape;
    }
  } catch {
    return null;
  }
  return null;
}

export function hydrateAntigravityContextWindowInStore(
  store: SessionStoreShape | null,
  snapshots: readonly AntigravityContextSnapshot[],
): number {
  recordCompactionPostTokens(snapshots);
  if (!store || typeof store.setState !== "function" || snapshots.length === 0) return 0;
  const byAgentId = new Map<string, AntigravityContextSnapshot>();
  for (const snap of snapshots) {
    if (snap.agentId && snap.contextWindowMaxTokens > 0) {
      byAgentId.set(snap.agentId, snap);
    }
  }
  if (byAgentId.size === 0) return 0;

  let updatedCount = 0;
  store.setState((prev) => {
    const rawSessions = prev.sessions as
      | Record<string, { agents?: Map<string, Record<string, unknown>> }>
      | undefined;
    if (!rawSessions || typeof rawSessions !== "object") return prev;

    let nextSessions: NonNullable<SessionStoreStateShape["sessions"]> | null = null;
    for (const [serverId, hostSession] of Object.entries(rawSessions)) {
      if (!hostSession || !(hostSession.agents instanceof Map)) continue;
      let nextAgents: Map<string, Record<string, unknown>> | null = null;
      for (const [agentId, agent] of hostSession.agents.entries()) {
        const snap = byAgentId.get(agentId);
        if (!snap || agent.provider !== "antigravity") continue;
        const prevUsage = (agent.lastUsage ?? {}) as Record<string, unknown>;
        const nextMax =
          runtimeState.prefs.useEffectiveAutoCompactCeiling &&
          typeof snap.autoCompactCeilingTokens === "number" &&
          snap.autoCompactCeilingTokens > 0
            ? snap.autoCompactCeilingTokens
            : snap.contextWindowMaxTokens;
        const nextUsed =
          snap.contextWindowUsedTokens > 0
            ? snap.contextWindowUsedTokens
            : typeof prevUsage.contextWindowUsedTokens === "number"
              ? prevUsage.contextWindowUsedTokens
              : 0;
        const nextIn = snap.inputTokens > 0 ? snap.inputTokens : (prevUsage.inputTokens as number | undefined);
        const nextOut = snap.outputTokens > 0 ? snap.outputTokens : (prevUsage.outputTokens as number | undefined);
        const nextCache =
          snap.cachedInputTokens > 0
            ? snap.cachedInputTokens
            : (prevUsage.cachedInputTokens as number | undefined);

        if (
          prevUsage.contextWindowMaxTokens === nextMax &&
          (prevUsage.contextWindowUsedTokens ?? 0) === nextUsed &&
          prevUsage.inputTokens === nextIn &&
          prevUsage.outputTokens === nextOut &&
          prevUsage.cachedInputTokens === nextCache
        ) {
          continue;
        }

        if (!nextAgents) nextAgents = new Map(hostSession.agents);
        const mergedUsage: Record<string, unknown> = {
          ...prevUsage,
          contextWindowMaxTokens: nextMax,
          contextWindowUsedTokens: nextUsed,
        };
        if (typeof nextIn === "number") mergedUsage.inputTokens = nextIn;
        if (typeof nextOut === "number") mergedUsage.outputTokens = nextOut;
        if (typeof nextCache === "number") mergedUsage.cachedInputTokens = nextCache;
        nextAgents.set(agentId, { ...agent, lastUsage: mergedUsage });
        updatedCount += 1;
      }
      if (nextAgents) {
        if (!nextSessions) nextSessions = { ...rawSessions };
        nextSessions[serverId] = { ...hostSession, agents: nextAgents };
      }
    }
    return nextSessions ? { ...prev, sessions: nextSessions } : prev;
  });

  if (updatedCount > 0) {
    runtimeState.hydratedAgentsCount += updatedCount;
    runtimeState.lastHydratedAt = new Date().toISOString();
  }
  return updatedCount;
}

function resolveActiveRouteWorkspaceId(): string | null {
  try {
    if (typeof window === "undefined") return null;
    const pathname = window.location?.pathname ?? "";
    const match = /\/workspace\/(wks_[A-Za-z0-9_-]+)/.exec(pathname);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

function collectAntigravityAgentIdsNeedingContext(
  store: SessionStoreShape | null,
  seenStampByAgent: Map<string, string>,
  activeWorkspaceId?: string | null,
): { agentIds: string[]; hasMore: boolean } {
  if (!store) return { agentIds: [], hasMore: false };
  const state = store.getState();
  const sessions = state?.sessions ?? {};
  const priority: string[] = [];
  const background: string[] = [];
  for (const hostSession of Object.values(sessions)) {
    if (!hostSession || !(hostSession.agents instanceof Map)) continue;
    for (const [agentId, agent] of hostSession.agents.entries()) {
      if (agent.provider !== "antigravity") continue;
      const usage = (agent.lastUsage ?? {}) as Record<string, unknown>;
      const status = String(agent.status ?? "");
      const updatedRaw = agent.updatedAt;
      const updatedKey =
        updatedRaw instanceof Date
          ? String(updatedRaw.getTime())
          : typeof updatedRaw === "string" || typeof updatedRaw === "number"
            ? String(updatedRaw)
            : "";
      const stamp = `${status}:${updatedKey}`;
      const missingMeter =
        typeof usage.contextWindowMaxTokens !== "number" ||
        typeof usage.contextWindowUsedTokens !== "number";
      if (missingMeter || seenStampByAgent.get(agentId) !== stamp) {
        if (activeWorkspaceId && agent.workspaceId === activeWorkspaceId) {
          priority.push(agentId);
        } else {
          background.push(agentId);
        }
      }
    }
  }
  const allCandidates = [...priority, ...background];
  const selected = allCandidates.slice(0, 60);
  for (const agentId of selected) {
    for (const hostSession of Object.values(sessions)) {
      const agent = hostSession?.agents instanceof Map ? hostSession.agents.get(agentId) : undefined;
      if (!agent) continue;
      const status = String(agent.status ?? "");
      const updatedRaw = agent.updatedAt;
      const updatedKey =
        updatedRaw instanceof Date
          ? String(updatedRaw.getTime())
          : typeof updatedRaw === "string" || typeof updatedRaw === "number"
            ? String(updatedRaw)
            : "";
      seenStampByAgent.set(agentId, `${status}:${updatedKey}`);
      break;
    }
  }
  return { agentIds: selected, hasMore: allCandidates.length > selected.length };
}

export function installCompactionAndContextEnhancer(options: {
  win?: Window | MetroWindow | null;
  call: (
    def: typeof inspectAntigravityContextRpc,
    input: RpcInput<typeof inspectAntigravityContextRpc>,
  ) => Promise<RpcOutput<typeof inspectAntigravityContextRpc>>;
  getLocale?: () => string;
}): () => void {
  runtimeState.prefs = loadCompactionContextPrefs();
  if (options.getLocale) runtimeState.getLocale = options.getLocale;

  const win = resolveExplicitWebWindow<MetroWindow>(options.win as MetroWindow | null | undefined);
  if (!win) return () => {};

  patchMetroCompactionMarkerLabel(win, options.getLocale);

  const seenStampByAgent = new Map<string, string>();
  let inflight = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let storeUnsubscribe: (() => void) | null = null;
  let disposed = false;

  const schedulePass = (delayMs = 240): void => {
    if (disposed || timer !== null) return;
    timer = setTimeout(() => {
      timer = null;
      void runHydrationPass();
    }, delayMs);
  };

  const runHydrationPass = async (forceAgentIds?: string[]): Promise<number> => {
    if (disposed || inflight || !runtimeState.prefs.hydrateContextWindowMeter) return 0;
    patchMetroCompactionMarkerLabel(win, options.getLocale);
    const store = resolveLiveSessionStore(win);
    if (!store) return 0;
    const activeWsId = resolveActiveRouteWorkspaceId();
    let agentIds: string[];
    let hasMore = false;
    if (forceAgentIds && forceAgentIds.length > 0) {
      agentIds = forceAgentIds.slice(0, 80);
    } else {
      const picked = collectAntigravityAgentIdsNeedingContext(store, seenStampByAgent, activeWsId);
      agentIds = picked.agentIds;
      hasMore = picked.hasMore;
    }
    if (agentIds.length === 0) return 0;
    inflight = true;
    try {
      const res = await options.call(inspectAntigravityContextRpc, {
        agentIds,
        includeCompactionHistory: Boolean(activeWsId) || Boolean(forceAgentIds && forceAgentIds.length > 0),
      });
      if (!res?.ok || !Array.isArray(res.items)) return 0;
      const count = hydrateAntigravityContextWindowInStore(store, res.items);
      upgradeRenderedCompactionLabelsInDom(
        typeof document !== "undefined" ? document : null,
        activeWsId,
      );
      if (hasMore) schedulePass(140);
      return count;
    } catch {
      return 0;
    } finally {
      inflight = false;
    }
  };

  const tryBindStore = (): void => {
    if (disposed || storeUnsubscribe) return;
    const store = resolveLiveSessionStore(win);
    if (store && typeof store.subscribe === "function") {
      storeUnsubscribe = store.subscribe(() => schedulePass(350));
      schedulePass(60);
    }
  };

  tryBindStore();
  let bootAttempts = 0;
  const bootInterval = createVisibilityAwareInterval(
    "compaction-context:boot",
    () => {
      bootAttempts += 1;
      patchMetroCompactionMarkerLabel(win, options.getLocale);
      tryBindStore();
      if ((runtimeState.labelHook.installed && Boolean(storeUnsubscribe)) || bootAttempts >= 40) {
        bootInterval.stop();
      }
    },
    2_500,
    {
      win: win as never,
      shouldRun: () => !disposed && (!runtimeState.labelHook.installed || !storeUnsubscribe),
    },
  );
  if (runtimeState.labelHook.installed && Boolean(storeUnsubscribe)) {
    bootInterval.stop();
  }

  (globalThis as Record<string, unknown>).__paseoFinderCompactionContext = {
    status: getCompactionContextStatus,
    setPrefs: syncCompactionContextPrefs,
    refreshNow: (agentIds?: string[]) => runHydrationPass(agentIds),
    selfTest: () => ({
      ok: runtimeState.labelHook.installed && Boolean(resolveLiveSessionStore(win)),
      ...getCompactionContextStatus(),
      storeAvailable: Boolean(resolveLiveSessionStore(win)),
    }),
  };

  return () => {
    disposed = true;
    if (timer !== null) clearTimeout(timer);
    bootInterval.stop();
    storeUnsubscribe?.();
  };
}
