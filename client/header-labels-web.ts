/// <reference lib="dom" />
import {
  WORKSPACE_LABEL_COLORS,
  type WorkspaceLabelColor,
  type WorkspaceLabelEntry,
} from "../shared/contracts";
import {
  PASEO_IDENTITY_BG_HEX,
  PASEO_IDENTITY_FG_DARK_HEX,
  PASEO_IDENTITY_FG_LIGHT_HEX,
  derivePaseoIdentityColorName,
} from "../shared/paseo-theme";
import {
  createVisibilityAwareInterval,
  subscribeDomMutations,
  type VisibilityAwareIntervalHandle,
} from "./dom-observer-bus";
import {
  getMetroModuleMap,
  requireMetroExport,
  resolveExplicitWebWindow,
  type MetroWindow,
} from "./metro-registry";
import { resolveActivePaseoTheme } from "./theme-web";
import {
  findVisibleWorkspaceHeaderTitle,
  parseSidebarWorkspaceRowTestId,
  resolveMainPaneRouteWorkspaceId,
  type MinimalDocument,
  type MinimalElement,
  type MinimalWindow,
} from "./web";

export const HEADER_LABELS_PREFS_STORAGE_KEY = "paseo:finder-plugin:header-labels-prefs";
export const HEADER_LABELS_EVENT = "paseo-finder:header-labels-updated";
export const HEADER_LABELS_STYLE_ID = "paseo-finder-header-labels-style";
export const HEADER_LABELS_CONTAINER_TESTID = "workspace-header-labels";

export interface HeaderLabelsPreferences {
  enabled: boolean;
}

export const DEFAULT_HEADER_LABELS_PREFS: HeaderLabelsPreferences = {
  enabled: true,
};

export interface HeaderLabelsStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface ResolvedHeaderLabelChip {
  name: string;
  color: WorkspaceLabelColor;
  bgHex: string;
  hoverBgHex: string;
  fgHex: string;
}

export interface HeaderLabelsSnapshotPayload {
  workspaceId: string;
  assignedLabels: string[];
  catalog?: WorkspaceLabelEntry[];
}

export interface HeaderLabelsStatusSnapshot {
  installed: boolean;
  enabled: boolean;
  storeAvailable: boolean;
  labelStoreAvailable: boolean;
  activeWorkspaceId: string | null;
  activeServerId: string | null;
  assignedLabels: string[];
  resolvedChips: ResolvedHeaderLabelChip[];
  catalogCount: number;
  renderCount: number;
  lastRenderAt: string | null;
}

export interface HeaderLabelsSelfTestResult {
  ok: boolean;
  headerTitleFound: boolean;
  containerMounted: boolean;
  activeWorkspaceId: string | null;
  chipCount: number;
  themeColorScheme: "light" | "dark";
  summary: string;
}

interface SessionStoreWorkspaceRecord {
  id?: unknown;
  labels?: unknown;
}

interface SessionStoreRecord {
  workspaces?:
    | Map<string, SessionStoreWorkspaceRecord>
    | Record<string, SessionStoreWorkspaceRecord>;
}

interface SessionStoreLike {
  getState(): {
    sessions?: Record<string, SessionStoreRecord>;
  };
  subscribe?(listener: () => void): () => void;
}

interface WorkspaceLabelsHostRecord {
  labels?: Array<{ name?: unknown; color?: unknown }>;
}

interface WorkspaceLabelsStoreLike {
  getState(): {
    hosts?: Record<string, WorkspaceLabelsHostRecord>;
  };
  subscribe?(listener: () => void): () => void;
}

export interface InstallHeaderLabelsOptions {
  win?: MinimalWindow | null;
  doc?: MinimalDocument | null;
  storage?: HeaderLabelsStorageLike | null;
  getLocale?: () => string | undefined;
  getFallbackWorkspaceId?: () => string | undefined;
  onOpenLabelsBar?: () => Promise<unknown> | unknown;
  onFetchWorkspaceLabels?: (
    workspaceId?: string,
  ) => Promise<HeaderLabelsSnapshotPayload | null>;
}

const VALID_LABEL_COLOR_SET = new Set<string>(WORKSPACE_LABEL_COLORS);
const OPTIMISTIC_SNAPSHOT_TTL_MS = 2000;
const RPC_FETCH_COOLDOWN_MS = 15_000;
const RECONCILE_DEBOUNCE_MS = 48;

let activeBridge: {
  reconcileNow: () => boolean;
  getStatus: () => HeaderLabelsStatusSnapshot;
  runSelfTest: () => HeaderLabelsSelfTestResult;
  notifySnapshot: (payload: HeaderLabelsSnapshotPayload) => void;
  dispose: () => void;
} | null = null;

function getSafeStorage(
  storage?: HeaderLabelsStorageLike | null,
  win?: MinimalWindow | null,
): HeaderLabelsStorageLike | null {
  if (storage) return storage;
  const targetWin = resolveExplicitWebWindow<MinimalWindow>(win);
  try {
    if (targetWin?.localStorage) return targetWin.localStorage;
  } catch {
    // Ignore storage access errors
  }
  return null;
}

function normalizeWorkspaceIdClean(raw: string | null | undefined): string {
  return (raw ?? "").replace(/^(?:local|srv_[^:]+|[^:]+):/, "").trim();
}

function normalizeLabelColor(raw: unknown, fallbackName: string): WorkspaceLabelColor {
  if (typeof raw === "string") {
    const clean = raw.trim().toLowerCase();
    if (VALID_LABEL_COLOR_SET.has(clean)) {
      return clean as WorkspaceLabelColor;
    }
  }
  return derivePaseoIdentityColorName(fallbackName);
}

function resolveHeaderWorkspaceId(
  doc: MinimalDocument,
  win: MinimalWindow,
  fallbackWorkspaceId?: string,
): string | undefined {
  const routeWsId = resolveMainPaneRouteWorkspaceId(win);
  if (routeWsId) return routeWsId;
  const selectedRow = doc.querySelector?.(
    '[data-testid^="sidebar-workspace-row-"][aria-selected="true"]',
  );
  const selectedTid = selectedRow?.getAttribute?.("data-testid") ?? "";
  const parsed = parseSidebarWorkspaceRowTestId(selectedTid);
  if (parsed?.workspaceId) return parsed.workspaceId;
  return fallbackWorkspaceId;
}

function isZhLocale(locale?: string | null): boolean {
  return (locale ?? "").trim().toLowerCase().startsWith("zh");
}

function dispatchHeaderLabelsEvent(win?: MinimalWindow | null, detail?: unknown): void {
  const target =
    (win as unknown as { dispatchEvent?: (ev: unknown) => void } | null) ??
    (typeof window !== "undefined" ? window : null);
  if (!target || typeof target.dispatchEvent !== "function" || typeof CustomEvent === "undefined") {
    return;
  }
  try {
    target.dispatchEvent(new CustomEvent(HEADER_LABELS_EVENT, { detail }));
  } catch {
    // Ignore dispatch errors
  }
}

export function readHeaderLabelsPreferences(
  storage?: HeaderLabelsStorageLike | null,
  win?: MinimalWindow | null,
): HeaderLabelsPreferences {
  const store = getSafeStorage(storage, win);
  if (!store) return { ...DEFAULT_HEADER_LABELS_PREFS };
  try {
    const raw = store.getItem(HEADER_LABELS_PREFS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_HEADER_LABELS_PREFS };
    const parsed = JSON.parse(raw) as Partial<HeaderLabelsPreferences>;
    return {
      enabled: parsed.enabled !== false,
    };
  } catch {
    return { ...DEFAULT_HEADER_LABELS_PREFS };
  }
}

export function syncHeaderLabelsPreferences(
  partial: Partial<HeaderLabelsPreferences>,
  storage?: HeaderLabelsStorageLike | null,
  win?: MinimalWindow | null,
): HeaderLabelsPreferences {
  const store = getSafeStorage(storage, win);
  const prev = readHeaderLabelsPreferences(store, win);
  const next: HeaderLabelsPreferences = {
    enabled: partial.enabled ?? prev.enabled,
  };
  if (store) {
    try {
      store.setItem(HEADER_LABELS_PREFS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Ignore storage write errors
    }
  }
  dispatchHeaderLabelsEvent(win, { prefs: next });
  activeBridge?.reconcileNow();
  return next;
}

export function notifyHeaderLabelsUpdated(
  payload: HeaderLabelsSnapshotPayload,
  win?: MinimalWindow | null,
): void {
  activeBridge?.notifySnapshot(payload);
  dispatchHeaderLabelsEvent(win, payload);
}

function findMetroExport<T>(
  exportName: string,
  win?: MinimalWindow | null,
): T | null {
  const targetWin = resolveExplicitWebWindow<MetroWindow>(
    win as unknown as MetroWindow | null | undefined,
  );
  if (!targetWin) return null;
  try {
    const map = getMetroModuleMap(targetWin);
    if (map) {
      for (const mod of map.values()) {
        const candidate = mod?.isInitialized ? mod.publicModule?.exports?.[exportName] : null;
        if (candidate && typeof (candidate as { getState?: unknown }).getState === "function") {
          return candidate as T;
        }
      }
    }
    const hit = requireMetroExport(exportName, targetWin);
    const candidate = hit?.exports?.[exportName];
    if (candidate && typeof (candidate as { getState?: unknown }).getState === "function") {
      return candidate as T;
    }
  } catch {
    // Ignore Metro errors
  }
  return null;
}

function mapEntries<T>(
  collection: Map<string, T> | Record<string, T> | undefined | null,
): Array<[string, T]> {
  if (!collection) return [];
  if (collection instanceof Map) return Array.from(collection.entries());
  if (typeof collection === "object") return Object.entries(collection);
  return [];
}

export function extractWorkspaceLabelsFromStores(input: {
  win?: MinimalWindow | null;
  workspaceId: string;
  sessionStore?: SessionStoreLike | null;
  labelsStore?: WorkspaceLabelsStoreLike | null;
}): {
  serverId: string | null;
  assignedLabels: string[];
  catalogByKey: Map<string, WorkspaceLabelEntry>;
  storeAvailable: boolean;
  labelStoreAvailable: boolean;
} {
  const cleanWsId = normalizeWorkspaceIdClean(input.workspaceId);
  const sessionStore =
    input.sessionStore ?? findMetroExport<SessionStoreLike>("useSessionStore", input.win);
  const labelsStore =
    input.labelsStore ??
    findMetroExport<WorkspaceLabelsStoreLike>("useWorkspaceLabels", input.win);

  let serverId: string | null = null;
  let assignedLabels: string[] = [];

  if (sessionStore && cleanWsId) {
    try {
      const sessions = sessionStore.getState()?.sessions ?? {};
      for (const [srvId, sess] of Object.entries(sessions)) {
        if (!sess) continue;
        let wsRec: SessionStoreWorkspaceRecord | undefined;
        if (sess.workspaces instanceof Map) {
          wsRec =
            sess.workspaces.get(cleanWsId) ??
            sess.workspaces.get(input.workspaceId);
        } else if (sess.workspaces && typeof sess.workspaces === "object") {
          wsRec =
            sess.workspaces[cleanWsId] ??
            sess.workspaces[input.workspaceId];
        }
        if (!wsRec) {
          for (const [key, candidate] of mapEntries(sess.workspaces)) {
            const candidateId = normalizeWorkspaceIdClean(
              typeof candidate?.id === "string" ? candidate.id : key,
            );
            if (candidateId === cleanWsId) {
              wsRec = candidate;
              break;
            }
          }
        }
        if (wsRec) {
          serverId = srvId;
          if (Array.isArray(wsRec.labels)) {
            assignedLabels = wsRec.labels
              .map((v) => (typeof v === "string" ? v.trim() : ""))
              .filter(Boolean);
          }
          break;
        }
      }
    } catch {
      // Ignore store read errors
    }
  }

  const catalogByKey = new Map<string, WorkspaceLabelEntry>();
  if (labelsStore) {
    try {
      const hosts = labelsStore.getState()?.hosts ?? {};
      const hostList: WorkspaceLabelsHostRecord[] = [];
      if (serverId && hosts[serverId]) {
        hostList.push(hosts[serverId]);
      }
      for (const [hId, hRec] of Object.entries(hosts)) {
        if (hId !== serverId && hRec) hostList.push(hRec);
      }
      for (const host of hostList) {
        for (const item of host?.labels ?? []) {
          const name = typeof item?.name === "string" ? item.name.trim() : "";
          if (!name) continue;
          const key = name.toLowerCase();
          if (!catalogByKey.has(key)) {
            catalogByKey.set(key, {
              name,
              color: normalizeLabelColor(item?.color, name),
            });
          }
        }
      }
    } catch {
      // Ignore labels store read errors
    }
  }

  return {
    serverId,
    assignedLabels,
    catalogByKey,
    storeAvailable: Boolean(sessionStore),
    labelStoreAvailable: Boolean(labelsStore),
  };
}

export function resolveHeaderLabelChips(input: {
  assignedLabels: string[];
  catalogByKey: Map<string, WorkspaceLabelEntry>;
  colorScheme: "light" | "dark";
}): ResolvedHeaderLabelChip[] {
  const seen = new Set<string>();
  const chips: ResolvedHeaderLabelChip[] = [];
  for (const rawName of input.assignedLabels) {
    const name = rawName.trim();
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const catalogHit = input.catalogByKey.get(key);
    const color = catalogHit?.color ?? derivePaseoIdentityColorName(name);
    const baseHex = PASEO_IDENTITY_BG_HEX[color] ?? PASEO_IDENTITY_BG_HEX.violet;
    const fgHex =
      input.colorScheme === "light"
        ? PASEO_IDENTITY_FG_LIGHT_HEX[color] ?? PASEO_IDENTITY_FG_LIGHT_HEX.violet
        : PASEO_IDENTITY_FG_DARK_HEX[color] ?? PASEO_IDENTITY_FG_DARK_HEX.violet;
    chips.push({
      name: catalogHit?.name ?? name,
      color,
      bgHex: `${baseHex}1a`,
      hoverBgHex: `${baseHex}2e`,
      fgHex,
    });
  }
  return chips;
}

function ensureHeaderLabelsStyleTag(doc: MinimalDocument): void {
  const existing = doc.querySelector?.(`#${HEADER_LABELS_STYLE_ID}`);
  if (existing) return;
  const styleEl = doc.createElement("style");
  styleEl.setAttribute?.("id", HEADER_LABELS_STYLE_ID);
  (styleEl as unknown as { id?: string }).id = HEADER_LABELS_STYLE_ID;
  styleEl.textContent = `
[data-testid="${HEADER_LABELS_CONTAINER_TESTID}"] {
  display: inline-flex;
  flex-direction: row;
  align-items: center;
  gap: 4px;
  min-width: 0;
  flex-shrink: 1;
  max-width: min(420px, 45vw);
  overflow-x: auto;
  overflow-y: hidden;
  scrollbar-width: none;
  vertical-align: middle;
}
[data-testid="${HEADER_LABELS_CONTAINER_TESTID}"]::-webkit-scrollbar {
  display: none;
}
[data-testid^="workspace-header-label-chip-"] {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  min-width: 0;
  max-width: 140px;
  padding: 1px 6px;
  border-radius: 9999px;
  font-size: 12px;
  line-height: 16px;
  font-weight: 500;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  cursor: pointer;
  user-select: none;
  transition: background-color 120ms ease, opacity 120ms ease;
  background-color: var(--paseo-label-bg);
  color: var(--paseo-label-fg);
}
[data-testid^="workspace-header-label-chip-"]:hover,
[data-testid^="workspace-header-label-chip-"]:focus-visible {
  background-color: var(--paseo-label-bg-hover);
  outline: none;
}
@media (max-width: 767px) {
  [data-testid="${HEADER_LABELS_CONTAINER_TESTID}"] {
    display: flex;
    flex-wrap: wrap;
    max-width: 100%;
    overflow-x: visible;
    margin-top: 2px;
    margin-bottom: 1px;
  }
}
`;
  const host = doc.head ?? doc.body ?? doc.documentElement;
  host?.appendChild?.(styleEl);
}

function removeStaleContainersOutside(
  doc: MinimalDocument,
  activeParent: MinimalElement | null,
): void {
  const all = doc.querySelectorAll?.(`[data-testid="${HEADER_LABELS_CONTAINER_TESTID}"]`);
  if (!all) return;
  for (let i = 0; i < all.length; i += 1) {
    const el = all[i];
    if (!el) continue;
    if (!activeParent || el.parentElement !== activeParent) {
      el.remove?.();
    }
  }
}

export function getHeaderLabelsStatus(): HeaderLabelsStatusSnapshot {
  if (activeBridge) return activeBridge.getStatus();
  return {
    installed: false,
    enabled: readHeaderLabelsPreferences().enabled,
    storeAvailable: false,
    labelStoreAvailable: false,
    activeWorkspaceId: null,
    activeServerId: null,
    assignedLabels: [],
    resolvedChips: [],
    catalogCount: 0,
    renderCount: 0,
    lastRenderAt: null,
  };
}

export function runHeaderLabelsSelfTest(): HeaderLabelsSelfTestResult {
  if (activeBridge) return activeBridge.runSelfTest();
  return {
    ok: false,
    headerTitleFound: false,
    containerMounted: false,
    activeWorkspaceId: null,
    chipCount: 0,
    themeColorScheme: "dark",
    summary: "Header labels observer is not installed yet.",
  };
}

export function installHeaderLabels(
  options: InstallHeaderLabelsOptions = {},
): () => void {
  const win = resolveExplicitWebWindow<MinimalWindow>(options.win);
  const doc = options.doc ?? win?.document ?? null;
  if (!win || !doc) return () => {};

  if (activeBridge) {
    activeBridge.dispose();
  }

  const storage = getSafeStorage(options.storage, win);
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let resizeFollowUpTimer: ReturnType<typeof setTimeout> | null = null;
  let storePollTimer: VisibilityAwareIntervalHandle | null = null;
  let unsubscribeSessionStore: (() => void) | null = null;
  let unsubscribeLabelsStore: (() => void) | null = null;
  let boundSessionStore: SessionStoreLike | null = null;
  let boundLabelsStore: WorkspaceLabelsStoreLike | null = null;

  const catalogFallbackMap = new Map<string, WorkspaceLabelEntry>();
  const optimisticSnapshots = new Map<
    string,
    { assignedLabels: string[]; storeSnapshotKey: string; atMs: number }
  >();
  const lastFetchedAtByWs = new Map<string, number>();
  const inFlightFetchByWs = new Set<string>();

  let lastStatus: HeaderLabelsStatusSnapshot = {
    installed: true,
    enabled: readHeaderLabelsPreferences(storage, win).enabled,
    storeAvailable: false,
    labelStoreAvailable: false,
    activeWorkspaceId: null,
    activeServerId: null,
    assignedLabels: [],
    resolvedChips: [],
    catalogCount: 0,
    renderCount: 0,
    lastRenderAt: null,
  };

  const ingestCatalog = (entries?: WorkspaceLabelEntry[]) => {
    if (!entries) return;
    for (const entry of entries) {
      const name = entry.name?.trim();
      if (!name) continue;
      catalogFallbackMap.set(name.toLowerCase(), {
        name,
        color: normalizeLabelColor(entry.color, name),
      });
    }
  };

  const triggerOpenLabels = (ev: unknown) => {
    const e = ev as { preventDefault?: () => void; stopPropagation?: () => void };
    e?.preventDefault?.();
    e?.stopPropagation?.();
    void options.onOpenLabelsBar?.();
  };

  const bindStoresIfReady = () => {
    if (disposed) return;
    let newlyBound = false;
    if (!boundSessionStore) {
      const sStore = findMetroExport<SessionStoreLike>("useSessionStore", win);
      if (sStore) {
        boundSessionStore = sStore;
        newlyBound = true;
        if (typeof sStore.subscribe === "function") {
          unsubscribeSessionStore = sStore.subscribe(() => {
            scheduleReconcile();
          });
        }
      }
    }
    if (!boundLabelsStore) {
      const lStore = findMetroExport<WorkspaceLabelsStoreLike>("useWorkspaceLabels", win);
      if (lStore) {
        boundLabelsStore = lStore;
        newlyBound = true;
        if (typeof lStore.subscribe === "function") {
          unsubscribeLabelsStore = lStore.subscribe(() => {
            scheduleReconcile();
          });
        }
      }
    }
    if (boundSessionStore && boundLabelsStore && storePollTimer !== null) {
      storePollTimer.stop();
      storePollTimer = null;
    }
    if (newlyBound) {
      scheduleReconcile();
    }
  };

  const maybeFetchFallback = (workspaceId: string) => {
    if (!options.onFetchWorkspaceLabels || !workspaceId) return;
    const now = Date.now();
    if (inFlightFetchByWs.has(workspaceId)) return;
    const lastAt = lastFetchedAtByWs.get(workspaceId) ?? 0;
    if (now - lastAt < RPC_FETCH_COOLDOWN_MS) return;

    inFlightFetchByWs.add(workspaceId);
    lastFetchedAtByWs.set(workspaceId, now);
    void Promise.resolve(options.onFetchWorkspaceLabels(workspaceId))
      .then((res) => {
        inFlightFetchByWs.delete(workspaceId);
        if (disposed || !res) return;
        const cleanWs = normalizeWorkspaceIdClean(res.workspaceId || workspaceId);
        ingestCatalog(res.catalog);
        if (cleanWs) {
          const currentStore = extractWorkspaceLabelsFromStores({
            win,
            workspaceId: cleanWs,
            sessionStore: boundSessionStore,
            labelsStore: boundLabelsStore,
          });
          optimisticSnapshots.set(cleanWs, {
            assignedLabels: [...res.assignedLabels],
            storeSnapshotKey: currentStore.assignedLabels.join("\0"),
            atMs: Date.now(),
          });
        }
        reconcileNow();
      })
      .catch(() => {
        inFlightFetchByWs.delete(workspaceId);
      });
  };

  const reconcileNow = (): boolean => {
    if (disposed) return false;
    bindStoresIfReady();

    const prefs = readHeaderLabelsPreferences(storage, win);
    const headerTitleEl = findVisibleWorkspaceHeaderTitle(doc, win);
    if (!prefs.enabled || !headerTitleEl || !headerTitleEl.parentElement) {
      removeStaleContainersOutside(doc, null);
      lastStatus = {
        ...lastStatus,
        enabled: prefs.enabled,
        storeAvailable: Boolean(boundSessionStore),
        labelStoreAvailable: Boolean(boundLabelsStore),
        assignedLabels: [],
        resolvedChips: [],
      };
      return false;
    }

    const parent = headerTitleEl.parentElement;
    removeStaleContainersOutside(doc, parent);

    const activeWsId = resolveHeaderWorkspaceId(
      doc,
      win,
      options.getFallbackWorkspaceId?.(),
    );
    const cleanWsId = normalizeWorkspaceIdClean(activeWsId);

    const storeData = extractWorkspaceLabelsFromStores({
      win,
      workspaceId: cleanWsId,
      sessionStore: boundSessionStore,
      labelsStore: boundLabelsStore,
    });

    // Merge catalog fallback + store catalog (store catalog wins)
    const mergedCatalog = new Map<string, WorkspaceLabelEntry>(catalogFallbackMap);
    for (const [k, v] of storeData.catalogByKey.entries()) {
      mergedCatalog.set(k, v);
    }

    let assignedLabels = storeData.assignedLabels;
    const storeKey = assignedLabels.join("\0");
    const optimistic = cleanWsId ? optimisticSnapshots.get(cleanWsId) : undefined;
    if (optimistic) {
      const age = Date.now() - optimistic.atMs;
      if (storeData.storeAvailable && storeKey !== optimistic.storeSnapshotKey) {
        // Store updated after optimistic snapshot -> live store wins immediately
        optimisticSnapshots.delete(cleanWsId);
      } else if (!storeData.storeAvailable || age < OPTIMISTIC_SNAPSHOT_TTL_MS) {
        assignedLabels = optimistic.assignedLabels;
      } else {
        optimisticSnapshots.delete(cleanWsId);
      }
    }

    // If Metro stores aren't ready yet or catalog is missing while workspace has labels, fetch once
    if (
      cleanWsId &&
      (!storeData.storeAvailable ||
        (assignedLabels.length > 0 && mergedCatalog.size === 0))
    ) {
      maybeFetchFallback(cleanWsId);
    }

    const theme = resolveActivePaseoTheme(doc as unknown as Document, win as unknown as Window);
    const chips = resolveHeaderLabelChips({
      assignedLabels,
      catalogByKey: mergedCatalog,
      colorScheme: theme.colorScheme,
    });

    const existingContainer =
      parent.querySelector?.(`[data-testid="${HEADER_LABELS_CONTAINER_TESTID}"]`) ?? null;

    if (chips.length === 0) {
      if (existingContainer) {
        existingContainer.remove?.();
      }
      lastStatus = {
        ...lastStatus,
        enabled: true,
        storeAvailable: storeData.storeAvailable,
        labelStoreAvailable: storeData.labelStoreAvailable,
        activeWorkspaceId: cleanWsId || null,
        activeServerId: storeData.serverId,
        assignedLabels: [],
        resolvedChips: [],
        catalogCount: mergedCatalog.size,
      };
      return false;
    }

    ensureHeaderLabelsStyleTag(doc);
    const zh = isZhLocale(options.getLocale?.());
    const sig = `${cleanWsId}|${theme.name}|${theme.colorScheme}|${zh ? "zh" : "en"}|${chips
      .map((c) => `${c.name}:${c.color}`)
      .join(",")}`;

    let container = existingContainer;
    if (!container) {
      container = doc.createElement("div");
      container.setAttribute?.("data-testid", HEADER_LABELS_CONTAINER_TESTID);
      container.setAttribute?.("role", "group");
      if (parent.insertBefore) {
        parent.insertBefore(container, headerTitleEl.nextSibling ?? null);
      } else {
        parent.appendChild?.(container);
      }
    } else if (headerTitleEl.nextSibling !== container && parent.insertBefore) {
      parent.insertBefore(container, headerTitleEl.nextSibling ?? null);
    }

    if (container.getAttribute?.("data-finder-header-labels-sig") !== sig) {
      container.setAttribute?.("data-finder-header-labels-sig", sig);
      if (cleanWsId) {
        container.setAttribute?.("data-workspace-id", cleanWsId);
      }
      container.setAttribute?.(
        "aria-label",
        zh ? "工作区标签" : "Workspace labels",
      );

      if (typeof (container as unknown as { replaceChildren?: () => void }).replaceChildren === "function") {
        (container as unknown as { replaceChildren: () => void }).replaceChildren();
      } else if (Array.isArray(container.children)) {
        (container.children as MinimalElement[]).length = 0;
      }

      for (const chip of chips) {
        const chipEl = doc.createElement("span");
        chipEl.setAttribute?.("data-testid", `workspace-header-label-chip-${chip.name}`);
        chipEl.setAttribute?.("data-label-color", chip.color);
        chipEl.setAttribute?.("role", "button");
        chipEl.setAttribute?.("tabindex", "0");
        chipEl.setAttribute?.(
          "title",
          zh
            ? `${chip.name} · 点击管理标签`
            : `${chip.name} · Click to manage labels`,
        );
        chipEl.setAttribute?.(
          "aria-label",
          zh
            ? `标签 ${chip.name}，点击管理标签`
            : `Label ${chip.name}, click to manage labels`,
        );
        chipEl.textContent = chip.name;
        if (chipEl.style) {
          const domStyle = chipEl.style as unknown as {
            setProperty?: (name: string, val: string) => void;
          };
          domStyle.setProperty?.("--paseo-label-bg", chip.bgHex);
          domStyle.setProperty?.("--paseo-label-bg-hover", chip.hoverBgHex);
          domStyle.setProperty?.("--paseo-label-fg", chip.fgHex);
          chipEl.style.backgroundColor = chip.bgHex;
          chipEl.style.color = chip.fgHex;
        }
        chipEl.addEventListener?.("click", triggerOpenLabels);
        chipEl.addEventListener?.("dblclick", (ev) => {
          (ev as { stopPropagation?: () => void })?.stopPropagation?.();
        });
        chipEl.addEventListener?.("keydown", (ev) => {
          const ke = ev as { key?: string };
          if (ke.key === "Enter" || ke.key === " ") {
            triggerOpenLabels(ev);
          }
        });
        container.appendChild?.(chipEl);
      }

      lastStatus = {
        installed: true,
        enabled: true,
        storeAvailable: storeData.storeAvailable,
        labelStoreAvailable: storeData.labelStoreAvailable,
        activeWorkspaceId: cleanWsId || null,
        activeServerId: storeData.serverId,
        assignedLabels: chips.map((c) => c.name),
        resolvedChips: chips,
        catalogCount: mergedCatalog.size,
        renderCount: lastStatus.renderCount + 1,
        lastRenderAt: new Date().toISOString(),
      };
    }

    return true;
  };

  const scheduleReconcile = () => {
    if (disposed || timer !== null) return;
    timer = setTimeout(() => {
      timer = null;
      reconcileNow();
    }, RECONCILE_DEBOUNCE_MS);
  };

  bindStoresIfReady();
  if (!boundSessionStore || !boundLabelsStore) {
    let attempts = 0;
    storePollTimer = createVisibilityAwareInterval(
      "header-labels:store-boot",
      () => {
        attempts += 1;
        bindStoresIfReady();
        if ((boundSessionStore && boundLabelsStore) || attempts >= 40) {
          if (storePollTimer !== null) {
            storePollTimer.stop();
            storePollTimer = null;
          }
        }
      },
      250,
      {
        doc,
        win,
        runWhenHidden: true,
        shouldRun: () => !disposed && (!boundSessionStore || !boundLabelsStore),
      },
    );
  }

  const domSub = subscribeDomMutations(
    "header-labels",
    (ctx) => {
      if (ctx.fromVisibilityCatchup || ctx.truncated) {
        scheduleReconcile();
        return;
      }
      // Ignore mutations inside our own labels container to avoid self-triggering loops
      let relevant = false;
      for (const m of ctx.records) {
        const targetEl = m.target as MinimalElement | null;
        const tid = targetEl?.getAttribute?.("data-testid") ?? "";
        if (
          tid === HEADER_LABELS_CONTAINER_TESTID ||
          tid.startsWith("workspace-header-label-chip-")
        ) {
          continue;
        }
        if (targetEl?.closest?.(`[data-testid="${HEADER_LABELS_CONTAINER_TESTID}"]`)) {
          continue;
        }
        relevant = true;
        break;
      }
      if (relevant) scheduleReconcile();
    },
    {
      doc,
      win,
      attributeFilter: ["aria-selected", "aria-hidden", "data-testid"],
      ignoreSelectors: '[data-testid="agent-timeline"],[data-testid="agent-composer"]',
      minIntervalMs: 120,
    },
  );

  const onHeaderLabelsEvent = (ev: unknown) => {
    const detail = (ev as { detail?: Partial<HeaderLabelsSnapshotPayload> } | null)?.detail;
    if (detail?.workspaceId && Array.isArray(detail.assignedLabels)) {
      const cleanWs = normalizeWorkspaceIdClean(detail.workspaceId);
      ingestCatalog(detail.catalog);
      if (cleanWs) {
        const currentStore = extractWorkspaceLabelsFromStores({
          win,
          workspaceId: cleanWs,
          sessionStore: boundSessionStore,
          labelsStore: boundLabelsStore,
        });
        optimisticSnapshots.set(cleanWs, {
          assignedLabels: [...detail.assignedLabels],
          storeSnapshotKey: currentStore.assignedLabels.join("\0"),
          atMs: Date.now(),
        });
      }
    }
    scheduleReconcile();
  };

  const onRouteOrFocus = () => {
    scheduleReconcile();
    if (resizeFollowUpTimer !== null) clearTimeout(resizeFollowUpTimer);
    resizeFollowUpTimer = setTimeout(() => {
      resizeFollowUpTimer = null;
      if (!disposed) reconcileNow();
    }, 180);
  };
  win.addEventListener?.(HEADER_LABELS_EVENT, onHeaderLabelsEvent);
  win.addEventListener?.("popstate", onRouteOrFocus);
  win.addEventListener?.("hashchange", onRouteOrFocus);
  win.addEventListener?.("resize", onRouteOrFocus);

  reconcileNow();

  const dispose = () => {
    disposed = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (resizeFollowUpTimer !== null) {
      clearTimeout(resizeFollowUpTimer);
      resizeFollowUpTimer = null;
    }
    if (storePollTimer !== null) {
      storePollTimer.stop();
      storePollTimer = null;
    }
    unsubscribeSessionStore?.();
    unsubscribeSessionStore = null;
    unsubscribeLabelsStore?.();
    unsubscribeLabelsStore = null;
    domSub.unsubscribe();
    win.removeEventListener?.(HEADER_LABELS_EVENT, onHeaderLabelsEvent);
    win.removeEventListener?.("popstate", onRouteOrFocus);
    win.removeEventListener?.("hashchange", onRouteOrFocus);
    win.removeEventListener?.("resize", onRouteOrFocus);
    removeStaleContainersOutside(doc, null);
    if (activeBridge?.dispose === dispose) {
      activeBridge = null;
    }
  };

  activeBridge = {
    reconcileNow,
    getStatus: () => ({ ...lastStatus }),
    runSelfTest: () => {
      reconcileNow();
      const headerTitleEl = findVisibleWorkspaceHeaderTitle(doc, win);
      const container = headerTitleEl?.parentElement?.querySelector?.(
        `[data-testid="${HEADER_LABELS_CONTAINER_TESTID}"]`,
      );
      const chips = container?.querySelectorAll?.('[data-testid^="workspace-header-label-chip-"]');
      const chipCount = chips ? chips.length : 0;
      const theme = resolveActivePaseoTheme(doc as unknown as Document, win as unknown as Window);
      const zh = isZhLocale(options.getLocale?.());
      const activeWsId = normalizeWorkspaceIdClean(
        resolveHeaderWorkspaceId(doc, win, options.getFallbackWorkspaceId?.()),
      ) || null;
      const ok = Boolean(headerTitleEl);
      const summary = !headerTitleEl
        ? zh
          ? "当前未打开工作区标题栏"
          : "No visible workspace header title found"
        : chipCount > 0
          ? zh
            ? `已在标题后渲染 ${chipCount} 个标签（${theme.colorScheme} 主题）`
            : `Rendered ${chipCount} label chip(s) after headline title (${theme.colorScheme} theme)`
          : zh
            ? "当前工作区未打标签，标题栏保持纯净"
            : "Current workspace has no labels; header stays clean";
      return {
        ok,
        headerTitleFound: Boolean(headerTitleEl),
        containerMounted: Boolean(container),
        activeWorkspaceId: activeWsId,
        chipCount,
        themeColorScheme: theme.colorScheme,
        summary,
      };
    },
    notifySnapshot: (payload: HeaderLabelsSnapshotPayload) => {
      const cleanWs = normalizeWorkspaceIdClean(payload.workspaceId);
      ingestCatalog(payload.catalog);
      if (cleanWs) {
        const currentStore = extractWorkspaceLabelsFromStores({
          win,
          workspaceId: cleanWs,
          sessionStore: boundSessionStore,
          labelsStore: boundLabelsStore,
        });
        optimisticSnapshots.set(cleanWs, {
          assignedLabels: [...payload.assignedLabels],
          storeSnapshotKey: currentStore.assignedLabels.join("\0"),
          atMs: Date.now(),
        });
      }
      reconcileNow();
    },
    dispose,
  };

  (win as unknown as Record<string, unknown>).__paseoFinderHeaderLabels = {
    status: () => activeBridge?.getStatus() ?? getHeaderLabelsStatus(),
    selfTest: () => activeBridge?.runSelfTest() ?? runHeaderLabelsSelfTest(),
    reconcile: () => activeBridge?.reconcileNow() ?? false,
  };

  return dispose;
}
