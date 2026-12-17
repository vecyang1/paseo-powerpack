/**
 * Shared rAF-coalesced DOM MutationObserver bus & visibility/state-gated interval utility
 * for `file-inspector-finder` (Performance Engineering Patterns #15 & #16).
 *
 * Eliminates N×M MutationObserver fanout (20+ independent `document.body` observers) and
 * background/idle `setInterval` wakeups in the desktop web renderer:
 * 1. Mounts at most ONE ref-counted root `MutationObserver` per `document.body` target.
 * 2. Runs `isPluginInternalMutationBatch` ONCE at bus entry before waking any subscriber.
 * 3. Coalesces streaming DOM bursts into a single animation frame (`requestAnimationFrame`
 *    with `setTimeout` fallback in hidden/headless/test environments) plus optional
 *    per-subscriber `minIntervalMs` throttling and noisy-subtree filtering.
 * 4. Gates periodic timers on `document.visibilityState` (with debounced visible catch-up)
 *    and optional fast in-memory state predicates (`shouldRun`), exposing live counters on
 *    `window.__paseoFinderDomBus`.
 */

import { isPluginInternalMutationBatch, PLUGIN_INJECTED_ATTR } from "./dom-overlay-guard";
import { POWERPACK_WINDOW_PROTOCOL } from "../shared/powerpack-protocol";

export const PLUGIN_OWNER_ATTR = "data-paseo-finder-owner";
export const PLUGIN_KEY_ATTR = "data-paseo-finder-key";
export const PLUGIN_DESIRED_TEXT_ATTR = "data-paseo-finder-desired-text";
export const DOM_BUS_PROTOCOL_SYMBOL = Symbol.for("paseo.powerpack.dom-bus-protocol.v2");

export const MAX_FLAP_COUNTER_KEYS = 64;
export const FLAP_REMOVE_WINDOW_MS = 2_000;
export const FLAP_BUCKET_MS = 10_000;
export const FLAP_ROLLING_WINDOW_MS = 10 * 60 * 1000;
/**
 * D13 / D25 (W1): Maximum synchronous microtask dispatches that WRITE to the DOM allowed for a
 * single `syncDispatch` subscriber within one animation frame before falling back to rAF delivery
 * and recording a `"sync-cap"` event. Read-only dispatches do not consume this quota.
 */
export const MAX_SYNC_DISPATCHES_PER_FRAME = 4;
/**
 * D25 (W1): Separate per-frame bound on read-only synchronous dispatches so bursty unrelated
 * streaming mutations (e.g. 1000 characterData callbacks in one frame) remain cheap while still
 * allowing typical streaming bursts (N=4..10+) to leave the write quota untouched.
 */
export const MAX_SYNC_READONLY_DISPATCHES_PER_FRAME = 64;
const MAX_PENDING_REMOVALS = 128;
const MAX_DESCENDANT_OWNED_SCAN = 32;
const OVERFLOW_FLAP_COUNTER_KEY = "overflow|other|remove|unknown";
const OVERFLOW_EVENT_COUNTER_KEY = "overflow|other|selfcheck|unknown";

export type FlapKind =
  | "remove"
  | "revert"
  | "foreign-overwrite"
  | "watchdog"
  | "selfcheck"
  | "native-refresh"
  | "stand-down"
  | "resume"
  | "legacy-evidence"
  | "sync-cap"
  | "sync-backoff";
export type FlapWriter = "native" | "foreign" | "legacy" | "peer" | "self" | "unknown";

/** D4: only remove, revert, and foreign-overwrite count as flaps; all other kinds are events. */
export function isFlapKind(kind: FlapKind): boolean {
  return kind === "remove" || kind === "revert" || kind === "foreign-overwrite";
}

export interface FlapEvent {
  module: string; // bus id, e.g. "sidebar-child-sessions"
  surface: string; // e.g. "tab-block", "style", "turn-footer"
  kind: FlapKind;
  writer?: FlapWriter;
  trigger?: string; // "hover" | "interval" | "mutation" | "remount" | free text, short
  detail?: string; // short, no session titles, no paths
}

export interface FlapAggregateSnapshot {
  bucketWindowMs: number;
  totalFlaps: number;
  last10mTotal: number;
  counts: Record<string, number>;
  last10mCounts: Record<string, number>;
  last10mBySurface: Record<string, number>;
  totalEvents: number;
  last10mEvents: number;
  eventCounts: Record<string, number>;
  last10mEventCounts: Record<string, number>;
  lastFlapAt: string | null;
  counterKeys: number;
}

interface FlapTimeBucket {
  startMs: number;
  counts: Map<string, number>;
  eventCounts: Map<string, number>;
}

interface PendingRemovalRecord {
  at: number;
  nodeRef: WeakRef<object> | null;
  fallbackNode?: object;
}

interface DesiredTextState {
  text: string;
  desired: string;
  seenMismatchText: string | null;
  seenMismatchDesired: string | null;
}

interface FlapWindowState {
  counts: Map<string, number>;
  eventCounts: Map<string, number>;
  buckets: FlapTimeBucket[];
  totalFlaps: number;
  totalEvents: number;
  lastFlapAt: string | null;
  recentRemovals: Map<string, PendingRemovalRecord>;
  lastDesiredTextByNode: WeakMap<object, DesiredTextState>;
}

let flapStateByWin = new WeakMap<object, FlapWindowState>();
let flapClockOverride: (() => number) | null = null;
const flapEventListeners = new Set<(event: FlapEvent, targetWin: object) => void>();
let markedOwnedNodeCount = 0;
let markedOwnedNodes = new WeakSet<object>();

export function getFlapClockNowMs(): number {
  return flapClockOverride ? flapClockOverride() : Date.now();
}

function flapNow(): number {
  return getFlapClockNowMs();
}

export function setFlapClockForTests(clock: (() => number) | null): void {
  flapClockOverride = clock;
}

export function subscribeFlapEvents(
  listener: (event: FlapEvent, targetWin: object) => void,
): () => void {
  flapEventListeners.add(listener);
  return () => {
    flapEventListeners.delete(listener);
  };
}

function makePendingRemovalRecord(node: object, at: number): PendingRemovalRecord {
  if (typeof WeakRef === "function") {
    return { at, nodeRef: new WeakRef(node) };
  }
  return { at, nodeRef: null, fallbackNode: node };
}

function derefPendingRemovalNode(rec: PendingRemovalRecord): object | undefined {
  if (rec.nodeRef) return rec.nodeRef.deref();
  return rec.fallbackNode;
}

function sanitizeFlapToken(raw: string | undefined, fallback: string): string {
  const cleaned = (raw ?? "")
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return cleaned || fallback;
}

function parseOwnerAttr(rawOwner: string): { module: string; surface: string } {
  const trimmed = rawOwner.trim();
  const idx = trimmed.indexOf(":");
  if (idx > 0) {
    return {
      module: sanitizeFlapToken(trimmed.slice(0, idx), "dom"),
      surface: sanitizeFlapToken(trimmed.slice(idx + 1), "node"),
    };
  }
  return {
    module: sanitizeFlapToken(trimmed, "dom"),
    surface: "node",
  };
}

function resolveFlapTargetKey(win?: Window | BusWindowLike | null): object {
  if (win && typeof win === "object") return win;
  if (typeof window !== "undefined" && typeof window === "object") {
    return window as unknown as object;
  }
  return globalThis;
}

function getOrCreateFlapState(winKey: object): FlapWindowState {
  let state = flapStateByWin.get(winKey);
  if (!state) {
    state = {
      counts: new Map<string, number>(),
      eventCounts: new Map<string, number>(),
      buckets: [],
      totalFlaps: 0,
      totalEvents: 0,
      lastFlapAt: null,
      recentRemovals: new Map<string, PendingRemovalRecord>(),
      lastDesiredTextByNode: new WeakMap<object, DesiredTextState>(),
    };
    flapStateByWin.set(winKey, state);
  }
  return state;
}

function pruneFlapBuckets(state: FlapWindowState, nowMs: number): void {
  const cutoff = nowMs - FLAP_ROLLING_WINDOW_MS;
  while (state.buckets.length > 0 && state.buckets[0].startMs + FLAP_BUCKET_MS <= cutoff) {
    state.buckets.shift();
  }
}

function recordFlapIntoState(state: FlapWindowState, event: FlapEvent, winKey: object): void {
  const nowMs = flapNow();
  const mod = sanitizeFlapToken(event.module, "unknown");
  const surf = sanitizeFlapToken(event.surface, "unknown");
  const kind = event.kind;
  const writer: FlapWriter = event.writer ?? "unknown";
  const rawKey = `${mod}|${surf}|${kind}|${writer}`;

  const bucketStart = Math.floor(nowMs / FLAP_BUCKET_MS) * FLAP_BUCKET_MS;
  let bucket = state.buckets[state.buckets.length - 1];
  if (!bucket || bucket.startMs !== bucketStart) {
    bucket = {
      startMs: bucketStart,
      counts: new Map<string, number>(),
      eventCounts: new Map<string, number>(),
    };
    state.buckets.push(bucket);
  }

  if (isFlapKind(kind)) {
    let key = rawKey;
    if (!state.counts.has(rawKey) && state.counts.size >= MAX_FLAP_COUNTER_KEYS - 1) {
      key = OVERFLOW_FLAP_COUNTER_KEY;
    }
    state.counts.set(key, (state.counts.get(key) ?? 0) + 1);
    state.totalFlaps += 1;
    state.lastFlapAt = new Date(nowMs).toISOString();
    bucket.counts.set(key, (bucket.counts.get(key) ?? 0) + 1);
  } else {
    let key = rawKey;
    if (!state.eventCounts.has(rawKey) && state.eventCounts.size >= MAX_FLAP_COUNTER_KEYS - 1) {
      key = OVERFLOW_EVENT_COUNTER_KEY;
    }
    state.eventCounts.set(key, (state.eventCounts.get(key) ?? 0) + 1);
    state.totalEvents += 1;
    bucket.eventCounts.set(key, (bucket.eventCounts.get(key) ?? 0) + 1);
  }

  pruneFlapBuckets(state, nowMs);

  for (const listener of flapEventListeners) {
    try {
      listener(event, winKey);
    } catch {
      // Isolate flap listener errors
    }
  }
}

/**
 * Records an explicit flap or stability event (`remove` | `revert` | `foreign-overwrite` are
 * flaps; `watchdog` | `selfcheck` | `native-refresh` | `stand-down` | `resume` are events).
 */
export function recordFlap(event: FlapEvent, win?: Window): void {
  const winKey = resolveFlapTargetKey(win);
  const state = getOrCreateFlapState(winKey);
  recordFlapIntoState(state, event, winKey);
}

/**
 * Returns the bounded aggregate flap & event snapshot for the given window (or current window).
 */
export function getFlapAggregate(win?: Window | BusWindowLike | null): FlapAggregateSnapshot {
  const winKey = resolveFlapTargetKey(win);
  const state = flapStateByWin.get(winKey);
  if (!state) {
    return {
      bucketWindowMs: FLAP_BUCKET_MS,
      totalFlaps: 0,
      last10mTotal: 0,
      counts: {},
      last10mCounts: {},
      last10mBySurface: {},
      totalEvents: 0,
      last10mEvents: 0,
      eventCounts: {},
      last10mEventCounts: {},
      lastFlapAt: null,
      counterKeys: 0,
    };
  }
  const nowMs = flapNow();
  pruneFlapBuckets(state, nowMs);

  const counts: Record<string, number> = {};
  for (const [k, v] of state.counts.entries()) {
    counts[k] = v;
  }
  const eventCounts: Record<string, number> = {};
  for (const [k, v] of state.eventCounts.entries()) {
    eventCounts[k] = v;
  }

  const last10mCounts: Record<string, number> = {};
  const last10mBySurface: Record<string, number> = {};
  const last10mEventCounts: Record<string, number> = {};
  let last10mTotal = 0;
  let last10mEvents = 0;
  for (const bucket of state.buckets) {
    for (const [k, v] of bucket.counts.entries()) {
      last10mCounts[k] = (last10mCounts[k] ?? 0) + v;
      last10mTotal += v;
      const parts = k.split("|");
      const surfaceKey = `${parts[0] ?? "unknown"}:${parts[1] ?? "unknown"}`;
      last10mBySurface[surfaceKey] = (last10mBySurface[surfaceKey] ?? 0) + v;
    }
    for (const [k, v] of bucket.eventCounts.entries()) {
      last10mEventCounts[k] = (last10mEventCounts[k] ?? 0) + v;
      last10mEvents += v;
    }
  }

  return {
    bucketWindowMs: FLAP_BUCKET_MS,
    totalFlaps: state.totalFlaps,
    last10mTotal,
    counts,
    last10mCounts,
    last10mBySurface,
    totalEvents: state.totalEvents,
    last10mEvents,
    eventCounts,
    last10mEventCounts,
    lastFlapAt: state.lastFlapAt,
    counterKeys: state.counts.size,
  };
}

/**
 * Marks a plugin-created node: data-paseo-finder-injected="true", data-paseo-finder-owner=owner,
 * data-paseo-finder-key=key.
 */
export function markOwned(node: Element, owner: string, key?: string): void {
  if (!node || typeof (node as { setAttribute?: unknown }).setAttribute !== "function") return;
  node.setAttribute(PLUGIN_INJECTED_ATTR, "true");
  node.setAttribute(PLUGIN_OWNER_ATTR, owner);
  if (key !== undefined && key.length > 0) {
    node.setAttribute(PLUGIN_KEY_ATTR, key);
  }
  if (!markedOwnedNodes.has(node as unknown as object)) {
    markedOwnedNodes.add(node as unknown as object);
    markedOwnedNodeCount += 1;
  }
}

interface MinimalOwnedElementLike {
  nodeType?: number;
  textContent?: string | null;
  parentElement?: unknown;
  children?: ArrayLike<unknown>;
  getAttribute?(name: string): string | null;
  querySelectorAll?(selector: string): ArrayLike<unknown>;
}

function collectOwnedElements(
  root: unknown,
  out: Array<{ node: object; owner: string; key: string }>,
): void {
  if (!root || typeof root !== "object" || out.length >= MAX_DESCENDANT_OWNED_SCAN) return;
  const el = root as MinimalOwnedElementLike;
  if (el.nodeType !== undefined && el.nodeType !== 1) return;
  const own = typeof el.getAttribute === "function" ? el.getAttribute(PLUGIN_OWNER_ATTR) : null;
  if (own) {
    const key = (typeof el.getAttribute === "function" ? el.getAttribute(PLUGIN_KEY_ATTR) : null) ?? "";
    out.push({ node: root, owner: own, key });
  }
  if (typeof el.querySelectorAll === "function") {
    try {
      const descendants = el.querySelectorAll(`[${PLUGIN_OWNER_ATTR}]`);
      const limit = Math.min(descendants.length, MAX_DESCENDANT_OWNED_SCAN - out.length);
      for (let i = 0; i < limit; i += 1) {
        const d = descendants[i] as MinimalOwnedElementLike | null | undefined;
        if (!d || typeof d !== "object") continue;
        const dOwn = typeof d.getAttribute === "function" ? d.getAttribute(PLUGIN_OWNER_ATTR) : null;
        if (!dOwn) continue;
        const dKey = (typeof d.getAttribute === "function" ? d.getAttribute(PLUGIN_KEY_ATTR) : null) ?? "";
        out.push({ node: d as object, owner: dOwn, key: dKey });
      }
      return;
    } catch {
      // Fall through to children scan for minimal mocks
    }
  }
  if (el.children && el.children.length > 0) {
    for (let i = 0; i < el.children.length && out.length < MAX_DESCENDANT_OWNED_SCAN; i += 1) {
      collectOwnedElements(el.children[i], out);
    }
  }
}

function checkDesiredTextRevert(
  state: FlapWindowState,
  target: unknown,
  trigger: string,
  winKey: object,
  resolveWriter?: (module: string, actual: string, desired: string, el: Element) => FlapWriter,
): void {
  if (!target || typeof target !== "object") return;
  let el = target as MinimalOwnedElementLike;
  if (el.nodeType !== undefined && el.nodeType !== 1) {
    el = (el.parentElement ?? null) as MinimalOwnedElementLike;
  }
  if (!el || typeof el.getAttribute !== "function") return;
  const desired = el.getAttribute(PLUGIN_DESIRED_TEXT_ATTR);
  if (desired === null) return;
  const actual = typeof el.textContent === "string" ? el.textContent : "";
  const prev = state.lastDesiredTextByNode.get(el as object);

  if (actual === desired) {
    // Keep prior mismatch memory only while `desired` is unchanged (D5).
    const sameDesired = prev && prev.seenMismatchDesired === desired;
    state.lastDesiredTextByNode.set(el as object, {
      text: actual,
      desired,
      seenMismatchText: sameDesired ? prev.seenMismatchText : null,
      seenMismatchDesired: sameDesired ? prev.seenMismatchDesired : null,
    });
    return;
  }

  // Deduplicate repeated mutation records for the same unchanged non-desired text.
  if (prev && prev.text === actual && prev.desired === desired) return;

  const isSecondSighting =
    Boolean(prev && prev.seenMismatchDesired === desired && prev.seenMismatchText === actual);

  state.lastDesiredTextByNode.set(el as object, {
    text: actual,
    desired,
    seenMismatchText: actual,
    seenMismatchDesired: desired,
  });

  let ownerAttr = el.getAttribute(PLUGIN_OWNER_ATTR);
  if (!ownerAttr) {
    const parent = el.parentElement as MinimalOwnedElementLike | null | undefined;
    ownerAttr =
      parent && typeof parent.getAttribute === "function"
        ? parent.getAttribute(PLUGIN_OWNER_ATTR)
        : null;
  }
  const { module, surface } = parseOwnerAttr(ownerAttr ?? "dom:desired-text");
  // D27 (amended): Writer classification is delegated to the owning subscriber's positive
  // classifier (no hard-coded format rules in the bus). Subscribers without one default to "native".
  let writer: FlapWriter = "native";
  if (resolveWriter) {
    try {
      writer = resolveWriter(module, actual, desired, el as unknown as Element);
    } catch {
      writer = "native";
    }
  }
  recordFlapIntoState(
    state,
    {
      module,
      surface,
      kind: isSecondSighting ? "revert" : "native-refresh",
      writer,
      trigger,
    },
    winKey,
  );
}

function pruneRecentRemovals(state: FlapWindowState, nowMs: number): void {
  for (const [k, rec] of state.recentRemovals.entries()) {
    if (nowMs - rec.at > FLAP_REMOVE_WINDOW_MS) {
      state.recentRemovals.delete(k);
    }
  }
  while (state.recentRemovals.size > MAX_PENDING_REMOVALS) {
    const firstKey = state.recentRemovals.keys().next().value;
    if (firstKey === undefined) break;
    state.recentRemovals.delete(firstKey);
  }
}

function classifyDesiredTextWriterForModule(
  bus: BodyBus,
  module: string,
  actual: string,
  desired: string,
  el: Element,
): FlapWriter {
  for (const sub of bus.subscribers.values()) {
    if (sub.id === module && sub.classifyDesiredTextWriter) {
      return sub.classifyDesiredTextWriter(actual, desired, el);
    }
  }
  return "native";
}

function observeFlapsInRawMutations(
  bus: BodyBus,
  rawRecords: ArrayLike<DomMutationRecordLike> | undefined,
): void {
  if (!rawRecords || rawRecords.length === 0) return;
  // RA-M9: skip flap recording while document is hidden, matching bus hidden deferral.
  if (isDocHidden(bus.doc)) return;
  const winKey = resolveFlapTargetKey(bus.win);
  const state = getOrCreateFlapState(winKey);
  const nowMs = flapNow();
  // D11: bound host-unmount native-refresh events to at most 1 per (module, surface) per batch.
  const hostUnmountEmittedInBatch = new Set<string>();
  const resolveWriter = (mod: string, act: string, des: string, el: Element): FlapWriter =>
    classifyDesiredTextWriterForModule(bus, mod, act, des, el);

  for (let i = 0; i < rawRecords.length; i += 1) {
    const rec = rawRecords[i];
    if (!rec) continue;
    const type = rec.type;

    if (!type || type === "childList") {
      // RA-M9: skip expensive owned-node subtree scans when no owned node has been marked.
      if (markedOwnedNodeCount > 0) {
        const directRemovedOwned: Array<{ node: object; owner: string; key: string }> = [];
        const indirectRemovedOwned: Array<{ node: object; owner: string; key: string }> = [];
        const addedOwned: Array<{ node: object; owner: string; key: string }> = [];

        if (rec.removedNodes && rec.removedNodes.length > 0) {
          for (let r = 0; r < rec.removedNodes.length; r += 1) {
            const rawNode = rec.removedNodes[r] as MinimalOwnedElementLike | null | undefined;
            if (!rawNode || typeof rawNode !== "object") continue;
            const directOwner =
              typeof rawNode.getAttribute === "function"
                ? rawNode.getAttribute(PLUGIN_OWNER_ATTR)
                : null;
            if (directOwner) {
              // D11: owned node itself was directly removed.
              directRemovedOwned.push({
                node: rawNode as object,
                owner: directOwner,
                key: rawNode.getAttribute?.(PLUGIN_KEY_ATTR) ?? "",
              });
            } else {
              // D11: native ancestor removed; owned descendants leave via host unmount, never a remove flap.
              collectOwnedElements(rawNode, indirectRemovedOwned);
            }
          }
        }
        if (rec.addedNodes && rec.addedNodes.length > 0) {
          for (let a = 0; a < rec.addedNodes.length; a += 1) {
            collectOwnedElements(rec.addedNodes[a], addedOwned);
          }
        }

        if (
          directRemovedOwned.length > 0 ||
          indirectRemovedOwned.length > 0 ||
          addedOwned.length > 0
        ) {
          const addedNodesSet = new Set<object>(addedOwned.map((x) => x.node));
          const directRemovedNodesSet = new Set<object>(directRemovedOwned.map((x) => x.node));

          for (const item of directRemovedOwned) {
            if (addedNodesSet.has(item.node)) continue;
            const compositeKey = item.key ? `${item.owner}\u0000${item.key}` : item.owner;
            state.recentRemovals.set(compositeKey, makePendingRemovalRecord(item.node, nowMs));
          }
          if (directRemovedOwned.length > 0) {
            pruneRecentRemovals(state, nowMs);
          }

          for (const item of indirectRemovedOwned) {
            if (addedNodesSet.has(item.node)) continue;
            if (hostUnmountEmittedInBatch.size >= 16) break;
            const { module, surface } = parseOwnerAttr(item.owner);
            const batchKey = `${module}\u0000${surface}`;
            if (hostUnmountEmittedInBatch.has(batchKey)) continue;
            hostUnmountEmittedInBatch.add(batchKey);
            recordFlapIntoState(
              state,
              {
                module,
                surface,
                kind: "native-refresh",
                writer: "native",
                trigger: "host-unmount",
              },
              winKey,
            );
          }

          for (const item of addedOwned) {
            if (directRemovedNodesSet.has(item.node)) continue;
            const compositeKey = item.key ? `${item.owner}\u0000${item.key}` : item.owner;
            const prev = state.recentRemovals.get(compositeKey);
            if (!prev) continue;
            const prevNode = derefPendingRemovalNode(prev);
            if (prevNode === item.node) {
              // D6 / RA-H3: the exact same node re-entered the DOM (a move/reorder), not a flap.
              state.recentRemovals.delete(compositeKey);
              continue;
            }
            if (nowMs - prev.at <= FLAP_REMOVE_WINDOW_MS) {
              state.recentRemovals.delete(compositeKey);
              const { module, surface } = parseOwnerAttr(item.owner);
              recordFlapIntoState(
                state,
                {
                  module,
                  surface,
                  kind: "remove",
                  writer: "unknown",
                  trigger: "mutation",
                },
                winKey,
              );
            }
          }
        }
      }

      checkDesiredTextRevert(state, rec.target, "childList", winKey, resolveWriter);
    } else if (type === "characterData") {
      checkDesiredTextRevert(state, rec.target, "characterData", winKey, resolveWriter);
    } else if (type === "attributes" && rec.attributeName !== PLUGIN_DESIRED_TEXT_ATTR) {
      checkDesiredTextRevert(state, rec.target, "attributes", winKey, resolveWriter);
    }
  }
}

function findAncestorOwnerModule(node: unknown): string | null {
  let cur = node as MinimalOwnedElementLike | null | undefined;
  if (!cur || typeof cur !== "object") return null;
  if (cur.nodeType !== undefined && cur.nodeType !== 1) {
    cur = (cur.parentElement ?? null) as MinimalOwnedElementLike | null;
  }
  for (let depth = 0; cur && typeof cur === "object" && depth < 32; depth += 1) {
    if (typeof cur.getAttribute === "function") {
      const own = cur.getAttribute(PLUGIN_OWNER_ATTR);
      if (own) {
        return parseOwnerAttr(own).module;
      }
    }
    cur = (cur.parentElement ?? null) as MinimalOwnedElementLike | null;
  }
  return null;
}

/**
 * RB-H4: For plugin-internal batches, identify subscribers that opted into `deliverOwnedMutations`
 * whose owned node was removed or mutated internally.
 */
function findMatchedOwnedSubscriberIds(
  bus: BodyBus,
  rawRecords: ArrayLike<DomMutationRecordLike>,
): Set<string> {
  const matched = new Set<string>();
  const optInIds = new Set<string>();
  for (const sub of bus.subscribers.values()) {
    if (sub.deliverOwnedMutations) optInIds.add(sub.id);
  }
  if (optInIds.size === 0) return matched;

  for (let i = 0; i < rawRecords.length; i += 1) {
    const rec = rawRecords[i];
    if (!rec) continue;
    // Mutation inside an owned subtree (`target` or its ancestor carries owner="<subId>:...")
    const targetOwner = findAncestorOwnerModule(rec.target);
    if (targetOwner && optInIds.has(targetOwner)) {
      matched.add(targetOwner);
    }
    // Removal of a node carrying owner="<subId>:..." (directly or as descendant)
    if (rec.removedNodes && rec.removedNodes.length > 0) {
      const removedOwned: Array<{ node: object; owner: string; key: string }> = [];
      for (let r = 0; r < rec.removedNodes.length; r += 1) {
        collectOwnedElements(rec.removedNodes[r], removedOwned);
      }
      for (const item of removedOwned) {
        const mod = parseOwnerAttr(item.owner).module;
        if (optInIds.has(mod)) {
          matched.add(mod);
        }
      }
    }
  }
  return matched;
}

const MAX_COALESCED_RECORDS = 250;
const DEFAULT_HIDDEN_FALLBACK_MS = 50;
const DEFAULT_CATCHUP_DEBOUNCE_MS = 120;

export interface DomMutationRecordLike {
  type?: string;
  target?: unknown;
  addedNodes?: ArrayLike<unknown>;
  removedNodes?: ArrayLike<unknown>;
  attributeName?: string | null;
}

export interface DomMutationBatchContext {
  /** Accumulated non-internal mutation records in this coalesced batch (capped for bounded memory). */
  records: DomMutationRecordLike[];
  /** True if raw mutations exceeded the batch cap or came from a synthetic arg-less test observer. */
  truncated: boolean;
  /** True when dispatched as a visibility catch-up after mutations arrived while hidden. */
  fromVisibilityCatchup: boolean;
  /** Pre-computed batch summary flags so subscribers skip redundant scans. */
  hasChildList: boolean;
  hasAddedNodes: boolean;
  hasRemovedNodes: boolean;
  hasCharacterData: boolean;
  changedAttributes: ReadonlySet<string>;
}

export interface BusMutationObserverInstance {
  observe(target: unknown, options?: Record<string, unknown>): void;
  disconnect(): void;
  takeRecords?(): ArrayLike<unknown>;
}

export type BusMutationObserverCtor = new (
  callback: (records?: unknown) => void,
) => BusMutationObserverInstance;

export interface BusDocumentLike {
  body?: unknown;
  visibilityState?: string;
  hidden?: boolean;
  defaultView?: unknown;
  addEventListener?(type: string, listener: (...args: unknown[]) => void, options?: unknown): void;
  removeEventListener?(type: string, listener: (...args: unknown[]) => void, options?: unknown): void;
}

export interface BusWindowLike {
  document?: BusDocumentLike | null;
  MutationObserver?: BusMutationObserverCtor;
  requestAnimationFrame?(cb: (ts?: number) => void): number;
  cancelAnimationFrame?(id: number): void;
  setTimeout?(cb: () => void, ms?: number): unknown;
  clearTimeout?(id: unknown): void;
  setInterval?(cb: () => void, ms?: number): unknown;
  clearInterval?(id: unknown): void;
}

export interface DomMutationSubscribeOptions {
  doc?: BusDocumentLike | null;
  win?: BusWindowLike | null;
  /** Observe `characterData` mutations on the shared root observer while subscribed. */
  characterData?: boolean;
  /** Attribute names to include in the shared observer's `attributeFilter` union. */
  attributeFilter?: readonly string[];
  /** Only invoke callback when the batch contains `childList` mutations (or catch-up). */
  childListOnly?: boolean;
  /** Only invoke callback when the batch added at least one node (or catch-up). */
  addedNodesOnly?: boolean;
  /** Only invoke callback when the batch added or removed at least one node (or catch-up). */
  addedOrRemovedNodesOnly?: boolean;
  /** Comma-separated CSS selector list of noisy subtrees to ignore for this subscriber. */
  ignoreSelectors?: string;
  /** Minimum ms between dispatches to this subscriber during sustained bursts (trailing-safe). */
  minIntervalMs?: number;
  /** Still dispatch while `document.visibilityState === "hidden"` (default: false -> defer to visible). */
  runWhenHidden?: boolean;
  /**
   * When true, a batch that removes a node carrying `data-paseo-finder-owner="<subscriberId>:..."`,
   * or that adds, removes, or changes anything inside such a node, is delivered to this subscriber
   * even if the batch is otherwise classified as plugin-internal.
   */
  deliverOwnedMutations?: boolean;
  /**
   * D13: When true, dispatch matching non-internal mutation batches synchronously inside the
   * root `MutationObserver` microtask callback (before browser paint) instead of waiting for
   * the next animation frame. Self-mutations attributed to this subscriber are filtered out,
   * and exceeding `MAX_SYNC_DISPATCHES_PER_FRAME` in one frame falls back to rAF delivery and
   * records a `"sync-cap"` event (not a flap). Default: `false`.
   */
  syncDispatch?: boolean;
  /**
   * D27 (amended): Optional positive writer classifier for desired-text mismatches on nodes owned
   * by this subscriber (`module === id`). Return `"foreign"` only when `actual` carries a positive
   * signature of another plugin copy's decoration; otherwise `"native"`. Default: `"native"`.
   */
  classifyDesiredTextWriter?: (actual: string, desired: string, el: Element) => FlapWriter;
}

export interface DomMutationSubscription {
  unsubscribe(): void;
  /** Drain plugin-internal mutations from the shared root observer without dropping host mutations. */
  takeRecords(): void;
}

export interface VisibilityAwareIntervalOptions {
  doc?: BusDocumentLike | null;
  win?: BusWindowLike | null;
  /** Run even when `document.visibilityState === "hidden"` (pair with `shouldRun` per Pattern #16). */
  runWhenHidden?: boolean;
  /** Fast in-memory gate evaluated before running `fn`; false skips and increments `intervalSkippedGate`. */
  shouldRun?: () => boolean;
  /** Run one debounced catch-up tick when returning to visible after a skipped hidden tick (default: true). */
  catchUpOnVisible?: boolean;
  /** Debounce delay in ms for visibility catch-up (default: 120; set 0 for synchronous catch-up). */
  catchUpDebounceMs?: number;
  /** Call `.unref?.()` on Node timers so test harnesses exit cleanly (default: true). */
  unref?: boolean;
}

export interface VisibilityAwareIntervalHandle {
  stop(): void;
  readonly active: boolean;
}

export interface DomObserverBusSnapshot {
  activeSubscribers: number;
  subscriberIds: string[];
  rootObservers: number;
  dispatches: number;
  subscriberCalls: number;
  skippedOverlayBatches: number;
  skippedHiddenBatches: number;
  lastBatchMs: number;
  activeIntervals: number;
  intervalIds: string[];
  intervalTicks: number;
  intervalSkippedHidden: number;
  intervalSkippedGate: number;
  intervalVisibilityCatchups: number;
}

export interface DomObserverBusGlobalHandle {
  getSnapshot(): DomObserverBusSnapshot;
  flaps(): FlapAggregateSnapshot;
  readonly activeSubscribers: number;
  readonly rootObservers: number;
  readonly dispatches: number;
  readonly subscriberCalls: number;
  readonly skippedOverlayBatches: number;
  readonly skippedHiddenBatches: number;
  readonly lastBatchMs: number;
  readonly activeIntervals: number;
  readonly intervalTicks: number;
  readonly intervalSkippedHidden: number;
  readonly intervalSkippedGate: number;
  readonly intervalVisibilityCatchups: number;
  resetForTests(): void;
}

interface SubscriberEntry {
  token: symbol;
  id: string;
  callback: (ctx: DomMutationBatchContext) => unknown;
  characterData: boolean;
  attributeFilter: Set<string>;
  childListOnly: boolean;
  addedNodesOnly: boolean;
  addedOrRemovedNodesOnly: boolean;
  ignoreSelectors: string | null;
  minIntervalMs: number;
  runWhenHidden: boolean;
  deliverOwnedMutations: boolean;
  syncDispatch: boolean;
  classifyDesiredTextWriter: ((actual: string, desired: string, el: Element) => FlapWriter) | null;
  syncDispatchesThisFrame: number;
  syncReadonlyDispatchesThisFrame: number;
  activeSyncCalls: number;
  syncCappedThisFrame: boolean;
  lastDispatchedAtMs: number;
  trailingTimerId: unknown | null;
  deferredCtx: DomMutationBatchContext | null;
}

interface BodyBus {
  body: object;
  doc: BusDocumentLike;
  win: BusWindowLike | null;
  observer: BusMutationObserverInstance;
  observerInitSig: string;
  subscribers: Map<symbol, SubscriberEntry>;
  pendingRecords: DomMutationRecordLike[];
  pendingTruncated: boolean;
  pendingSyntheticTrigger: boolean;
  pendingHasChildList: boolean;
  pendingHasAddedNodes: boolean;
  pendingHasRemovedNodes: boolean;
  pendingHasCharacterData: boolean;
  pendingChangedAttributes: Set<string>;
  pendingVisibilityCatchup: boolean;
  pendingHasNonInternal: boolean;
  pendingOwnedSubIds: Set<string>;
  dirtyWhileHidden: boolean;
  flushScheduled: boolean;
  rafId: number | null;
  fallbackTimerId: unknown | null;
  syncFrameResetScheduled: boolean;
  syncFrameResetRafId: number | null;
  syncFrameResetTimerId: unknown | null;
  syncCallbackDepth: number;
  syncReentrantIngests: number;
  visibilityListener: (() => void) | null;
}

interface IntervalEntry {
  token: symbol;
  id: string;
  active: boolean;
  skippedWhileHidden: boolean;
  stopImpl: () => void;
}

const bodyBusByTarget = new WeakMap<object, BodyBus>();
const activeBuses = new Set<BodyBus>();
const activeIntervals = new Map<symbol, IntervalEntry>();

const busStats = {
  dispatches: 0,
  subscriberCalls: 0,
  skippedOverlayBatches: 0,
  skippedHiddenBatches: 0,
  lastBatchMs: 0,
  intervalTicks: 0,
  intervalSkippedHidden: 0,
  intervalSkippedGate: 0,
  intervalVisibilityCatchups: 0,
};

function nowPerf(): number {
  if (typeof performance !== "undefined" && typeof performance.now === "function") {
    return performance.now();
  }
  return Date.now();
}

function nowClock(): number {
  return Date.now();
}

function isDocHidden(doc: BusDocumentLike | null | undefined): boolean {
  if (!doc) return false;
  if (typeof doc.visibilityState === "string") {
    return doc.visibilityState === "hidden";
  }
  return doc.hidden === true;
}

function resolveDoc(
  docOpt?: BusDocumentLike | null,
  winOpt?: BusWindowLike | null,
): BusDocumentLike | null {
  if (docOpt) return docOpt;
  if (winOpt?.document) return winOpt.document;
  if (typeof document !== "undefined") return document as unknown as BusDocumentLike;
  return null;
}

function resolveWin(
  winOpt?: BusWindowLike | null,
  doc?: BusDocumentLike | null,
): BusWindowLike | null {
  if (winOpt) return winOpt;
  if (doc?.defaultView && typeof doc.defaultView === "object") {
    return doc.defaultView as BusWindowLike;
  }
  if (typeof window !== "undefined") return window as unknown as BusWindowLike;
  return null;
}

function resolveMutationObserverCtor(win: BusWindowLike | null): BusMutationObserverCtor | null {
  if (win && typeof win.MutationObserver === "function") {
    return win.MutationObserver;
  }
  const g = globalThis as unknown as { MutationObserver?: BusMutationObserverCtor };
  return typeof g.MutationObserver === "function" ? g.MutationObserver : null;
}

function scheduleTimer(
  win: BusWindowLike | null,
  fn: () => void,
  ms: number,
  unref = true,
): unknown {
  const id =
    win && typeof win.setTimeout === "function"
      ? win.setTimeout(fn, ms)
      : setTimeout(fn, ms);
  if (unref) {
    (id as { unref?: () => void } | null)?.unref?.();
  }
  return id;
}

function clearTimer(win: BusWindowLike | null, id: unknown): void {
  if (id === null || id === undefined) return;
  if (win && typeof win.clearTimeout === "function") {
    win.clearTimeout(id);
  } else {
    clearTimeout(id as ReturnType<typeof setTimeout>);
  }
}

function matchesIgnoreSelectors(target: unknown, selector: string): boolean {
  if (!target || typeof target !== "object") return false;
  let el = target as { nodeType?: number; parentElement?: unknown; closest?(s: string): unknown };
  if (el.nodeType !== undefined && el.nodeType !== 1) {
    el = (el.parentElement ?? null) as typeof el;
  }
  if (!el || typeof el.closest !== "function") return false;
  try {
    return Boolean(el.closest(selector));
  } catch {
    return false;
  }
}

function computeObserverInit(bus: BodyBus): { init: Record<string, unknown>; sig: string } {
  let characterData = false;
  const attrs = new Set<string>();
  for (const sub of bus.subscribers.values()) {
    if (sub.characterData) characterData = true;
    for (const a of sub.attributeFilter) attrs.add(a);
  }
  const init: Record<string, unknown> = {
    childList: true,
    subtree: true,
  };
  if (characterData) {
    init.characterData = true;
  }
  const sortedAttrs = Array.from(attrs).sort();
  if (sortedAttrs.length > 0) {
    init.attributes = true;
    init.attributeFilter = sortedAttrs;
  }
  const sig = `${characterData ? "cd1" : "cd0"}|${sortedAttrs.join(",")}`;
  return { init, sig };
}

function syncRootObserverOptions(bus: BodyBus): void {
  const { init, sig } = computeObserverInit(bus);
  if (sig === bus.observerInitSig) return;
  bus.observerInitSig = sig;
  try {
    bus.observer.observe(bus.body, init);
  } catch {
    // Fallback for minimal mock MutationObservers that require disconnect before re-observe
    try {
      bus.observer.disconnect();
      bus.observer.observe(bus.body, init);
    } catch {
      // Ignore synthetic mock observe failures
    }
  }
}

function hasRunWhenHiddenSubscriber(bus: BodyBus): boolean {
  for (const sub of bus.subscribers.values()) {
    if (sub.runWhenHidden) return true;
  }
  return false;
}

function mergeBatchContext(
  prev: DomMutationBatchContext | null,
  next: DomMutationBatchContext,
): DomMutationBatchContext {
  if (!prev) return next;
  const attrs = new Set<string>(prev.changedAttributes);
  for (const a of next.changedAttributes) attrs.add(a);
  const combined =
    prev.records.length + next.records.length <= MAX_COALESCED_RECORDS
      ? [...prev.records, ...next.records]
      : prev.records.concat(next.records).slice(0, MAX_COALESCED_RECORDS);
  return {
    records: combined,
    truncated:
      prev.truncated ||
      next.truncated ||
      prev.records.length + next.records.length > MAX_COALESCED_RECORDS,
    fromVisibilityCatchup: prev.fromVisibilityCatchup || next.fromVisibilityCatchup,
    hasChildList: prev.hasChildList || next.hasChildList,
    hasAddedNodes: prev.hasAddedNodes || next.hasAddedNodes,
    hasRemovedNodes: prev.hasRemovedNodes || next.hasRemovedNodes,
    hasCharacterData: prev.hasCharacterData || next.hasCharacterData,
    changedAttributes: attrs,
  };
}

function subscriberMatchesBatch(
  sub: SubscriberEntry,
  ctx: DomMutationBatchContext,
  syntheticTrigger: boolean,
): boolean {
  if (ctx.fromVisibilityCatchup || syntheticTrigger) return true;

  if (sub.addedNodesOnly && !ctx.hasAddedNodes) return false;
  if (sub.addedOrRemovedNodesOnly && !ctx.hasAddedNodes && !ctx.hasRemovedNodes) return false;
  if (sub.childListOnly && !ctx.hasChildList) return false;

  // If subscriber did not opt into characterData or attributes, skip non-childList batches.
  if (!sub.characterData && sub.attributeFilter.size === 0 && !ctx.hasChildList) {
    return false;
  }

  // If no childList and (no characterData match), require at least one matching attribute.
  if (!ctx.hasChildList && !(sub.characterData && ctx.hasCharacterData)) {
    let matchedAttr = false;
    for (const attr of ctx.changedAttributes) {
      if (sub.attributeFilter.has(attr)) {
        matchedAttr = true;
        break;
      }
    }
    if (!matchedAttr) return false;
  }

  // Filter out batches whose records ALL fall inside subscriber's ignored noisy subtrees.
  if (sub.ignoreSelectors && !ctx.truncated && ctx.records.length > 0) {
    let hasOutside = false;
    for (let i = 0; i < ctx.records.length; i += 1) {
      if (!matchesIgnoreSelectors(ctx.records[i]?.target, sub.ignoreSelectors)) {
        hasOutside = true;
        break;
      }
    }
    if (!hasOutside) return false;
  }

  return true;
}

function invokeSubscriber(sub: SubscriberEntry, ctx: DomMutationBatchContext): unknown {
  sub.lastDispatchedAtMs = nowClock();
  busStats.subscriberCalls += 1;
  try {
    return sub.callback(ctx);
  } catch {
    // Isolate faulty subscriber so remaining subscribers stay healthy.
    return undefined;
  }
}

function cancelSyncFrameReset(bus: BodyBus): void {
  if (
    bus.syncFrameResetRafId !== null &&
    bus.win &&
    typeof bus.win.cancelAnimationFrame === "function"
  ) {
    try {
      bus.win.cancelAnimationFrame(bus.syncFrameResetRafId);
    } catch {
      // Ignore mock cancel errors
    }
    bus.syncFrameResetRafId = null;
  }
  if (bus.syncFrameResetTimerId !== null) {
    clearTimer(bus.win, bus.syncFrameResetTimerId);
    bus.syncFrameResetTimerId = null;
  }
  bus.syncFrameResetScheduled = false;
}

function resetSyncFrameCounters(bus: BodyBus): void {
  cancelSyncFrameReset(bus);
  for (const sub of bus.subscribers.values()) {
    sub.syncDispatchesThisFrame = 0;
    sub.syncReadonlyDispatchesThisFrame = 0;
    sub.syncCappedThisFrame = false;
  }
}

function scheduleSyncFrameReset(bus: BodyBus): void {
  if (bus.syncFrameResetScheduled || bus.flushScheduled) return;
  bus.syncFrameResetScheduled = true;

  const hidden = isDocHidden(bus.doc);
  if (!hidden && bus.win && typeof bus.win.requestAnimationFrame === "function") {
    const rafId = bus.win.requestAnimationFrame(() => {
      resetSyncFrameCounters(bus);
    });
    if (bus.syncFrameResetScheduled) {
      bus.syncFrameResetRafId = rafId;
    }
    return;
  }

  const delayMs = hidden ? DEFAULT_HIDDEN_FALLBACK_MS : 0;
  const timerId = scheduleTimer(
    bus.win,
    () => {
      resetSyncFrameCounters(bus);
    },
    delayMs,
  );
  if (bus.syncFrameResetScheduled) {
    bus.syncFrameResetTimerId = timerId;
  }
}

/**
 * D13.2: Returns true iff a mutation record is a self-originated plugin write attributable to
 * `sub` (plugin-injected node, `data-paseo-*` attribute, or an owned text/element node already
 * holding its `data-paseo-finder-desired-text`). Host rewrites back to native text have
 * `actual !== desired` and therefore return `false` so they still trigger in-frame re-apply.
 */
function isRecordSelfOriginatedForSyncSubscriber(
  sub: SubscriberEntry,
  rec: DomMutationRecordLike,
): boolean {
  if (isPluginInternalMutationBatch([rec])) return true;

  const rawTarget = rec.target;
  let targetEl = rawTarget as MinimalOwnedElementLike | null | undefined;
  if (targetEl && typeof targetEl === "object" && targetEl.nodeType !== undefined && targetEl.nodeType !== 1) {
    targetEl = (targetEl.parentElement ?? null) as MinimalOwnedElementLike | null | undefined;
  }

  if (rec.type === "attributes") {
    const attrName = rec.attributeName ?? "";
    if (attrName.startsWith("data-paseo-")) return true;
    if (attrName === "title" && targetEl && typeof targetEl.getAttribute === "function") {
      const ownerMod = findAncestorOwnerModule(targetEl);
      if (ownerMod === sub.id) return true;
    }
    return false;
  }

  if (!targetEl || typeof targetEl !== "object" || typeof targetEl.getAttribute !== "function") {
    return false;
  }
  const desired = targetEl.getAttribute(PLUGIN_DESIRED_TEXT_ATTR);
  if (desired === null) return false;
  const ownerMod = findAncestorOwnerModule(targetEl);
  if (ownerMod !== sub.id) return false;
  const actual = typeof targetEl.textContent === "string" ? targetEl.textContent : "";
  return actual === desired;
}

function isSelfOriginatedSyncBatch(
  sub: SubscriberEntry,
  rawRecords: ArrayLike<DomMutationRecordLike>,
): boolean {
  if (rawRecords.length === 0) return false;
  let sawRecord = false;
  for (let i = 0; i < rawRecords.length; i += 1) {
    const rec = rawRecords[i];
    if (!rec) continue;
    sawRecord = true;
    if (!isRecordSelfOriginatedForSyncSubscriber(sub, rec)) {
      return false;
    }
  }
  return sawRecord;
}

function buildImmediateBatchContext(
  rawRecords: ArrayLike<DomMutationRecordLike>,
): DomMutationBatchContext {
  const records: DomMutationRecordLike[] = [];
  let truncated = false;
  let hasChildList = false;
  let hasAddedNodes = false;
  let hasRemovedNodes = false;
  let hasCharacterData = false;
  const changedAttributes = new Set<string>();

  for (let i = 0; i < rawRecords.length; i += 1) {
    const rec = rawRecords[i];
    if (!rec) continue;
    const type = rec.type;
    const addedLen = rec.addedNodes ? rec.addedNodes.length : 0;
    const removedLen = rec.removedNodes ? rec.removedNodes.length : 0;
    if (!type || type === "childList") {
      hasChildList = true;
      if (addedLen > 0) hasAddedNodes = true;
      if (removedLen > 0) hasRemovedNodes = true;
      if (!type && !rec.addedNodes && !rec.removedNodes) {
        hasAddedNodes = true;
      }
    } else if (type === "characterData") {
      hasCharacterData = true;
    } else if (type === "attributes") {
      if (typeof rec.attributeName === "string" && rec.attributeName.length > 0) {
        changedAttributes.add(rec.attributeName);
      }
    }
    if (records.length < MAX_COALESCED_RECORDS) {
      records.push(rec);
    } else {
      truncated = true;
    }
  }

  return {
    records,
    truncated,
    fromVisibilityCatchup: false,
    hasChildList,
    hasAddedNodes,
    hasRemovedNodes,
    hasCharacterData,
    changedAttributes,
  };
}

function invokeSyncSubscriber(
  bus: BodyBus,
  sub: SubscriberEntry,
  ctx: DomMutationBatchContext,
): boolean {
  const reentrantBefore = bus.syncReentrantIngests;
  let callbackResult: unknown;
  let drainedCount = 0;
  bus.syncCallbackDepth += 1;
  sub.activeSyncCalls += 1;
  try {
    callbackResult = invokeSubscriber(sub, ctx);
  } finally {
    sub.activeSyncCalls = Math.max(0, sub.activeSyncCalls - 1);
    bus.syncCallbackDepth = Math.max(0, bus.syncCallbackDepth - 1);
    // Drain mutations queued synchronously by this subscriber's own DOM writes so they never
    // schedule an unnecessary self-wakeup, while still running them through the flap recorder (D13.3).
    if (typeof bus.observer.takeRecords === "function") {
      let selfRecords: ArrayLike<DomMutationRecordLike> | undefined;
      try {
        selfRecords = bus.observer.takeRecords() as ArrayLike<DomMutationRecordLike> | undefined;
      } catch {
        selfRecords = undefined;
      }
      if (selfRecords && selfRecords.length > 0) {
        drainedCount = selfRecords.length;
        observeFlapsInRawMutations(bus, selfRecords);
        if (!isSelfOriginatedSyncBatch(sub, selfRecords)) {
          ingestRawMutations(bus, selfRecords);
        } else {
          busStats.skippedOverlayBatches += 1;
        }
      }
    }
  }
  return drainedCount > 0 || bus.syncReentrantIngests > reentrantBefore || callbackResult === true;
}

function flushBus(bus: BodyBus): void {
  bus.flushScheduled = false;
  bus.rafId = null;
  bus.fallbackTimerId = null;

  if (bus.subscribers.size === 0) return;

  const records = bus.pendingRecords;
  const truncated = bus.pendingTruncated;
  const syntheticTrigger = bus.pendingSyntheticTrigger;
  const fromVisibilityCatchup = bus.pendingVisibilityCatchup;
  const hasChildList = bus.pendingHasChildList;
  const hasAddedNodes = bus.pendingHasAddedNodes;
  const hasRemovedNodes = bus.pendingHasRemovedNodes;
  const hasCharacterData = bus.pendingHasCharacterData;
  const changedAttributes = bus.pendingChangedAttributes;
  const hasNonInternal = bus.pendingHasNonInternal;
  const ownedSubIds = bus.pendingOwnedSubIds;

  bus.pendingRecords = [];
  bus.pendingTruncated = false;
  bus.pendingSyntheticTrigger = false;
  bus.pendingVisibilityCatchup = false;
  bus.pendingHasChildList = false;
  bus.pendingHasAddedNodes = false;
  bus.pendingHasRemovedNodes = false;
  bus.pendingHasCharacterData = false;
  bus.pendingChangedAttributes = new Set<string>();
  bus.pendingHasNonInternal = false;
  bus.pendingOwnedSubIds = new Set<string>();

  if (
    records.length === 0 &&
    !syntheticTrigger &&
    !fromVisibilityCatchup &&
    !truncated
  ) {
    return;
  }

  const hidden = isDocHidden(bus.doc);
  if (hidden && !hasRunWhenHiddenSubscriber(bus)) {
    bus.dirtyWhileHidden = true;
    busStats.skippedHiddenBatches += 1;
    return;
  }

  const ctx: DomMutationBatchContext = {
    records,
    truncated,
    fromVisibilityCatchup,
    hasChildList,
    hasAddedNodes,
    hasRemovedNodes,
    hasCharacterData,
    changedAttributes,
  };

  const startedMs = nowPerf();
  const now = nowClock();

  for (const sub of Array.from(bus.subscribers.values())) {
    if (!bus.subscribers.has(sub.token)) continue;
    if (hidden && !sub.runWhenHidden) continue;
    // D13: syncDispatch subscribers already received normal batches synchronously in the
    // MutationObserver microtask; only deliver to them on rAF when capped, on visibility
    // catch-up, or on a synthetic trigger.
    if (sub.syncDispatch && !sub.syncCappedThisFrame && !fromVisibilityCatchup && !syntheticTrigger) {
      continue;
    }
    if (
      !hasNonInternal &&
      !fromVisibilityCatchup &&
      !syntheticTrigger &&
      (!sub.deliverOwnedMutations || !ownedSubIds.has(sub.id))
    ) {
      continue;
    }
    if (!subscriberMatchesBatch(sub, ctx, syntheticTrigger)) continue;

    if (sub.minIntervalMs > 0 && !fromVisibilityCatchup && sub.lastDispatchedAtMs > 0) {
      const elapsed = now - sub.lastDispatchedAtMs;
      if (elapsed < sub.minIntervalMs) {
        sub.deferredCtx = mergeBatchContext(sub.deferredCtx, ctx);
        if (sub.trailingTimerId === null) {
          const waitMs = Math.max(1, sub.minIntervalMs - elapsed);
          sub.trailingTimerId = scheduleTimer(
            bus.win,
            () => {
              sub.trailingTimerId = null;
              if (!bus.subscribers.has(sub.token)) {
                sub.deferredCtx = null;
                return;
              }
              const deferred = sub.deferredCtx;
              sub.deferredCtx = null;
              if (!deferred) return;
              if (isDocHidden(bus.doc) && !sub.runWhenHidden) {
                bus.dirtyWhileHidden = true;
                return;
              }
              invokeSubscriber(sub, deferred);
            },
            waitMs,
          );
        }
        continue;
      }
    }

    if (sub.trailingTimerId !== null) {
      clearTimer(bus.win, sub.trailingTimerId);
      sub.trailingTimerId = null;
      sub.deferredCtx = null;
    }
    invokeSubscriber(sub, ctx);
  }

  resetSyncFrameCounters(bus);

  busStats.dispatches += 1;
  busStats.lastBatchMs = Math.max(0, Number((nowPerf() - startedMs).toFixed(3)));
}

function scheduleBusFlush(bus: BodyBus): void {
  if (bus.flushScheduled) return;
  // Cancel any standalone sync-frame-reset rAF so it never fires ahead of flushBus() and clears
  // `syncCappedThisFrame` before the rAF fallback batch is delivered.
  cancelSyncFrameReset(bus);
  bus.flushScheduled = true;

  const hidden = isDocHidden(bus.doc);
  if (!hidden && bus.win && typeof bus.win.requestAnimationFrame === "function") {
    const rafId = bus.win.requestAnimationFrame(() => {
      flushBus(bus);
    });
    // Guard against synchronous test rAF mocks that already executed flushBus() inline.
    if (bus.flushScheduled) {
      bus.rafId = rafId;
    }
    return;
  }

  const delayMs = hidden ? DEFAULT_HIDDEN_FALLBACK_MS : 0;
  const timerId = scheduleTimer(
    bus.win,
    () => {
      flushBus(bus);
    },
    delayMs,
  );
  if (bus.flushScheduled) {
    bus.fallbackTimerId = timerId;
  }
}

function ingestRawMutations(
  bus: BodyBus,
  rawRecords: ArrayLike<DomMutationRecordLike> | undefined,
): void {
  if (bus.subscribers.size === 0) return;

  const isSyntheticArgless = !rawRecords;
  const len = rawRecords ? rawRecords.length : 0;

  // Observe owned-node remove+readd and desired-text reverts inside the single root callback
  // BEFORE the plugin-internal short-circuit drops batches whose added/removed nodes carry
  // `data-paseo-finder-injected="true"`.
  if (len > 0) {
    observeFlapsInRawMutations(bus, rawRecords);
  }

  // Short-circuit plugin-owned overlay/modal/toast batches ONCE at bus entry, unless a
  // subscriber opted into `deliverOwnedMutations` and owns a removed or mutated node (RB-H4).
  if (len > 0 && isPluginInternalMutationBatch(rawRecords)) {
    const matchedOwned = findMatchedOwnedSubscriberIds(bus, rawRecords!);
    if (matchedOwned.size === 0) {
      busStats.skippedOverlayBatches += 1;
      return;
    }
    for (const id of matchedOwned) {
      bus.pendingOwnedSubIds.add(id);
    }
  } else if (len > 0 || isSyntheticArgless) {
    bus.pendingHasNonInternal = true;
  }

  if (isDocHidden(bus.doc) && !hasRunWhenHiddenSubscriber(bus)) {
    bus.dirtyWhileHidden = true;
    busStats.skippedHiddenBatches += 1;
    return;
  }

  if (isSyntheticArgless) {
    bus.pendingSyntheticTrigger = true;
    bus.pendingTruncated = true;
    bus.pendingHasChildList = true;
    bus.pendingHasAddedNodes = true;
    bus.pendingHasRemovedNodes = true;
    scheduleBusFlush(bus);
    return;
  }

  if (len === 0) return;

  if (bus.syncCallbackDepth > 0) {
    bus.syncReentrantIngests += 1;
  }

  // D13 / D25 (W1): Dispatch opted-in `syncDispatch` subscribers synchronously inside the
  // MutationObserver microtask (before browser paint), with self-mutation filtering, a per-frame
  // write cap (`MAX_SYNC_DISPATCHES_PER_FRAME`) that only counts dispatches that wrote to the DOM,
  // and a separate per-frame read-only cap (`MAX_SYNC_READONLY_DISPATCHES_PER_FRAME`).
  let hasSyncSubscribers = false;
  let hasAsyncSubscribers = false;
  for (const sub of bus.subscribers.values()) {
    if (sub.syncDispatch) hasSyncSubscribers = true;
    else hasAsyncSubscribers = true;
  }

  let needFrameFallbackForSync = false;
  if (hasSyncSubscribers && bus.pendingHasNonInternal) {
    const hiddenNow = isDocHidden(bus.doc);
    const syncCtx = buildImmediateBatchContext(rawRecords!);
    for (const sub of Array.from(bus.subscribers.values())) {
      if (!sub.syncDispatch) continue;
      if (!bus.subscribers.has(sub.token)) continue;
      if (hiddenNow && !sub.runWhenHidden) continue;
      if (!subscriberMatchesBatch(sub, syncCtx, false)) continue;
      if (isSelfOriginatedSyncBatch(sub, rawRecords!)) continue;

      const hitWriteCap =
        sub.syncDispatchesThisFrame + sub.activeSyncCalls >= MAX_SYNC_DISPATCHES_PER_FRAME;
      const hitReadonlyCap =
        sub.syncReadonlyDispatchesThisFrame >= MAX_SYNC_READONLY_DISPATCHES_PER_FRAME;
      if (hitWriteCap || hitReadonlyCap) {
        if (!sub.syncCappedThisFrame) {
          sub.syncCappedThisFrame = true;
          recordFlap(
            {
              module: sub.id,
              surface: "dom-bus",
              kind: "sync-cap",
              writer: "self",
              trigger: hitWriteCap ? "sync-dispatch-cap" : "sync-readonly-cap",
              detail: hitWriteCap
                ? `exceeded ${MAX_SYNC_DISPATCHES_PER_FRAME} sync write dispatches in one frame`
                : `exceeded ${MAX_SYNC_READONLY_DISPATCHES_PER_FRAME} read-only sync dispatches in one frame`,
            },
            bus.win as unknown as Window,
          );
        }
        needFrameFallbackForSync = true;
        continue;
      }

      scheduleSyncFrameReset(bus);
      const didWrite = invokeSyncSubscriber(bus, sub, syncCtx);
      if (didWrite) {
        sub.syncDispatchesThisFrame += 1;
      } else {
        sub.syncReadonlyDispatchesThisFrame += 1;
      }
    }
  }

  if (!hasAsyncSubscribers && !needFrameFallbackForSync) {
    if (!bus.flushScheduled) {
      bus.pendingHasNonInternal = false;
    }
    return;
  }

  for (let i = 0; i < len; i += 1) {
    const rec = rawRecords[i];
    if (!rec) continue;
    const type = rec.type;
    const addedLen = rec.addedNodes ? rec.addedNodes.length : 0;
    const removedLen = rec.removedNodes ? rec.removedNodes.length : 0;
    if (!type || type === "childList") {
      bus.pendingHasChildList = true;
      if (addedLen > 0) bus.pendingHasAddedNodes = true;
      if (removedLen > 0) bus.pendingHasRemovedNodes = true;
      // Synthetic mocks often omit `type` and `addedNodes` completely; treat as structural change.
      if (!type && !rec.addedNodes && !rec.removedNodes) {
        bus.pendingHasAddedNodes = true;
      }
    } else if (type === "characterData") {
      bus.pendingHasCharacterData = true;
    } else if (type === "attributes") {
      if (typeof rec.attributeName === "string" && rec.attributeName.length > 0) {
        bus.pendingChangedAttributes.add(rec.attributeName);
      }
    }
    if (bus.pendingRecords.length < MAX_COALESCED_RECORDS) {
      bus.pendingRecords.push(rec);
    } else {
      bus.pendingTruncated = true;
    }
  }

  scheduleBusFlush(bus);
}

function teardownBus(bus: BodyBus): void {
  if (bus.rafId !== null && bus.win && typeof bus.win.cancelAnimationFrame === "function") {
    try {
      bus.win.cancelAnimationFrame(bus.rafId);
    } catch {
      // Ignore mock cancel errors
    }
    bus.rafId = null;
  }
  if (bus.fallbackTimerId !== null) {
    clearTimer(bus.win, bus.fallbackTimerId);
    bus.fallbackTimerId = null;
  }
  bus.flushScheduled = false;
  cancelSyncFrameReset(bus);
  if (bus.visibilityListener && typeof bus.doc.removeEventListener === "function") {
    try {
      bus.doc.removeEventListener("visibilitychange", bus.visibilityListener);
    } catch {
      // Ignore
    }
    bus.visibilityListener = null;
  }
  for (const sub of bus.subscribers.values()) {
    if (sub.trailingTimerId !== null) {
      clearTimer(bus.win, sub.trailingTimerId);
      sub.trailingTimerId = null;
      sub.deferredCtx = null;
    }
  }
  bus.subscribers.clear();
  try {
    bus.observer.disconnect();
  } catch {
    // Ignore
  }
  activeBuses.delete(bus);
  bodyBusByTarget.delete(bus.body);
}

function getOrCreateBodyBus(
  body: object,
  doc: BusDocumentLike,
  win: BusWindowLike | null,
  ObserverCtor: BusMutationObserverCtor,
): BodyBus {
  const existing = bodyBusByTarget.get(body);
  if (existing) {
    // Refresh win reference if previously unavailable
    if (!existing.win && win) existing.win = win;
    return existing;
  }

  let busRef!: BodyBus;
  const observer = new ObserverCtor((records) => {
    ingestRawMutations(busRef, records as ArrayLike<DomMutationRecordLike> | undefined);
  });

  busRef = {
    body,
    doc,
    win,
    observer,
    observerInitSig: "",
    subscribers: new Map(),
    pendingRecords: [],
    pendingTruncated: false,
    pendingSyntheticTrigger: false,
    pendingHasChildList: false,
    pendingHasAddedNodes: false,
    pendingHasRemovedNodes: false,
    pendingHasCharacterData: false,
    pendingChangedAttributes: new Set<string>(),
    pendingVisibilityCatchup: false,
    pendingHasNonInternal: false,
    pendingOwnedSubIds: new Set<string>(),
    dirtyWhileHidden: false,
    flushScheduled: false,
    rafId: null,
    fallbackTimerId: null,
    syncFrameResetScheduled: false,
    syncFrameResetRafId: null,
    syncFrameResetTimerId: null,
    syncCallbackDepth: 0,
    syncReentrantIngests: 0,
    visibilityListener: null,
  };

  if (typeof doc.addEventListener === "function") {
    const onVisibilityChange = () => {
      if (!isDocHidden(busRef.doc) && busRef.dirtyWhileHidden) {
        busRef.dirtyWhileHidden = false;
        busRef.pendingVisibilityCatchup = true;
        scheduleBusFlush(busRef);
      }
    };
    busRef.visibilityListener = onVisibilityChange;
    try {
      doc.addEventListener("visibilitychange", onVisibilityChange);
    } catch {
      busRef.visibilityListener = null;
    }
  }

  bodyBusByTarget.set(body, busRef);
  activeBuses.add(busRef);
  ensureGlobalDiagnosticHook(win);
  return busRef;
}

export function getDomObserverBusSnapshot(): DomObserverBusSnapshot {
  const subscriberIds: string[] = [];
  for (const bus of activeBuses) {
    for (const sub of bus.subscribers.values()) {
      subscriberIds.push(sub.id);
    }
  }
  const intervalIds: string[] = [];
  for (const entry of activeIntervals.values()) {
    intervalIds.push(entry.id);
  }
  return {
    activeSubscribers: subscriberIds.length,
    subscriberIds,
    rootObservers: activeBuses.size,
    dispatches: busStats.dispatches,
    subscriberCalls: busStats.subscriberCalls,
    skippedOverlayBatches: busStats.skippedOverlayBatches,
    skippedHiddenBatches: busStats.skippedHiddenBatches,
    lastBatchMs: busStats.lastBatchMs,
    activeIntervals: intervalIds.length,
    intervalIds,
    intervalTicks: busStats.intervalTicks,
    intervalSkippedHidden: busStats.intervalSkippedHidden,
    intervalSkippedGate: busStats.intervalSkippedGate,
    intervalVisibilityCatchups: busStats.intervalVisibilityCatchups,
  };
}

export function resetDomObserverBusForTests(): void {
  for (const bus of Array.from(activeBuses)) {
    teardownBus(bus);
  }
  for (const entry of Array.from(activeIntervals.values())) {
    entry.stopImpl();
  }
  activeIntervals.clear();
  busStats.dispatches = 0;
  busStats.subscriberCalls = 0;
  busStats.skippedOverlayBatches = 0;
  busStats.skippedHiddenBatches = 0;
  busStats.lastBatchMs = 0;
  busStats.intervalTicks = 0;
  busStats.intervalSkippedHidden = 0;
  busStats.intervalSkippedGate = 0;
  busStats.intervalVisibilityCatchups = 0;
  flapStateByWin = new WeakMap<object, FlapWindowState>();
  markedOwnedNodeCount = 0;
  markedOwnedNodes = new WeakSet<object>();
}

let boundDiagnosticWin: BusWindowLike | null = null;

function createDiagnosticHandle(win?: BusWindowLike | null): DomObserverBusGlobalHandle {
  const handle: DomObserverBusGlobalHandle = {
    getSnapshot: getDomObserverBusSnapshot,
    flaps: () => getFlapAggregate(win ?? boundDiagnosticWin),
    get activeSubscribers() {
      let total = 0;
      for (const bus of activeBuses) total += bus.subscribers.size;
      return total;
    },
    get rootObservers() {
      return activeBuses.size;
    },
    get dispatches() {
      return busStats.dispatches;
    },
    get subscriberCalls() {
      return busStats.subscriberCalls;
    },
    get skippedOverlayBatches() {
      return busStats.skippedOverlayBatches;
    },
    get skippedHiddenBatches() {
      return busStats.skippedHiddenBatches;
    },
    get lastBatchMs() {
      return busStats.lastBatchMs;
    },
    get activeIntervals() {
      return activeIntervals.size;
    },
    get intervalTicks() {
      return busStats.intervalTicks;
    },
    get intervalSkippedHidden() {
      return busStats.intervalSkippedHidden;
    },
    get intervalSkippedGate() {
      return busStats.intervalSkippedGate;
    },
    get intervalVisibilityCatchups() {
      return busStats.intervalVisibilityCatchups;
    },
    resetForTests: resetDomObserverBusForTests,
  };
  try {
    Object.defineProperty(handle, DOM_BUS_PROTOCOL_SYMBOL, {
      value: POWERPACK_WINDOW_PROTOCOL,
      enumerable: false,
    });
  } catch {
    // Ignore
  }
  return handle;
}

const diagnosticHandle: DomObserverBusGlobalHandle = createDiagnosticHandle(null);

const WINDOW_LEADER_REGISTRY_SYM = Symbol.for("paseo.powerpack.window-instances.v2");

function hasExternalProtocolLeader(win: BusWindowLike | null | undefined): boolean {
  if (!win || typeof win !== "object") return false;
  const reg = (win as unknown as Record<symbol, unknown>)[WINDOW_LEADER_REGISTRY_SYM] as
    | { currentLeaderId?: unknown; instances?: unknown }
    | undefined;
  return Boolean(
    reg &&
      typeof reg === "object" &&
      typeof reg.currentLeaderId === "string" &&
      reg.currentLeaderId.length > 0 &&
      reg.instances instanceof Map &&
      reg.instances.size > 0,
  );
}

export function attachDomObserverBusGlobalHook(win?: BusWindowLike | null): void {
  boundDiagnosticWin = win ?? boundDiagnosticWin;
  const handle = win ? createDiagnosticHandle(win) : diagnosticHandle;
  try {
    (globalThis as Record<string, unknown>).__paseoFinderDomBus = handle;
  } catch {
    // Ignore read-only globalThis
  }
  if (win && typeof win === "object") {
    try {
      (win as unknown as Record<string, unknown>).__paseoFinderDomBus = handle;
    } catch {
      // Ignore frozen test windows
    }
  }
}

function ensureGlobalDiagnosticHook(win?: BusWindowLike | null): void {
  // Never let a standby bundle overwrite an active protocol-2 leader's diagnostic handle on import.
  if (win && hasExternalProtocolLeader(win)) {
    const existing = (win as unknown as Record<string, unknown>).__paseoFinderDomBus as
      | Record<symbol, unknown>
      | undefined;
    if (
      existing &&
      typeof existing === "object" &&
      existing[DOM_BUS_PROTOCOL_SYMBOL] === POWERPACK_WINDOW_PROTOCOL
    ) {
      return;
    }
  }
  attachDomObserverBusGlobalHook(win);
}

// Register diagnostic handle on module load unless an active protocol-2 leader already owns it.
ensureGlobalDiagnosticHook(typeof window !== "undefined" ? (window as unknown as BusWindowLike) : null);

/**
 * Subscribe to the shared, ref-counted, rAF-coalesced `document.body` MutationObserver bus.
 */
export function subscribeDomMutations(
  id: string,
  callback: (ctx: DomMutationBatchContext) => unknown,
  options?: DomMutationSubscribeOptions,
): DomMutationSubscription {
  const doc = resolveDoc(options?.doc, options?.win);
  const win = resolveWin(options?.win, doc);
  const body = doc?.body;
  if (!doc || !body || typeof body !== "object") {
    return { unsubscribe() {}, takeRecords() {} };
  }
  const ObserverCtor = resolveMutationObserverCtor(win);
  if (!ObserverCtor) {
    return { unsubscribe() {}, takeRecords() {} };
  }

  const bus = getOrCreateBodyBus(body, doc, win, ObserverCtor);
  const token = Symbol(id);
  const entry: SubscriberEntry = {
    token,
    id,
    callback,
    characterData: Boolean(options?.characterData),
    attributeFilter: new Set(options?.attributeFilter ?? []),
    childListOnly: Boolean(options?.childListOnly),
    addedNodesOnly: Boolean(options?.addedNodesOnly),
    addedOrRemovedNodesOnly: Boolean(options?.addedOrRemovedNodesOnly),
    ignoreSelectors: options?.ignoreSelectors ?? null,
    minIntervalMs: Math.max(0, options?.minIntervalMs ?? 0),
    runWhenHidden: Boolean(options?.runWhenHidden),
    deliverOwnedMutations: Boolean(options?.deliverOwnedMutations),
    syncDispatch: Boolean(options?.syncDispatch),
    classifyDesiredTextWriter: options?.classifyDesiredTextWriter ?? null,
    syncDispatchesThisFrame: 0,
    syncReadonlyDispatchesThisFrame: 0,
    activeSyncCalls: 0,
    syncCappedThisFrame: false,
    lastDispatchedAtMs: 0,
    trailingTimerId: null,
    deferredCtx: null,
  };

  bus.subscribers.set(token, entry);
  syncRootObserverOptions(bus);

  let unsubscribed = false;
  return {
    unsubscribe() {
      if (unsubscribed) return;
      unsubscribed = true;
      if (entry.trailingTimerId !== null) {
        clearTimer(bus.win, entry.trailingTimerId);
        entry.trailingTimerId = null;
        entry.deferredCtx = null;
      }
      bus.subscribers.delete(token);
      if (bus.subscribers.size === 0) {
        teardownBus(bus);
      } else {
        syncRootObserverOptions(bus);
      }
    },
    takeRecords() {
      if (unsubscribed || !bus.subscribers.has(token)) return;
      if (typeof bus.observer.takeRecords !== "function") return;
      let drained: ArrayLike<DomMutationRecordLike> | undefined;
      try {
        drained = bus.observer.takeRecords() as ArrayLike<DomMutationRecordLike> | undefined;
      } catch {
        return;
      }
      if (!drained || drained.length === 0) return;
      // Only discard plugin-internal records; preserve any concurrent host mutations for peers.
      if (isPluginInternalMutationBatch(drained)) {
        busStats.skippedOverlayBatches += 1;
        return;
      }
      ingestRawMutations(bus, drained);
    },
  };
}

/**
 * Visibility- and state-gated periodic interval (Performance Engineering Pattern #16).
 * Skips ticks while `document.visibilityState === "hidden"` (unless `runWhenHidden: true`),
 * runs a single debounced catch-up tick on return to visible, and optionally gates on a fast
 * in-memory `shouldRun()` predicate before invoking `fn`.
 */
export function createVisibilityAwareInterval(
  id: string,
  fn: () => void,
  intervalMs: number,
  options?: VisibilityAwareIntervalOptions,
): VisibilityAwareIntervalHandle {
  const doc = resolveDoc(options?.doc, options?.win);
  const win = resolveWin(options?.win, doc);
  const runWhenHidden = Boolean(options?.runWhenHidden);
  const shouldRun = options?.shouldRun;
  const catchUpOnVisible = options?.catchUpOnVisible ?? !runWhenHidden;
  const catchUpDebounceMs = Math.max(0, options?.catchUpDebounceMs ?? DEFAULT_CATCHUP_DEBOUNCE_MS);
  const unref = options?.unref !== false;

  ensureGlobalDiagnosticHook(win);

  const token = Symbol(id);
  let active = true;
  let catchUpTimerId: unknown | null = null;
  let visibilityListener: (() => void) | null = null;

  const entry: IntervalEntry = {
    token,
    id,
    active: true,
    skippedWhileHidden: false,
    stopImpl: () => {},
  };

  const runCallback = () => {
    busStats.intervalTicks += 1;
    try {
      fn();
    } catch {
      // Keep interval loop resilient across transient callback errors.
    }
  };

  const onTick = () => {
    if (!active) return;
    if (!runWhenHidden && isDocHidden(doc)) {
      entry.skippedWhileHidden = true;
      busStats.intervalSkippedHidden += 1;
      return;
    }
    if (shouldRun && !shouldRun()) {
      busStats.intervalSkippedGate += 1;
      return;
    }
    runCallback();
  };

  const rawIntervalId =
    win && typeof win.setInterval === "function"
      ? win.setInterval(onTick, intervalMs)
      : setInterval(onTick, intervalMs);
  if (unref) {
    (rawIntervalId as { unref?: () => void } | null)?.unref?.();
  }

  if (!runWhenHidden && catchUpOnVisible && doc && typeof doc.addEventListener === "function") {
    const runCatchUp = () => {
      catchUpTimerId = null;
      if (!active || isDocHidden(doc)) return;
      if (shouldRun && !shouldRun()) {
        busStats.intervalSkippedGate += 1;
        return;
      }
      busStats.intervalVisibilityCatchups += 1;
      runCallback();
    };

    visibilityListener = () => {
      if (!active || isDocHidden(doc) || !entry.skippedWhileHidden) return;
      entry.skippedWhileHidden = false;
      if (catchUpTimerId !== null) {
        clearTimer(win, catchUpTimerId);
        catchUpTimerId = null;
      }
      if (catchUpDebounceMs === 0) {
        runCatchUp();
      } else {
        catchUpTimerId = scheduleTimer(win, runCatchUp, catchUpDebounceMs, unref);
      }
    };
    try {
      doc.addEventListener("visibilitychange", visibilityListener);
    } catch {
      visibilityListener = null;
    }
  }

  const stop = () => {
    if (!active) return;
    active = false;
    entry.active = false;
    if (win && typeof win.clearInterval === "function") {
      win.clearInterval(rawIntervalId);
    } else {
      clearInterval(rawIntervalId as ReturnType<typeof setInterval>);
    }
    if (catchUpTimerId !== null) {
      clearTimer(win, catchUpTimerId);
      catchUpTimerId = null;
    }
    if (visibilityListener && doc && typeof doc.removeEventListener === "function") {
      try {
        doc.removeEventListener("visibilitychange", visibilityListener);
      } catch {
        // Ignore
      }
      visibilityListener = null;
    }
    activeIntervals.delete(token);
  };

  entry.stopImpl = stop;
  activeIntervals.set(token, entry);

  return {
    stop,
    get active() {
      return active;
    },
  };
}
