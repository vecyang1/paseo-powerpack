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

import { isPluginInternalMutationBatch } from "./dom-overlay-guard";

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
  callback: (ctx: DomMutationBatchContext) => void;
  characterData: boolean;
  attributeFilter: Set<string>;
  childListOnly: boolean;
  addedNodesOnly: boolean;
  addedOrRemovedNodesOnly: boolean;
  ignoreSelectors: string | null;
  minIntervalMs: number;
  runWhenHidden: boolean;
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
  dirtyWhileHidden: boolean;
  flushScheduled: boolean;
  rafId: number | null;
  fallbackTimerId: unknown | null;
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

function invokeSubscriber(sub: SubscriberEntry, ctx: DomMutationBatchContext): void {
  sub.lastDispatchedAtMs = nowClock();
  busStats.subscriberCalls += 1;
  try {
    sub.callback(ctx);
  } catch {
    // Isolate faulty subscriber so remaining subscribers stay healthy.
  }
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

  bus.pendingRecords = [];
  bus.pendingTruncated = false;
  bus.pendingSyntheticTrigger = false;
  bus.pendingVisibilityCatchup = false;
  bus.pendingHasChildList = false;
  bus.pendingHasAddedNodes = false;
  bus.pendingHasRemovedNodes = false;
  bus.pendingHasCharacterData = false;
  bus.pendingChangedAttributes = new Set<string>();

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

  busStats.dispatches += 1;
  busStats.lastBatchMs = Math.max(0, Number((nowPerf() - startedMs).toFixed(3)));
}

function scheduleBusFlush(bus: BodyBus): void {
  if (bus.flushScheduled) return;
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

  // Short-circuit plugin-owned overlay/modal/toast batches ONCE at bus entry.
  if (len > 0 && isPluginInternalMutationBatch(rawRecords)) {
    busStats.skippedOverlayBatches += 1;
    return;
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
    dirtyWhileHidden: false,
    flushScheduled: false,
    rafId: null,
    fallbackTimerId: null,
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
}

const diagnosticHandle: DomObserverBusGlobalHandle = {
  getSnapshot: getDomObserverBusSnapshot,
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

function ensureGlobalDiagnosticHook(win?: BusWindowLike | null): void {
  try {
    (globalThis as Record<string, unknown>).__paseoFinderDomBus = diagnosticHandle;
  } catch {
    // Ignore read-only globalThis
  }
  if (win && typeof win === "object") {
    try {
      (win as unknown as Record<string, unknown>).__paseoFinderDomBus = diagnosticHandle;
    } catch {
      // Ignore frozen test windows
    }
  }
}

// Register diagnostic handle on module load so DevTools inspection works immediately.
ensureGlobalDiagnosticHook(typeof window !== "undefined" ? (window as unknown as BusWindowLike) : null);

/**
 * Subscribe to the shared, ref-counted, rAF-coalesced `document.body` MutationObserver bus.
 */
export function subscribeDomMutations(
  id: string,
  callback: (ctx: DomMutationBatchContext) => void,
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
