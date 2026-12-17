/// <reference lib="dom" />
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import {
  DEFAULT_THREAD_SEARCH_PREFS,
  isScatteredUrlSubsequenceRow,
  openPastThreadRpc,
  searchPastThreadsRpc,
  type PastThreadSearchHit,
  type ThreadSearchIndexStats,
  type ThreadSearchPrefs,
  type ThreadSearchScope,
} from "../shared/thread-search-contracts";
import {
  mountPluginModalPopover,
  unmountPluginModalPopover,
} from "./dom-overlay-guard";
import { isChineseLocale } from "./i18n";
import {
  getMetroModuleMap,
  requireMetroExport,
  resolveExplicitWebWindow,
  type MetroWindow,
} from "./metro-registry";
import { syncPaseoThemeCssVariables } from "./theme-web";

export interface ThreadSearchWebClient {
  call<TDef extends typeof searchPastThreadsRpc | typeof openPastThreadRpc>(
    def: TDef,
    input: RpcInput<TDef>,
  ): Promise<RpcOutput<TDef>>;
  getLocale?: () => string | undefined;
  showToast?: (message: string, opts?: { variant?: "error" | "info" }) => void;
}

const PREFS_STORAGE_KEY = "paseo:finder-plugin:thread-search-prefs-v1";
const PATCH_STAMP = "vec-thread-search-v2";
const THREAD_SEARCH_PATCH_INSTANCE = Symbol(PATCH_STAMP);
const DEBOUNCE_MS = 160;
const DRAWER_ID = "paseo-finder-past-thread-search-drawer";
const PREVIEW_ID = "paseo-finder-past-thread-preview-drawer";

interface CachedQueryResult {
  query: string;
  hits: PastThreadSearchHit[];
  elapsedMs: number;
  atMs: number;
  stats: ThreadSearchIndexStats | null;
}

export interface ThreadSearchRuntimeStatus {
  installed: boolean;
  archivedSearchHooked: boolean;
  commandCenterSectionsEnhanced: boolean;
  prefs: ThreadSearchPrefs;
  lastQuery: string | null;
  lastHitCount: number;
  lastActiveInjected: number;
  lastArchivedInjected: number;
  lastExternalInjected: number;
  lastDemotedUrlRows: number;
  lastElapsedMs: number | null;
  stats: ThreadSearchIndexStats | null;
}

let activeClient: ThreadSearchWebClient | null = null;
let cachedPrefs: ThreadSearchPrefs = { ...DEFAULT_THREAD_SEARCH_PREFS };
let latestQueryResult: CachedQueryResult | null = null;
let lastQueryInFlight: string | null = null;
let hookInstalled = false;
let archivedSearchHooked = false;
let sectionsEnhanced = false;
let lastStats: ThreadSearchIndexStats | null = null;

const runtimeCounters = {
  lastQuery: null as string | null,
  lastHitCount: 0,
  lastActiveInjected: 0,
  lastArchivedInjected: 0,
  lastExternalInjected: 0,
  lastDemotedUrlRows: 0,
  lastElapsedMs: null as number | null,
};

function isZhUi(): boolean {
  const loc = activeClient?.getLocale?.();
  if (loc) return isChineseLocale(loc);
  if (typeof navigator !== "undefined") return isChineseLocale(navigator.language);
  return false;
}

export function readThreadSearchPrefsLocal(win?: Window | null): ThreadSearchPrefs {
  const w = resolveExplicitWebWindow<Window>(win);
  try {
    const raw = w?.localStorage?.getItem(PREFS_STORAGE_KEY);
    if (!raw) return { ...cachedPrefs };
    const parsed = JSON.parse(raw) as Partial<ThreadSearchPrefs>;
    return { ...DEFAULT_THREAD_SEARCH_PREFS, ...parsed };
  } catch {
    return { ...cachedPrefs };
  }
}

export function writeThreadSearchPrefsLocal(
  patch: Partial<ThreadSearchPrefs>,
  win?: Window | null,
): ThreadSearchPrefs {
  const w = resolveExplicitWebWindow<Window>(win);
  const next = { ...readThreadSearchPrefsLocal(w), ...patch };
  cachedPrefs = next;
  try {
    w?.localStorage?.setItem(PREFS_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // ignore storage failures
  }
  return next;
}

function escapeHtml(raw: string): string {
  return String(raw ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function resolveDefaultServerId(win?: Window | null): string {
  const w = resolveExplicitWebWindow<Window>(win);
  const pathMatch = (w?.location?.pathname ?? "").match(/\/h\/([^/]+)/);
  if (pathMatch?.[1]) return decodeURIComponent(pathMatch[1]);
  try {
    const storeHit = requireMetroExport("useSessionStore", w as MetroWindow | null);
    const useSessionStore = storeHit?.exports?.useSessionStore as
      | { getState?: () => { sessions?: Record<string, unknown> } }
      | undefined;
    const keys = Object.keys(useSessionStore?.getState?.()?.sessions ?? {});
    if (keys.length > 0) return keys[0];
  } catch {
    // fallback
  }
  return "local";
}

function navigateToPaseoWorkspaceOrAgent(
  params: { serverId: string; workspaceId: string; agentId?: string | null },
  win?: Window | null,
): boolean {
  const w = resolveExplicitWebWindow<Window>(win);
  const cleanWs = params.workspaceId.replace(/^[^:]+:/, "").trim();
  const serverId = (params.serverId || resolveDefaultServerId(w)).trim();
  if (!cleanWs) return false;

  try {
    const clearFocusHit = requireMetroExport(
      "clearCommandCenterFocusRestoreElement",
      w as MetroWindow | null,
    );
    const clearFocus = clearFocusHit?.exports?.clearCommandCenterFocusRestoreElement as
      | (() => void)
      | undefined;
    clearFocus?.();
  } catch {
    // ignore
  }

  try {
    if (params.agentId) {
      const navAgentHit = requireMetroExport("navigateToAgent", w as MetroWindow | null);
      const navAgent = navAgentHit?.exports?.navigateToAgent as
        | ((args: { serverId: string; agentId: string; workspaceId: string; pin?: boolean }) => void)
        | undefined;
      if (typeof navAgent === "function") {
        navAgent({
          serverId,
          agentId: params.agentId,
          workspaceId: cleanWs,
          pin: true,
        });
        return true;
      }
    }
    const navWsHit = requireMetroExport("navigateToWorkspace", w as MetroWindow | null);
    const navWs = navWsHit?.exports?.navigateToWorkspace as
      | ((args: { serverId: string; workspaceId: string }) => void)
      | undefined;
    if (typeof navWs === "function") {
      navWs({ serverId, workspaceId: cleanWs });
      return true;
    }
  } catch {
    // fall through to host-scoped router path
  }

  if (w?.history && w.location) {
    const hostPath = `/h/${encodeURIComponent(serverId)}/workspace/${encodeURIComponent(cleanWs)}`;
    w.history.pushState({}, "", hostPath);
    w.dispatchEvent(new PopStateEvent("popstate"));
    return true;
  }
  return false;
}

function formatStorageBadge(hit: PastThreadSearchHit, zh: boolean): string {
  switch (hit.storageState) {
    case "live":
      return zh ? "活跃" : "Active";
    case "archived_paseo":
      return zh ? "已归档 · 自动恢复" : "Archived · Auto-restores";
    case "cloud_gdrive":
      return zh ? "云端归档 · GDrive" : "Cloud Archive · GDrive";
    case "local_vault":
      return zh ? "本地保险库" : "Local Vault";
    case "local_transcript":
      return zh ? "本地完整轨迹" : "Local Transcript";
    case "backup_snapshot":
      return zh ? "备份快照" : "Backup Snapshot";
    default:
      return zh ? "仅标题摘要" : "Summary Only";
  }
}

function formatSourceLabel(hit: PastThreadSearchHit, zh: boolean): string {
  switch (hit.kind) {
    case "paseo_active":
      return zh ? "Paseo 活跃" : "Paseo Active";
    case "paseo_archived":
      return zh ? "Paseo 归档" : "Paseo Archived";
    case "external_cli":
      return "Antigravity CLI";
    case "external_ide":
      return "Antigravity IDE";
    case "claude":
      return "Claude Code";
    case "codex":
      return "Codex";
    case "cloud_vault":
      return zh ? "云端冷备" : "Cloud Vault";
  }
}

function formatShortDate(iso: string | null | undefined): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso.slice(0, 10);
  const d = new Date(ms);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const min = String(d.getMinutes()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd} ${hh}:${min}`;
}

export async function openPastThreadHit(
  hit: PastThreadSearchHit,
  win?: Window | null,
): Promise<void> {
  const w = resolveExplicitWebWindow<Window>(win);
  const zh = isZhUi();

  if (hit.workspaceId && (hit.kind === "paseo_active" || hit.kind === "paseo_archived")) {
    const serverId = resolveDefaultServerId(w);
    if (hit.archived && activeClient) {
      activeClient.showToast?.(
        zh ? "正在恢复归档工作区…" : "Restoring archived workspace...",
        { variant: "info" },
      );
      const res = await activeClient.call(openPastThreadRpc, {
        action: "open",
        workspaceId: hit.workspaceId,
        agentId: hit.agentId,
        conversationId: hit.conversationId,
        sourceHome: hit.sourceHome,
      });
      if (!res.ok) {
        activeClient.showToast?.(res.message, { variant: "error" });
        await openPastThreadPreviewDrawer(hit, w);
        return;
      }
      if (res.unarchived) {
        activeClient.showToast?.(
          zh ? "已自动取消归档并打开会话" : "Restored archived workspace",
          { variant: "info" },
        );
      }
    }
    navigateToPaseoWorkspaceOrAgent(
      { serverId, workspaceId: hit.workspaceId, agentId: hit.agentId },
      w,
    );
    return;
  }

  // External IDE/CLI, Claude, Codex, Cloud Vault, or Backup Snapshot -> open Transcript & Restore Drawer
  await openPastThreadPreviewDrawer(hit, w);
}

/**
 * Pure, unit-testable Command Center section enhancer.
 * Injects deep transcript/archived/external/cloud hits directly into Paseo's native `buildCommandCenterSections`
 * output and demotes scattered URL subsequence false-positive rows below real hits.
 */
export function enhanceCommandCenterSectionsWithDeepSearch(
  spec: {
    tab?: string;
    query?: string;
    workspaces?: unknown[];
    archivedWorkspaces?: unknown[];
  },
  sections: Array<{
    id: string;
    band: number;
    rank: number;
    title?: string;
    results: Array<Record<string, unknown>>;
  }>,
  options?: {
    win?: Window | null;
    cachedResult?: CachedQueryResult | null;
    prefs?: ThreadSearchPrefs;
    isZh?: boolean;
    onOpenHit?: (hit: PastThreadSearchHit) => void;
  },
): Array<{
  id: string;
  band: number;
  rank: number;
  title?: string;
  results: Array<Record<string, unknown>>;
}> {
  if (!Array.isArray(sections)) return sections;
  const tab = String(spec?.tab ?? "all");
  if (tab !== "all" && tab !== "workspaces") return sections;
  const qTrim = String(spec?.query ?? "").trim();
  if (qTrim.length < 2) return sections;

  const w = resolveExplicitWebWindow<Window>(options?.win);
  const prefs = options?.prefs ?? readThreadSearchPrefsLocal(w);
  if (!prefs.enabled || !prefs.enhanceCommandCenter) return sections;

  const cached = options?.cachedResult !== undefined ? options.cachedResult : latestQueryResult;
  const qLower = qTrim.toLowerCase();
  const usableCache =
    cached &&
    (cached.query.toLowerCase() === qLower ||
      (qLower.startsWith(cached.query.toLowerCase()) && Date.now() - cached.atMs < 4000))
      ? cached
      : null;

  const zh = options?.isZh ?? isZhUi();
  const serverId = resolveDefaultServerId(w);
  const openHit = options?.onOpenHit ?? ((hit: PastThreadSearchHit) => void openPastThreadHit(hit, w));

  // Build map of existing native active workspaces so we can reuse native project icons and `run`
  const nativeActiveByWsId = new Map<string, Record<string, unknown>>();
  for (const ws of Array.isArray(spec.workspaces) ? spec.workspaces : []) {
    const rec = ws as Record<string, unknown>;
    const wid = String(rec?.workspaceId ?? "").trim();
    if (wid) nativeActiveByWsId.set(wid, rec);
  }

  const hits = usableCache?.hits ?? [];
  const maxPerSection = prefs.maxCommandCenterResults ?? 12;
  const paseoHits = hits
    .filter((h) => h.kind === "paseo_active" || h.kind === "paseo_archived")
    .slice(0, maxPerSection);
  const externalHits = hits
    .filter((h) => h.kind !== "paseo_active" && h.kind !== "paseo_archived")
    .slice(0, maxPerSection);

  let activeInjected = 0;
  let archivedInjected = 0;
  let demotedUrlRows = 0;

  const makeCommandCenterRowFromHit = (hit: PastThreadSearchHit): Record<string, unknown> => {
    const existingNative = hit.workspaceId ? nativeActiveByWsId.get(hit.workspaceId) : undefined;
    const baseSubtitle = existingNative
      ? String(existingNative.subtitle ?? "").trim()
      : [hit.projectName || formatSourceLabel(hit, zh), formatStorageBadge(hit, zh)]
          .filter(Boolean)
          .join(" · ");
    const subtitleWithHarness =
      hit.harnessTitle &&
      hit.harnessTitle !== hit.title &&
      !baseSubtitle.toLowerCase().includes(hit.harnessTitle.toLowerCase())
        ? [baseSubtitle, hit.harnessTitle].filter(Boolean).join(" · ")
        : baseSubtitle;

    const activityAt = hit.updatedAt ? new Date(hit.updatedAt) : new Date(0);
    const matchedSnippetLine = hit.matchSnippet
      ? {
          id: hit.agentId || hit.conversationId || hit.id,
          title: hit.matchSnippet,
          provider: hit.provider || "antigravity",
        }
      : null;

    const existingProject = existingNative?.project as
      | { viewKey?: string; name?: string; iconDataUri?: string | null }
      | undefined;

    return {
      kind: "workspace",
      id: hit.workspaceId
        ? `workspace:${serverId}:${hit.workspaceId}`
        : `workspace:ext:${hit.id}`,
      title: hit.title,
      subtitle: subtitleWithHarness,
      serverId,
      workspaceId: hit.workspaceId || `ext_${hit.id.replace(/[^a-zA-Z0-9_-]/g, "_")}`,
      project: existingProject ?? {
        viewKey: `finder-thread:${hit.sourceHome}:${hit.projectName || hit.kind}`,
        name: hit.projectName || formatSourceLabel(hit, zh),
        iconDataUri: null,
      },
      changeRequestNumber: null,
      activityAt:
        existingNative?.activityAt ??
        (Number.isFinite(activityAt.getTime()) ? activityAt : new Date(0)),
      agents: matchedSnippetLine ? [matchedSnippetLine] : [],
      matchedAgent: matchedSnippetLine,
      archived: hit.archived || hit.kind !== "paseo_active",
      background: false,
      run: () => openHit(hit),
      openAgent: () => openHit(hit),
      __paseoFinderDeepHit: hit,
    };
  };

  let pinnedBand = 2;
  const nextSections = sections.map((sec) => {
    if (sec.id !== "workspaces") return sec;
    pinnedBand = typeof sec.band === "number" ? sec.band : pinnedBand;
    const origResults = Array.isArray(sec.results) ? sec.results : [];

    const strongNative: Array<Record<string, unknown>> = [];
    const noisyNative: Array<Record<string, unknown>> = [];
    const seenWsIds = new Set<string>();

    for (const row of origResults) {
      const wid = String(row?.workspaceId ?? "").trim();
      if (prefs.demoteUrlSubsequenceNoise && isScatteredUrlSubsequenceRow(row, qTrim)) {
        noisyNative.push(row);
        demotedUrlRows += 1;
      } else {
        strongNative.push(row);
        if (wid) seenWsIds.add(wid);
      }
    }

    const deepActiveRows: Array<Record<string, unknown>> = [];
    const deepArchivedRows: Array<Record<string, unknown>> = [];
    const deepHitByWsId = new Map<string, PastThreadSearchHit>();
    for (const h of paseoHits) {
      if (h.workspaceId) deepHitByWsId.set(h.workspaceId, h);
    }

    // Enrich already-matched native rows with match snippet & harness title
    const enrichedStrong = strongNative.map((row) => {
      const wid = String(row?.workspaceId ?? "").trim();
      const hit = wid ? deepHitByWsId.get(wid) : undefined;
      if (!hit) return row;
      const curSub = String(row.subtitle ?? "").trim();
      const nextSub =
        hit.harnessTitle &&
        hit.harnessTitle !== String(row.title ?? "") &&
        !curSub.toLowerCase().includes(hit.harnessTitle.toLowerCase())
          ? [curSub, hit.harnessTitle].filter(Boolean).join(" · ")
          : curSub;
      const nextMatchedAgent =
        row.matchedAgent ??
        (hit.matchSnippet
          ? {
              id: hit.agentId || hit.id,
              title: hit.matchSnippet,
              provider: hit.provider || "antigravity",
            }
          : null);
      return {
        ...row,
        subtitle: nextSub,
        matchedAgent: nextMatchedAgent,
      };
    });

    for (const hit of paseoHits) {
      if (hit.workspaceId && seenWsIds.has(hit.workspaceId)) continue;
      if (hit.workspaceId) seenWsIds.add(hit.workspaceId);
      const row = makeCommandCenterRowFromHit(hit);
      if (hit.kind === "paseo_active") {
        deepActiveRows.push(row);
        activeInjected += 1;
      } else {
        deepArchivedRows.push(row);
        archivedInjected += 1;
      }
    }

    // Remove noisy rows that were actually promoted as real deep hits
    const remainingNoisy = noisyNative.filter((r) => {
      const wid = String(r?.workspaceId ?? "").trim();
      return !wid || !seenWsIds.has(wid);
    });

    const combined =
      deepActiveRows.length + deepArchivedRows.length + enrichedStrong.length > 0
        ? [
            ...enrichedStrong,
            ...deepActiveRows,
            ...deepArchivedRows,
            ...(remainingNoisy.length <= 2 ? remainingNoisy : remainingNoisy.slice(0, 2)),
          ]
        : [...enrichedStrong, ...remainingNoisy];

    return { ...sec, results: combined };
  });

  if (externalHits.length > 0) {
    const extRows = externalHits.map(makeCommandCenterRowFromHit);
    nextSections.push({
      id: "finder-past-cloud-threads",
      band: pinnedBand,
      rank: 3,
      title: zh ? "历史与云端会话" : "Past & Cloud Threads",
      results: extRows,
    });
  }

  sectionsEnhanced = true;
  runtimeCounters.lastQuery = qTrim;
  runtimeCounters.lastHitCount = hits.length;
  runtimeCounters.lastActiveInjected = activeInjected;
  runtimeCounters.lastArchivedInjected = archivedInjected;
  runtimeCounters.lastExternalInjected = externalHits.length;
  runtimeCounters.lastDemotedUrlRows = demotedUrlRows;
  runtimeCounters.lastElapsedMs = usableCache?.elapsedMs ?? null;

  return nextSections;
}

let deepSearchTimer: ReturnType<typeof setTimeout> | null = null;
let deepSearchSeq = 0;
let deepScheduledQuery: string | null = null;
let deepPendingQuery: string | null = null;
let deepResultRevision = 0;

let cachedHookBaseRef: { workspaces: unknown[]; matchedByHost: boolean; pending: boolean } | null = null;
let cachedHookWorkspacesIn: unknown[] | null = null;
let cachedHookWorkspacesRev = -1;
let cachedHookWorkspacesOut: unknown[] = [];
let cachedHookPendingFlag = false;
let cachedHookReturn: { workspaces: unknown[]; matchedByHost: boolean; pending: boolean } | null = null;

function notifyCommandCenterQueriesUpdated(win?: Window | null): void {
  const w = resolveExplicitWebWindow<Window>(win);
  if (!w) return;
  try {
    const hit = requireMetroExport("queryClient", w as MetroWindow | null);
    const qc = hit?.exports?.queryClient as
      | {
          setQueriesData?: (
            filters: { queryKey: unknown[] },
            updater: (old: unknown) => unknown,
          ) => void;
        }
      | undefined;
    if (typeof qc?.setQueriesData === "function") {
      const shallowClone = (old: unknown) =>
        old && typeof old === "object" ? { ...(old as Record<string, unknown>) } : old;
      qc.setQueriesData({ queryKey: ["allAgentHistory"] }, shallowClone);
      qc.setQueriesData({ queryKey: ["agentHistory"] }, shallowClone);
    }
  } catch {
    // fail-open: Command Center still renders native hits
  }
}

function scheduleDeepThreadSearch(
  enabled: boolean,
  trimmed: string,
  w?: Window | null,
): void {
  const prefs = readThreadSearchPrefsLocal(w);
  if (!enabled || !prefs.enabled || !prefs.enhanceCommandCenter || trimmed.length < 2 || !activeClient) {
    if (deepSearchTimer) {
      clearTimeout(deepSearchTimer);
      deepSearchTimer = null;
    }
    deepScheduledQuery = null;
    deepPendingQuery = null;
    return;
  }

  const trimmedLower = trimmed.toLowerCase();
  if (
    latestQueryResult &&
    latestQueryResult.query.toLowerCase() === trimmedLower &&
    Date.now() - latestQueryResult.atMs < 4_000
  ) {
    if (deepSearchTimer) {
      clearTimeout(deepSearchTimer);
      deepSearchTimer = null;
    }
    deepScheduledQuery = trimmed;
    deepPendingQuery = null;
    return;
  }

  if (deepScheduledQuery === trimmed && (deepSearchTimer !== null || deepPendingQuery === trimmed)) {
    return;
  }

  if (deepSearchTimer) {
    clearTimeout(deepSearchTimer);
    deepSearchTimer = null;
  }

  deepScheduledQuery = trimmed;
  deepPendingQuery = trimmed;
  const reqSeq = ++deepSearchSeq;

  deepSearchTimer = setTimeout(() => {
    deepSearchTimer = null;
    if (reqSeq !== deepSearchSeq || !activeClient) return;
    lastQueryInFlight = trimmed;
    void activeClient
      .call(searchPastThreadsRpc, {
        query: trimmed,
        limit: Math.max(prefs.maxCommandCenterResults * 2, 20),
        includeSnippets: true,
        source: "command-center",
      })
      .then((res) => {
        if (reqSeq !== deepSearchSeq) return;
        if (res?.ok) {
          latestQueryResult = {
            query: trimmed,
            hits: res.hits,
            elapsedMs: res.elapsedMs,
            atMs: Date.now(),
            stats: res.stats,
          };
          lastStats = res.stats;
          deepResultRevision += 1;
        }
      })
      .catch(() => {
        // fail-open: native Command Center search still works
      })
      .finally(() => {
        if (reqSeq === deepSearchSeq) {
          deepPendingQuery = null;
          notifyCommandCenterQueriesUpdated(w);
        }
      });
  }, DEBOUNCE_MS);
}

/**
 * Patch Paseo's `useArchivedWorkspaceSearch` hook so Command Center transparently triggers
 * `finder.search_past_threads` while typing and invalidates the host memo slot on arrival.
 *
 * CRITICAL INVARIANT (React error #311 guard):
 * `CommandCenter` is already mounted BEFORE this plugin loads/reloads, so the wrapper MUST
 * invoke ZERO extra React hooks beyond `origHook.call(this, query, opts)`. All debouncing,
 * caching, and memoization live in module state and wake `CommandCenter` via TanStack Query's
 * existing `useAgentHistory` subscription with zero network traffic.
 */
export function patchUseArchivedWorkspaceSearch(win?: Window | null): boolean {
  const w = resolveExplicitWebWindow<Window>(win);
  requireMetroExport("useArchivedWorkspaceSearch", w as MetroWindow | null);

  const moduleMap = getMetroModuleMap(w as MetroWindow | null);
  if (!moduleMap) return false;
  const modules = Array.from(moduleMap.values());
  let patched = false;

  for (const mod of modules) {
    if (!mod || mod.isInitialized !== true) continue;
    const exp = mod.publicModule?.exports;
    if (!exp || typeof exp !== "object") continue;
    const desc = Object.getOwnPropertyDescriptor(exp, "useArchivedWorkspaceSearch");
    if (!desc || desc.get || typeof exp.useArchivedWorkspaceSearch !== "function") continue;
    if (exp.__paseoFinderThreadSearchInstance === THREAD_SEARCH_PATCH_INSTANCE) {
      archivedSearchHooked = true;
      patched = true;
      continue;
    }

    const origHook =
      (typeof exp.__paseoFinderThreadSearchOrig === "function"
        ? exp.__paseoFinderThreadSearchOrig
        : exp.useArchivedWorkspaceSearch) as (
        query: string,
        opts: { enabled?: boolean },
      ) => { workspaces: unknown[]; matchedByHost: boolean; pending: boolean };
    exp.__paseoFinderThreadSearchOrig = origHook;

    exp.useArchivedWorkspaceSearch = function patchedUseArchivedWorkspaceSearch(
      query: string,
      opts: { enabled?: boolean },
    ) {
      // Zero added React hooks: delegate solely to Paseo's original hook first.
      const base = origHook.call(this, query, opts);
      const enabled = Boolean(opts?.enabled);
      const trimmed = String(query ?? "").trim();

      scheduleDeepThreadSearch(enabled, trimmed, w);

      const isPending = Boolean(base?.pending) || (enabled && deepPendingQuery === trimmed && trimmed.length >= 2);
      const baseWorkspaces = Array.isArray(base?.workspaces) ? base.workspaces : [];
      const hasMatchingDeepHits =
        enabled &&
        trimmed.length >= 2 &&
        deepResultRevision > 0 &&
        latestQueryResult !== null &&
        latestQueryResult.query.toLowerCase() === trimmed.toLowerCase();

      const revForWorkspaces = hasMatchingDeepHits ? deepResultRevision : 0;
      if (
        cachedHookWorkspacesIn !== baseWorkspaces ||
        cachedHookWorkspacesRev !== revForWorkspaces
      ) {
        cachedHookWorkspacesIn = baseWorkspaces;
        cachedHookWorkspacesRev = revForWorkspaces;
        cachedHookWorkspacesOut = revForWorkspaces > 0 ? [...baseWorkspaces] : baseWorkspaces;
      }

      if (
        cachedHookReturn &&
        cachedHookBaseRef === base &&
        cachedHookReturn.workspaces === cachedHookWorkspacesOut &&
        cachedHookPendingFlag === isPending
      ) {
        return cachedHookReturn;
      }

      cachedHookBaseRef = base;
      cachedHookPendingFlag = isPending;
      cachedHookReturn =
        cachedHookWorkspacesOut === base?.workspaces && isPending === Boolean(base?.pending)
          ? base
          : {
              ...base,
              workspaces: cachedHookWorkspacesOut,
              pending: isPending,
            };
      return cachedHookReturn;
    };

    exp.__paseoFinderThreadSearchStamp = PATCH_STAMP;
    exp.__paseoFinderThreadSearchInstance = THREAD_SEARCH_PATCH_INSTANCE;
    archivedSearchHooked = true;
    patched = true;
  }

  return patched;
}

function buildSearchSvg(size = 15): string {
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>`;
}

function buildCloseSvg(size = 16): string {
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>`;
}

/**
 * Interactive Right-Docked Past Thread Preview & Cloud Restore Drawer.
 */
export async function openPastThreadPreviewDrawer(
  hit: PastThreadSearchHit,
  win?: Window | null,
): Promise<void> {
  const w = resolveExplicitWebWindow<Window>(win);
  const doc = w?.document;
  if (!doc || !doc.body) return;

  const existing = doc.getElementById(PREVIEW_ID);
  if (existing) unmountPluginModalPopover(existing);
  syncPaseoThemeCssVariables(doc, w);

  const zh = isZhUi();
  const root = doc.createElement("div");
  root.id = PREVIEW_ID;
  root.setAttribute("data-testid", "paseo-finder-past-thread-preview");
  root.style.cssText =
    "position:fixed;inset:0;z-index:2147483000;background:rgba(0,0,0,0.42);display:flex;justify-content:flex-end;font-family:var(--paseo-font-sans,system-ui,-apple-system,sans-serif);";

  const panel = doc.createElement("div");
  panel.style.cssText =
    "width:min(680px,94vw);height:100vh;background:var(--paseo-surface-1,#18181b);color:var(--paseo-fg,#f4f4f5);border-left:1px solid var(--paseo-border,rgba(255,255,255,0.12));display:flex;flex-direction:column;box-shadow:-12px 0 32px rgba(0,0,0,0.35);";

  const closeDrawer = () => {
    unmountPluginModalPopover(root);
    doc.removeEventListener("keydown", onEsc, true);
  };
  const onEsc = (ev: KeyboardEvent) => {
    if (ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      closeDrawer();
    }
  };
  doc.addEventListener("keydown", onEsc, true);
  root.addEventListener("click", (ev) => {
    if (ev.target === root) closeDrawer();
  });

  const canOpenInPaseo = Boolean(hit.workspaceId && hit.sourceHome === "paseo");
  const canRestoreCloud = Boolean(
    hit.conversationId &&
      (hit.storageState === "cloud_gdrive" || hit.storageState === "local_vault") &&
      (hit.sourceHome === "cli" || hit.sourceHome === "ide" || hit.sourceHome === "paseo"),
  );

  panel.innerHTML = `
    <div style="padding:16px 20px;border-bottom:1px solid var(--paseo-border,rgba(255,255,255,0.1));display:flex;align-items:flex-start;justify-content:space-between;gap:12px;">
      <div style="min-width:0;flex:1;">
        <div style="font-size:15px;font-weight:600;line-height:1.35;word-break:break-word;">${escapeHtml(hit.title)}</div>
        ${hit.harnessTitle && hit.harnessTitle !== hit.title ? `<div style="font-size:12px;color:var(--paseo-fg-muted,#a1a1aa);margin-top:3px;">${escapeHtml(hit.harnessTitle)}</div>` : ""}
        <div style="font-size:12px;color:var(--paseo-fg-muted,#a1a1aa);margin-top:6px;display:flex;flex-wrap:wrap;gap:8px;align-items:center;">
          <span style="padding:2px 8px;border-radius:999px;background:var(--paseo-surface-2,rgba(255,255,255,0.08));">${escapeHtml(formatSourceLabel(hit, zh))}</span>
          <span style="padding:2px 8px;border-radius:999px;background:var(--paseo-surface-2,rgba(255,255,255,0.08));">${escapeHtml(formatStorageBadge(hit, zh))}</span>
          ${hit.updatedAt ? `<span>${escapeHtml(formatShortDate(hit.updatedAt))}</span>` : ""}
          ${hit.conversationId ? `<code style="font-size:11px;opacity:0.8;">${escapeHtml(hit.conversationId.slice(0, 8))}</code>` : ""}
        </div>
      </div>
      <button type="button" data-action="close" aria-label="Close" style="min-width:36px;min-height:36px;border-radius:8px;border:1px solid var(--paseo-border,rgba(255,255,255,0.12));background:transparent;color:inherit;cursor:pointer;display:flex;align-items:center;justify-content:center;">${buildCloseSvg()}</button>
    </div>
    <div style="padding:10px 20px;border-bottom:1px solid var(--paseo-border,rgba(255,255,255,0.08));display:flex;flex-wrap:wrap;gap:8px;">
      ${canOpenInPaseo ? `<button type="button" data-action="open-paseo" style="min-height:36px;padding:0 12px;border-radius:8px;border:none;background:var(--paseo-accent,#2563eb);color:#fff;font-size:13px;font-weight:500;cursor:pointer;">${escapeHtml(hit.archived ? (zh ? "取消归档并在 Paseo 打开" : "Unarchive & Open in Paseo") : (zh ? "在 Paseo 中打开" : "Open in Paseo"))}</button>` : ""}
      ${canRestoreCloud ? `<button type="button" data-action="restore-cloud" style="min-height:36px;padding:0 12px;border-radius:8px;border:1px solid var(--paseo-border,rgba(255,255,255,0.16));background:var(--paseo-surface-2,rgba(255,255,255,0.08));color:inherit;font-size:13px;cursor:pointer;">${escapeHtml(zh ? "从云端拉回本地" : "Restore from Cloud")}</button>` : ""}
      ${hit.restoreCommand ? `<button type="button" data-action="copy-cmd" style="min-height:36px;padding:0 12px;border-radius:8px;border:1px solid var(--paseo-border,rgba(255,255,255,0.16));background:transparent;color:inherit;font-size:13px;cursor:pointer;">${escapeHtml(zh ? "复制恢复命令" : "Copy Restore Command")}</button>` : ""}
    </div>
    <div data-role="body" style="flex:1;overflow-y:auto;padding:16px 20px;display:flex;flex-direction:column;gap:12px;font-size:13px;line-height:1.55;">
      <div style="color:var(--paseo-fg-muted,#a1a1aa);">${escapeHtml(zh ? "正在加载会话内容…" : "Loading conversation preview...")}</div>
    </div>
  `;

  root.appendChild(panel);
  mountPluginModalPopover(root, doc.body);

  panel.querySelector('[data-action="close"]')?.addEventListener("click", closeDrawer);
  panel.querySelector('[data-action="open-paseo"]')?.addEventListener("click", () => {
    closeDrawer();
    void openPastThreadHit(hit, w);
  });
  panel.querySelector('[data-action="copy-cmd"]')?.addEventListener("click", () => {
    if (hit.restoreCommand && w?.navigator?.clipboard?.writeText) {
      void w.navigator.clipboard.writeText(hit.restoreCommand);
      activeClient?.showToast?.(zh ? "已复制命令" : "Command copied", { variant: "info" });
    }
  });
  panel.querySelector('[data-action="restore-cloud"]')?.addEventListener("click", async (ev) => {
    const btn = ev.currentTarget as HTMLButtonElement;
    if (!activeClient || !hit.conversationId) return;
    btn.disabled = true;
    btn.textContent = zh ? "正在从云端拉取…" : "Restoring from cloud...";
    try {
      const res = await activeClient.call(openPastThreadRpc, {
        action: "restore_cloud",
        conversationId: hit.conversationId,
        sourceHome: hit.sourceHome,
      });
      activeClient.showToast?.(res.message, { variant: res.ok ? "info" : "error" });
      btn.textContent = res.ok
        ? zh
          ? "已恢复到本地"
          : "Restored Locally"
        : zh
          ? "云端恢复失败"
          : "Restore Failed";
    } finally {
      btn.disabled = false;
    }
  });

  const bodyEl = panel.querySelector('[data-role="body"]') as HTMLElement | null;
  if (!bodyEl || !activeClient) return;
  try {
    const preview = await activeClient.call(openPastThreadRpc, {
      action: "preview_transcript",
      workspaceId: hit.workspaceId,
      agentId: hit.agentId,
      conversationId: hit.conversationId,
      sourceHome: hit.sourceHome,
      transcriptPath: hit.transcriptPath,
      maxTurns: 24,
    });
    const turns = preview.turns ?? [];
    if (turns.length === 0) {
      bodyEl.innerHTML = `<div style="color:var(--paseo-fg-muted,#a1a1aa);">${escapeHtml(
        hit.matchSnippet ||
          (zh ? "此历史会话当前仅保留标题与归档元数据。" : "Only title and archive metadata remain for this thread."),
      )}</div>${hit.remoteArchive ? `<div style="font-size:12px;opacity:0.8;">${escapeHtml(hit.remoteArchive)}</div>` : ""}`;
      return;
    }
    bodyEl.innerHTML = turns
      .map((turn) => {
        const isUser = turn.role === "user";
        const roleLabel = isUser
          ? zh
            ? "用户"
            : "User"
          : turn.role === "assistant"
            ? zh
              ? "助手"
              : "Assistant"
            : zh
              ? "摘要"
              : "Summary";
        return `<div style="padding:12px 14px;border-radius:10px;border:1px solid var(--paseo-border,rgba(255,255,255,0.08));background:${
          isUser ? "var(--paseo-surface-2,rgba(255,255,255,0.06))" : "transparent"
        };"><div style="font-size:11px;font-weight:600;color:var(--paseo-fg-muted,#a1a1aa);margin-bottom:6px;display:flex;justify-content:space-between;"><span>${escapeHtml(roleLabel)}</span><span>${escapeHtml(formatShortDate(turn.timestamp))}</span></div><div style="white-space:pre-wrap;word-break:break-word;">${escapeHtml(turn.text)}</div></div>`;
      })
      .join("");
  } catch (err) {
    bodyEl.innerHTML = `<div style="color:#ef4444;">${escapeHtml(
      err instanceof Error ? err.message : String(err),
    )}</div>`;
  }
}

/**
 * Interactive Deep Thread Search Modal (opened via `/search-threads`, `⌘K` action, or Settings).
 */
export function openPastThreadSearchDrawer(initialQuery = "", win?: Window | null): void {
  const w = resolveExplicitWebWindow<Window>(win);
  const doc = w?.document;
  if (!doc || !doc.body) return;

  const existing = doc.getElementById(DRAWER_ID);
  if (existing) unmountPluginModalPopover(existing);
  syncPaseoThemeCssVariables(doc, w);

  const zh = isZhUi();
  const root = doc.createElement("div");
  root.id = DRAWER_ID;
  root.setAttribute("data-testid", "paseo-finder-thread-search-modal");
  root.style.cssText =
    "position:fixed;inset:0;z-index:2147482900;background:rgba(0,0,0,0.46);display:flex;align-items:flex-start;justify-content:center;padding-top:min(10vh,72px);font-family:var(--paseo-font-sans,system-ui,-apple-system,sans-serif);";

  const dialog = doc.createElement("div");
  dialog.style.cssText =
    "width:min(760px,94vw);max-height:80vh;background:var(--paseo-surface-1,#18181b);color:var(--paseo-fg,#f4f4f5);border:1px solid var(--paseo-border,rgba(255,255,255,0.14));border-radius:14px;display:flex;flex-direction:column;overflow:hidden;box-shadow:0 24px 60px rgba(0,0,0,0.45);";

  type DrawerScopeFilter = "all" | "active" | "archived" | "external" | "cloud";
  let activeScopeFilter: DrawerScopeFilter = "all";
  let currentHits: PastThreadSearchHit[] = [];
  let seq = 0;

  const closeModal = () => {
    unmountPluginModalPopover(root);
    doc.removeEventListener("keydown", onKey, true);
  };
  const onKey = (ev: KeyboardEvent) => {
    if (ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      closeModal();
    }
  };
  doc.addEventListener("keydown", onKey, true);
  root.addEventListener("click", (ev) => {
    if (ev.target === root) closeModal();
  });

  const scopeButtons: Array<{ key: DrawerScopeFilter; label: string }> = [
    { key: "all", label: zh ? "全部" : "All" },
    { key: "active", label: zh ? "活跃" : "Active" },
    { key: "archived", label: zh ? "已归档" : "Archived" },
    { key: "external", label: zh ? "外部 IDE / CLI / Claude" : "External IDE / CLI / Claude" },
    { key: "cloud", label: zh ? "云端归档" : "Cloud Vault" },
  ];

  dialog.innerHTML = `
    <div style="padding:12px 16px;border-bottom:1px solid var(--paseo-border,rgba(255,255,255,0.1));display:flex;align-items:center;gap:10px;">
      <span style="color:var(--paseo-fg-muted,#a1a1aa);display:flex;">${buildSearchSvg(16)}</span>
      <input data-testid="paseo-finder-thread-search-input" type="text" placeholder="${escapeHtml(zh ? "搜索活跃、归档、正文、外部会话与云端归档（如 140w、charger）…" : "Search active, archived, transcripts, external & cloud threads...")}" style="flex:1;background:transparent;border:none;outline:none;color:inherit;font-size:14px;min-height:32px;" />
      <button type="button" data-action="close" aria-label="Close" style="min-width:34px;min-height:34px;border-radius:8px;border:1px solid var(--paseo-border,rgba(255,255,255,0.12));background:transparent;color:inherit;cursor:pointer;display:flex;align-items:center;justify-content:center;">${buildCloseSvg()}</button>
    </div>
    <div data-role="scopes" style="padding:8px 16px;border-bottom:1px solid var(--paseo-border,rgba(255,255,255,0.08));display:flex;flex-wrap:wrap;gap:6px;align-items:center;justify-content:space-between;">
      <div style="display:flex;flex-wrap:wrap;gap:6px;">
        ${scopeButtons
          .map(
            (b) =>
              `<button type="button" data-scope="${b.key}" style="min-height:30px;padding:0 10px;border-radius:999px;border:1px solid var(--paseo-border,rgba(255,255,255,0.14));background:transparent;color:inherit;font-size:12px;cursor:pointer;">${escapeHtml(b.label)}</button>`,
          )
          .join("")}
      </div>
      <span data-role="meta" style="font-size:12px;color:var(--paseo-fg-muted,#a1a1aa);"></span>
    </div>
    <div data-role="list" style="flex:1;overflow-y:auto;padding:8px;display:flex;flex-direction:column;gap:4px;"></div>
  `;

  root.appendChild(dialog);
  mountPluginModalPopover(root, doc.body);

  const inputEl = dialog.querySelector("input") as HTMLInputElement;
  const listEl = dialog.querySelector('[data-role="list"]') as HTMLElement;
  const metaEl = dialog.querySelector('[data-role="meta"]') as HTMLElement;

  const paintScopePills = () => {
    for (const btn of Array.from(dialog.querySelectorAll<HTMLButtonElement>("[data-scope]"))) {
      const active = btn.getAttribute("data-scope") === activeScopeFilter;
      btn.style.background = active ? "var(--paseo-accent,#2563eb)" : "transparent";
      btn.style.color = active ? "#fff" : "inherit";
      btn.style.borderColor = active
        ? "var(--paseo-accent,#2563eb)"
        : "var(--paseo-border,rgba(255,255,255,0.14))";
    }
  };

  const resolveScopeArray = (): ThreadSearchScope[] | undefined => {
    if (activeScopeFilter === "active") return ["paseo_active"];
    if (activeScopeFilter === "archived") return ["paseo_archived"];
    if (activeScopeFilter === "external") return ["antigravity_cli", "antigravity_ide", "claude", "codex"];
    if (activeScopeFilter === "cloud") return ["cloud_vault"];
    return undefined;
  };

  const renderHits = (hits: PastThreadSearchHit[], q: string) => {
    currentHits = hits;
    if (!q.trim()) {
      listEl.innerHTML = `<div style="padding:24px;text-align:center;color:var(--paseo-fg-muted,#a1a1aa);font-size:13px;">${escapeHtml(zh ? "输入关键词以检索所有活跃、已归档、正文及云端历史会话" : "Type keywords to search across active, archived, transcript, and cloud threads")}</div>`;
      return;
    }
    if (hits.length === 0) {
      listEl.innerHTML = `<div style="padding:24px;text-align:center;color:var(--paseo-fg-muted,#a1a1aa);font-size:13px;">${escapeHtml(zh ? `未找到包含「${q}」的历史会话` : `No threads matched "${q}"`)}</div>`;
      return;
    }
    listEl.innerHTML = hits
      .map(
        (h, idx) => `
      <button type="button" data-hit-idx="${idx}" data-testid="paseo-finder-thread-hit-${idx}" style="width:100%;text-align:left;padding:10px 12px;border-radius:10px;border:1px solid transparent;background:transparent;color:inherit;cursor:pointer;display:flex;flex-direction:column;gap:4px;">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
          <span style="font-size:13.5px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(h.title)}</span>
          <span style="font-size:11px;padding:2px 7px;border-radius:999px;background:var(--paseo-surface-2,rgba(255,255,255,0.08));white-space:nowrap;">${escapeHtml(formatSourceLabel(h, zh))} · ${escapeHtml(formatStorageBadge(h, zh))}</span>
        </div>
        <div style="font-size:12px;color:var(--paseo-fg-muted,#a1a1aa);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml([h.subtitle, formatShortDate(h.updatedAt)].filter(Boolean).join(" · "))}</div>
        ${h.matchSnippet ? `<div style="font-size:12px;color:var(--paseo-fg,#e4e4e7);opacity:0.88;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(h.matchSnippet)}</div>` : ""}
      </button>`,
      )
      .join("");

    for (const btn of Array.from(listEl.querySelectorAll<HTMLButtonElement>("[data-hit-idx]"))) {
      btn.addEventListener("mouseenter", () => {
        btn.style.background = "var(--paseo-surface-2,rgba(255,255,255,0.07))";
      });
      btn.addEventListener("mouseleave", () => {
        btn.style.background = "transparent";
      });
      btn.addEventListener("click", () => {
        const i = Number(btn.getAttribute("data-hit-idx"));
        const target = currentHits[i];
        if (!target) return;
        closeModal();
        void openPastThreadHit(target, w);
      });
    }
  };

  let timer: ReturnType<typeof setTimeout> | null = null;
  const runSearch = () => {
    const q = inputEl.value.trim();
    if (!q) {
      metaEl.textContent = "";
      renderHits([], "");
      return;
    }
    if (!activeClient) return;
    const mySeq = ++seq;
    metaEl.textContent = zh ? "检索中…" : "Searching...";
    void activeClient
      .call(searchPastThreadsRpc, {
        query: q,
        scopes: resolveScopeArray(),
        limit: 30,
        includeSnippets: true,
        source: "drawer",
      })
      .then((res) => {
        if (mySeq !== seq) return;
        metaEl.textContent = zh
          ? `${res.hits.length} 条结果 · ${res.elapsedMs}ms`
          : `${res.hits.length} results · ${res.elapsedMs}ms`;
        renderHits(res.hits, q);
      })
      .catch((err: unknown) => {
        if (mySeq !== seq) return;
        metaEl.textContent = err instanceof Error ? err.message : String(err);
      });
  };

  dialog.querySelector('[data-action="close"]')?.addEventListener("click", closeModal);
  for (const btn of Array.from(dialog.querySelectorAll<HTMLButtonElement>("[data-scope]"))) {
    btn.addEventListener("click", () => {
      activeScopeFilter = btn.getAttribute("data-scope") as typeof activeScopeFilter;
      paintScopePills();
      runSearch();
    });
  }
  inputEl.addEventListener("input", () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(runSearch, 140);
  });

  paintScopePills();
  inputEl.value = initialQuery;
  setTimeout(() => inputEl.focus(), 10);
  if (initialQuery.trim()) runSearch();
  else renderHits([], "");
}

export { openPastThreadSearchDrawer as openPastThreadSearchPanel };

export function getThreadSearchRuntimeStatus(win?: Window | null): ThreadSearchRuntimeStatus {
  return {
    installed: hookInstalled,
    archivedSearchHooked,
    commandCenterSectionsEnhanced: sectionsEnhanced,
    prefs: readThreadSearchPrefsLocal(win),
    lastQuery: runtimeCounters.lastQuery,
    lastHitCount: runtimeCounters.lastHitCount,
    lastActiveInjected: runtimeCounters.lastActiveInjected,
    lastArchivedInjected: runtimeCounters.lastArchivedInjected,
    lastExternalInjected: runtimeCounters.lastExternalInjected,
    lastDemotedUrlRows: runtimeCounters.lastDemotedUrlRows,
    lastElapsedMs: runtimeCounters.lastElapsedMs,
    stats: lastStats,
  };
}

export function installCommandCenterThreadSearch(
  client: ThreadSearchWebClient,
  win?: Window | null,
): () => void {
  const w = resolveExplicitWebWindow<Window>(win);
  if (!w) return () => {};
  activeClient = client;
  hookInstalled = true;

  if (w) {
    patchUseArchivedWorkspaceSearch(w);
    // Sync server prefs once on mount so client and server stay aligned
    void client
      .call(openPastThreadRpc, { action: "status" })
      .then((res) => {
        if (res.prefs) writeThreadSearchPrefsLocal(res.prefs, w);
        if (res.stats) lastStats = res.stats;
      })
      .catch(() => {
        // ignore startup sync error
      });

    (w as unknown as Record<string, unknown>).__paseoFinderThreadSearch = {
      status: () => getThreadSearchRuntimeStatus(w),
      search: (query: string, scopes?: ThreadSearchScope[], limit = 20) =>
        client.call(searchPastThreadsRpc, {
          query,
          scopes,
          limit,
          includeSnippets: true,
          source: "command-center",
        }),
      openDrawer: (query = "") => openPastThreadSearchDrawer(query, w),
      openHit: (hit: PastThreadSearchHit) => openPastThreadHit(hit, w),
      setPrefs: (patch: Partial<ThreadSearchPrefs>) => {
        const next = writeThreadSearchPrefsLocal(patch, w);
        return client.call(openPastThreadRpc, { action: "config", prefs: next });
      },
      rebuildIndex: () => client.call(openPastThreadRpc, { action: "rebuild_index" }),
    };
  }

  return () => {
    hookInstalled = false;
    if (deepSearchTimer) {
      clearTimeout(deepSearchTimer);
      deepSearchTimer = null;
    }
    deepPendingQuery = null;
    if (activeClient === client) {
      activeClient = null;
    }
  };
}
