/**
 * Window-scoped single-leader election, handover, legacy-peer detection, and
 * stand-down preference for `file-inspector-finder` (Paseo Powerpack, T-196).
 *
 * Paseo 0.21.3 evaluates one client plugin bundle per connected host inside the same
 * JS realm and `document`. This module ensures at most ONE copy per window runs
 * window-global DOM writers (observers, injected styles, listeners, Metro patches)
 * while standby copies keep their official host-scoped Paseo contributions.
 *
 * Election rule (C2 + RA-L2, synchronous & deterministic):
 *   1. `protocol` descending
 *   2. `version` descending (semver)
 *   3. `hostLocality` rank descending ("local"=2 > "unknown"=1 > "remote"=0)
 *   4. `buildId` descending (when both non-empty and differing)
 *   5. `registeredOrder` ascending (first loaded wins)
 *   6. `instanceId` ascending (deterministic tie-break)
 */
import {
  DOM_BUS_PROTOCOL_SYMBOL,
  getDomObserverBusSnapshot,
  getFlapAggregate,
  getFlapClockNowMs,
  recordFlap,
  subscribeFlapEvents,
  type FlapAggregateSnapshot,
} from "./dom-observer-bus";
import { requireMetroExport, resolveExplicitWebWindow } from "./metro-registry";
import { POWERPACK_VERSION, POWERPACK_WINDOW_PROTOCOL } from "../shared/powerpack-protocol";
import {
  sanitizeFlapEvidenceToken,
  sanitizeRegistrationErrorFirstLine,
} from "../shared/flap-report";
import { hasLegacyStyleFingerprint } from "../shared/sidebar-child-sessions";

export const WINDOW_INSTANCES_REGISTRY_KEY = Symbol.for("paseo.powerpack.window-instances.v2");
export const WINDOW_LEADER_FALLBACK_KEY = Symbol.for("paseo.powerpack.window-leader-fallback.v1");
export const POWERPACK_OWNER_SYMBOL = Symbol.for("paseo.powerpack.owner");
export const STAND_DOWN_ON_LEGACY_CONFLICT_STORAGE_KEY =
  "paseo:finder-plugin:stand-down-on-legacy-conflict";

/**
 * D8 (N-H1): Window handles that act as re-install guards for patches which intentionally
 * outlive `stopDomWriters()` (D7). They remain tagged with `POWERPACK_OWNER_SYMBOL` (so they
 * never trigger H1 false positives) and are NEVER deleted on leader stop/dispose so subsequent
 * leaders do not stack extra wrapper layers.
 */
export const PERSISTENT_PATCH_GUARD_HANDLES: Readonly<Record<string, string>> = Object.freeze({
  __paseoFinderTimelineWireSanitizer:
    "Re-install guard for installTimelineWireSanitizer's persistent JSON.parse wrapper (client/web.ts:10681, D7).",
});

const LEGACY_STYLE_IDS_TO_CHECK = ["paseo-finder-sidebar-child-sessions-style"] as const;
const MAX_LEGACY_EVIDENCE = 24;
const LEGACY_FLAP_TTL_MS = 15_000;

export type WindowRole = "leader" | "standby";
export type WindowHostLocality = "local" | "remote" | "unknown";

export function normalizeHostLocality(raw: unknown): WindowHostLocality {
  if (raw === "local" || raw === "remote" || raw === "unknown") return raw;
  return "unknown";
}

function hostLocalityRank(raw: unknown): number {
  if (raw === "local") return 2;
  if (raw === "remote") return 0;
  return 1;
}

/**
 * Classifies whether this bundle's owning host is the local daemon (`"local"`),
 * a remote host (`"remote"`), or not yet resolved (`"unknown"`).
 */
export function classifyHostLocality(
  ownServerId?: string | null,
  localServerId?: string | null,
): WindowHostLocality {
  const own = typeof ownServerId === "string" ? ownServerId.trim() : "";
  if (!own) return "unknown";
  if (own.toLowerCase() === "local") return "local";
  const local = typeof localServerId === "string" ? localServerId.trim() : "";
  if (!local) return "unknown";
  return own === local ? "local" : "remote";
}

export interface WindowLeaderCandidate {
  instanceId: string;
  protocol: number;
  version: string;
  hostLocality?: WindowHostLocality;
  buildId?: string;
  registeredOrder: number;
}

export interface WindowLeaderPeerInfo extends WindowLeaderCandidate {
  role: WindowRole;
}

export interface LegacyPeerState {
  detected: boolean;
  evidence: string[];
  lastSeenAt: number | null;
}

export interface SidebarConflictState {
  mode: "active" | "stood-down";
  since: number | null;
  reason: string | null;
  sightings?: number;
  lastSightingAt?: number | null;
}

export interface SidebarConflictSnapshotLike {
  mode?: string | null;
  since?: number | null;
  reason?: string | null;
  sightings?: number | null;
  lastSightingAt?: number | null;
}

export interface SidebarConflictHandle {
  status?: () => { conflict?: SidebarConflictSnapshotLike | null } | null;
  resumeNow?: () => void;
}

export interface SidebarConflictDisplayModel {
  modeKey: "active" | "stood-down" | "unknown";
  reason: string | null;
  showResumeButton: boolean;
}

/**
 * D10 (N-M2): Missing sidebar conflict state renders as "unknown" (never "active"),
 * and "Resume now" stays available unless the mode is positively known to be "active".
 */
export function resolveSidebarConflictDisplay(
  state: SidebarConflictState | null | undefined,
): SidebarConflictDisplayModel {
  if (state?.mode === "active") {
    return { modeKey: "active", reason: null, showResumeButton: false };
  }
  if (state?.mode === "stood-down") {
    return {
      modeKey: "stood-down",
      reason: state.reason ?? null,
      showResumeButton: true,
    };
  }
  return { modeKey: "unknown", reason: null, showResumeButton: true };
}

export type WindowRegistrationMode =
  | "normal"
  | "fallback-single"
  | "fallback-passive"
  | "unknown";

export interface WindowLeaderFallbackRecord {
  ownerId: string;
  mode: "fallback-single" | "fallback-passive";
  error: string;
  isAlive?: () => boolean;
  stopWriters?: () => void;
  stopFailed?: boolean;
  stopError?: string;
}

export interface PeerFallbackSummary {
  ownerId: string;
  mode: "fallback-single" | "fallback-passive";
  error: string;
  legacyFormat?: boolean;
  stopFailed?: boolean;
  stopError?: string;
}

export interface FlapReporterHealthSnapshot {
  failureCount: number;
  consecutiveFailures: number;
  lastError: string | null;
  lastSuccessAt: number | null;
  lastFailureAt: number | null;
}

export interface RegistrationModeDisplayModel {
  modeKey: WindowRegistrationMode;
  error: string | null;
}

/**
 * M2: Formats window-leader registration mode for Settings. Missing or unrecognized state
 * ALWAYS renders as "unknown" (never "normal").
 */
export function resolveRegistrationModeDisplay(
  status: Pick<WindowLeaderStatus, "registrationMode" | "registrationError"> | null | undefined,
): RegistrationModeDisplayModel {
  if (
    status?.registrationMode === "normal" ||
    status?.registrationMode === "fallback-single" ||
    status?.registrationMode === "fallback-passive"
  ) {
    return {
      modeKey: status.registrationMode,
      error: status.registrationMode === "normal" ? null : status.registrationError ?? null,
    };
  }
  return { modeKey: "unknown", error: null };
}

export interface WindowLeaderStatus {
  instanceId: string | null;
  role: WindowRole;
  registrationMode: WindowRegistrationMode;
  registrationError: string | null;
  peerFallbacks: PeerFallbackSummary[];
  protocol: number;
  version: string;
  buildId: string;
  registered: WindowLeaderPeerInfo[];
  legacyPeerDetected: boolean;
  evidence: string[];
  failedInstallers: string[];
}

export interface WindowStabilityCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface RegisterWindowLeaderOptions {
  win?: Window | null;
  instanceId?: string;
  protocol?: number;
  version?: string;
  hostLocality?: WindowHostLocality;
  buildId?: string;
  isAlive?: () => boolean;
  onRoleChange: (role: WindowRole) => void;
}

export interface WindowLeaderHandle {
  readonly instanceId: string;
  readonly buildId: string;
  getRole(): WindowRole;
  getStatus(): WindowLeaderStatus;
  captureOwnedGlobals(): void;
  setHostLocality(locality: WindowHostLocality): void;
  setSidebarHandle(handle: SidebarConflictHandle | null): void;
  setFailedInstallers(ids: readonly string[]): void;
  probeLegacyPeer(): WindowLeaderStatus;
  dispose(): void;
}

interface OwnedHandleTag {
  instanceId: string;
  protocol: number;
  version: string;
  buildId: string;
}

interface RegisteredWindowInstance extends WindowLeaderCandidate {
  buildId: string;
  currentRole: WindowRole | null;
  onRoleChange: (role: WindowRole) => void;
  isAlive?: () => boolean;
  getFlapAggregate: () => FlapAggregateSnapshot;
  sidebarHandle: SidebarConflictHandle | null;
  failedInstallers: string[];
  preStartGlobals: Map<string, unknown>;
}

export interface SharedWindowInstanceRegistry {
  seq: number;
  currentLeaderId: string | null;
  instances: Map<string, RegisteredWindowInstance>;
  // Retained solely for rollback compatibility with Wave 2 copies that call `.add`/`.has` directly.
  legacyEvidence: Set<string>;
  // Retained solely for rollback compatibility with Wave 2 copies that call `.add`/`.has` directly.
  reportedEvidence: Set<string>;
  preExistingLegacyGlobals: Map<string, unknown>;
  recentLegacyFlaps: Map<string, number>;
  emittedLegacyEvidence: Set<string>;
  lastLegacySeenAt: number | null;
  ownedGlobalsByLeader: Map<string, Map<string, unknown>>;
  listeners: Set<() => void>;
}

let activeBundleInstanceId: string | null = null;
let activeBundleWindow: Window | null = null;
let activeBundleFallbackId: string | null = null;
/**
 * D22 (X2/X3): Module-local mirror of this bundle's own fallback record on `activeBundleWindow`.
 * Preserves accurate `fallback-passive` / `fallback-single` status even if an older build
 * (e.g. the 17:36 landed build) deletes `win[WINDOW_LEADER_FALLBACK_KEY]` wholesale on registration.
 */
let activeBundleFallbackRecord: WindowLeaderFallbackRecord | null = null;
const reporterHealthByWin = new WeakMap<object, FlapReporterHealthSnapshot>();

/**
 * Deterministic 8-hex FNV-1a build hash computed once from bundle/entry source (RA-L2).
 */
export function computeShortBuildHash(source: string): string {
  let hash = 0x811c9dc5;
  const input = String(source ?? "");
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

const DEFAULT_MODULE_BUILD_ID = computeShortBuildHash(
  `${POWERPACK_WINDOW_PROTOCOL}:${POWERPACK_VERSION}:${electLeader.toString()}`,
);

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: Array<number | string>;
}

function parseSemver(raw: string): ParsedSemver {
  const cleaned = String(raw ?? "").trim().replace(/^v/i, "").split("+")[0] ?? "";
  const [core, ...preParts] = cleaned.split("-");
  const nums = (core ?? "").split(".").map((n) => {
    const parsed = Number.parseInt(n, 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  });
  const preStr = preParts.join("-");
  const prerelease = preStr
    ? preStr.split(".").map((part) => (/^\d+$/.test(part) ? Number.parseInt(part, 10) : part))
    : [];
  return {
    major: nums[0] ?? 0,
    minor: nums[1] ?? 0,
    patch: nums[2] ?? 0,
    prerelease,
  };
}

/**
 * Compares two semver strings (`> 0` when `a > b`, `< 0` when `a < b`, `0` when equal).
 */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;

  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;

  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i += 1) {
    const ai = aPre[i];
    const bi = bPre[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    if (ai === bi) continue;
    if (typeof ai === "number" && typeof bi === "number") return ai - bi;
    if (typeof ai === "number") return -1;
    if (typeof bi === "number") return 1;
    return ai < bi ? -1 : 1;
  }
  return 0;
}

/**
 * Pure deterministic leader election per C2 + RA-L2:
 * `protocol` desc -> `version` desc (semver) -> `hostLocality` rank desc ("local"=2 > "unknown"=1 > "remote"=0)
 * -> `buildId` desc -> `registeredOrder` asc -> `instanceId` asc.
 * Omitted/unrecognized `hostLocality` normalizes to `"unknown"` (rank 1) for backward compatibility with older copies.
 * A non-empty `buildId` outranks an empty/missing `buildId` (e.g. a Wave-2 entry at the same version),
 * making this a strict total order across all candidate permutations.
 */
export function electLeader(candidates: readonly WindowLeaderCandidate[]): string | null {
  if (!candidates || candidates.length === 0) return null;
  const valid = candidates.filter(
    (c): c is WindowLeaderCandidate =>
      Boolean(c && typeof c === "object" && typeof c.instanceId === "string" && c.instanceId.length > 0),
  );
  if (valid.length === 0) return null;

  const normProtocol = (c: WindowLeaderCandidate) =>
    typeof c.protocol === "number" && Number.isFinite(c.protocol) ? c.protocol : 0;
  const normVersion = (c: WindowLeaderCandidate) =>
    typeof c.version === "string" ? c.version : "0.0.0";
  const normLocalityRank = (c: WindowLeaderCandidate) => hostLocalityRank(c.hostLocality);
  const normBuild = (c: WindowLeaderCandidate) => (typeof c.buildId === "string" ? c.buildId : "");
  const normOrder = (c: WindowLeaderCandidate) =>
    typeof c.registeredOrder === "number" && Number.isFinite(c.registeredOrder)
      ? c.registeredOrder
      : Number.MAX_SAFE_INTEGER;

  let winner = valid[0];
  for (let i = 1; i < valid.length; i += 1) {
    const cand = valid[i];
    const candProto = normProtocol(cand);
    const winProto = normProtocol(winner);
    if (candProto !== winProto) {
      if (candProto > winProto) winner = cand;
      continue;
    }
    const verCmp = compareSemver(normVersion(cand), normVersion(winner));
    if (verCmp !== 0) {
      if (verCmp > 0) winner = cand;
      continue;
    }
    const candLocRank = normLocalityRank(cand);
    const winLocRank = normLocalityRank(winner);
    if (candLocRank !== winLocRank) {
      if (candLocRank > winLocRank) winner = cand;
      continue;
    }
    const candBuild = normBuild(cand);
    const winnerBuild = normBuild(winner);
    if (candBuild !== winnerBuild) {
      if (candBuild > winnerBuild) winner = cand;
      continue;
    }
    const candOrder = normOrder(cand);
    const winOrder = normOrder(winner);
    if (candOrder !== winOrder) {
      if (candOrder < winOrder) winner = cand;
      continue;
    }
    if (cand.instanceId < winner.instanceId) {
      winner = cand;
    }
  }
  return winner.instanceId;
}

function createFreshRegistry(): SharedWindowInstanceRegistry {
  return {
    seq: 0,
    currentLeaderId: null,
    instances: new Map<string, RegisteredWindowInstance>(),
    // Retained solely for rollback compatibility with Wave 2 copies that call `.add`/`.has` directly.
    legacyEvidence: new Set<string>(),
    // Retained solely for rollback compatibility with Wave 2 copies that call `.add`/`.has` directly.
    reportedEvidence: new Set<string>(),
    preExistingLegacyGlobals: new Map<string, unknown>(),
    recentLegacyFlaps: new Map<string, number>(),
    emittedLegacyEvidence: new Set<string>(),
    lastLegacySeenAt: null,
    ownedGlobalsByLeader: new Map<string, Map<string, unknown>>(),
    listeners: new Set<() => void>(),
  };
}

/**
 * Normalizes a window-persisted registry object created by any plugin version (or partial/corrupt
 * state). Missing or wrong-typed fields are repaired in place (cloning only if frozen/non-writable),
 * extra fields from other versions are preserved untouched, and no input ever throws.
 */
function normalizeRegistry(raw: unknown): SharedWindowInstanceRegistry {
  let target: Record<string, unknown>;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    if (Object.isExtensible(raw) && !Object.isFrozen(raw)) {
      target = raw as Record<string, unknown>;
    } else {
      try {
        target = { ...(raw as Record<string, unknown>) };
      } catch {
        target = {};
      }
    }
  } else {
    target = {};
  }

  const ensureField = (key: keyof SharedWindowInstanceRegistry, fallback: () => unknown) => {
    try {
      target[key] = fallback();
    } catch {
      // Property was non-writable on the existing object: shallow-copy into a fresh mutable object.
      const copy: Record<string, unknown> = {};
      try {
        for (const k of Object.keys(target)) {
          copy[k] = target[k];
        }
      } catch {
        // Ignore exotic proxy enumeration errors
      }
      copy[key] = fallback();
      target = copy;
    }
  };

  if (typeof target.seq !== "number" || !Number.isFinite(target.seq) || target.seq < 0) {
    ensureField("seq", () => 0);
  }
  if (
    target.currentLeaderId !== null &&
    (typeof target.currentLeaderId !== "string" || target.currentLeaderId.length === 0)
  ) {
    ensureField("currentLeaderId", () => null);
  }
  if (!(target.instances instanceof Map)) {
    ensureField("instances", () => new Map<string, RegisteredWindowInstance>());
  }
  if (!(target.legacyEvidence instanceof Set)) {
    ensureField("legacyEvidence", () => new Set<string>());
  }
  if (!(target.reportedEvidence instanceof Set)) {
    ensureField("reportedEvidence", () => new Set<string>());
  }
  if (!(target.preExistingLegacyGlobals instanceof Map)) {
    ensureField("preExistingLegacyGlobals", () => new Map<string, unknown>());
  }
  if (!(target.recentLegacyFlaps instanceof Map)) {
    ensureField("recentLegacyFlaps", () => new Map<string, number>());
  }
  if (!(target.emittedLegacyEvidence instanceof Set)) {
    ensureField("emittedLegacyEvidence", () => new Set<string>());
  }
  if (
    target.lastLegacySeenAt !== null &&
    (typeof target.lastLegacySeenAt !== "number" || !Number.isFinite(target.lastLegacySeenAt))
  ) {
    ensureField("lastLegacySeenAt", () => null);
  }
  if (!(target.ownedGlobalsByLeader instanceof Map)) {
    ensureField("ownedGlobalsByLeader", () => new Map<string, Map<string, unknown>>());
  }
  if (!(target.listeners instanceof Set)) {
    ensureField("listeners", () => new Set<() => void>());
  }

  return target as unknown as SharedWindowInstanceRegistry;
}

export function getOrCreateRegistry(win: Window): SharedWindowInstanceRegistry {
  const bag = win as unknown as Record<symbol, unknown>;
  const existing = bag[WINDOW_INSTANCES_REGISTRY_KEY];
  const reg = existing === undefined ? createFreshRegistry() : normalizeRegistry(existing);
  if (existing !== reg) {
    try {
      bag[WINDOW_INSTANCES_REGISTRY_KEY] = reg;
    } catch {
      // Ignore frozen test windows
    }
  }
  return reg;
}

function getExistingRegistry(win: Window | null | undefined): SharedWindowInstanceRegistry | null {
  if (!win || typeof win !== "object") return null;
  const bag = win as unknown as Record<symbol, unknown>;
  const raw = bag[WINDOW_INSTANCES_REGISTRY_KEY];
  if (!raw || typeof raw !== "object") return null;
  const reg = normalizeRegistry(raw);
  if (raw !== reg) {
    try {
      bag[WINDOW_INSTANCES_REGISTRY_KEY] = reg;
    } catch {
      // Ignore frozen test windows
    }
  }
  return reg;
}

type EntryLiveness = "alive" | "dead" | "unknown";

/**
 * Rule for cross-version entries in `reg.instances` (F6):
 * 1. An entry is electable only if it has a non-empty string `instanceId`, a callable
 *    `onRoleChange` function, AND its liveness is NOT `"dead"`.
 * 2. Liveness (`isAlive`):
 *    - Absent / non-function (e.g. Wave-2 entries): `"alive"` (backward compatible).
 *    - Explicitly returns `false`: `"dead"` (eligible for pruning).
 *    - Throws: `"unknown"` (do NOT prune a potentially live copy on a transient error).
 * 3. Before pruning a dead entry that is still marked as leader, call `onRoleChange("standby")`
 *    best-effort so its writers stop before another leader starts.
 */
function checkEntryLiveness(entry: Partial<RegisteredWindowInstance>): EntryLiveness {
  if (typeof entry.isAlive !== "function") return "alive";
  try {
    return entry.isAlive() === false ? "dead" : "alive";
  } catch {
    return "unknown";
  }
}

function isElectableInstanceEntry(entry: unknown): entry is RegisteredWindowInstance {
  if (!entry || typeof entry !== "object") return false;
  const rec = entry as Partial<RegisteredWindowInstance>;
  return (
    typeof rec.instanceId === "string" &&
    rec.instanceId.length > 0 &&
    typeof rec.onRoleChange === "function" &&
    checkEntryLiveness(rec) !== "dead"
  );
}

function pruneDeadInstances(win: Window, reg: SharedWindowInstanceRegistry): void {
  for (const [id, entry] of Array.from(reg.instances.entries())) {
    if (!entry || typeof entry !== "object") {
      reg.instances.delete(id);
      reg.ownedGlobalsByLeader.delete(id);
      if (reg.currentLeaderId === id) reg.currentLeaderId = null;
      continue;
    }
    if (checkEntryLiveness(entry) === "dead") {
      // F6: only explicit `false` prunes; if this dead entry was still leader, stop it best-effort first.
      if (entry.currentRole === "leader" || reg.currentLeaderId === id) {
        entry.currentRole = "standby";
        entry.sidebarHandle = null;
        if (typeof entry.onRoleChange === "function") {
          try {
            entry.onRoleChange("standby");
          } catch {
            // Isolate dead-leader stop errors
          }
        }
        cleanupOwnedGlobalsForLeader(win, reg, id);
      } else {
        reg.ownedGlobalsByLeader.delete(id);
      }
      reg.instances.delete(id);
      if (reg.currentLeaderId === id) {
        reg.currentLeaderId = null;
      }
    }
  }
}

function isPersistentPatchGuardKey(key: string): boolean {
  return Object.prototype.hasOwnProperty.call(PERSISTENT_PATCH_GUARD_HANDLES, key);
}

function isFallbackEntryAlive(entry: Partial<WindowLeaderFallbackRecord> | null | undefined): boolean {
  if (!entry || typeof entry !== "object") return false;
  if (typeof entry.isAlive !== "function") return true;
  try {
    return entry.isAlive() !== false;
  } catch {
    // F6 consistency: throwing liveness is treated as unknown (kept)
    return true;
  }
}

function getExistingFallbackMap(
  win: Window | null | undefined,
): Map<string, WindowLeaderFallbackRecord> | null {
  if (!win || typeof win !== "object") return null;
  try {
    const raw = (win as unknown as Record<symbol, unknown>)[WINDOW_LEADER_FALLBACK_KEY];
    if (raw instanceof Map) {
      return raw as Map<string, WindowLeaderFallbackRecord>;
    }
  } catch {
    // Ignore exotic window mocks
  }
  return null;
}

function getOrCreateFallbackMap(
  win: Window | null | undefined,
): Map<string, WindowLeaderFallbackRecord> | null {
  if (!win || typeof win !== "object") return null;
  try {
    const bag = win as unknown as Record<symbol, unknown>;
    const raw = bag[WINDOW_LEADER_FALLBACK_KEY];
    if (raw instanceof Map) {
      return raw as Map<string, WindowLeaderFallbackRecord>;
    }
    const map = new Map<string, WindowLeaderFallbackRecord>();
    bag[WINDOW_LEADER_FALLBACK_KEY] = map;
    return map;
  } catch {
    return null;
  }
}

interface LegacyObjectFallbackRecord {
  mode: "fallback-single" | "fallback-passive";
  error: string;
}

/**
 * D22 (X1/X4): Reads the 17:36 build's legacy object-shaped fallback record `{mode, error}`
 * without throwing or mutating it. Returns null for modern `Map` records or absent/invalid values.
 */
function readLegacyObjectFallbackRecord(
  win: Window | null | undefined,
): LegacyObjectFallbackRecord | null {
  if (!win || typeof win !== "object") return null;
  try {
    const raw = (win as unknown as Record<symbol, unknown>)[WINDOW_LEADER_FALLBACK_KEY];
    if (!raw || typeof raw !== "object" || raw instanceof Map) return null;
    const obj = raw as { mode?: unknown; error?: unknown };
    if (obj.mode === "fallback-single" || obj.mode === "fallback-passive") {
      return {
        mode: obj.mode,
        error:
          typeof obj.error === "string" && obj.error.trim().length > 0
            ? sanitizeRegistrationErrorFirstLine(obj.error)
            : "Error: registration-error",
      };
    }
  } catch {
    // Ignore exotic window mocks
  }
  return null;
}

function notifyFallbackMapChange(win: Window | null | undefined): void {
  if (!win || typeof win !== "object") return;
  const reg = getExistingRegistry(win);
  if (reg) notifyRegistryListeners(reg);
}

/**
 * F1 / F2 / D21: Records a copy's fallback state keyed by its own `ownerId` so a healthy leader's
 * status/self-test is never corrupted by another copy entering fallback. Every insert or mode
 * change notifies registry listeners (D21).
 */
export function recordWindowFallbackRecord(
  win: Window | null | undefined,
  record: WindowLeaderFallbackRecord,
): void {
  const normalized: WindowLeaderFallbackRecord = {
    ownerId: record.ownerId,
    mode: record.mode,
    error: record.error || "Error: registration-error",
    ...(typeof record.isAlive === "function" ? { isAlive: record.isAlive } : {}),
    ...(typeof record.stopWriters === "function" ? { stopWriters: record.stopWriters } : {}),
    ...(record.stopFailed ? { stopFailed: true } : {}),
    ...(typeof record.stopError === "string" && record.stopError ? { stopError: record.stopError } : {}),
  };
  const map = getOrCreateFallbackMap(win);
  if (map) {
    map.set(record.ownerId, normalized);
  }
  activeBundleFallbackId = record.ownerId;
  activeBundleFallbackRecord = { ...normalized };
  if (win && typeof win === "object") {
    activeBundleWindow = win;
    notifyFallbackMapChange(win);
  }
}

/**
 * F1 / R5-M13 / R5-M14 / D21: Clears ONLY the specified copy's own fallback record (plus any dead
 * entries), never erasing another live copy's fallback entry or a legacy object-shaped record (X1).
 * Notifies registry listeners whenever the fallback map or local fallback state changes (D21).
 */
export function clearWindowFallbackRecordForOwner(
  win: Window | null | undefined,
  ownerId: string | null | undefined,
): void {
  if (!win || typeof win !== "object") return;
  let changed = false;
  const raw = (win as unknown as Record<symbol, unknown>)[WINDOW_LEADER_FALLBACK_KEY];
  if (raw instanceof Map) {
    if (ownerId && raw.delete(ownerId)) {
      changed = true;
    }
    for (const [id, rec] of Array.from(raw.entries())) {
      if (!isFallbackEntryAlive(rec as Partial<WindowLeaderFallbackRecord>)) {
        raw.delete(id);
        changed = true;
      }
    }
  }
  if (ownerId && activeBundleFallbackId === ownerId) {
    activeBundleFallbackId = null;
    changed = true;
  }
  if (
    activeBundleFallbackRecord &&
    ((ownerId && activeBundleFallbackRecord.ownerId === ownerId) ||
      !isFallbackEntryAlive(activeBundleFallbackRecord))
  ) {
    activeBundleFallbackRecord = null;
    changed = true;
  }
  if (changed) {
    notifyFallbackMapChange(win);
  }
}

/**
 * F2 / D23 (R3): Before a normal elected leader starts its DOM writers, stop any live
 * `fallback-single` copy via its `stopWriters` hook and transition its record to `fallback-passive`
 * ONLY AFTER `stopWriters()` returns cleanly. If `stopWriters` throws or is missing, keep
 * `mode === "fallback-single"`, record `stopFailed = true` for ledger evidence & Settings,
 * and let the new normal leader still start.
 */
function stopLiveFallbackSingleCopies(win: Window): void {
  const map = getExistingFallbackMap(win);
  if (!map) return;
  let changed = false;
  for (const [id, rec] of Array.from(map.entries())) {
    if (!rec || typeof rec !== "object" || !isFallbackEntryAlive(rec)) {
      map.delete(id);
      if (activeBundleFallbackRecord?.ownerId === id) {
        activeBundleFallbackRecord = null;
      }
      changed = true;
      continue;
    }
    if (rec.mode === "fallback-single") {
      if (typeof rec.stopWriters === "function") {
        try {
          rec.stopWriters();
          // D23 (R3): relabel passive ONLY AFTER stopWriters() returned without throwing.
          rec.mode = "fallback-passive";
          delete rec.stopFailed;
          delete rec.stopError;
          if (activeBundleFallbackRecord?.ownerId === id) {
            activeBundleFallbackRecord.mode = "fallback-passive";
            delete activeBundleFallbackRecord.stopFailed;
            delete activeBundleFallbackRecord.stopError;
          }
          changed = true;
        } catch (stopErr) {
          // D23 (R3): keep fallback-single, record failure for ledger evidence & Settings.
          rec.stopFailed = true;
          rec.stopError = sanitizeRegistrationErrorFirstLine(stopErr);
          if (activeBundleFallbackRecord?.ownerId === id) {
            activeBundleFallbackRecord.stopFailed = true;
            activeBundleFallbackRecord.stopError = rec.stopError;
          }
          changed = true;
        }
      } else {
        rec.stopFailed = true;
        rec.stopError = "Error: stop-writers-unavailable";
        if (activeBundleFallbackRecord?.ownerId === id) {
          activeBundleFallbackRecord.stopFailed = true;
          activeBundleFallbackRecord.stopError = rec.stopError;
        }
        changed = true;
      }
    }
  }
  if (changed) {
    notifyFallbackMapChange(win);
  }
}

/**
 * D22 (R2): Pure check for whether the window has a live electable registry entry other than
 * `excludeInstanceId` (used by `fallback-single` self-yield when an older or newer leader registers).
 */
export function hasLiveElectableRegistryEntry(
  explicitWin?: Window | null,
  excludeInstanceId?: string | null,
): boolean {
  const win =
    explicitWin !== undefined
      ? resolveExplicitWebWindow<Window>(explicitWin)
      : activeBundleWindow ?? resolveExplicitWebWindow<Window>(undefined);
  if (!win || typeof win !== "object") return false;
  try {
    const reg = (win as unknown as Record<symbol, unknown>)[WINDOW_INSTANCES_REGISTRY_KEY] as
      | { instances?: unknown }
      | undefined;
    if (reg && typeof reg === "object" && reg.instances instanceof Map) {
      for (const entry of reg.instances.values()) {
        if (!isElectableInstanceEntry(entry)) continue;
        if (excludeInstanceId && entry.instanceId === excludeInstanceId) continue;
        return true;
      }
    }
  } catch {
    // Ignore malformed registry
  }
  return false;
}

/**
 * F7: Single authoritative pure check for whether the window already has a live electable
 * registry entry (including standby candidates when `currentLeaderId === null`) OR a live
 * `fallback-single` writer. Never throws and does not require registration to succeed.
 */
export function hasLiveElectableLeader(
  explicitWin?: Window | null,
  excludeInstanceId?: string | null,
): boolean {
  const win =
    explicitWin !== undefined
      ? resolveExplicitWebWindow<Window>(explicitWin)
      : activeBundleWindow ?? resolveExplicitWebWindow<Window>(undefined);
  if (!win || typeof win !== "object") return false;
  if (hasLiveElectableRegistryEntry(win, excludeInstanceId)) return true;
  try {
    const fbMap = getExistingFallbackMap(win);
    if (fbMap) {
      for (const [id, rec] of fbMap.entries()) {
        if (excludeInstanceId && id === excludeInstanceId) continue;
        if (rec && rec.mode === "fallback-single" && isFallbackEntryAlive(rec)) {
          return true;
        }
      }
    }
  } catch {
    // Ignore malformed fallback map
  }
  return false;
}

/**
 * F3: Defensively subscribes to `reg.listeners` without mutating or requiring registration so
 * a `fallback-passive` copy wakes up when the current leader leaves.
 */
export function subscribeRegistryChangesDefensive(
  win: Window | null | undefined,
  listener: () => void,
): () => void {
  if (!win || typeof win !== "object") return () => {};
  try {
    const reg = getOrCreateRegistry(win);
    if (reg.listeners instanceof Set) {
      reg.listeners.add(listener);
      return () => {
        try {
          reg.listeners.delete(listener);
        } catch {
          // Ignore
        }
      };
    }
  } catch {
    // Ignore
  }
  return () => {};
}

/**
 * Item 9: Records flap-ledger RPC success/failure outcome per window for Settings observability.
 */
export function recordFlapReporterOutcome(
  explicitWin: Window | null | undefined,
  outcome: { ok: true; atMs: number } | { ok: false; atMs: number; error: unknown },
): FlapReporterHealthSnapshot {
  const win =
    explicitWin !== undefined
      ? resolveExplicitWebWindow<Window>(explicitWin)
      : activeBundleWindow ?? resolveExplicitWebWindow<Window>(undefined);
  const key = (win ?? globalThis) as object;
  const prev = reporterHealthByWin.get(key) ?? {
    failureCount: 0,
    consecutiveFailures: 0,
    lastError: null,
    lastSuccessAt: null,
    lastFailureAt: null,
  };
  const next: FlapReporterHealthSnapshot = outcome.ok
    ? {
        ...prev,
        consecutiveFailures: 0,
        lastSuccessAt: outcome.atMs,
      }
    : {
        ...prev,
        failureCount: prev.failureCount + 1,
        consecutiveFailures: prev.consecutiveFailures + 1,
        lastError: sanitizeRegistrationErrorFirstLine(outcome.error),
        lastFailureAt: outcome.atMs,
      };
  reporterHealthByWin.set(key, next);
  if (win) {
    const reg = getExistingRegistry(win);
    if (reg) notifyRegistryListeners(reg);
  }
  return { ...next };
}

export function getFlapReporterHealth(explicitWin?: Window | null): FlapReporterHealthSnapshot {
  const win =
    explicitWin !== undefined
      ? resolveExplicitWebWindow<Window>(explicitWin)
      : activeBundleWindow ?? resolveExplicitWebWindow<Window>(undefined);
  const key = (win ?? globalThis) as object;
  const existing = reporterHealthByWin.get(key);
  if (existing) return { ...existing };
  return {
    failureCount: 0,
    consecutiveFailures: 0,
    lastError: null,
    lastSuccessAt: null,
    lastFailureAt: null,
  };
}

function isProtocolTaggedBusHandle(val: unknown): boolean {
  if (!val || typeof val !== "object") return false;
  return typeof (val as Record<symbol, unknown>)[DOM_BUS_PROTOCOL_SYMBOL] === "number";
}

function isProtocolTaggedOwnerHandle(val: unknown): boolean {
  if (!val || (typeof val !== "object" && typeof val !== "function")) return false;
  const tag = (val as Record<symbol, OwnedHandleTag | undefined>)[POWERPACK_OWNER_SYMBOL];
  return Boolean(tag && typeof tag === "object" && typeof tag.protocol === "number" && tag.protocol >= 2);
}

/**
 * `client/session-lineage-web.ts:1059` lazily reassigns `window.__paseoFinderCommandCenterDedupe`
 * whenever `handle.instance !== COMMAND_CENTER_PATCH_INSTANCE` (including on async `renderLineageBar`
 * or a previous build's lingering Metro hook). That shape alone is NOT positive evidence of an
 * older remote copy (confirmed in 15:32 real-window reload trace).
 */
function isLazyCommandCenterDedupeHandle(key: string, val: unknown): boolean {
  if (key !== "__paseoFinderCommandCenterDedupe") return false;
  if (!val || typeof val !== "object") return false;
  const rec = val as Record<string, unknown>;
  return typeof rec.instance === "string" && typeof rec.status === "function";
}

function isTaggedProtocol2Handle(key: string, val: unknown): boolean {
  if (isProtocolTaggedOwnerHandle(val)) return true;
  if (key === "__paseoFinderDomBus" && isProtocolTaggedBusHandle(val)) return true;
  return false;
}

function tagOwnedHandle(val: unknown, tag: OwnedHandleTag): void {
  if (!val || (typeof val !== "object" && typeof val !== "function")) return;
  try {
    Object.defineProperty(val, POWERPACK_OWNER_SYMBOL, {
      value: tag,
      enumerable: false,
      configurable: true,
    });
  } catch {
    // Ignore frozen / non-extensible handles
  }
}

function snapshotFinderGlobals(win: Window): Map<string, unknown> {
  const snap = new Map<string, unknown>();
  const winRec = win as unknown as Record<string, unknown>;
  try {
    for (const key of Object.keys(winRec)) {
      if (!key.startsWith("__paseoFinder")) continue;
      const val = winRec[key];
      if (val !== undefined && val !== null) {
        snap.set(key, val);
      }
    }
  } catch {
    // Ignore non-enumerable mocks
  }
  return snap;
}

function detectPreExistingLegacyArtifacts(win: Window, reg: SharedWindowInstanceRegistry): void {
  // Only inspect when no protocol-2 instance has registered on this window yet (guards M6).
  if (reg.instances.size > 0) return;
  const winRec = win as unknown as Record<string, unknown>;
  let keys: string[] = [];
  try {
    keys = Object.keys(winRec);
  } catch {
    keys = [];
  }
  for (const key of keys) {
    if (!key.startsWith("__paseoFinder")) continue;
    const val = winRec[key];
    if (val === undefined || val === null) continue;
    // M1: persistent D7 patch guards (e.g. __paseoFinderTimelineWireSanitizer) are adoptable, not legacy evidence.
    if (isPersistentPatchGuardKey(key)) continue;
    if (isTaggedProtocol2Handle(key, val)) continue;
    if (isLazyCommandCenterDedupeHandle(key, val)) continue;
    reg.preExistingLegacyGlobals.set(key, val);
  }
}

function captureGlobalsForLeader(
  win: Window,
  reg: SharedWindowInstanceRegistry,
  entry: RegisteredWindowInstance,
): void {
  const existingOwned = reg.ownedGlobalsByLeader.get(entry.instanceId);
  const owned = existingOwned instanceof Map ? existingOwned : new Map<string, unknown>();
  const preStart = entry.preStartGlobals instanceof Map ? entry.preStartGlobals : null;
  const tag: OwnedHandleTag = {
    instanceId: entry.instanceId,
    protocol: typeof entry.protocol === "number" ? entry.protocol : POWERPACK_WINDOW_PROTOCOL,
    version: typeof entry.version === "string" ? entry.version : POWERPACK_VERSION,
    buildId: typeof entry.buildId === "string" ? entry.buildId : "",
  };
  const winRec = win as unknown as Record<string, unknown>;
  try {
    for (const key of Object.keys(winRec)) {
      if (!key.startsWith("__paseoFinder")) continue;
      const val = winRec[key];
      if (val === undefined || val === null) continue;
      // Do not adopt an untagged handle that already existed untouched before this leader started,
      // EXCEPT adoptable persistent patch guards (M1: e.g. Wave-2 __paseoFinderTimelineWireSanitizer).
      if (
        !isPersistentPatchGuardKey(key) &&
        preStart &&
        preStart.has(key) &&
        Object.is(preStart.get(key), val) &&
        !isTaggedProtocol2Handle(key, val)
      ) {
        continue;
      }
      tagOwnedHandle(val, tag);
      owned.set(key, val);
      // This key is now owned by our protocol-2 leader, no longer a pre-existing legacy artifact.
      reg.preExistingLegacyGlobals.delete(key);
    }
  } catch {
    // Ignore non-enumerable mocks
  }
  reg.ownedGlobalsByLeader.set(entry.instanceId, owned);
}

function cleanupOwnedGlobalsForLeader(
  win: Window,
  reg: SharedWindowInstanceRegistry,
  instanceId: string,
): void {
  const owned = reg.ownedGlobalsByLeader.get(instanceId);
  if (!(owned instanceof Map)) {
    reg.ownedGlobalsByLeader.delete(instanceId);
    return;
  }
  const winRec = win as unknown as Record<string, unknown>;
  for (const [key, ownedVal] of owned.entries()) {
    if (Object.prototype.hasOwnProperty.call(PERSISTENT_PATCH_GUARD_HANDLES, key)) {
      // D8 (N-H1): keep persistent patch-guard handles intact (still tagged with POWERPACK_OWNER_SYMBOL).
      continue;
    }
    try {
      if (Object.is(winRec[key], ownedVal)) {
        delete winRec[key];
      }
    } catch {
      // Ignore non-configurable properties; handle remains tagged with POWERPACK_OWNER_SYMBOL.
    }
  }
  reg.ownedGlobalsByLeader.delete(instanceId);
}

/**
 * Re-derives legacy peer evidence fresh from positive live fingerprints on every call (D1 / D9 / D12).
 * Never accumulates stale evidence forever: clears automatically once the old copy goes away.
 */
function deriveLegacyPeerState(
  win: Window,
  reg: SharedWindowInstanceRegistry,
  emitEventsForNewEvidence: boolean,
): LegacyPeerState {
  const nowMs = getFlapClockNowMs();
  const evidenceSet = new Set<string>();
  const winRec = win as unknown as Record<string, unknown>;

  const pushEvidence = (token: string, emitEvent: boolean) => {
    const safe = sanitizeFlapEvidenceToken(token);
    if (evidenceSet.size < MAX_LEGACY_EVIDENCE) {
      evidenceSet.add(safe);
    }
    if (emitEvent && emitEventsForNewEvidence && !reg.emittedLegacyEvidence.has(safe)) {
      reg.emittedLegacyEvidence.add(safe);
      // D12: finding an older copy is an event (`legacy-evidence`), never a flap.
      recordFlap(
        {
          module: "window-leader",
          surface: "legacy-peer",
          kind: "legacy-evidence",
          writer: "legacy",
          detail: safe,
        },
        win,
      );
    }
  };

  // 1. Live check of pre-existing untagged globals detected before first protocol-2 copy started.
  for (const [key] of Array.from(reg.preExistingLegacyGlobals.entries())) {
    const cur = winRec[key];
    if (
      cur === undefined ||
      cur === null ||
      isPersistentPatchGuardKey(key) ||
      isTaggedProtocol2Handle(key, cur) ||
      isLazyCommandCenterDedupeHandle(key, cur)
    ) {
      reg.preExistingLegacyGlobals.delete(key);
      continue;
    }
    pushEvidence(`pre-existing-global:${key}`, true);
  }

  // 2. Live check of active leader's captured globals for untagged replacement by an older copy.
  const leaderId = reg.currentLeaderId;
  const leaderEntry = leaderId ? reg.instances.get(leaderId) : undefined;
  if (leaderId) {
    const expected = reg.ownedGlobalsByLeader.get(leaderId);
    if (expected instanceof Map) {
      for (const [key, expectedVal] of expected.entries()) {
        const cur = winRec[key];
        if (cur === undefined || cur === null) continue;
        if (Object.is(cur, expectedVal)) continue;
        if (isPersistentPatchGuardKey(key)) continue;
        if (isTaggedProtocol2Handle(key, cur)) continue;
        if (isLazyCommandCenterDedupeHandle(key, cur)) continue;
        pushEvidence(`replaced-global:${key}`, true);
      }
    }
  }

  // 3. D9 / RB2-L2: shared sidebar <style> counts as legacy whenever its text fails the
  //    marker comment test (`hasLegacyStyleFingerprint`), regardless of owner attribute.
  const doc = (win as unknown as { document?: { getElementById?: (id: string) => Element | null } })
    .document;
  if (doc && typeof doc.getElementById === "function") {
    for (const styleId of LEGACY_STYLE_IDS_TO_CHECK) {
      try {
        const el = doc.getElementById(styleId);
        if (el && hasLegacyStyleFingerprint(el.textContent ?? "")) {
          pushEvidence(`legacy-style:${styleId}`, true);
        }
      } catch {
        // Ignore minimal mock document errors
      }
    }
  }

  // 4. D9 (N-M1): pure read of the leader's registry-published sidebar handle (`status().conflict`).
  //    Never reads `window.__paseoFinderSidebarChildSessions` and calls nothing besides `status()`.
  if (leaderEntry?.sidebarHandle && typeof leaderEntry.sidebarHandle.status === "function") {
    try {
      const conflict = leaderEntry.sidebarHandle.status()?.conflict;
      if (conflict) {
        if (conflict.mode === "stood-down") {
          const reasonToken =
            typeof conflict.reason === "string" && conflict.reason.trim().length > 0
              ? conflict.reason.trim()
              : "legacy";
          pushEvidence(`sidebar-stood-down:${reasonToken}`, true);
        }
        if (
          typeof conflict.lastSightingAt === "number" &&
          Number.isFinite(conflict.lastSightingAt) &&
          nowMs - conflict.lastSightingAt <= LEGACY_FLAP_TTL_MS
        ) {
          pushEvidence("sidebar-sighting", true);
        }
      }
    } catch {
      // Ignore sidebar status read errors
    }
  }

  // 5. Recent module-reported foreign-overwrite flaps with writer === "legacy" (TTL-bounded).
  for (const [token, seenAt] of Array.from(reg.recentLegacyFlaps.entries())) {
    if (nowMs - seenAt > LEGACY_FLAP_TTL_MS) {
      reg.recentLegacyFlaps.delete(token);
      continue;
    }
    pushEvidence(token, false);
  }

  const evidence = Array.from(evidenceSet);
  if (evidence.length > 0) {
    reg.lastLegacySeenAt = nowMs;
  } else {
    reg.emittedLegacyEvidence.clear();
  }

  return {
    detected: evidence.length > 0,
    evidence,
    lastSeenAt: evidence.length > 0 ? reg.lastLegacySeenAt : null,
  };
}

function notifyRegistryListeners(reg: SharedWindowInstanceRegistry): void {
  for (const fn of Array.from(reg.listeners)) {
    if (typeof fn !== "function") continue;
    try {
      fn();
    } catch {
      // Isolate listener errors
    }
  }
}

function reconcileWindowElection(win: Window, reg: SharedWindowInstanceRegistry): void {
  // F6: prune entries whose `isAlive()` explicitly returns false BEFORE election (stopping dead leaders first).
  pruneDeadInstances(win, reg);
  const candidates = Array.from(reg.instances.values()).filter(isElectableInstanceEntry);
  const nextLeaderId = electLeader(candidates);
  const prevLeaderId = reg.currentLeaderId;

  // Handover in ONE synchronous task: old leader stops FIRST, then new leader starts.
  if (prevLeaderId && prevLeaderId !== nextLeaderId) {
    const prevLeader = reg.instances.get(prevLeaderId);
    if (prevLeader && typeof prevLeader === "object" && prevLeader.currentRole !== "standby") {
      prevLeader.currentRole = "standby";
      prevLeader.sidebarHandle = null;
      if (typeof prevLeader.onRoleChange === "function") {
        try {
          prevLeader.onRoleChange("standby");
        } catch {
          // Keep election resilient even if old leader stop throws
        }
      }
    }
    cleanupOwnedGlobalsForLeader(win, reg, prevLeaderId);
  }

  reg.currentLeaderId = nextLeaderId;

  // Ensure every non-leader has received its initial "standby" role cleanly.
  for (const entry of reg.instances.values()) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.instanceId === nextLeaderId) continue;
    if (entry.currentRole !== "standby") {
      entry.currentRole = "standby";
      entry.sidebarHandle = null;
      if (typeof entry.onRoleChange === "function") {
        try {
          entry.onRoleChange("standby");
        } catch {
          // Isolate subscriber errors
        }
      }
    }
  }

  // Promote the elected leader synchronously AFTER any previous leader stopped.
  if (nextLeaderId) {
    const nextLeader = reg.instances.get(nextLeaderId);
    if (nextLeader && isElectableInstanceEntry(nextLeader) && nextLeader.currentRole !== "leader") {
      // F2: stop any live `fallback-single` copy before the normal leader starts its writers.
      stopLiveFallbackSingleCopies(win);
      nextLeader.preStartGlobals = snapshotFinderGlobals(win);
      if (!Array.isArray(nextLeader.failedInstallers)) {
        nextLeader.failedInstallers = [];
      }
      // N-L2: preserve any previously recorded start failures across re-election.
      nextLeader.currentRole = "leader";
      try {
        nextLeader.onRoleChange("leader");
      } catch (err) {
        // RA-H2 / R4 / N-L2: never silently leave a copy as "leader" when its start callback throws,
        // and invoke onRoleChange("standby") so partial writers installed before the throw stop cleanly.
        console.error("[paseo-powerpack] leader start failed:", err);
        if (!nextLeader.failedInstallers.includes("startDomWriters")) {
          nextLeader.failedInstallers.push("startDomWriters");
        }
        nextLeader.currentRole = "standby";
        nextLeader.sidebarHandle = null;
        if (reg.currentLeaderId === nextLeaderId) {
          reg.currentLeaderId = null;
        }
        try {
          nextLeader.onRoleChange("standby");
        } catch {
          // Keep teardown resilient even if standby cleanup throws
        }
        captureGlobalsForLeader(win, reg, nextLeader);
        cleanupOwnedGlobalsForLeader(win, reg, nextLeaderId);
        recordFlap(
          {
            module: "window-leader",
            surface: "start",
            kind: "selfcheck",
            writer: "self",
            detail: "start-failed",
          },
          win,
        );
      }
    }
  }

  notifyRegistryListeners(reg);
}

function buildStatus(
  win: Window | null,
  reg: SharedWindowInstanceRegistry | null,
  instanceId: string | null,
  emitFlapsForNewGlobalEvidence: boolean,
): WindowLeaderStatus {
  const fbMap = getExistingFallbackMap(win);
  const legacyObjFallback = readLegacyObjectFallbackRecord(win);
  const targetId =
    instanceId ?? activeBundleInstanceId ?? activeBundleFallbackId ?? reg?.currentLeaderId ?? null;
  const selfEntry = targetId && reg ? reg.instances.get(targetId) : undefined;
  const leaderEntry =
    reg && reg.currentLeaderId ? reg.instances.get(reg.currentLeaderId) : undefined;

  // F1 + D22 (X2/X3): apply fallback state ONLY when owned by this copy. If an older build
  // deleted `win[WINDOW_LEADER_FALLBACK_KEY]` wholesale, fall back to this bundle's own
  // `activeBundleFallbackRecord` on the same window so status stays honest (not "unknown"/"normal").
  const rawSelfFallback =
    targetId && fbMap
      ? fbMap.get(targetId)
      : targetId &&
          win &&
          activeBundleWindow === win &&
          activeBundleFallbackRecord?.ownerId === targetId
        ? activeBundleFallbackRecord
        : undefined;
  const selfFallback =
    !selfEntry && rawSelfFallback && isFallbackEntryAlive(rawSelfFallback) ? rawSelfFallback : null;

  const peerFallbacks: PeerFallbackSummary[] = [];
  if (fbMap) {
    for (const [id, rec] of fbMap.entries()) {
      if (id === targetId) continue;
      if (!rec || typeof rec !== "object" || !isFallbackEntryAlive(rec)) continue;
      if (rec.mode === "fallback-single" || rec.mode === "fallback-passive") {
        peerFallbacks.push({
          ownerId: id,
          mode: rec.mode,
          error: typeof rec.error === "string" ? rec.error : "Error: registration-error",
          ...(rec.stopFailed ? { stopFailed: true } : {}),
          ...(typeof rec.stopError === "string" && rec.stopError ? { stopError: rec.stopError } : {}),
        });
      }
    }
  }
  // D22 (X1): surface an older-format `{mode, error}` object record as an owner-less fallback peer.
  if (legacyObjFallback) {
    peerFallbacks.push({
      ownerId: "legacy-object",
      mode: legacyObjFallback.mode,
      error: legacyObjFallback.error,
      legacyFormat: true,
    });
  }

  const extraFallbackEvidence: string[] = [];
  if (legacyObjFallback) {
    extraFallbackEvidence.push(sanitizeFlapEvidenceToken(`legacy-fallback-record:${legacyObjFallback.mode}`));
  }
  if (peerFallbacks.some((pf) => pf.stopFailed === true)) {
    extraFallbackEvidence.push("fallback-stop-failed");
  }

  if (!win || !reg) {
    return {
      instanceId: targetId,
      role: selfFallback?.mode === "fallback-passive" ? "standby" : "leader",
      registrationMode: selfFallback ? selfFallback.mode : "unknown",
      registrationError: selfFallback ? selfFallback.error : null,
      peerFallbacks,
      protocol: POWERPACK_WINDOW_PROTOCOL,
      version: POWERPACK_VERSION,
      buildId: DEFAULT_MODULE_BUILD_ID,
      registered: [],
      legacyPeerDetected: false,
      evidence: extraFallbackEvidence.slice(0, MAX_LEGACY_EVIDENCE),
      failedInstallers: [],
    };
  }
  const registered: WindowLeaderPeerInfo[] = Array.from(reg.instances.values())
    .filter(
      (entry): entry is RegisteredWindowInstance =>
        Boolean(entry && typeof entry === "object" && typeof entry.instanceId === "string"),
    )
    .sort(
      (a, b) =>
        (typeof a.registeredOrder === "number" ? a.registeredOrder : Number.MAX_SAFE_INTEGER) -
        (typeof b.registeredOrder === "number" ? b.registeredOrder : Number.MAX_SAFE_INTEGER),
    )
    .map((entry) => ({
      instanceId: entry.instanceId,
      protocol: typeof entry.protocol === "number" ? entry.protocol : POWERPACK_WINDOW_PROTOCOL,
      version: typeof entry.version === "string" ? entry.version : "0.0.0",
      hostLocality: normalizeHostLocality(entry.hostLocality),
      buildId: typeof entry.buildId === "string" ? entry.buildId : "",
      registeredOrder: typeof entry.registeredOrder === "number" ? entry.registeredOrder : 0,
      role: entry.instanceId === reg.currentLeaderId ? "leader" : "standby",
    }));
  const role: WindowRole = selfFallback
    ? selfFallback.mode === "fallback-single"
      ? "leader"
      : "standby"
    : selfEntry && selfEntry.instanceId === reg.currentLeaderId
      ? "leader"
      : selfEntry
        ? "standby"
        : reg.currentLeaderId === null
          ? "leader"
          : "standby";
  const registrationMode: WindowRegistrationMode = selfFallback
    ? selfFallback.mode
    : selfEntry || leaderEntry
      ? "normal"
      : "unknown";
  const registrationError = selfFallback ? selfFallback.error : null;
  const legacy = deriveLegacyPeerState(win, reg, emitFlapsForNewGlobalEvidence);
  const combinedEvidenceSet = new Set<string>(legacy.evidence);
  for (const tok of extraFallbackEvidence) {
    if (combinedEvidenceSet.size < MAX_LEGACY_EVIDENCE) {
      combinedEvidenceSet.add(tok);
    }
  }
  const failedSet = new Set<string>([
    ...(Array.isArray(selfEntry?.failedInstallers) ? selfEntry.failedInstallers : []),
    ...(Array.isArray(leaderEntry?.failedInstallers) ? leaderEntry.failedInstallers : []),
  ]);
  return {
    instanceId: targetId,
    role,
    registrationMode,
    registrationError,
    peerFallbacks,
    protocol:
      typeof selfEntry?.protocol === "number" ? selfEntry.protocol : POWERPACK_WINDOW_PROTOCOL,
    version: typeof selfEntry?.version === "string" ? selfEntry.version : POWERPACK_VERSION,
    buildId:
      (typeof selfEntry?.buildId === "string" && selfEntry.buildId) ||
      (typeof leaderEntry?.buildId === "string" && leaderEntry.buildId) ||
      DEFAULT_MODULE_BUILD_ID,
    registered,
    legacyPeerDetected: legacy.detected,
    evidence: Array.from(combinedEvidenceSet),
    failedInstallers: Array.from(failedSet),
  };
}

function generateInstanceId(): string {
  return `pp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Registers a plugin client copy in the window-global election registry.
 * Synchronously invokes `onRoleChange("leader")` or `onRoleChange("standby")` before returning.
 */
export function registerWindowLeader(options: RegisterWindowLeaderOptions): WindowLeaderHandle {
  const win = resolveExplicitWebWindow<Window>(options.win);
  const instanceId = options.instanceId || generateInstanceId();
  const protocol = options.protocol ?? POWERPACK_WINDOW_PROTOCOL;
  const version = options.version ?? POWERPACK_VERSION;
  const buildId = options.buildId || DEFAULT_MODULE_BUILD_ID;

  if (!win) {
    return {
      instanceId,
      buildId,
      getRole: () => "standby",
      getStatus: () => ({
        instanceId,
        role: "standby",
        registrationMode: "unknown",
        registrationError: null,
        peerFallbacks: [],
        protocol,
        version,
        buildId,
        registered: [],
        legacyPeerDetected: false,
        evidence: [],
        failedInstallers: [],
      }),
      captureOwnedGlobals() {},
      setHostLocality() {},
      setSidebarHandle() {},
      setFailedInstallers() {},
      probeLegacyPeer() {
        return this.getStatus();
      },
      dispose() {},
    };
  }

  const reg = getOrCreateRegistry(win);
  detectPreExistingLegacyArtifacts(win, reg);

  const entry: RegisteredWindowInstance = {
    instanceId,
    protocol,
    version,
    hostLocality: normalizeHostLocality(options.hostLocality),
    buildId,
    registeredOrder: ++reg.seq,
    currentRole: null,
    onRoleChange: options.onRoleChange,
    ...(typeof options.isAlive === "function" ? { isAlive: options.isAlive } : {}),
    getFlapAggregate: () => getFlapAggregate(win),
    sidebarHandle: null,
    failedInstallers: [],
    preStartGlobals: new Map<string, unknown>(),
  };

  const prevActiveInstanceId = activeBundleInstanceId;
  const prevActiveWindow = activeBundleWindow;
  reg.instances.set(instanceId, entry);
  activeBundleInstanceId = instanceId;
  activeBundleWindow = win;

  let unsubscribeFlap: (() => void) | null = null;
  try {
    unsubscribeFlap = subscribeFlapEvents((event, targetWin) => {
      if (targetWin !== (win as unknown as object)) return;
      const isFlap =
        event.kind === "remove" ||
        event.kind === "revert" ||
        event.kind === "foreign-overwrite";
      if (!isFlap) return;
      // RA-M2 / R5: ONLY explicit writer === "legacy" foreign-overwrite flaps count as old-copy evidence.
      if (
        event.kind === "foreign-overwrite" &&
        event.writer === "legacy" &&
        !(event.module === "window-leader" && event.surface === "legacy-peer")
      ) {
        const detailSuffix = event.detail ? `:${event.detail}` : "";
        const token = `foreign-overwrite:${event.module}:${event.surface}${detailSuffix}`;
        const safe = sanitizeFlapEvidenceToken(token);
        reg.recentLegacyFlaps.set(safe, getFlapClockNowMs());
        while (reg.recentLegacyFlaps.size > MAX_LEGACY_EVIDENCE) {
          const oldest = reg.recentLegacyFlaps.keys().next().value;
          if (oldest === undefined) break;
          reg.recentLegacyFlaps.delete(oldest);
        }
      }
      // E4: Notify Settings -> Window stability subscribers immediately on any recorded flap
      // (including `subagents-tree:left-sidebar-block` and `subagents-tree:composer-pill-bar`).
      notifyRegistryListeners(reg);
    });

    reconcileWindowElection(win, reg);
    // R5-M13 / F1: clear ONLY this copy's own stale fallback record (never another live copy's).
    clearWindowFallbackRecordForOwner(win, instanceId);
  } catch (err) {
    // M2 (Z1) + F5 (Z4) + R5-M9: roll back all registration side effects before rethrowing,
    // stopping any writers started by onRoleChange("leader") and re-electing any remaining leader.
    if (entry.currentRole === "leader") {
      entry.currentRole = "standby";
      entry.sidebarHandle = null;
      try {
        entry.onRoleChange("standby");
      } catch {
        // Isolate cleanup errors during rollback
      }
    }
    if (unsubscribeFlap) {
      try {
        unsubscribeFlap();
      } catch {
        // Ignore unsubscribe errors during rollback
      }
    }
    if (reg.instances.get(instanceId) === entry) {
      reg.instances.delete(instanceId);
    }
    if (activeBundleInstanceId === instanceId) {
      activeBundleInstanceId = prevActiveInstanceId;
      activeBundleWindow = prevActiveWindow;
    }
    const wasLeader = reg.currentLeaderId === instanceId;
    if (wasLeader) {
      reg.currentLeaderId = null;
      try {
        cleanupOwnedGlobalsForLeader(win, reg, instanceId);
      } catch {
        // Ignore cleanup errors during rollback
      }
      try {
        reconcileWindowElection(win, reg);
      } catch {
        try {
          notifyRegistryListeners(reg);
        } catch {
          // Ignore
        }
      }
    } else {
      try {
        notifyRegistryListeners(reg);
      } catch {
        // Ignore
      }
    }
    throw err;
  }

  let disposed = false;

  return {
    instanceId,
    buildId,
    getRole() {
      if (disposed) return "standby";
      return reg.currentLeaderId === instanceId ? "leader" : "standby";
    },
    getStatus() {
      return buildStatus(win, reg, instanceId, false);
    },
    captureOwnedGlobals() {
      if (disposed || reg.currentLeaderId !== instanceId) return;
      captureGlobalsForLeader(win, reg, entry);
    },
    setHostLocality(locality: WindowHostLocality) {
      if (disposed) return;
      const nextLocality = normalizeHostLocality(locality);
      const prevLocality = normalizeHostLocality(entry.hostLocality);
      if (nextLocality === prevLocality) return;
      entry.hostLocality = nextLocality;
      reconcileWindowElection(win, reg);
    },
    setSidebarHandle(handle: SidebarConflictHandle | null) {
      if (disposed) return;
      entry.sidebarHandle = handle;
      notifyRegistryListeners(reg);
    },
    setFailedInstallers(ids: readonly string[]) {
      if (disposed) return;
      // Review A3 Item 10: replace with this start's deduplicated list so a clean start (`[]`) clears stale failures.
      const next = new Set<string>();
      for (const id of ids) {
        next.add(sanitizeFlapEvidenceToken(id));
      }
      entry.failedInstallers = Array.from(next);
      notifyRegistryListeners(reg);
    },
    probeLegacyPeer() {
      return buildStatus(win, reg, instanceId, !disposed);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      unsubscribeFlap?.();

      const wasLeader = reg.currentLeaderId === instanceId;
      entry.sidebarHandle = null;
      if (wasLeader && entry.currentRole !== "standby") {
        // Stop old leader synchronously BEFORE removing & promoting standby.
        entry.currentRole = "standby";
        try {
          entry.onRoleChange("standby");
        } catch {
          // Always continue teardown & handover
        }
      }
      if (wasLeader) {
        cleanupOwnedGlobalsForLeader(win, reg, instanceId);
      } else {
        reg.ownedGlobalsByLeader.delete(instanceId);
      }
      reg.instances.delete(instanceId);
      if (wasLeader) {
        reg.currentLeaderId = null;
        reconcileWindowElection(win, reg);
      } else {
        // Standby dispose: leader stays untouched, ZERO DOM touched (I4).
        notifyRegistryListeners(reg);
      }
      if (activeBundleInstanceId === instanceId) {
        activeBundleInstanceId = null;
      }
    },
  };
}

export function getActiveWindowLeaderInstanceId(): string | null {
  return activeBundleInstanceId;
}

/**
 * Re-derives the current legacy-peer state from positive live fingerprints on every call (D1).
 */
export function getLegacyPeerState(explicitWin?: Window): LegacyPeerState {
  const win =
    explicitWin !== undefined
      ? resolveExplicitWebWindow<Window>(explicitWin)
      : activeBundleWindow ?? resolveExplicitWebWindow<Window>(undefined);
  const reg = getExistingRegistry(win);
  if (!win || !reg) {
    return { detected: false, evidence: [], lastSeenAt: null };
  }
  return deriveLegacyPeerState(win, reg, false);
}

export function getWindowLeaderStatus(
  explicitWin?: Window | null,
  instanceId?: string | null,
): WindowLeaderStatus {
  const win =
    explicitWin !== undefined
      ? resolveExplicitWebWindow<Window>(explicitWin)
      : activeBundleWindow ?? resolveExplicitWebWindow<Window>(undefined);
  const reg = getExistingRegistry(win);
  return buildStatus(win, reg, instanceId ?? activeBundleInstanceId, false);
}

/**
 * RA-M3: Returns the elected leader's live flap aggregate even when called from a standby host's Settings screen.
 */
export function getLeaderFlapAggregate(explicitWin?: Window | null): FlapAggregateSnapshot {
  const win =
    explicitWin !== undefined
      ? resolveExplicitWebWindow<Window>(explicitWin)
      : activeBundleWindow ?? resolveExplicitWebWindow<Window>(undefined);
  const reg = getExistingRegistry(win);
  const leader = reg?.currentLeaderId ? reg.instances.get(reg.currentLeaderId) : undefined;
  if (leader && typeof leader.getFlapAggregate === "function") {
    try {
      const snap = leader.getFlapAggregate();
      if (
        snap &&
        typeof snap === "object" &&
        typeof snap.totalFlaps === "number" &&
        typeof snap.last10mTotal === "number"
      ) {
        return snap;
      }
    } catch {
      // Fall back to local window flap aggregate
    }
  }
  return getFlapAggregate(win);
}

/**
 * D9 / D10 (N-M2): Reads the sidebar conflict governor state strictly through the leader's
 * registry-published sidebar handle (never `window.__paseoFinderSidebarChildSessions`, which
 * an older copy can overwrite). Returns `null` when unavailable so callers render "unknown".
 */
export function getSidebarConflictState(explicitWin?: Window | null): SidebarConflictState | null {
  const win =
    explicitWin !== undefined
      ? resolveExplicitWebWindow<Window>(explicitWin)
      : activeBundleWindow ?? resolveExplicitWebWindow<Window>(undefined);
  const reg = getExistingRegistry(win);
  const leader = reg?.currentLeaderId ? reg.instances.get(reg.currentLeaderId) : undefined;
  const api = leader?.sidebarHandle;
  if (!api || typeof api.status !== "function") return null;
  try {
    const conflict = api.status()?.conflict;
    if (conflict && (conflict.mode === "active" || conflict.mode === "stood-down")) {
      return {
        mode: conflict.mode,
        since: typeof conflict.since === "number" ? conflict.since : null,
        reason: typeof conflict.reason === "string" ? conflict.reason : null,
        sightings: typeof conflict.sightings === "number" ? conflict.sightings : 0,
        lastSightingAt: typeof conflict.lastSightingAt === "number" ? conflict.lastSightingAt : null,
      };
    }
  } catch {
    // Ignore sidebar handle status errors
  }
  return null;
}

/**
 * D9 / D10 (N-M2): Invokes Writer B's `resumeNow()` strictly through the leader's
 * registry-published sidebar handle (never `window.__paseoFinderSidebarChildSessions`).
 */
export function resumeSidebarConflictNow(explicitWin?: Window | null): boolean {
  const win =
    explicitWin !== undefined
      ? resolveExplicitWebWindow<Window>(explicitWin)
      : activeBundleWindow ?? resolveExplicitWebWindow<Window>(undefined);
  const reg = getExistingRegistry(win);
  const leader = reg?.currentLeaderId ? reg.instances.get(reg.currentLeaderId) : undefined;
  const api = leader?.sidebarHandle;
  if (!api || typeof api.resumeNow !== "function") return false;
  try {
    api.resumeNow();
    if (reg) notifyRegistryListeners(reg);
    return true;
  } catch {
    // Ignore
  }
  return false;
}

/**
 * RA-L3: Reads connected host names/ids from Paseo's live session store when available
 * (for local Settings display only — never sent to the flap ledger).
 */
export function getConnectedHostLabels(explicitWin?: Window | null): string[] {
  const win =
    explicitWin !== undefined
      ? resolveExplicitWebWindow<Window>(explicitWin)
      : activeBundleWindow ?? resolveExplicitWebWindow<Window>(undefined);
  if (!win) return [];
  const labels = new Set<string>();
  try {
    const hit = requireMetroExport("useSessionStore", win as never);
    const useSessionStore = hit?.exports?.useSessionStore as
      | { getState?: () => { sessions?: Record<string, Record<string, unknown>> } }
      | undefined;
    const sessions = useSessionStore?.getState?.()?.sessions;
    if (sessions && typeof sessions === "object") {
      for (const [serverId, sess] of Object.entries(sessions)) {
        const label =
          (typeof sess?.hostLabel === "string" && sess.hostLabel.trim()) ||
          (typeof sess?.label === "string" && sess.label.trim()) ||
          (typeof sess?.name === "string" && sess.name.trim()) ||
          serverId;
        if (label) labels.add(label);
      }
    }
  } catch {
    // Ignore Metro lookup errors
  }
  return Array.from(labels).sort();
}

export function subscribeWindowLeaderChanges(
  listener: () => void,
  explicitWin?: Window | null,
): () => void {
  const win =
    explicitWin !== undefined
      ? resolveExplicitWebWindow<Window>(explicitWin)
      : activeBundleWindow ?? resolveExplicitWebWindow<Window>(undefined);
  const reg = getExistingRegistry(win);
  if (!reg) return () => {};
  reg.listeners.add(listener);
  return () => {
    reg.listeners.delete(listener);
  };
}

function resolveStorage(explicitWin?: Window | null): Storage | null {
  const win =
    explicitWin !== undefined
      ? resolveExplicitWebWindow<Window>(explicitWin)
      : activeBundleWindow ?? resolveExplicitWebWindow<Window>(undefined);
  try {
    return (win as { localStorage?: Storage } | null)?.localStorage ?? null;
  } catch {
    return null;
  }
}

/**
 * Reads the user preference "Stand down when an older copy conflicts" (default: true).
 */
export function readStandDownOnLegacyConflictPref(explicitWin?: Window | null): boolean {
  const storage = resolveStorage(explicitWin);
  if (!storage) return true;
  try {
    const raw = storage.getItem(STAND_DOWN_ON_LEGACY_CONFLICT_STORAGE_KEY);
    if (raw === "false" || raw === "0") return false;
    if (raw === "true" || raw === "1") return true;
  } catch {
    // Fall back to default on storage errors
  }
  return true;
}

/**
 * Persists the user preference "Stand down when an older copy conflicts".
 */
export function writeStandDownOnLegacyConflictPref(
  enabled: boolean,
  explicitWin?: Window | null,
): boolean {
  const normalized = Boolean(enabled);
  const storage = resolveStorage(explicitWin);
  if (storage) {
    try {
      storage.setItem(STAND_DOWN_ON_LEGACY_CONFLICT_STORAGE_KEY, normalized ? "true" : "false");
    } catch {
      // Ignore quota/storage errors
    }
  }
  return normalized;
}

/**
 * Resets "Stand down when an older copy conflicts" back to its default (`true`).
 */
export function resetStandDownOnLegacyConflictPref(explicitWin?: Window | null): boolean {
  const storage = resolveStorage(explicitWin);
  if (storage) {
    try {
      storage.removeItem(STAND_DOWN_ON_LEGACY_CONFLICT_STORAGE_KEY);
    } catch {
      // Ignore storage errors
    }
  }
  return true;
}

/**
 * Live read-only stability self-test invoked from Settings (Try / 能试).
 * Probes real window registry, observer bus, legacy-peer detector, failed installers,
 * and 10-minute flap window. Never records flaps or mutates counters (R3 / RA-M1 / D4).
 */
export function runWindowStabilitySelfTest(
  explicitWin?: Window | null,
  instanceId?: string | null,
): WindowStabilityCheck[] {
  const win =
    explicitWin !== undefined
      ? resolveExplicitWebWindow<Window>(explicitWin)
      : activeBundleWindow ?? resolveExplicitWebWindow<Window>(undefined);
  const status = getWindowLeaderStatus(win, instanceId);
  const bus = getDomObserverBusSnapshot();
  const flaps = getLeaderFlapAggregate(win);
  const conflict = getSidebarConflictState(win);

  const leaderCount = status.registered.filter((p) => p.role === "leader").length;
  // D22 (X1) & D23 (R3): single writer set is NOT proven if an older-format fallback object
  // or a fallback-single copy whose stop failed is present on the window.
  const unprovenPeerFallbackReasons: string[] = [];
  for (const pf of status.peerFallbacks) {
    if (pf.legacyFormat) {
      unprovenPeerFallbackReasons.push(`legacy-fallback-record:${pf.mode}`);
    } else if (pf.stopFailed) {
      unprovenPeerFallbackReasons.push("fallback-stop-failed");
    } else if (pf.mode === "fallback-single") {
      unprovenPeerFallbackReasons.push("peer-fallback-single");
    }
  }
  const singleLeaderOk =
    status.registrationMode === "normal" &&
    (status.registered.length === 0 || leaderCount === 1) &&
    unprovenPeerFallbackReasons.length === 0;
  const observerOk =
    status.role === "standby" ? bus.rootObservers === 0 : bus.rootObservers <= 1;
  const legacyOk = !status.legacyPeerDetected;
  const startOk = status.failedInstallers.length === 0;
  const flapsOk = flaps.last10mTotal === 0;

  return [
    {
      name: "window-leader",
      ok: singleLeaderOk,
      detail: `role=${status.role}, mode=${status.registrationMode}${status.registrationError ? ` (${status.registrationError})` : ""}${unprovenPeerFallbackReasons.length > 0 ? `, single-writer-unproven (${unprovenPeerFallbackReasons.join(", ")})` : ""}, copies=${status.registered.length}, leaders=${leaderCount}, p${status.protocol} v${status.version} (${status.buildId})`,
    },
    {
      name: "start-health",
      ok: startOk,
      detail: startOk
        ? "all installers started"
        : `failed: ${status.failedInstallers.join(", ")}`,
    },
    {
      name: "observer-bus",
      ok: observerOk,
      detail: `rootObservers=${bus.rootObservers}, subscribers=${bus.activeSubscribers}`,
    },
    {
      name: "legacy-peer",
      ok: legacyOk,
      detail: legacyOk
        ? "none detected"
        : `detected (${status.evidence.slice(0, 4).join(", ")})`,
    },
    {
      name: "sidebar-conflict",
      ok: conflict?.mode !== "stood-down",
      detail: conflict
        ? `${conflict.mode}${conflict.reason ? ` (${conflict.reason})` : ""}`
        : "unknown",
    },
    {
      name: "flaps-10m",
      ok: flapsOk,
      detail: flapsOk
        ? `0 flaps in last 10 min (${flaps.last10mEvents} event(s))`
        : `${flaps.last10mTotal} flap(s) in last 10 min (${Object.entries(flaps.last10mBySurface)
            .map(([s, n]) => `${s}:${n}`)
            .join(", ")})`,
    },
  ];
}
