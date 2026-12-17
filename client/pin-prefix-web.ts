/// <reference lib="dom" />
import {
  DEFAULT_PIN_PREFIX,
  assertPinTitleBasePreserved,
  computePinSyncedTitle,
  hasPinPrefix,
  normalizePinPrefix,
} from "../shared/pin-prefix";
import {
  createVisibilityAwareInterval,
  type VisibilityAwareIntervalHandle,
} from "./dom-observer-bus";
import {
  getMetroModuleMap,
  requireMetroExport,
  resolveExplicitWebWindow,
  type MetroWindow,
} from "./metro-registry";

export interface PinPrefixPrefs {
  enabled: boolean;
  prefix: string;
}

export interface PinPrefixStateEntry {
  pinned: boolean;
  reconciled: boolean;
  updatedAt: string;
}

export interface PinPrefixReceipt {
  at: string;
  serverId: string;
  workspaceId: string;
  action: "added" | "removed" | "blocked" | "error";
  previousTitle: string;
  nextTitle: string | null;
  reason: "pin-transition" | "initial-backfill" | "manual-sync" | "unpin-transition";
  ok: boolean;
  detail?: string;
}

export interface PinPrefixInspectedItem {
  serverId: string;
  workspaceId: string;
  title: string;
  pinned: boolean;
  hasPrefix: boolean;
  proposedTitle: string | null;
}

export interface PinPrefixStatusSnapshot {
  prefs: PinPrefixPrefs;
  installed: boolean;
  storeAvailable: boolean;
  platformGuardActive: boolean;
  storageAvailable: boolean;
  pinnedCount: number;
  withPrefixCount: number;
  missingPrefixCount: number;
  blockedCount: number;
  lastReconciledAt: string | null;
  receipts: PinPrefixReceipt[];
}

export interface PinPrefixSelfTestCheck {
  name: string;
  pass: boolean;
  detail: string;
}

export interface PinPrefixSelfTestResult {
  ok: boolean;
  checks: PinPrefixSelfTestCheck[];
}

export interface SessionStoreWorkspaceLike {
  id?: unknown;
  name?: unknown;
  title?: unknown;
  pinnedAt?: unknown;
  archivedAt?: unknown;
}

export interface SessionStoreAgentLike {
  id?: unknown;
  workspaceId?: unknown;
  title?: unknown;
  parentAgentId?: unknown;
}

export interface SessionStoreLike {
  getState(): {
    sessions?: Record<
      string,
      {
        workspaces?: Map<string, SessionStoreWorkspaceLike> | Record<string, SessionStoreWorkspaceLike>;
        agents?: Map<string, SessionStoreAgentLike> | Record<string, SessionStoreAgentLike>;
      }
    >;
  };
  subscribe?(listener: () => void): () => void;
}

export interface PinPrefixStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export interface PinTitleApplyContext {
  serverId: string;
  workspaceId: string;
  pinned: boolean;
  previousTitle: string;
  nextTitle: string | null;
  reason: PinPrefixReceipt["reason"];
}

export interface PinPrefixInFlightEntry {
  nextTitle: string | null;
  pinned?: boolean;
  atMs: number;
}

interface PinPrefixPendingOp {
  key: string;
  action: "added" | "removed";
  ctx: PinTitleApplyContext;
}

export const PIN_PREFIX_PREFS_STORAGE_KEY = "paseo:finder-plugin:pin-prefix-prefs";
export const PIN_PREFIX_STATE_STORAGE_KEY = "paseo:finder-plugin:pin-prefix-state";
export const PIN_PREFIX_RECEIPTS_STORAGE_KEY = "paseo:finder-plugin:pin-prefix-receipts";
export const PIN_PREFIX_EVENT = "paseo-finder:pin-prefix-updated";
export const DEFAULT_PIN_PREFIX_PREFS: PinPrefixPrefs = {
  enabled: true,
  prefix: DEFAULT_PIN_PREFIX,
};

const MAX_RECEIPTS = 15;
const IN_FLIGHT_TTL_MS = 8000;
const RECONCILE_THROTTLE_MS = 80;
const GLOBAL_BRIDGE_KEY = "__paseoFinderPinPrefix";

let activeBridgeHandle: {
  reconcileNow: (forceBackfill?: boolean) => Promise<{ updated: number; checked: number }>;
  inspect: () => {
    pinnedCount: number;
    withPrefixCount: number;
    missingPrefixCount: number;
    items: PinPrefixInspectedItem[];
  };
  getStatus: () => PinPrefixStatusSnapshot;
  dispose: () => void;
} | null = null;

function getSafeStorage(storage?: PinPrefixStorageLike | null): PinPrefixStorageLike | null {
  if (storage === null) return null;
  if (storage) return storage;
  const webWin = resolveExplicitWebWindow<Window>(undefined);
  try {
    if (webWin && webWin.localStorage) {
      return webWin.localStorage;
    }
  } catch {
    // Ignore storage access errors
  }
  return null;
}

function dispatchPinPrefixEvent(win?: Window | null): void {
  const target = resolveExplicitWebWindow<Window>(win);
  if (!target || typeof target.dispatchEvent !== "function" || typeof CustomEvent === "undefined") {
    return;
  }
  try {
    target.dispatchEvent(new CustomEvent(PIN_PREFIX_EVENT));
  } catch {
    // Ignore dispatch errors
  }
}

export function readPinPrefixPrefs(storage?: PinPrefixStorageLike | null): PinPrefixPrefs {
  const store = getSafeStorage(storage);
  if (!store) return { ...DEFAULT_PIN_PREFIX_PREFS };
  try {
    const raw = store.getItem(PIN_PREFIX_PREFS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_PIN_PREFIX_PREFS };
    const parsed = JSON.parse(raw) as Partial<PinPrefixPrefs>;
    return {
      enabled: parsed.enabled !== false,
      prefix: normalizePinPrefix(typeof parsed.prefix === "string" ? parsed.prefix : DEFAULT_PIN_PREFIX),
    };
  } catch {
    return { ...DEFAULT_PIN_PREFIX_PREFS };
  }
}

export function syncPinPrefixPrefs(
  partial: Partial<PinPrefixPrefs>,
  storage?: PinPrefixStorageLike | null,
  win?: Window | null,
): PinPrefixPrefs {
  const store = getSafeStorage(storage);
  const existing = readPinPrefixPrefs(store);
  const next: PinPrefixPrefs = {
    enabled: partial.enabled ?? existing.enabled,
    prefix:
      partial.prefix !== undefined
        ? normalizePinPrefix(partial.prefix)
        : existing.prefix,
  };
  if (store) {
    try {
      store.setItem(PIN_PREFIX_PREFS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Ignore storage write errors
    }
  }
  dispatchPinPrefixEvent(win);
  if (activeBridgeHandle && next.enabled) {
    void activeBridgeHandle.reconcileNow(false);
  }
  return next;
}

export function readPinPrefixState(
  storage?: PinPrefixStorageLike | null,
): Record<string, PinPrefixStateEntry> {
  const store = getSafeStorage(storage);
  if (!store) return {};
  try {
    const raw = store.getItem(PIN_PREFIX_STATE_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, PinPrefixStateEntry>;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function writePinPrefixState(
  state: Record<string, PinPrefixStateEntry>,
  storage?: PinPrefixStorageLike | null,
): void {
  const store = getSafeStorage(storage);
  if (!store) return;
  try {
    store.setItem(PIN_PREFIX_STATE_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage write errors
  }
}

export function readPinPrefixReceipts(storage?: PinPrefixStorageLike | null): PinPrefixReceipt[] {
  const store = getSafeStorage(storage);
  if (!store) return [];
  try {
    const raw = store.getItem(PIN_PREFIX_RECEIPTS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as PinPrefixReceipt[];
    return Array.isArray(parsed) ? parsed.slice(0, MAX_RECEIPTS) : [];
  } catch {
    return [];
  }
}

export function recordPinPrefixReceipt(
  receipt: PinPrefixReceipt,
  storage?: PinPrefixStorageLike | null,
  win?: Window | null,
): PinPrefixReceipt[] {
  const store = getSafeStorage(storage);
  const next = [receipt, ...readPinPrefixReceipts(store)].slice(0, MAX_RECEIPTS);
  if (store) {
    try {
      store.setItem(PIN_PREFIX_RECEIPTS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Ignore storage write errors
    }
  }
  dispatchPinPrefixEvent(win);
  return next;
}

export function findPaseoSessionStore(win?: MetroWindow | null): SessionStoreLike | null {
  const targetWin = resolveExplicitWebWindow<MetroWindow>(win);
  if (!targetWin) return null;

  const map = getMetroModuleMap(targetWin);
  if (map) {
    for (const mod of map.values()) {
      const candidate = mod?.isInitialized ? mod.publicModule?.exports?.useSessionStore : null;
      if (candidate && typeof (candidate as SessionStoreLike).getState === "function") {
        return candidate as SessionStoreLike;
      }
    }
  }

  const hit = requireMetroExport("useSessionStore", targetWin);
  const candidate = hit?.exports?.useSessionStore;
  if (candidate && typeof (candidate as SessionStoreLike).getState === "function") {
    return candidate as SessionStoreLike;
  }
  return null;
}

function mapValues<T>(value: unknown): T[] {
  if (value instanceof Map) return Array.from(value.values()) as T[];
  if (value && typeof value === "object") return Object.values(value) as T[];
  return [];
}

function lookupWorkspaceInSession(
  workspaces: Map<string, SessionStoreWorkspaceLike> | Record<string, SessionStoreWorkspaceLike> | undefined,
  workspaceId: string,
): SessionStoreWorkspaceLike | null {
  if (!workspaces) return null;
  if (workspaces instanceof Map) {
    const direct = workspaces.get(workspaceId);
    if (direct && String(direct.id ?? "").trim() === workspaceId) return direct;
    for (const ws of workspaces.values()) {
      if (String(ws?.id ?? "").trim() === workspaceId) return ws;
    }
    return null;
  }
  if (typeof workspaces === "object") {
    const direct = (workspaces as Record<string, SessionStoreWorkspaceLike>)[workspaceId];
    if (direct && String(direct.id ?? "").trim() === workspaceId) return direct;
    for (const ws of Object.values(workspaces)) {
      if (String(ws?.id ?? "").trim() === workspaceId) return ws;
    }
  }
  return null;
}

function resolveWorkspaceDisplayTitle(
  ws: SessionStoreWorkspaceLike,
  agents: SessionStoreAgentLike[],
): string {
  const explicitTitle = typeof ws.title === "string" ? ws.title.trim() : "";
  if (explicitTitle) return explicitTitle;
  const wsName = typeof ws.name === "string" ? ws.name.trim() : "";
  if (wsName && wsName !== "main") return wsName;
  const wsId = String(ws.id ?? "").trim();
  if (wsId) {
    const primaryAgent =
      agents.find((a) => String(a.workspaceId ?? "").trim() === wsId && !a.parentAgentId && typeof a.title === "string" && a.title.trim()) ??
      agents.find((a) => String(a.workspaceId ?? "").trim() === wsId && typeof a.title === "string" && a.title.trim());
    if (primaryAgent && typeof primaryAgent.title === "string") {
      return primaryAgent.title.trim();
    }
  }
  return "";
}

export function inspectSessionStorePinnedWorkspaces(
  store: SessionStoreLike | null,
  prefix: string = DEFAULT_PIN_PREFIX,
): {
  pinnedCount: number;
  withPrefixCount: number;
  missingPrefixCount: number;
  items: PinPrefixInspectedItem[];
} {
  const norm = normalizePinPrefix(prefix);
  const items: PinPrefixInspectedItem[] = [];
  if (!store) {
    return { pinnedCount: 0, withPrefixCount: 0, missingPrefixCount: 0, items };
  }
  const sessions = store.getState()?.sessions ?? {};
  let withPrefixCount = 0;
  let missingPrefixCount = 0;
  for (const [serverId, session] of Object.entries(sessions)) {
    const workspaces = mapValues<SessionStoreWorkspaceLike>(session?.workspaces);
    const agents = mapValues<SessionStoreAgentLike>(session?.agents);
    for (const ws of workspaces) {
      const wsId = String(ws.id ?? "").trim();
      if (!wsId) continue;
      if (!ws.pinnedAt) continue;
      const title = resolveWorkspaceDisplayTitle(ws, agents);
      const has = hasPinPrefix(title, norm);
      if (has) withPrefixCount += 1;
      else missingPrefixCount += 1;
      const sync = computePinSyncedTitle(title, true, norm);
      items.push({
        serverId,
        workspaceId: wsId,
        title,
        pinned: true,
        hasPrefix: has,
        proposedTitle: sync.changed ? sync.nextTitle : title,
      });
    }
  }
  return {
    pinnedCount: items.length,
    withPrefixCount,
    missingPrefixCount,
    items,
  };
}

export interface ReconcilePinOptions {
  store: SessionStoreLike | null;
  storage?: PinPrefixStorageLike | null;
  win?: Window | null;
  prefs?: PinPrefixPrefs;
  forceBackfill?: boolean;
  inFlightWrites?: Map<string, PinPrefixInFlightEntry>;
  onApplyTitle: (ctx: PinTitleApplyContext) => Promise<void> | void;
}

/**
 * Executes a single immutable pending pin-prefix mutation with live re-verification
 * and base-title preservation guard. Kept outside any `for` loop so Hermes `eval()`
 * (which lacks ES6 per-iteration `const`/`let` loop scoping) can never alias bindings
 * across workspaces.
 */
async function executePinPrefixPendingOp(
  op: PinPrefixPendingOp,
  deps: {
    store: SessionStoreLike;
    storage: PinPrefixStorageLike | null;
    win?: Window | null;
    prefix: string;
    inFlight: Map<string, PinPrefixInFlightEntry>;
    onApplyTitle: (ctx: PinTitleApplyContext) => Promise<void> | void;
  },
): Promise<boolean> {
  const { store, storage, win, prefix, inFlight, onApplyTitle } = deps;
  const { key, action, ctx } = op;

  // Guard 1: Mathematical base-title preservation invariant (never write a foreign workspace title).
  const invariant = assertPinTitleBasePreserved(
    ctx.previousTitle,
    ctx.nextTitle,
    ctx.pinned,
    prefix,
  );
  if (!invariant.ok) {
    inFlight.delete(key);
    recordPinPrefixReceipt(
      {
        at: new Date().toISOString(),
        serverId: ctx.serverId,
        workspaceId: ctx.workspaceId,
        action: "blocked",
        previousTitle: ctx.previousTitle,
        nextTitle: ctx.nextTitle,
        reason: ctx.reason,
        ok: false,
        detail: `Invariant blocked write (${invariant.reason ?? "mismatch"}): "${invariant.previousBase}" != "${invariant.nextBase}"`,
      },
      storage,
      win,
    );
    return false;
  }

  // Guard 2: Live store re-verification right before applying (prevents writing after concurrent rename/pin drift).
  const liveSession = store.getState()?.sessions?.[ctx.serverId];
  const liveWs = lookupWorkspaceInSession(liveSession?.workspaces, ctx.workspaceId);
  if (!liveWs) {
    inFlight.delete(key);
    return false;
  }
  const livePinned = Boolean(liveWs.pinnedAt);
  const liveAgents = mapValues<SessionStoreAgentLike>(liveSession?.agents);
  const liveTitle = resolveWorkspaceDisplayTitle(liveWs, liveAgents);
  if (livePinned !== ctx.pinned || liveTitle !== ctx.previousTitle) {
    inFlight.delete(key);
    recordPinPrefixReceipt(
      {
        at: new Date().toISOString(),
        serverId: ctx.serverId,
        workspaceId: ctx.workspaceId,
        action: "blocked",
        previousTitle: ctx.previousTitle,
        nextTitle: ctx.nextTitle,
        reason: ctx.reason,
        ok: false,
        detail: `Live store drifted before write (pinned=${livePinned}, title="${liveTitle}")`,
      },
      storage,
      win,
    );
    return false;
  }

  try {
    await onApplyTitle(ctx);
    recordPinPrefixReceipt(
      {
        at: new Date().toISOString(),
        serverId: ctx.serverId,
        workspaceId: ctx.workspaceId,
        action,
        previousTitle: ctx.previousTitle,
        nextTitle: ctx.nextTitle,
        reason: ctx.reason,
        ok: true,
      },
      storage,
      win,
    );
    return true;
  } catch (err) {
    inFlight.delete(key);
    recordPinPrefixReceipt(
      {
        at: new Date().toISOString(),
        serverId: ctx.serverId,
        workspaceId: ctx.workspaceId,
        action: "error",
        previousTitle: ctx.previousTitle,
        nextTitle: ctx.nextTitle,
        reason: ctx.reason,
        ok: false,
        detail: err instanceof Error ? err.message : String(err),
      },
      storage,
      win,
    );
    return false;
  }
}

export async function reconcilePinTitlePrefixes(
  options: ReconcilePinOptions,
): Promise<{ updated: number; checked: number; blocked?: number }> {
  const { store, storage, win, forceBackfill = false, onApplyTitle } = options;
  if (!store) return { updated: 0, checked: 0, blocked: 0 };

  const safeStorage = getSafeStorage(storage);
  // Without persistent storage (e.g. native mobile or restricted iframe), automatic background
  // reconcile cannot track manual F2 edit immunity (`reconciled: true`), so skip unless forced.
  if (!safeStorage && !forceBackfill) {
    return { updated: 0, checked: 0, blocked: 0 };
  }

  const prefs = options.prefs ?? readPinPrefixPrefs(safeStorage);
  if (!prefs.enabled && !forceBackfill) {
    return { updated: 0, checked: 0, blocked: 0 };
  }

  const inFlight =
    options.inFlightWrites ?? new Map<string, PinPrefixInFlightEntry>();
  const prevState = readPinPrefixState(safeStorage);
  const nextState: Record<string, PinPrefixStateEntry> = { ...prevState };
  let stateChanged = false;

  const sessions = store.getState()?.sessions ?? {};
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  // Pure immutable data records only — NEVER push closures inside `for` loops (Hermes eval safety).
  const pendingOps: PinPrefixPendingOp[] = [];
  let checked = 0;

  for (const [serverId, session] of Object.entries(sessions)) {
    const workspaces = mapValues<SessionStoreWorkspaceLike>(session?.workspaces);
    const agents = mapValues<SessionStoreAgentLike>(session?.agents);

    for (const ws of workspaces) {
      const wsId = String(ws.id ?? "").trim();
      if (!wsId) continue;
      checked += 1;

      const key = `${serverId}:${wsId}`;
      const isPinned = Boolean(ws.pinnedAt);
      const prev = prevState[key];
      const currentTitle = resolveWorkspaceDisplayTitle(ws, agents);
      const inflightEntry = inFlight.get(key);

      if (inflightEntry && nowMs - inflightEntry.atMs < IN_FLIGHT_TTL_MS) {
        if ((currentTitle || null) === (inflightEntry.nextTitle || null)) {
          inFlight.delete(key);
        } else if (!forceBackfill && (inflightEntry.pinned === undefined || inflightEntry.pinned === isPinned)) {
          continue;
        }
      } else if (inflightEntry) {
        inFlight.delete(key);
      }

      if (isPinned) {
        const shouldApply =
          forceBackfill ||
          !prev ||
          !prev.pinned ||
          !prev.reconciled;

        if (!prev || !prev.pinned || !prev.reconciled) {
          nextState[key] = {
            pinned: true,
            reconciled: true,
            updatedAt: nowIso,
          };
          stateChanged = true;
        }

        if (shouldApply && !hasPinPrefix(currentTitle, prefs.prefix)) {
          const sync = computePinSyncedTitle(currentTitle, true, prefs.prefix);
          if (sync.changed) {
            const reason: PinPrefixReceipt["reason"] = forceBackfill
              ? "manual-sync"
              : prev && !prev.pinned
                ? "pin-transition"
                : "initial-backfill";
            inFlight.set(key, { nextTitle: sync.nextTitle, pinned: true, atMs: nowMs });
            pendingOps.push({
              key,
              action: "added",
              ctx: {
                serverId,
                workspaceId: wsId,
                pinned: true,
                previousTitle: currentTitle,
                nextTitle: sync.nextTitle,
                reason,
              },
            });
          }
        }
      } else if (prev?.pinned) {
        delete nextState[key];
        stateChanged = true;

        if (hasPinPrefix(currentTitle, prefs.prefix)) {
          const sync = computePinSyncedTitle(currentTitle, false, prefs.prefix);
          if (sync.changed) {
            inFlight.set(key, { nextTitle: sync.nextTitle, pinned: false, atMs: nowMs });
            pendingOps.push({
              key,
              action: "removed",
              ctx: {
                serverId,
                workspaceId: wsId,
                pinned: false,
                previousTitle: currentTitle,
                nextTitle: sync.nextTitle,
                reason: "unpin-transition",
              },
            });
          }
        }
      }
    }
  }

  if (stateChanged && safeStorage) {
    writePinPrefixState(nextState, safeStorage);
  }

  let appliedCount = 0;
  let blockedCount = 0;
  for (const op of pendingOps) {
    const applied = await executePinPrefixPendingOp(op, {
      store,
      storage: safeStorage,
      win,
      prefix: prefs.prefix,
      inFlight,
      onApplyTitle,
    });
    if (applied) appliedCount += 1;
    else blockedCount += 1;
  }

  return { updated: appliedCount, checked, blocked: blockedCount };
}

export function getPinPrefixStatus(
  winOverride?: Window | null,
  storageOverride?: PinPrefixStorageLike | null,
): PinPrefixStatusSnapshot {
  const win = resolveExplicitWebWindow<Window>(winOverride);
  const storage = getSafeStorage(
    storageOverride !== undefined ? storageOverride : (win?.localStorage ?? null),
  );
  const prefs = readPinPrefixPrefs(storage);
  const store = findPaseoSessionStore(win as unknown as MetroWindow | null);
  const inspected = inspectSessionStorePinnedWorkspaces(store, prefs.prefix);
  const receipts = readPinPrefixReceipts(storage);
  const blockedCount = receipts.filter((r) => r.action === "blocked").length;
  return {
    prefs,
    installed: Boolean(activeBridgeHandle),
    storeAvailable: Boolean(store),
    platformGuardActive: true,
    storageAvailable: Boolean(storage),
    pinnedCount: inspected.pinnedCount,
    withPrefixCount: inspected.withPrefixCount,
    missingPrefixCount: inspected.missingPrefixCount,
    blockedCount,
    lastReconciledAt: receipts[0]?.at ?? null,
    receipts,
  };
}

export function inspectPinnedWorkspacesNow(
  winOverride?: Window | null,
  storageOverride?: PinPrefixStorageLike | null,
) {
  const win = resolveExplicitWebWindow<Window>(winOverride);
  const storage = getSafeStorage(
    storageOverride !== undefined ? storageOverride : (win?.localStorage ?? null),
  );
  const prefs = readPinPrefixPrefs(storage);
  const store = findPaseoSessionStore(win as unknown as MetroWindow | null);
  return inspectSessionStorePinnedWorkspaces(store, prefs.prefix);
}

export async function reconcileAllPinnedNow(): Promise<{ updated: number; checked: number }> {
  if (activeBridgeHandle) {
    return activeBridgeHandle.reconcileNow(true);
  }
  return { updated: 0, checked: 0 };
}

/**
 * Interactive UI & CLI diagnostic self-test verifying all four anti-contamination guards:
 * 1. Explicit `win: null` (native mobile) never installs or binds.
 * 2. Missing persistent storage skips automatic background backfill.
 * 3. Multi-workspace batch reconcile isolates each workspace ID to its own title without
 *    touching trailing unpinned workspaces (Hermes loop-closure regression).
 * 4. Mathematical base-title invariant rejects cross-workspace title mismatches.
 */
export async function runPinPrefixSafetySelfTest(): Promise<PinPrefixSelfTestResult> {
  const checks: PinPrefixSelfTestCheck[] = [];

  // 1. Mobile explicit-null guard
  let mobileCalled = 0;
  const savedHandle = activeBridgeHandle;
  const mobileDispose = installPinTitlePrefixSync({
    win: null,
    onApplyTitle: () => {
      mobileCalled += 1;
    },
  });
  mobileDispose();
  const handleUnchanged = activeBridgeHandle === savedHandle;
  checks.push({
    name: "mobile_win_null_noop",
    pass: mobileCalled === 0 && handleUnchanged,
    detail:
      mobileCalled === 0 && handleUnchanged
        ? "win: null skipped install cleanly"
        : `unexpected mobile install (calls=${mobileCalled}, handleUnchanged=${handleUnchanged})`,
  });

  // 2. No-storage background skip guard
  let statelessWrites = 0;
  const miniStore: SessionStoreLike = {
    getState: () => ({
      sessions: {
        srv_test: {
          workspaces: new Map<string, SessionStoreWorkspaceLike>([
            ["wks_pin_a", { id: "wks_pin_a", title: "VN visa", pinnedAt: "2026-11-24T09:00:00Z" }],
            ["wks_pin_b", { id: "wks_pin_b", title: "BFCM plan", pinnedAt: "2026-11-24T09:05:00Z" }],
            ["wks_unpinned_tail", { id: "wks_unpinned_tail", title: "140w charger search", pinnedAt: null }],
          ]),
        },
      },
    }),
  };
  const statelessRes = await reconcilePinTitlePrefixes({
    store: miniStore,
    storage: null,
    forceBackfill: false,
    onApplyTitle: () => {
      statelessWrites += 1;
    },
  });
  checks.push({
    name: "no_storage_skips_auto_backfill",
    pass: statelessRes.updated === 0 && statelessWrites === 0,
    detail: `updated=${statelessRes.updated}, writes=${statelessWrites}`,
  });

  // 3. Multi-workspace isolation (zero cross-workspace aliasing)
  const mem = new Map<string, string>();
  const memStorage: PinPrefixStorageLike = {
    getItem: (k) => mem.get(k) ?? null,
    setItem: (k, v) => void mem.set(k, v),
  };
  const writes: Array<{ id: string; nextTitle: string | null }> = [];
  await reconcilePinTitlePrefixes({
    store: miniStore,
    storage: memStorage,
    onApplyTitle: (ctx) => {
      writes.push({ id: ctx.workspaceId, nextTitle: ctx.nextTitle });
    },
  });
  const isolationPass =
    writes.length === 2 &&
    writes[0]?.id === "wks_pin_a" &&
    writes[0]?.nextTitle === "[pin] VN visa" &&
    writes[1]?.id === "wks_pin_b" &&
    writes[1]?.nextTitle === "[pin] BFCM plan" &&
    !writes.some((w) => w.id === "wks_unpinned_tail");
  checks.push({
    name: "multi_workspace_isolation",
    pass: isolationPass,
    detail: isolationPass
      ? "2/2 pinned workspaces matched own IDs; trailing unpinned untouched"
      : `unexpected writes: ${JSON.stringify(writes)}`,
  });

  // 4. Mathematical base-title invariant guard
  const badInv = assertPinTitleBasePreserved("140w charger search", "[pin] VN visa", true);
  const goodInv = assertPinTitleBasePreserved("140w charger search", "[pin] 140w charger search", true);
  checks.push({
    name: "base_title_invariant_guard",
    pass: !badInv.ok && badInv.reason === "base_title_mismatch" && goodInv.ok,
    detail: `foreign=${badInv.reason ?? "allowed"}, valid=${goodInv.ok}`,
  });

  return {
    ok: checks.every((c) => c.pass),
    checks,
  };
}

export function installPinTitlePrefixSync(options: {
  win?: Window | null;
  storage?: PinPrefixStorageLike | null;
  onApplyTitle: (ctx: PinTitleApplyContext) => Promise<void> | void;
}): () => void {
  const win = resolveExplicitWebWindow<Window>(options.win);
  if (!win) return () => {};
  const storage = getSafeStorage(
    options.storage !== undefined ? options.storage : (win.localStorage ?? null),
  );
  if (!storage) return () => {};

  if (activeBridgeHandle) {
    activeBridgeHandle.dispose();
  }

  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pollTimer: VisibilityAwareIntervalHandle | null = null;
  let unsubscribeStore: (() => void) | null = null;
  let boundStore: SessionStoreLike | null = null;
  const inFlightWrites = new Map<string, PinPrefixInFlightEntry>();
  let reconcileInFlight: Promise<{ updated: number; checked: number }> | null = null;
  let reconcileQueued = false;
  let reconcileQueuedForce = false;

  const runReconcile = async (forceBackfill = false): Promise<{ updated: number; checked: number }> => {
    if (disposed) return { updated: 0, checked: 0 };
    if (reconcileInFlight) {
      reconcileQueued = true;
      reconcileQueuedForce = reconcileQueuedForce || forceBackfill;
      return reconcileInFlight;
    }

    const execute = async (): Promise<{ updated: number; checked: number }> => {
      let totalUpdated = 0;
      let lastChecked = 0;
      let nextForce = forceBackfill;
      while (!disposed) {
        reconcileQueued = false;
        reconcileQueuedForce = false;
        const store = boundStore ?? findPaseoSessionStore(win as unknown as MetroWindow);
        if (!store) break;
        if (!boundStore) {
          boundStore = store;
          if (typeof store.subscribe === "function") {
            unsubscribeStore = store.subscribe(() => {
              scheduleReconcile();
            });
          }
        }
        const res = await reconcilePinTitlePrefixes({
          store,
          storage,
          win,
          forceBackfill: nextForce,
          inFlightWrites,
          onApplyTitle: options.onApplyTitle,
        });
        totalUpdated += res.updated;
        lastChecked = res.checked;
        if (!reconcileQueued) break;
        nextForce = reconcileQueuedForce;
      }
      return { updated: totalUpdated, checked: lastChecked };
    };

    const promise = execute().finally(() => {
      if (reconcileInFlight === promise) {
        reconcileInFlight = null;
      }
    });
    reconcileInFlight = promise;
    return promise;
  };

  const scheduleReconcile = () => {
    if (disposed || timer !== null) return;
    timer = setTimeout(() => {
      timer = null;
      void runReconcile(false);
    }, RECONCILE_THROTTLE_MS);
  };

  const tryBindStore = () => {
    if (disposed) return;
    const store = findPaseoSessionStore(win as unknown as MetroWindow);
    if (!store) return;
    boundStore = store;
    if (pollTimer !== null) {
      pollTimer.stop();
      pollTimer = null;
    }
    if (typeof store.subscribe === "function") {
      unsubscribeStore = store.subscribe(() => {
        scheduleReconcile();
      });
    }
    void runReconcile(false);
  };

  tryBindStore();
  if (!boundStore) {
    let attempts = 0;
    pollTimer = createVisibilityAwareInterval(
      "pin-prefix:store-boot",
      () => {
        attempts += 1;
        tryBindStore();
        if (boundStore || attempts >= 40) {
          if (pollTimer !== null) {
            pollTimer.stop();
            pollTimer = null;
          }
        }
      },
      250,
      {
        win: win as never,
        runWhenHidden: true,
        shouldRun: () => !disposed && !boundStore,
      },
    );
  }

  const dispose = () => {
    disposed = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (pollTimer !== null) {
      pollTimer.stop();
      pollTimer = null;
    }
    if (unsubscribeStore) {
      unsubscribeStore();
      unsubscribeStore = null;
    }
    if (activeBridgeHandle?.dispose === dispose) {
      activeBridgeHandle = null;
    }
  };

  activeBridgeHandle = {
    reconcileNow: runReconcile,
    inspect: () => inspectPinnedWorkspacesNow(win, storage),
    getStatus: () => getPinPrefixStatus(win, storage),
    dispose,
  };

  (win as unknown as Record<string, unknown>)[GLOBAL_BRIDGE_KEY] = {
    status: () => getPinPrefixStatus(win, storage),
    inspect: () => inspectPinnedWorkspacesNow(win, storage),
    syncAll: () => runReconcile(true),
    reconcileNow: (force?: boolean) => runReconcile(Boolean(force)),
    setPrefs: (partial: Partial<PinPrefixPrefs>) => syncPinPrefixPrefs(partial, storage, win),
    selfTest: () => runPinPrefixSafetySelfTest(),
  };

  return dispose;
}
