import { getMetroModuleMap, requireMetroExport, type MetroWindow } from "./metro-registry";

export const THREAD_VISIT_HISTORY_STORAGE_KEY = "paseo:finder-plugin:thread-visit-history-v1";
export const MAX_THREAD_VISIT_HISTORY_ENTRIES = 50;
const PROGRAMMATIC_NAV_GUARD_MS = 1200;

export interface ThreadHistoryStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export interface ThreadHistoryElement {
  tagName?: string;
  textContent?: string | null;
  getAttribute?(name: string): string | null;
  click?(): void;
  querySelector?(selector: string): ThreadHistoryElement | null;
  dispatchEvent?(event: unknown): boolean;
}

export interface ThreadHistoryDocument {
  querySelector?(selector: string): ThreadHistoryElement | null;
  querySelectorAll?(selector: string): ArrayLike<ThreadHistoryElement>;
}

export interface ThreadHistoryWindow {
  location?: { pathname?: string };
  history?: {
    pushState?(data: unknown, unused: string, url?: string | URL | null): void;
  };
  PopStateEvent?: new (type: string, eventInitDict?: PopStateEventInit) => PopStateEvent;
  dispatchEvent?(event: unknown): boolean;
  localStorage?: ThreadHistoryStorage | null;
  navigator?: { platform?: string; userAgent?: string; language?: string };
}

export interface ThreadVisitEntry {
  workspaceId: string;
  serverId?: string;
  title?: string;
  visitedAtMs: number;
}

export interface ThreadVisitHistoryState {
  entries: ThreadVisitEntry[];
  cursor: number;
}

export type ThreadHistoryDirection = "back" | "forward";

export type ThreadHistoryStepStatus = "navigated" | "at-oldest" | "at-newest" | "empty";

export interface ThreadHistoryStepResult {
  ok: boolean;
  status: ThreadHistoryStepStatus;
  target: ThreadVisitEntry | null;
  nextState: ThreadVisitHistoryState;
}

export interface ThreadHistoryNavigationResult {
  ok: boolean;
  status: ThreadHistoryStepStatus;
  direction: ThreadHistoryDirection;
  source: "metro-navigate" | "dom-click" | "history-push" | "not-handled";
  targetWorkspaceId?: string;
  targetServerId?: string;
  targetTitle?: string;
  cursor: number;
  total: number;
}

export interface ThreadHistoryStatusSnapshot {
  installed: boolean;
  cursor: number;
  total: number;
  current: ThreadVisitEntry | null;
  previous: ThreadVisitEntry | null;
  next: ThreadVisitEntry | null;
  entries: ThreadVisitEntry[];
}

export interface ThreadHistoryNavigateCallbacks {
  resolveWorkspaceTitle?: (
    workspaceId: string,
    doc: ThreadHistoryDocument | null,
    win: ThreadHistoryWindow | null,
  ) => string | null | undefined;
  resolveServerId?: (
    doc: ThreadHistoryDocument | null,
    win: ThreadHistoryWindow | null,
    workspaceId?: string,
  ) => string;
  onAfterNavigate?: (
    target: ThreadVisitEntry,
    doc: ThreadHistoryDocument,
    win: ThreadHistoryWindow | null,
  ) => void;
}

interface PendingHistoryNavigationGuard {
  targetWorkspaceId: string;
  fromWorkspaceId: string;
  expiresAtMs: number;
}

const emptyHistoryState = (): ThreadVisitHistoryState => ({
  entries: [],
  cursor: -1,
});

const memoryFallbackByWin = new WeakMap<object, ThreadVisitHistoryState>();
let moduleMemoryHistory: ThreadVisitHistoryState = emptyHistoryState();
let pendingNavGuard: PendingHistoryNavigationGuard | null = null;

export function resetThreadHistoryStateForTests(): void {
  moduleMemoryHistory = emptyHistoryState();
  pendingNavGuard = null;
}

export function normalizeThreadWorkspaceId(raw?: string | null): string {
  return (raw ?? "")
    .trim()
    .replace(/^sidebar-workspace-row-/, "")
    .replace(/^(?:local|srv_[^:]+):/, "")
    .trim();
}

export function isNonThreadAppRoute(pathname?: string | null): boolean {
  const path = (pathname ?? "").trim();
  if (!path) return false;
  return (
    path === "/settings" ||
    path.startsWith("/settings/") ||
    path === "/new" ||
    path.startsWith("/new/") ||
    path === "/open-project" ||
    path.startsWith("/open-project/") ||
    path === "/schedules" ||
    path.startsWith("/schedules/")
  );
}

export function extractThreadRouteFromPathname(
  pathname?: string | null,
): { serverId?: string; workspaceId: string } | null {
  const path = (pathname ?? "").trim();
  if (!path) return null;

  const hostMatch = path.match(/^\/h\/([^/?#]+)\/workspace\/([^/?#]+)/);
  if (hostMatch?.[2]) {
    let serverId = hostMatch[1];
    let rawWs = hostMatch[2];
    try {
      serverId = decodeURIComponent(serverId);
    } catch {
      // keep raw
    }
    try {
      rawWs = decodeURIComponent(rawWs);
    } catch {
      // keep raw
    }
    const cleanWs = normalizeThreadWorkspaceId(rawWs);
    if (!cleanWs) return null;
    return { serverId: serverId.trim() || undefined, workspaceId: cleanWs };
  }

  const wsMatch = path.match(/\/workspace\/([^/?#]+)/);
  if (wsMatch?.[1]) {
    let rawWs = wsMatch[1];
    try {
      rawWs = decodeURIComponent(rawWs);
    } catch {
      // keep raw
    }
    const prefixMatch = rawWs.match(/^((?:local|srv_[^:]+)):(.+)$/);
    const serverId = prefixMatch?.[1]?.trim() || undefined;
    const cleanWs = normalizeThreadWorkspaceId(rawWs);
    if (!cleanWs) return null;
    return { serverId, workspaceId: cleanWs };
  }

  return null;
}

function getStorage(win?: ThreadHistoryWindow | null): ThreadHistoryStorage | null {
  try {
    if (win && "localStorage" in win && win.localStorage) {
      return win.localStorage;
    }
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // Ignore storage access errors in restricted frames
  }
  return null;
}

export function sanitizeThreadHistoryState(raw: unknown): ThreadVisitHistoryState {
  if (!raw || typeof raw !== "object") return emptyHistoryState();
  const obj = raw as { entries?: unknown; cursor?: unknown };
  if (!Array.isArray(obj.entries)) return emptyHistoryState();

  const deduped: ThreadVisitEntry[] = [];
  let remappedCursor = -1;
  const rawCursor =
    typeof obj.cursor === "number" && Number.isInteger(obj.cursor) ? obj.cursor : obj.entries.length - 1;

  for (let i = 0; i < obj.entries.length; i += 1) {
    const item = obj.entries[i];
    if (!item || typeof item !== "object") continue;
    const rec = item as Partial<ThreadVisitEntry>;
    const cleanId = normalizeThreadWorkspaceId(rec.workspaceId);
    if (!cleanId) continue;

    const entry: ThreadVisitEntry = {
      workspaceId: cleanId,
      ...(typeof rec.serverId === "string" && rec.serverId.trim()
        ? { serverId: rec.serverId.trim() }
        : {}),
      ...(typeof rec.title === "string" && rec.title.trim() ? { title: rec.title.trim() } : {}),
      visitedAtMs:
        typeof rec.visitedAtMs === "number" && Number.isFinite(rec.visitedAtMs)
          ? rec.visitedAtMs
          : 0,
    };

    const prev = deduped[deduped.length - 1];
    if (prev && prev.workspaceId === entry.workspaceId) {
      deduped[deduped.length - 1] = {
        ...prev,
        ...entry,
        title: entry.title ?? prev.title,
        serverId: entry.serverId ?? prev.serverId,
      };
    } else {
      deduped.push(entry);
    }

    if (i <= rawCursor) {
      remappedCursor = deduped.length - 1;
    }
  }

  if (deduped.length === 0) return emptyHistoryState();

  let entries = deduped;
  let cursor = remappedCursor < 0 ? entries.length - 1 : Math.min(remappedCursor, entries.length - 1);
  if (entries.length > MAX_THREAD_VISIT_HISTORY_ENTRIES) {
    const trim = entries.length - MAX_THREAD_VISIT_HISTORY_ENTRIES;
    entries = entries.slice(trim);
    cursor = Math.max(0, cursor - trim);
  }
  return { entries, cursor };
}

export function readThreadVisitHistory(
  storage?: ThreadHistoryStorage | null,
  win?: ThreadHistoryWindow | null,
): ThreadVisitHistoryState {
  const store = storage ?? getStorage(win);
  if (store) {
    try {
      const raw = store.getItem(THREAD_VISIT_HISTORY_STORAGE_KEY);
      if (raw) {
        return sanitizeThreadHistoryState(JSON.parse(raw));
      }
      return emptyHistoryState();
    } catch {
      return emptyHistoryState();
    }
  }
  if (win && typeof win === "object") {
    return memoryFallbackByWin.get(win as object) ?? moduleMemoryHistory;
  }
  return moduleMemoryHistory;
}

export function writeThreadVisitHistory(
  state: ThreadVisitHistoryState,
  storage?: ThreadHistoryStorage | null,
  win?: ThreadHistoryWindow | null,
): ThreadVisitHistoryState {
  const clean = sanitizeThreadHistoryState(state);
  const store = storage ?? getStorage(win);
  if (store) {
    try {
      store.setItem(THREAD_VISIT_HISTORY_STORAGE_KEY, JSON.stringify(clean));
    } catch {
      // Ignore quota errors
    }
  }
  if (win && typeof win === "object") {
    memoryFallbackByWin.set(win as object, clean);
  }
  moduleMemoryHistory = clean;
  return clean;
}

export function recordThreadVisitInState(
  state: ThreadVisitHistoryState,
  visit: {
    workspaceId: string;
    serverId?: string;
    title?: string;
    visitedAtMs?: number;
  },
): ThreadVisitHistoryState {
  const cleanId = normalizeThreadWorkspaceId(visit.workspaceId);
  if (!cleanId) return state;

  const visitedAtMs =
    typeof visit.visitedAtMs === "number" && Number.isFinite(visit.visitedAtMs)
      ? visit.visitedAtMs
      : Date.now();
  const nextTitle = visit.title?.trim() || undefined;
  const nextServerId = visit.serverId?.trim() || undefined;

  const cursor =
    state.entries.length === 0
      ? -1
      : Math.max(0, Math.min(state.cursor, state.entries.length - 1));

  // Staying on the active cursor entry: refresh metadata without duplicating
  if (cursor >= 0 && state.entries[cursor]?.workspaceId === cleanId) {
    const cur = state.entries[cursor]!;
    const updated: ThreadVisitEntry = {
      workspaceId: cleanId,
      serverId: nextServerId ?? cur.serverId,
      title: nextTitle ?? cur.title,
      visitedAtMs: cur.visitedAtMs || visitedAtMs,
    };
    const nextEntries = state.entries.slice();
    nextEntries[cursor] = updated;
    return { entries: nextEntries, cursor };
  }

  // Navigating manually while back in history truncates forward entries (browser/IDE history)
  const prefix = cursor >= 0 ? state.entries.slice(0, cursor + 1) : [];
  const tail = prefix[prefix.length - 1];
  if (tail && tail.workspaceId === cleanId) {
    prefix[prefix.length - 1] = {
      workspaceId: cleanId,
      serverId: nextServerId ?? tail.serverId,
      title: nextTitle ?? tail.title,
      visitedAtMs,
    };
  } else {
    prefix.push({
      workspaceId: cleanId,
      ...(nextServerId ? { serverId: nextServerId } : {}),
      ...(nextTitle ? { title: nextTitle } : {}),
      visitedAtMs,
    });
  }

  const trimmed =
    prefix.length > MAX_THREAD_VISIT_HISTORY_ENTRIES
      ? prefix.slice(prefix.length - MAX_THREAD_VISIT_HISTORY_ENTRIES)
      : prefix;

  return {
    entries: trimmed,
    cursor: trimmed.length - 1,
  };
}

export function stepThreadHistoryInState(
  state: ThreadVisitHistoryState,
  direction: ThreadHistoryDirection,
  options?: {
    currentWorkspaceId?: string | null;
    isAvailable?: (entry: ThreadVisitEntry) => boolean;
  },
): ThreadHistoryStepResult {
  if (state.entries.length === 0) {
    return { ok: false, status: "empty", target: null, nextState: state };
  }

  const isAvail = options?.isAvailable ?? (() => true);
  const cleanCurrent = normalizeThreadWorkspaceId(options?.currentWorkspaceId);
  const cursor = Math.max(0, Math.min(state.cursor, state.entries.length - 1));

  // When invoked from a non-workspace route (e.g. /settings or /new):
  // - Back returns to the prior visited thread if there is one (cursor - 1), or the current cursor thread if only one exists.
  // - Forward advances to cursor + 1 if forward entries exist.
  if (!cleanCurrent) {
    if (direction === "back") {
      for (let i = cursor - 1; i >= 0; i -= 1) {
        const cand = state.entries[i];
        if (cand && isAvail(cand)) {
          return {
            ok: true,
            status: "navigated",
            target: cand,
            nextState: { entries: state.entries, cursor: i },
          };
        }
      }
      const fallback = state.entries[cursor];
      if (cursor === 0 && fallback && isAvail(fallback)) {
        return {
          ok: true,
          status: "navigated",
          target: fallback,
          nextState: { entries: state.entries, cursor: 0 },
        };
      }
      return { ok: false, status: "at-oldest", target: null, nextState: state };
    }

    for (let i = cursor + 1; i < state.entries.length; i += 1) {
      const cand = state.entries[i];
      if (cand && isAvail(cand)) {
        return {
          ok: true,
          status: "navigated",
          target: cand,
          nextState: { entries: state.entries, cursor: i },
        };
      }
    }
    return { ok: false, status: "at-newest", target: null, nextState: state };
  }

  if (direction === "back") {
    for (let i = cursor - 1; i >= 0; i -= 1) {
      const cand = state.entries[i];
      if (cand && cand.workspaceId !== cleanCurrent && isAvail(cand)) {
        return {
          ok: true,
          status: "navigated",
          target: cand,
          nextState: { entries: state.entries, cursor: i },
        };
      }
    }
    return { ok: false, status: "at-oldest", target: null, nextState: state };
  }

  for (let i = cursor + 1; i < state.entries.length; i += 1) {
    const cand = state.entries[i];
    if (cand && cand.workspaceId !== cleanCurrent && isAvail(cand)) {
      return {
        ok: true,
        status: "navigated",
        target: cand,
        nextState: { entries: state.entries, cursor: i },
      };
    }
  }
  return { ok: false, status: "at-newest", target: null, nextState: state };
}

function listMetroModuleRecords(win?: ThreadHistoryWindow | null): Array<{
  isInitialized?: boolean;
  publicModule?: { exports?: Record<string, unknown> };
}> {
  const targetWin = (win ?? (typeof window !== "undefined" ? window : null)) as MetroWindow | null;
  if (!targetWin) return [];
  const records: Array<{
    isInitialized?: boolean;
    publicModule?: { exports?: Record<string, unknown> };
  }> = [];
  const metroMap = getMetroModuleMap(targetWin);
  if (metroMap && typeof metroMap.values === "function") {
    for (const m of metroMap.values()) {
      records.push(m);
    }
  }
  const anyW = targetWin as unknown as {
    __r?: { getModules?: () => Record<string, { isInitialized?: boolean; publicModule?: { exports?: Record<string, unknown> } }> };
    __metroModules?: Record<string, { isInitialized?: boolean; publicModule?: { exports?: Record<string, unknown> } }>;
  };
  const mockMods = typeof anyW.__r?.getModules === "function" ? anyW.__r.getModules() : anyW.__metroModules;
  if (mockMods && typeof mockMods === "object") {
    for (const m of Object.values(mockMods)) {
      records.push(m);
    }
  }
  return records;
}

function getSessionStore(
  win?: ThreadHistoryWindow | null,
): { getState?: () => { sessions?: Record<string, unknown> } } | null {
  const targetWin = (win ?? (typeof window !== "undefined" ? window : null)) as MetroWindow | null;
  if (!targetWin) return null;

  try {
    for (const m of listMetroModuleRecords(win)) {
      const candidate = m?.isInitialized ? m.publicModule?.exports?.useSessionStore : null;
      if (candidate && typeof (candidate as { getState?: unknown }).getState === "function") {
        return candidate as { getState: () => { sessions?: Record<string, unknown> } };
      }
    }
    const hit = requireMetroExport("useSessionStore", targetWin);
    const candidate = hit?.exports?.useSessionStore;
    if (candidate && typeof (candidate as { getState?: unknown }).getState === "function") {
      return candidate as { getState: () => { sessions?: Record<string, unknown> } };
    }
  } catch {
    // Ignore store lookup failures
  }
  return null;
}

export function resolveWorkspaceAvailabilityFromStore(
  workspaceId: string,
  win?: ThreadHistoryWindow | null,
): boolean {
  const cleanId = normalizeThreadWorkspaceId(workspaceId);
  if (!cleanId) return false;
  const store = getSessionStore(win);
  if (!store?.getState) return true;

  try {
    const sessions = store.getState()?.sessions;
    if (!sessions || typeof sessions !== "object") return true;
    let totalWorkspaces = 0;
    for (const session of Object.values(sessions)) {
      const wsColl = (session as { workspaces?: unknown } | undefined)?.workspaces;
      const items =
        wsColl instanceof Map
          ? Array.from(wsColl.values())
          : wsColl && typeof wsColl === "object"
            ? Object.values(wsColl)
            : [];
      for (const ws of items) {
        if (!ws || typeof ws !== "object") continue;
        totalWorkspaces += 1;
        const rec = ws as { id?: string; workspaceId?: string; archivedAt?: unknown };
        const recId = normalizeThreadWorkspaceId(rec.id ?? rec.workspaceId);
        if (recId === cleanId) {
          return !rec.archivedAt;
        }
      }
    }
    // If store hasn't hydrated any workspaces yet, never falsely filter out history entries
    if (totalWorkspaces === 0) return true;
    return false;
  } catch {
    return true;
  }
}

function resolveWorkspaceInfoFromStore(
  workspaceId: string,
  win?: ThreadHistoryWindow | null,
): { serverId?: string; title?: string } {
  const cleanId = normalizeThreadWorkspaceId(workspaceId);
  if (!cleanId) return {};
  const store = getSessionStore(win);
  if (!store?.getState) return {};

  try {
    const sessions = store.getState()?.sessions ?? {};
    for (const [serverId, session] of Object.entries(sessions)) {
      const wsColl = (session as { workspaces?: unknown } | undefined)?.workspaces;
      const items =
        wsColl instanceof Map
          ? Array.from(wsColl.values())
          : wsColl && typeof wsColl === "object"
            ? Object.values(wsColl)
            : [];
      for (const ws of items) {
        if (!ws || typeof ws !== "object") continue;
        const rec = ws as { id?: string; workspaceId?: string; name?: string; title?: string };
        const recId = normalizeThreadWorkspaceId(rec.id ?? rec.workspaceId);
        if (recId === cleanId) {
          const title = (rec.name ?? rec.title ?? "").trim() || undefined;
          return { serverId: serverId || undefined, title };
        }
      }
    }
  } catch {
    // Ignore store errors
  }
  return {};
}

function resolveCurrentWorkspaceForVisit(
  doc?: ThreadHistoryDocument | null,
  win?: ThreadHistoryWindow | null,
  callbacks?: ThreadHistoryNavigateCallbacks,
): { workspaceId: string; serverId?: string; title?: string } | null {
  const pathname = win?.location?.pathname ?? "";
  if (isNonThreadAppRoute(pathname)) {
    return null;
  }

  const fromRoute = extractThreadRouteFromPathname(pathname);
  if (fromRoute) {
    const storeInfo = resolveWorkspaceInfoFromStore(fromRoute.workspaceId, win);
    const customTitle = callbacks?.resolveWorkspaceTitle?.(
      fromRoute.workspaceId,
      doc ?? null,
      win ?? null,
    );
    return {
      workspaceId: fromRoute.workspaceId,
      serverId: fromRoute.serverId ?? storeInfo.serverId,
      title: (customTitle?.trim() || storeInfo.title) ?? undefined,
    };
  }

  // Fallback for DOM-only mock tests without URL pathname
  const selectedRow = doc?.querySelector?.(
    '[data-testid^="sidebar-workspace-row-"][aria-selected="true"]',
  );
  const tid = selectedRow?.getAttribute?.("data-testid") ?? "";
  const cleanId = normalizeThreadWorkspaceId(tid);
  if (!cleanId) return null;
  const serverMatch = tid.match(/^sidebar-workspace-row-(local|srv_[^:]+):/);
  const storeInfo = resolveWorkspaceInfoFromStore(cleanId, win);
  const customTitle = callbacks?.resolveWorkspaceTitle?.(cleanId, doc ?? null, win ?? null);
  return {
    workspaceId: cleanId,
    serverId: serverMatch?.[1] ?? storeInfo.serverId,
    title: (customTitle?.trim() || storeInfo.title || selectedRow?.textContent?.trim()) ?? undefined,
  };
}

export function syncThreadVisitFromHost(
  doc?: ThreadHistoryDocument | null,
  win?: ThreadHistoryWindow | null,
  options?: {
    storage?: ThreadHistoryStorage | null;
    callbacks?: ThreadHistoryNavigateCallbacks;
    nowMs?: number;
  },
): ThreadVisitHistoryState {
  const d = doc ?? (typeof document !== "undefined" ? (document as unknown as ThreadHistoryDocument) : null);
  const w = win ?? (typeof window !== "undefined" ? (window as unknown as ThreadHistoryWindow) : null);
  const storage = options?.storage ?? getStorage(w);
  const state = readThreadVisitHistory(storage, w);
  const current = resolveCurrentWorkspaceForVisit(d, w, options?.callbacks);
  if (!current) {
    return state;
  }

  const now = options?.nowMs ?? Date.now();
  if (pendingNavGuard) {
    if (now >= pendingNavGuard.expiresAtMs) {
      pendingNavGuard = null;
    } else if (current.workspaceId === pendingNavGuard.targetWorkspaceId) {
      // Settled onto the history target: refresh metadata in place without truncating forward history
      const curEntry = state.entries[state.cursor];
      if (curEntry && curEntry.workspaceId === current.workspaceId) {
        const mergedTitle = current.title ?? curEntry.title;
        const mergedServer = current.serverId ?? curEntry.serverId;
        if (mergedTitle !== curEntry.title || mergedServer !== curEntry.serverId) {
          const nextEntries = state.entries.slice();
          nextEntries[state.cursor] = {
            ...curEntry,
            ...(mergedTitle ? { title: mergedTitle } : {}),
            ...(mergedServer ? { serverId: mergedServer } : {}),
          };
          return writeThreadVisitHistory({ entries: nextEntries, cursor: state.cursor }, storage, w);
        }
      }
      return state;
    } else if (current.workspaceId === pendingNavGuard.fromWorkspaceId) {
      // Still mid-transition before the host route updates pathname
      return state;
    } else {
      // User manually navigated to a third workspace
      pendingNavGuard = null;
    }
  }

  const prevCursorEntry = state.cursor >= 0 ? state.entries[state.cursor] : null;
  if (
    prevCursorEntry &&
    prevCursorEntry.workspaceId === current.workspaceId &&
    prevCursorEntry.title === (current.title ?? prevCursorEntry.title) &&
    prevCursorEntry.serverId === (current.serverId ?? prevCursorEntry.serverId)
  ) {
    return state;
  }

  const nextState = recordThreadVisitInState(state, {
    workspaceId: current.workspaceId,
    serverId: current.serverId,
    title: current.title,
    visitedAtMs: now,
  });
  return writeThreadVisitHistory(nextState, storage, w);
}

function findMatchingSidebarRow(
  doc: ThreadHistoryDocument | null,
  workspaceId: string,
): ThreadHistoryElement | null {
  if (!doc?.querySelectorAll) return null;
  const cleanTarget = normalizeThreadWorkspaceId(workspaceId).toLowerCase();
  if (!cleanTarget) return null;
  const rows = doc.querySelectorAll('[data-testid^="sidebar-workspace-row-"]');
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (!row) continue;
    const tid = (row.getAttribute?.("data-testid") ?? "").toLowerCase();
    const rowClean = normalizeThreadWorkspaceId(tid);
    if (rowClean === cleanTarget) {
      return row;
    }
  }
  return null;
}

function resolveNavigateToWorkspaceFn(
  win?: ThreadHistoryWindow | null,
): ((arg: { serverId: string; workspaceId: string }) => unknown) | null {
  const targetWin = (win ?? (typeof window !== "undefined" ? window : null)) as MetroWindow | null;
  if (!targetWin) return null;

  try {
    for (const m of listMetroModuleRecords(win)) {
      const fn = m?.isInitialized ? m.publicModule?.exports?.navigateToWorkspace : null;
      if (typeof fn === "function") {
        return fn as (arg: { serverId: string; workspaceId: string }) => unknown;
      }
    }
    const hit = requireMetroExport("navigateToWorkspace", targetWin);
    const fn = hit?.exports?.navigateToWorkspace;
    if (typeof fn === "function") {
      return fn as (arg: { serverId: string; workspaceId: string }) => unknown;
    }
  } catch {
    // Ignore Metro lookup failures
  }
  return null;
}

export function navigateThreadHistory(options: {
  direction: ThreadHistoryDirection;
  doc?: ThreadHistoryDocument | null;
  win?: ThreadHistoryWindow | null;
  storage?: ThreadHistoryStorage | null;
  callbacks?: ThreadHistoryNavigateCallbacks;
  nowMs?: number;
}): ThreadHistoryNavigationResult {
  const w = options.win ?? (typeof window !== "undefined" ? (window as unknown as ThreadHistoryWindow) : null);
  const d = options.doc ?? (typeof document !== "undefined" ? (document as unknown as ThreadHistoryDocument) : null);
  const storage = options.storage ?? getStorage(w);
  const now = options.nowMs ?? Date.now();

  // Capture any just-completed navigation (when no programmatic jump is currently settling)
  const syncedState = syncThreadVisitFromHost(d, w, {
    storage,
    callbacks: options.callbacks,
    nowMs: now,
  });

  const current = resolveCurrentWorkspaceForVisit(d, w, options.callbacks);
  const step = stepThreadHistoryInState(syncedState, options.direction, {
    currentWorkspaceId: current?.workspaceId ?? null,
    isAvailable: (entry) => resolveWorkspaceAvailabilityFromStore(entry.workspaceId, w),
  });

  if (!step.ok || !step.target) {
    return {
      ok: false,
      status: step.status,
      direction: options.direction,
      source: "not-handled",
      cursor: syncedState.cursor,
      total: syncedState.entries.length,
    };
  }

  writeThreadVisitHistory(step.nextState, storage, w);
  pendingNavGuard = {
    targetWorkspaceId: step.target.workspaceId,
    fromWorkspaceId: current?.workspaceId ?? "",
    expiresAtMs: now + PROGRAMMATIC_NAV_GUARD_MS,
  };

  const storeInfo = resolveWorkspaceInfoFromStore(step.target.workspaceId, w);
  const targetServerId =
    step.target.serverId ??
    storeInfo.serverId ??
    options.callbacks?.resolveServerId?.(d, w, step.target.workspaceId) ??
    extractThreadRouteFromPathname(w?.location?.pathname)?.serverId ??
    "local";

  let source: ThreadHistoryNavigationResult["source"] = "not-handled";

  // 1. Primary path: Paseo's native Metro navigateToWorkspace({ serverId, workspaceId })
  const metroNav = resolveNavigateToWorkspaceFn(w);
  if (metroNav) {
    try {
      metroNav({
        serverId: targetServerId,
        workspaceId: step.target.workspaceId,
      });
      source = "metro-navigate";
    } catch {
      // Fall through to DOM/pushState navigation
    }
  }

  // 2. Fallback path (mock DOM / unmounted Metro): click sidebar row and/or pushState + popstate
  if (source === "not-handled") {
    const row = findMatchingSidebarRow(d, step.target.workspaceId);
    if (row) {
      const anchor = row.querySelector?.("a") ?? row;
      try {
        anchor.click?.();
      } catch {
        // ignore
      }
      source = "dom-click";
    }

    if (w?.history?.pushState) {
      const currentPath = w.location?.pathname ?? "";
      const encodedWs = encodeURIComponent(step.target.workspaceId);
      if (
        !currentPath.endsWith(`/workspace/${step.target.workspaceId}`) &&
        !currentPath.endsWith(`/workspace/${encodedWs}`)
      ) {
        const targetRoute = `/h/${encodeURIComponent(targetServerId)}/workspace/${encodedWs}`;
        try {
          w.history.pushState({}, "", targetRoute);
          if (w.PopStateEvent) {
            w.dispatchEvent?.(new w.PopStateEvent("popstate"));
          }
          if (source === "not-handled") {
            source = "history-push";
          }
        } catch {
          // ignore
        }
      }
    }
  }

  if (d) {
    options.callbacks?.onAfterNavigate?.(step.target, d, w);
  }

  const resolvedTitle =
    options.callbacks?.resolveWorkspaceTitle?.(step.target.workspaceId, d, w)?.trim() ||
    storeInfo.title ||
    step.target.title ||
    step.target.workspaceId;

  return {
    ok: true,
    status: "navigated",
    direction: options.direction,
    source: source === "not-handled" ? "history-push" : source,
    targetWorkspaceId: step.target.workspaceId,
    targetServerId,
    targetTitle: resolvedTitle,
    cursor: step.nextState.cursor,
    total: step.nextState.entries.length,
  };
}

export function getThreadHistoryStatus(
  win?: ThreadHistoryWindow | null,
  storage?: ThreadHistoryStorage | null,
): ThreadHistoryStatusSnapshot {
  const w = win ?? (typeof window !== "undefined" ? (window as unknown as ThreadHistoryWindow) : null);
  const state = readThreadVisitHistory(storage ?? getStorage(w), w);
  const current = state.cursor >= 0 ? state.entries[state.cursor] ?? null : null;
  const previous = state.cursor > 0 ? state.entries[state.cursor - 1] ?? null : null;
  const next =
    state.cursor >= 0 && state.cursor < state.entries.length - 1
      ? state.entries[state.cursor + 1] ?? null
      : null;

  return {
    installed: true,
    cursor: state.cursor,
    total: state.entries.length,
    current,
    previous,
    next,
    entries: state.entries.slice(),
  };
}

export function clearThreadVisitHistory(
  win?: ThreadHistoryWindow | null,
  storage?: ThreadHistoryStorage | null,
): ThreadVisitHistoryState {
  const w = win ?? (typeof window !== "undefined" ? (window as unknown as ThreadHistoryWindow) : null);
  pendingNavGuard = null;
  return writeThreadVisitHistory(emptyHistoryState(), storage ?? getStorage(w), w);
}
