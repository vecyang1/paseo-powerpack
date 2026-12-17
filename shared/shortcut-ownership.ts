/**
 * E16 Revision 2 & E17: Multi-host shortcut ownership, owner-routed saving plan,
 * store-lag pre-keypress title resolution, menu-path archive guard, and
 * title-hold revert circuit breaker.
 *
 * Pure zero-Node, Hermes-safe TypeScript (no DOM or Node imports).
 *
 * Because Paseo's `@getpaseo/plugin/client` exports `getPaseoClient(serverId)`
 * (verified in Paseo 0.21.3), a single copy can save title, pin, and archive to
 * any connected owning host directly without stepping aside:
 *
 *   Rule 1 (Save to owner): `resolveOwnerHostClientPlan` routes title/pin/archive
 *     to `getPaseoClient(owner)` when the owner is another host (never falling
 *     back to our own host's plugin RPC), and `client.paseo` when owner is ours
 *     or unknown.
 *   Rule 2 (Direct-save actions — title, pin, archive, F2/Option+R, E17 dblclick):
 *     our copy ALWAYS acts and calls `stopImmediatePropagation()`, whoever owns
 *     the session.
 *   Rule 3 (`otherCopyRanFirst`): true ONLY when `defaultPrevented` AND evidence
 *     of a legacy copy exists in the window (K10). We still act from pre-keypress
 *     state (store-lag model, review §3 points 1-5), settle legacy inline inputs
 *     via detached Escape (K1), and guard menu-originated archive via
 *     `composedPath()` (K4).
 *   Rule 4 (Actions needing the owning host's plugin server — Alt+Enter schedule
 *     run, Cmd+Shift+R reveal file, Cmd+L labels bar, Cmd+J quick jump):
 *       - ours -> act once + stopImmediatePropagation()
 *       - other + legacy copy present -> yield completely to the legacy copy
 *       - otherwise (no legacy copy present; standby new copies never count, K2)
 *         -> act once + stopImmediatePropagation() (unknown yields only when
 *         `defaultPrevented && legacyCopyPresent`).
 *   Rule 5 (Title hold): if another writer reverts our held title more than
 *     twice within 1 s, drop the hold, record a flap on `web:title-hold`, and
 *     re-sync DOM once from the store after 3.5 s (K12).
 */

export const TITLE_HOLD_FLAP_MODULE = "web";
export const TITLE_HOLD_FLAP_SURFACE = "title-hold";
export const TITLE_HOLD_MONITORED_SURFACE = `${TITLE_HOLD_FLAP_MODULE}:${TITLE_HOLD_FLAP_SURFACE}`;
export const TITLE_HOLD_REVERT_WINDOW_MS = 1000;
export const TITLE_HOLD_MAX_REVERTS_BEFORE_DROP = 2;
export const TITLE_HOLD_POST_DROP_RESYNC_MS = 3500;

export type SessionHostOwnership = "ours" | "other" | "unknown";

export type ShortcutActionKind = "direct-owner-save" | "owner-plugin-server";

export type SessionShortcutRule =
  | "rule2-direct-always-act"
  | "rule1-ours"
  | "rule2-other-yield"
  | "rule3-other-solo"
  | "rule4-unknown-yield"
  | "rule4-unknown-act";

export interface SessionShortcutDecisionInput {
  ownership: SessionHostOwnership;
  /** True ONLY when an older (legacy) copy is detected in this window (K2). */
  legacyCopyPresent?: boolean;
  /** Deprecated alias for `legacyCopyPresent` (kept for backward compatibility). */
  otherCopyPresent?: boolean;
  defaultPrevented: boolean;
  /**
   * - `"direct-owner-save"` (Rule 2): title, pin, archive, inline/dblclick rename.
   * - `"owner-plugin-server"` (Rule 4): Alt+Enter, Cmd+Shift+R, Cmd+L, Cmd+J.
   */
  actionKind?: ShortcutActionKind;
}

export interface SessionShortcutDecision {
  shouldAct: boolean;
  shouldPreventDefault: boolean;
  shouldStopPropagation: boolean;
  shouldStopImmediatePropagation: boolean;
  /**
   * True ONLY when `defaultPrevented` was already set AND a legacy copy is
   * present in this window (K10). Never triggered by unrelated listeners alone.
   */
  otherCopyRanFirst: boolean;
  rule: SessionShortcutRule;
}

export interface ShortcutGuardEventLike {
  defaultPrevented?: boolean;
  preventDefault?(): void;
  stopPropagation?(): void;
  stopImmediatePropagation?(): void;
  composedPath?(): unknown[];
}

const PASEO_PLUGIN_SOURCE_URL_RE = /paseo-plugin:\/\/([^/\s:)\]]+)\//i;

export function normalizeServerId(raw?: string | null): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * S2: Treats the placeholder `"local"` (from unprefixed or legacy DOM keys) as unknown (`null`)
 * so callers fall back to the active route and session store instead of requesting an unknown host `"local"`.
 */
export function normalizeExplicitHostServerId(raw?: string | null): string | null {
  const norm = normalizeServerId(raw);
  if (!norm || norm.toLowerCase() === "local") return null;
  return norm;
}

/**
 * Extracts this bundle's owning host `serverId` from Paseo's client bundle
 * `//# sourceURL=paseo-plugin://<serverId>/<pluginId>/index.client.js` stack frame.
 */
export function extractOwnServerIdFromStack(stack?: string | null): string | null {
  if (typeof stack !== "string" || !stack) return null;
  const match = stack.match(PASEO_PLUGIN_SOURCE_URL_RE);
  if (!match?.[1]) return null;
  try {
    return normalizeServerId(decodeURIComponent(match[1]));
  } catch {
    return normalizeServerId(match[1]);
  }
}

/**
 * Extracts an explicit host prefix from a workspace reference such as
 * `srv_alpha:wks_123`, `local:wks_123`, or `sidebar-workspace-row-srv_alpha:wks_123`.
 * Returns null when the reference has no host prefix.
 */
export function extractServerIdFromWorkspaceRef(workspaceRef?: string | null): string | null {
  if (typeof workspaceRef !== "string") return null;
  const trimmed = workspaceRef.trim().replace(/^sidebar-workspace-row-/, "");
  if (!trimmed) return null;
  const colonIdx = trimmed.lastIndexOf(":");
  if (colonIdx <= 0) return null;
  const prefix = trimmed.slice(0, colonIdx).trim();
  const rest = trimmed.slice(colonIdx + 1).trim();
  if (!prefix || !rest) return null;
  return prefix;
}

/**
 * Extracts `{ serverId, workspaceId }` from a Paseo pathname like
 * `/h/<serverId>/workspace/<workspaceId>`.
 */
export function extractServerIdFromRoutePath(pathname?: string | null): {
  serverId: string | null;
  workspaceId: string | null;
} {
  if (typeof pathname !== "string" || !pathname) {
    return { serverId: null, workspaceId: null };
  }
  const hostMatch = pathname.match(/^\/h\/([^/?#]+)\/workspace\/([^/?#]+)/);
  if (hostMatch?.[1] && hostMatch?.[2]) {
    const decodeSafe = (val: string): string | null => {
      try {
        return normalizeServerId(decodeURIComponent(val));
      } catch {
        return normalizeServerId(val);
      }
    };
    return {
      serverId: decodeSafe(hostMatch[1]),
      workspaceId: decodeSafe(hostMatch[2]),
    };
  }
  return { serverId: null, workspaceId: null };
}

/**
 * Classifies whether a target session belongs to our copy's host ("ours"),
 * another host ("other"), or cannot be determined ("unknown").
 *
 * `"local"` is only aliased to `localServerId` when the runtime session store
 * explicitly identifies which serverId is the local daemon, preventing a remote
 * copy from falsely claiming a `"local:..."` DOM key.
 */
export function classifySessionHostOwnership(input: {
  ownServerId?: string | null;
  targetServerId?: string | null;
  localServerId?: string | null;
}): SessionHostOwnership {
  const ownRaw = normalizeServerId(input.ownServerId);
  const targetRaw = normalizeServerId(input.targetServerId);
  if (!ownRaw || !targetRaw) return "unknown";

  const localId = normalizeServerId(input.localServerId);
  const canonicalize = (id: string): string =>
    localId && id.toLowerCase() === "local" ? localId : id;

  const own = canonicalize(ownRaw);
  const target = canonicalize(targetRaw);
  return own === target ? "ours" : "other";
}

export interface OwnerHostClientPlan {
  ownership: SessionHostOwnership;
  /** Canonical target serverId to pass to `getPaseoClient(ownerServerId)` when applicable. */
  ownerServerId: string | null;
  /** True when mutations MUST use `getPaseoClient(ownerServerId)` instead of `client.paseo`. */
  useGetPaseoClient: boolean;
  /**
   * True ONLY when the session belongs to our own host or its owner is completely unknown.
   * Strictly false whenever the session is known to belong to another host (Rule 1).
   */
  allowOwnPluginRpcFallback: boolean;
}

/**
 * Determines which Paseo client should persist title, pin, or archive for a
 * workspace (E16 rev 2 Rule 1):
 *   - Session belongs to another host -> `getPaseoClient(owner)`, NO own-RPC fallback.
 *   - Own host id unreadable, but target owner host id is known -> `getPaseoClient(owner)`,
 *     NO own-RPC fallback (keeps saves routed accurately even if stack serverId fails).
 *   - Session belongs to our host OR owner is unknown -> `client.paseo`, own-RPC fallback allowed.
 */
export function resolveOwnerHostClientPlan(input: {
  ownServerId?: string | null;
  targetServerId?: string | null;
  localServerId?: string | null;
}): OwnerHostClientPlan {
  const ownRaw = normalizeServerId(input.ownServerId);
  const targetRaw = normalizeServerId(input.targetServerId);
  const localId = normalizeServerId(input.localServerId);
  const canonicalTarget =
    targetRaw && localId && targetRaw.toLowerCase() === "local" ? localId : targetRaw;
  const ownership = classifySessionHostOwnership({
    ownServerId: ownRaw,
    targetServerId: canonicalTarget,
    localServerId: localId,
  });

  if (ownership === "ours") {
    return {
      ownership: "ours",
      ownerServerId: canonicalTarget,
      useGetPaseoClient: false,
      allowOwnPluginRpcFallback: true,
    };
  }

  if (ownership === "other" && canonicalTarget) {
    return {
      ownership: "other",
      ownerServerId: canonicalTarget,
      useGetPaseoClient: true,
      allowOwnPluginRpcFallback: false,
    };
  }

  // Own host id missing (e.g. K9 stack unreadable), yet session store/route tells us
  // the exact owner host id (non-placeholder): route via getPaseoClient(owner) so we
  // still persist to the true owner host and never write to the wrong host.
  if (canonicalTarget && canonicalTarget.toLowerCase() !== "local") {
    return {
      ownership: "unknown",
      ownerServerId: canonicalTarget,
      useGetPaseoClient: true,
      allowOwnPluginRpcFallback: false,
    };
  }

  return {
    ownership: "unknown",
    ownerServerId: null,
    useGetPaseoClient: false,
    allowOwnPluginRpcFallback: true,
  };
}

/**
 * Implements E16 rev 2 Rules 2, 3, and 4 in one shared pure decision helper.
 */
export function decideSessionShortcutAction(
  input: SessionShortcutDecisionInput,
): SessionShortcutDecision {
  const legacyPresent = Boolean(input.legacyCopyPresent ?? input.otherCopyPresent);
  const otherCopyRanFirst = Boolean(input.defaultPrevented) && legacyPresent;
  const actionKind: ShortcutActionKind = input.actionKind ?? "owner-plugin-server";

  // Rule 2: title, pin, archive — our copy ALWAYS acts and calls stopImmediatePropagation,
  // whoever owns the session.
  if (actionKind === "direct-owner-save") {
    return {
      shouldAct: true,
      shouldPreventDefault: true,
      shouldStopPropagation: true,
      shouldStopImmediatePropagation: true,
      otherCopyRanFirst,
      rule: "rule2-direct-always-act",
    };
  }

  // Rule 4: actions needing the owning host's plugin server (Alt+Enter, Cmd+Shift+R, Cmd+L, Cmd+J).
  if (input.ownership === "ours") {
    return {
      shouldAct: true,
      shouldPreventDefault: true,
      shouldStopPropagation: true,
      shouldStopImmediatePropagation: true,
      otherCopyRanFirst,
      rule: "rule1-ours",
    };
  }

  if (input.ownership === "other") {
    if (legacyPresent) {
      return {
        shouldAct: false,
        shouldPreventDefault: false,
        shouldStopPropagation: false,
        shouldStopImmediatePropagation: false,
        otherCopyRanFirst,
        rule: "rule2-other-yield",
      };
    }
    return {
      shouldAct: true,
      shouldPreventDefault: true,
      shouldStopPropagation: true,
      shouldStopImmediatePropagation: true,
      otherCopyRanFirst: false,
      rule: "rule3-other-solo",
    };
  }

  // Owner unknown: yield only when a legacy copy already ran first on this key press (K10).
  if (otherCopyRanFirst) {
    return {
      shouldAct: false,
      shouldPreventDefault: false,
      shouldStopPropagation: false,
      shouldStopImmediatePropagation: false,
      otherCopyRanFirst: true,
      rule: "rule4-unknown-yield",
    };
  }
  return {
    shouldAct: true,
    shouldPreventDefault: true,
    shouldStopPropagation: true,
    shouldStopImmediatePropagation: true,
    otherCopyRanFirst: false,
    rule: "rule4-unknown-act",
  };
}

/**
 * Applies the event propagation flags dictated by `decideSessionShortcutAction`.
 */
export function applySessionShortcutEventGuards(
  ev: ShortcutGuardEventLike,
  decision: SessionShortcutDecision,
): void {
  if (decision.shouldPreventDefault) {
    ev.preventDefault?.();
  }
  if (decision.shouldStopPropagation) {
    ev.stopPropagation?.();
  }
  if (decision.shouldStopImmediatePropagation) {
    ev.stopImmediatePropagation?.();
  }
}

/**
 * K4: Detects whether a keydown event originated inside Paseo's sidebar
 * workspace context menu by inspecting `ev.composedPath()` (which is frozen
 * at dispatch time even if a legacy copy clicked Archive and closed the menu
 * in a microtask before our listener ran).
 */
export function isEventFromSidebarWorkspaceMenu(ev: ShortcutGuardEventLike | null | undefined): boolean {
  if (!ev || typeof ev.composedPath !== "function") return false;
  try {
    const path = ev.composedPath();
    if (!Array.isArray(path)) return false;
    for (let i = 0; i < path.length; i += 1) {
      const node = path[i] as {
        getAttribute?: (name: string) => string | null;
        dataset?: { testid?: string };
      } | null;
      if (!node) continue;
      const tid =
        (typeof node.getAttribute === "function" ? node.getAttribute("data-testid") : null) ??
        node.dataset?.testid ??
        "";
      if (tid.startsWith("sidebar-workspace-menu-")) {
        return true;
      }
    }
  } catch {
    // Ignore errors in minimal mock events
  }
  return false;
}

export type PreKeypressTitleSource =
  | "pending-sync"
  | "session-store"
  | "page"
  | "fallback"
  | "none";

export interface PreKeypressTitleResolution {
  title: string | null;
  source: PreKeypressTitleSource;
  /** True when an external title change invalidated our active title hold. */
  invalidatedHold: boolean;
}

export interface ExplicitTitleHoldSnapshot {
  title: string;
  storeBefore?: string | null;
  ours?: readonly string[];
  confirmedByStore?: boolean;
}

/**
 * Resolves the pre-keypress title for Option+D done-prefix toggling using
 * E16 rev 2 Rule 3 (review §3 points 1–5):
 *
 *   1. The title hold remembers what `useSessionStore` held before our write
 *      (`storeBefore`), every title we wrote in the 3.5 s window (`ours`), and
 *      whether the store has already shown our pending title (`confirmedByStore`).
 *   2. Once the store has shown `hold.title` (`confirmedByStore`), the store is
 *      confirmed and decides from then on (point 5). Otherwise, if the store is
 *      still `storeBefore` or one of `ours` (and != `hold.title`), the store is
 *      lagging. If the store changed to any other value Y, an external rename
 *      occurred: invalidate the hold and use the store (Y).
 *   3. When another copy did NOT run first (`!otherCopyRanFirst`): page wins.
 *      Only use `hold.title` when `storeLags` AND the page has no title or still
 *      displays `storeBefore`. When the sidebar row is absent, a lagging store
 *      must not outrank `hold.title`.
 *   4. When another copy DID run first (`otherCopyRanFirst`): never read the
 *      page (already mutated by legacy). Use `hold.title` when the hold is still
 *      valid (store absent, equals `hold.title`, or lagging); otherwise use store.
 */
export function resolvePreKeypressTitleForDoneToggle(input: {
  hold?: ExplicitTitleHoldSnapshot | null;
  /** Legacy shorthand when caller only has a pending title string without hold metadata. */
  pendingTitle?: string | null;
  storeTitle?: string | null;
  /** Non-monogram page title candidate (e.g. agent-tab -> sidebar -> header). */
  pageTitle?: string | null;
  /** Sidebar-specific raw title (when caller separates sidebar from header). */
  sidebarTitle?: string | null;
  /** Header-specific raw title (when caller separates sidebar from header). */
  headerTitle?: string | null;
  /** Agent-tab raw title (highest page priority when !otherCopyRanFirst). */
  agentTabTitle?: string | null;
  fallbackMonogramTitle?: string | null;
  otherCopyRanFirst: boolean;
  isMonogramLike?: (value: string) => boolean;
}): PreKeypressTitleResolution {
  const isMonogram =
    input.isMonogramLike ?? ((val: string) => /^(?:d\s+)*[A-Za-z0-9]$/.test(val.trim()));

  const clean = (val?: string | null): string => (typeof val === "string" ? val.trim() : "");
  const nm = (val?: string | null): string => {
    const c = clean(val);
    return c && !isMonogram(c) ? c : "";
  };

  const holdTitle = clean(input.hold?.title ?? input.pendingTitle);
  const hold: ExplicitTitleHoldSnapshot | null = holdTitle
    ? {
        title: holdTitle,
        storeBefore: input.hold?.storeBefore ?? null,
        ours: input.hold?.ours ?? [holdTitle],
        confirmedByStore: Boolean(input.hold?.confirmedByStore),
      }
    : null;

  const storeRaw = clean(input.storeTitle);
  const store = nm(storeRaw);
  const holdBefore = clean(hold?.storeBefore);
  const holdOurs = (hold?.ours ?? []).map((item) => clean(item)).filter(Boolean);

  // Point 5: if the store currently matches hold.title OR was previously observed matching it,
  // the hold is store-confirmed and store decides from then on.
  const storeMatchesHold = Boolean(hold && storeRaw && storeRaw === hold.title);
  const confirmed = Boolean(hold && (hold.confirmedByStore || storeMatchesHold));

  // Point 2: lagging means unconfirmed AND store still holds storeBefore or one of our writes.
  const storeLags = Boolean(
    hold &&
      !confirmed &&
      storeRaw &&
      storeRaw !== hold.title &&
      ((holdBefore && storeRaw === holdBefore) || holdOurs.includes(storeRaw)),
  );

  // External rename detection:
  //   - Unconfirmed hold, yet store changed to a value Y that is neither hold.title, storeBefore, nor in ours.
  //   - Confirmed hold, yet store later changed away from hold.title (even back to storeBefore!).
  const storeChangedExternally = Boolean(
    hold &&
      storeRaw &&
      storeRaw !== hold.title &&
      !storeLags,
  );

  // Point 4: another copy already ran first on this key press — never inspect the mutated page DOM.
  if (input.otherCopyRanFirst) {
    if (hold && !storeChangedExternally && (!storeRaw || storeMatchesHold || storeLags)) {
      return { title: hold.title, source: "pending-sync", invalidatedHold: false };
    }
    if (store) {
      return {
        title: store,
        source: "session-store",
        invalidatedHold: storeChangedExternally,
      };
    }
    if (storeRaw) {
      return {
        title: storeRaw,
        source: "session-store",
        invalidatedHold: storeChangedExternally,
      };
    }
    return { title: null, source: "none", invalidatedHold: storeChangedExternally };
  }

  // Point 2 & Point 5: if store changed externally (including after confirmation),
  // the hold is invalidated and the store's new value wins immediately.
  if (storeChangedExternally) {
    return {
      title: store || storeRaw,
      source: "session-store",
      invalidatedHold: true,
    };
  }

  // Point 3: another copy did NOT run first — page wins unless store is lagging AND
  // the page has no title or still shows `storeBefore` (e.g. Paseo re-rendered old title
  // or the sidebar row is absent).
  const hasSeparatePageFields =
    input.sidebarTitle !== undefined ||
    input.headerTitle !== undefined ||
    input.agentTabTitle !== undefined;

  const pageCandidate = hasSeparatePageFields
    ? nm(input.agentTabTitle) ||
      nm(input.sidebarTitle) ||
      (hold && storeLags ? "" : store) ||
      nm(input.headerTitle)
    : nm(input.pageTitle);

  if (
    hold &&
    storeLags &&
    (!pageCandidate || (holdBefore && pageCandidate === holdBefore))
  ) {
    return { title: hold.title, source: "pending-sync", invalidatedHold: false };
  }

  if (pageCandidate) {
    const pageCameFromStore =
      hasSeparatePageFields &&
      !nm(input.agentTabTitle) &&
      !nm(input.sidebarTitle) &&
      Boolean(store) &&
      pageCandidate === store;
    return {
      title: pageCandidate,
      source: pageCameFromStore ? "session-store" : "page",
      invalidatedHold: false,
    };
  }

  // When page has no non-monogram title and we have an active unconfirmed hold (e.g. row hidden,
  // store absent or matching hold), honor the hold before falling back to store/monogram.
  if (hold && (!storeRaw || storeMatchesHold || storeLags)) {
    return { title: hold.title, source: "pending-sync", invalidatedHold: false };
  }

  if (store) {
    return { title: store, source: "session-store", invalidatedHold: false };
  }

  // Legitimate 1-character titles ("A")
  if (holdTitle) {
    return { title: holdTitle, source: "pending-sync", invalidatedHold: false };
  }
  if (storeRaw) {
    return { title: storeRaw, source: "session-store", invalidatedHold: false };
  }
  const fallback = clean(input.fallbackMonogramTitle) || clean(input.pageTitle);
  if (fallback) {
    return { title: fallback, source: "fallback", invalidatedHold: false };
  }

  return { title: null, source: "none", invalidatedHold: false };
}

export interface TitleHoldRevertVerdict {
  prunedTimestamps: number[];
  revertCountInWindow: number;
  shouldDrop: boolean;
}

/**
 * Tracks external title reverts during the 3.5 s explicit title hold (E16 Rule 5).
 * When another writer reverts our held title more than `maxAllowedReverts` times
 * (default: > 2, i.e. 3rd revert) within `windowMs` (default: 1000 ms), signals
 * the caller to drop the hold and record a flap on `web:title-hold`.
 */
export function recordTitleHoldRevertAndCheckDrop(
  revertTimestampsMs: readonly number[],
  nowMs: number,
  windowMs: number = TITLE_HOLD_REVERT_WINDOW_MS,
  maxAllowedReverts: number = TITLE_HOLD_MAX_REVERTS_BEFORE_DROP,
): TitleHoldRevertVerdict {
  const cutoff = nowMs - Math.max(1, windowMs);
  const prunedTimestamps: number[] = [];
  for (let i = 0; i < revertTimestampsMs.length; i += 1) {
    const ts = revertTimestampsMs[i];
    if (typeof ts === "number" && Number.isFinite(ts) && ts >= cutoff && ts <= nowMs) {
      prunedTimestamps.push(ts);
    }
  }
  prunedTimestamps.push(nowMs);
  return {
    prunedTimestamps,
    revertCountInWindow: prunedTimestamps.length,
    shouldDrop: prunedTimestamps.length > maxAllowedReverts,
  };
}

export const WORKSPACE_NOT_FOUND_ERROR_PREFIX = "Workspace not found";
export const ARCHIVE_UNSUPPORTED_ERROR = "Archive is not supported by this version of Paseo";
export const ARCHIVE_EMPTY_RESPONSE_ERROR = "Archive returned an empty response";

/**
 * S1 + S4 SSOT: A failed archive counts as "already gone" ONLY when the error message
 * starts with `"Workspace not found"` — never by querying partial `workspaces.list()`
 * (newest 200 non-background only) or an unhydrated client session store.
 */
export function isWorkspaceNotFoundError(errOrMessage: unknown): boolean {
  const msg =
    typeof errOrMessage === "string"
      ? errOrMessage.trim()
      : errOrMessage instanceof Error
        ? errOrMessage.message.trim()
        : errOrMessage &&
            typeof errOrMessage === "object" &&
            "message" in errOrMessage &&
            typeof (errOrMessage as { message?: unknown }).message === "string"
          ? (errOrMessage as { message: string }).message.trim()
          : "";
  return msg.startsWith(WORKSPACE_NOT_FOUND_ERROR_PREFIX);
}

export type ArchiveResponseOutcome =
  | { status: "archived"; archivedAt: string | null; alreadyGone?: boolean }
  | { status: "canceled"; message?: string }
  | { status: "failed"; error: string };

/**
 * R2 + S1 + S4 SSOT: Paseo 0.21.3 `archiveWorkspace` resolves with `{ archivedAt, error, canceled }`
 * instead of rejecting when an archive fails or is canceled by the user.
 * - Null/undefined/non-object/empty `{}` responses ALWAYS fail with a clear error message.
 * - `canceled: true` returns `{ status: "canceled" }` (no error toast, no archived toast).
 * - Errors starting with `"Workspace not found"` count as `{ status: "archived", alreadyGone: true }`.
 * - Any other `error` or `ok: false` fails with its message.
 * Shared by both client (`index.client.tsx`) and server (`server/handlers.ts`).
 */
export function classifyArchiveWorkspaceResponse(res: unknown): ArchiveResponseOutcome {
  if (
    !res ||
    typeof res !== "object" ||
    Array.isArray(res) ||
    Object.keys(res as Record<string, unknown>).length === 0
  ) {
    return { status: "failed", error: ARCHIVE_EMPTY_RESPONSE_ERROR };
  }
  const rec = res as {
    ok?: unknown;
    error?: unknown;
    canceled?: unknown;
    archivedAt?: unknown;
    archivingAt?: unknown;
    message?: unknown;
  };
  if (rec.canceled === true) {
    const msg =
      typeof rec.error === "string" && rec.error.trim()
        ? rec.error.trim()
        : typeof rec.message === "string" && rec.message.trim()
          ? rec.message.trim()
          : undefined;
    return msg ? { status: "canceled", message: msg } : { status: "canceled" };
  }
  if (typeof rec.error === "string" && rec.error.trim().length > 0) {
    const errText = rec.error.trim();
    if (isWorkspaceNotFoundError(errText)) {
      return { status: "archived", archivedAt: null, alreadyGone: true };
    }
    return { status: "failed", error: errText };
  }
  if (rec.ok === false) {
    const msg =
      typeof rec.message === "string" && rec.message.trim()
        ? rec.message.trim()
        : "Failed to archive workspace";
    if (isWorkspaceNotFoundError(msg)) {
      return { status: "archived", archivedAt: null, alreadyGone: true };
    }
    return { status: "failed", error: msg };
  }
  const archivedAt =
    typeof rec.archivingAt === "string"
      ? rec.archivingAt
      : typeof rec.archivedAt === "string"
        ? rec.archivedAt
        : null;
  return { status: "archived", archivedAt };
}
