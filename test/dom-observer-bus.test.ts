import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  MAX_SYNC_DISPATCHES_PER_FRAME,
  MAX_SYNC_READONLY_DISPATCHES_PER_FRAME,
  PLUGIN_DESIRED_TEXT_ATTR,
  PLUGIN_OWNER_ATTR,
  createVisibilityAwareInterval,
  getDomObserverBusSnapshot,
  getFlapAggregate,
  resetDomObserverBusForTests,
  subscribeDomMutations,
  type BusDocumentLike,
  type BusMutationObserverInstance,
  type BusWindowLike,
  type DomMutationBatchContext,
  type DomMutationRecordLike,
} from "../client/dom-observer-bus";
import { PLUGIN_INJECTED_ATTR } from "../client/dom-overlay-guard";

const CLIENT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../client");

interface FakeEnv {
  doc: BusDocumentLike & {
    visibilityState: string;
    hidden: boolean;
    body: Record<string, unknown>;
    setVisibility(state: "visible" | "hidden"): void;
    listenerCount(type: string): number;
  };
  win: BusWindowLike;
  createdObservers: Array<{
    observeCalls: Array<{ target: unknown; options?: Record<string, unknown> }>;
    disconnectCalls: number;
    emit(records?: DomMutationRecordLike[]): void;
    enqueueRecord(rec: DomMutationRecordLike): void;
    flushPendingRecords(): number;
    pendingRecordCount(): number;
  }>;
  flushRaf(): number;
  pendingRafCount(): number;
  advanceTimers(ms: number): void;
  activeIntervalCount(): number;
}

function createFakeDomEnv(opts?: { withRaf?: boolean }): FakeEnv {
  const withRaf = opts?.withRaf !== false;
  let now = 0;
  let nextId = 1;
  const timeouts = new Map<number, { at: number; fn: () => void }>();
  const intervals = new Map<number, { every: number; nextAt: number; fn: () => void }>();
  const rafQueue = new Map<number, () => void>();
  const docListeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const createdObservers: FakeEnv["createdObservers"] = [];

  class FakeMutationObserver implements BusMutationObserverInstance {
    private cb: (records?: ArrayLike<DomMutationRecordLike>) => void;
    private pendingRecords: DomMutationRecordLike[] = [];
    readonly meta: FakeEnv["createdObservers"][number];

    constructor(cb: (records?: ArrayLike<DomMutationRecordLike>) => void) {
      this.cb = cb;
      this.meta = {
        observeCalls: [],
        disconnectCalls: 0,
        emit: (records?: DomMutationRecordLike[]) => {
          this.cb(records);
        },
        enqueueRecord: (rec: DomMutationRecordLike) => {
          this.pendingRecords.push(rec);
        },
        flushPendingRecords: () => {
          if (this.pendingRecords.length === 0) return 0;
          const batch = this.pendingRecords;
          this.pendingRecords = [];
          this.cb(batch);
          return batch.length;
        },
        pendingRecordCount: () => this.pendingRecords.length,
      };
      createdObservers.push(this.meta);
    }

    observe(target: unknown, options?: Record<string, unknown>): void {
      this.meta.observeCalls.push({ target, options });
    }

    disconnect(): void {
      this.meta.disconnectCalls += 1;
      this.pendingRecords = [];
    }

    takeRecords(): DomMutationRecordLike[] {
      const drained = this.pendingRecords;
      this.pendingRecords = [];
      return drained;
    }
  }

  const body: Record<string, unknown> = { nodeType: 1, tagName: "BODY" };

  const doc: FakeEnv["doc"] = {
    body,
    visibilityState: "visible",
    hidden: false,
    addEventListener(type: string, listener: (...args: unknown[]) => void) {
      let set = docListeners.get(type);
      if (!set) {
        set = new Set();
        docListeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type: string, listener: (...args: unknown[]) => void) {
      docListeners.get(type)?.delete(listener);
    },
    setVisibility(state: "visible" | "hidden") {
      doc.visibilityState = state;
      doc.hidden = state === "hidden";
      for (const listener of Array.from(docListeners.get("visibilitychange") ?? [])) {
        listener();
      }
    },
    listenerCount(type: string) {
      return docListeners.get(type)?.size ?? 0;
    },
  };

  const win: BusWindowLike = {
    document: doc,
    MutationObserver: FakeMutationObserver,
    setTimeout(cb: () => void, ms = 0) {
      const id = nextId++;
      timeouts.set(id, { at: now + Math.max(0, ms), fn: cb });
      return id;
    },
    clearTimeout(id: unknown) {
      timeouts.delete(id as number);
    },
    setInterval(cb: () => void, ms = 0) {
      const id = nextId++;
      const every = Math.max(1, ms);
      intervals.set(id, { every, nextAt: now + every, fn: cb });
      return id;
    },
    clearInterval(id: unknown) {
      intervals.delete(id as number);
    },
    ...(withRaf
      ? {
          requestAnimationFrame(cb: (ts?: number) => void) {
            const id = nextId++;
            rafQueue.set(id, () => cb(now));
            return id;
          },
          cancelAnimationFrame(id: number) {
            rafQueue.delete(id);
          },
        }
      : {}),
  };

  doc.defaultView = win;

  const flushRaf = () => {
    const entries = Array.from(rafQueue.entries());
    rafQueue.clear();
    for (const [, fn] of entries) {
      fn();
    }
    return entries.length;
  };

  const advanceTimers = (ms: number) => {
    const until = now + ms;
    for (let guard = 0; guard < 10_000; guard += 1) {
      let nextKind: "timeout" | "interval" | null = null;
      let nextTime = Infinity;
      let nextKey = -1;

      for (const [id, t] of timeouts.entries()) {
        if (t.at <= until && t.at < nextTime) {
          nextTime = t.at;
          nextKind = "timeout";
          nextKey = id;
        }
      }
      for (const [id, iv] of intervals.entries()) {
        if (iv.nextAt <= until && iv.nextAt < nextTime) {
          nextTime = iv.nextAt;
          nextKind = "interval";
          nextKey = id;
        }
      }

      if (!nextKind) break;
      now = nextTime;
      if (nextKind === "timeout") {
        const entry = timeouts.get(nextKey);
        timeouts.delete(nextKey);
        entry?.fn();
      } else {
        const entry = intervals.get(nextKey);
        if (entry) {
          entry.nextAt = now + entry.every;
          entry.fn();
        }
      }
    }
    now = until;
  };

  return {
    doc,
    win,
    createdObservers,
    flushRaf,
    pendingRafCount: () => rafQueue.size,
    advanceTimers,
    activeIntervalCount: () => intervals.size,
  };
}

function makeFakeElement(opts?: {
  injected?: boolean;
  parent?: Record<string, unknown> | null;
  testId?: string;
}) {
  const attrs = new Map<string, string>();
  if (opts?.injected) attrs.set(PLUGIN_INJECTED_ATTR, "true");
  if (opts?.testId) attrs.set("data-testid", opts.testId);
  const el: Record<string, unknown> = {
    nodeType: 1,
    parentElement: opts?.parent ?? null,
    getAttribute: (k: string) => attrs.get(k) ?? null,
    setAttribute: (k: string, v: string) => attrs.set(k, v),
    closest: (selector: string): unknown => {
      const parts = selector.split(",").map((s) => s.trim());
      let cur: Record<string, unknown> | null = el;
      for (let depth = 0; cur && depth < 32; depth += 1) {
        const getAttr = cur.getAttribute as ((k: string) => string | null) | undefined;
        for (const p of parts) {
          const m = /^\[([a-zA-Z0-9_-]+)="([^"]+)"\]$/.exec(p);
          if (m && getAttr?.(m[1]!) === m[2]) return cur;
        }
        cur = (cur.parentElement as Record<string, unknown> | null) ?? null;
      }
      return null;
    },
  };
  return el;
}

test("1. Single shared document.body MutationObserver across N subscribers with ref-counted teardown", () => {
  resetDomObserverBusForTests();
  const env = createFakeDomEnv();
  const calls: string[] = [];

  const subs = [
    subscribeDomMutations("sub-1", () => calls.push("sub-1"), { doc: env.doc, win: env.win }),
    subscribeDomMutations("sub-2", () => calls.push("sub-2"), { doc: env.doc, win: env.win }),
    subscribeDomMutations("sub-3", () => calls.push("sub-3"), {
      doc: env.doc,
      win: env.win,
      characterData: true,
    }),
    subscribeDomMutations("sub-4", () => calls.push("sub-4"), {
      doc: env.doc,
      win: env.win,
      attributeFilter: ["aria-selected"],
    }),
    subscribeDomMutations("sub-5", () => calls.push("sub-5"), {
      doc: env.doc,
      win: env.win,
      attributeFilter: ["data-testid"],
    }),
  ];

  // Exactly ONE root MutationObserver mounted on document.body across all 5 subscribers
  assert.equal(env.createdObservers.length, 1);
  assert.equal(getDomObserverBusSnapshot().rootObservers, 1);
  assert.equal(getDomObserverBusSnapshot().activeSubscribers, 5);
  assert.equal(env.doc.listenerCount("visibilitychange"), 1);

  const busHandle = (env.win as unknown as { __paseoFinderDomBus?: Record<string, unknown> })
    .__paseoFinderDomBus;
  assert.ok(busHandle, "window.__paseoFinderDomBus diagnostic hook must be exposed");
  assert.equal(busHandle.rootObservers, 1);
  assert.equal(busHandle.activeSubscribers, 5);

  // Merged observer init includes characterData + sorted union of attributeFilter
  const lastObserve = env.createdObservers[0]!.observeCalls.at(-1)!;
  assert.equal(lastObserve.target, env.doc.body);
  assert.deepEqual(lastObserve.options, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ["aria-selected", "data-testid"],
  });

  // Unsubscribing 4 of 5 keeps the single observer attached
  for (let i = 0; i < 4; i += 1) subs[i]!.unsubscribe();
  assert.equal(env.createdObservers[0]!.disconnectCalls, 0);
  assert.equal(getDomObserverBusSnapshot().rootObservers, 1);
  assert.equal(getDomObserverBusSnapshot().activeSubscribers, 1);

  // Unsubscribing the last subscriber disconnects root observer and removes visibility listener
  subs[4]!.unsubscribe();
  assert.equal(env.createdObservers[0]!.disconnectCalls, 1);
  assert.equal(getDomObserverBusSnapshot().rootObservers, 0);
  assert.equal(getDomObserverBusSnapshot().activeSubscribers, 0);
  assert.equal(env.doc.listenerCount("visibilitychange"), 0);

  // Re-subscribing cleanly creates a new root observer
  const resub = subscribeDomMutations("sub-fresh", () => calls.push("fresh"), {
    doc: env.doc,
    win: env.win,
  });
  assert.equal(env.createdObservers.length, 2);
  assert.equal(getDomObserverBusSnapshot().rootObservers, 1);
  resub.unsubscribe();
  assert.equal(env.createdObservers[1]!.disconnectCalls, 1);
  assert.equal(getDomObserverBusSnapshot().rootObservers, 0);
});

test("2. Overlay-only mutation batches short-circuit ONCE at bus entry with 0 subscriber calls", () => {
  resetDomObserverBusForTests();
  const env = createFakeDomEnv();

  let subACalls = 0;
  let subBCalls = 0;
  const subA = subscribeDomMutations("a", () => (subACalls += 1), { doc: env.doc, win: env.win });
  const subB = subscribeDomMutations("b", () => (subBCalls += 1), { doc: env.doc, win: env.win });

  const pluginModal = makeFakeElement({ injected: true, parent: env.doc.body });
  const pluginChild = makeFakeElement({ injected: false, parent: pluginModal });
  const hostMessage = makeFakeElement({ injected: false, parent: env.doc.body });

  const rootObs = env.createdObservers[0]!;

  // 1) Nested mutation inside plugin overlay -> skipped
  rootObs.emit([{ type: "childList", target: pluginChild, addedNodes: [makeFakeElement({ parent: pluginChild })] }]);
  // 2) Top-level plugin overlay mount on body -> skipped
  rootObs.emit([{ type: "childList", target: env.doc.body, addedNodes: [pluginModal], removedNodes: [] }]);
  // 3) Top-level plugin overlay unmount on body -> skipped
  rootObs.emit([{ type: "childList", target: env.doc.body, addedNodes: [], removedNodes: [pluginModal] }]);

  assert.equal(env.pendingRafCount(), 0, "overlay-only batches must not even schedule rAF");
  env.flushRaf();
  assert.equal(subACalls, 0);
  assert.equal(subBCalls, 0);
  assert.equal(getDomObserverBusSnapshot().skippedOverlayBatches, 3);
  assert.equal(getDomObserverBusSnapshot().dispatches, 0);

  // 4) Mixed batch (plugin + host) -> MUST NOT be suppressed
  rootObs.emit([
    { type: "childList", target: pluginChild, addedNodes: [] },
    { type: "childList", target: hostMessage, addedNodes: [makeFakeElement({ parent: hostMessage })] },
  ]);
  assert.equal(env.pendingRafCount(), 1);
  env.flushRaf();
  assert.equal(subACalls, 1);
  assert.equal(subBCalls, 1);
  assert.equal(getDomObserverBusSnapshot().dispatches, 1);

  subA.unsubscribe();
  subB.unsubscribe();
});

test("3. Burst coalescing: 100 rapid streaming mutations collapse into 1 rAF dispatch (and fallback without rAF)", () => {
  resetDomObserverBusForTests();
  const env = createFakeDomEnv({ withRaf: true });

  const received: DomMutationBatchContext[] = [];
  const sub = subscribeDomMutations("burst-sub", (ctx) => received.push(ctx), {
    doc: env.doc,
    win: env.win,
  });

  const hostEl = makeFakeElement({ parent: env.doc.body });
  const rootObs = env.createdObservers[0]!;

  for (let i = 0; i < 100; i += 1) {
    rootObs.emit([
      {
        type: "childList",
        target: hostEl,
        addedNodes: [makeFakeElement({ parent: hostEl })],
      },
    ]);
  }

  assert.equal(env.pendingRafCount(), 1, "100 mutations in one frame must schedule exactly 1 rAF");
  assert.equal(received.length, 0, "callbacks must wait for animation frame");

  env.flushRaf();
  assert.equal(received.length, 1, "100 mutations must coalesce into 1 dispatch");
  assert.equal(received[0]!.records.length, 100);
  assert.equal(received[0]!.hasChildList, true);
  assert.equal(received[0]!.hasAddedNodes, true);
  assert.equal(getDomObserverBusSnapshot().dispatches, 1);
  assert.ok(getDomObserverBusSnapshot().lastBatchMs >= 0);

  sub.unsubscribe();

  // Headless / Node fallback (no requestAnimationFrame): 50 bursts still coalesce into 1 setTimeout(0) dispatch
  resetDomObserverBusForTests();
  const noRafEnv = createFakeDomEnv({ withRaf: false });
  let fallbackCalls = 0;
  const sub2 = subscribeDomMutations("fallback-sub", () => (fallbackCalls += 1), {
    doc: noRafEnv.doc,
    win: noRafEnv.win,
  });
  const hostEl2 = makeFakeElement({ parent: noRafEnv.doc.body });
  for (let i = 0; i < 50; i += 1) {
    noRafEnv.createdObservers[0]!.emit([
      { type: "childList", target: hostEl2, addedNodes: [makeFakeElement({ parent: hostEl2 })] },
    ]);
  }
  assert.equal(fallbackCalls, 0);
  noRafEnv.advanceTimers(1);
  assert.equal(fallbackCalls, 1);
  sub2.unsubscribe();
});

test("4. Subtree filtering (ignoreSelectors), mutation-type gating, and hidden-tab deferral + visible catch-up", () => {
  resetDomObserverBusForTests();
  const env = createFakeDomEnv();

  let sidebarCalls = 0;
  let timelineCalls = 0;
  let charDataCalls = 0;
  let lastSidebarCtx: DomMutationBatchContext | null = null;

  const subSidebar = subscribeDomMutations(
    "sidebar",
    (ctx) => {
      sidebarCalls += 1;
      lastSidebarCtx = ctx;
    },
    {
      doc: env.doc,
      win: env.win,
      childListOnly: true,
      ignoreSelectors: '[data-testid="agent-timeline"],[data-testid="agent-composer"]',
    },
  );
  const subTimeline = subscribeDomMutations("timeline", () => (timelineCalls += 1), {
    doc: env.doc,
    win: env.win,
    addedNodesOnly: true,
  });
  const subCharData = subscribeDomMutations("char-data", () => (charDataCalls += 1), {
    doc: env.doc,
    win: env.win,
    characterData: true,
  });

  const timelineEl = makeFakeElement({ parent: env.doc.body, testId: "agent-timeline" });
  const msgEl = makeFakeElement({ parent: timelineEl });
  const sidebarEl = makeFakeElement({ parent: env.doc.body, testId: "sidebar-list" });
  const rootObs = env.createdObservers[0]!;

  // 1) Pure characterData token streaming inside timeline -> wakes ONLY charData subscriber
  rootObs.emit([{ type: "characterData", target: msgEl }]);
  env.flushRaf();
  assert.equal(sidebarCalls, 0);
  assert.equal(timelineCalls, 0);
  assert.equal(charDataCalls, 1);

  // 2) childList inside agent-timeline -> skips sidebar (ignoreSelectors), wakes timeline & charData
  rootObs.emit([{ type: "childList", target: msgEl, addedNodes: [makeFakeElement({ parent: msgEl })] }]);
  env.flushRaf();
  assert.equal(sidebarCalls, 0);
  assert.equal(timelineCalls, 1);
  assert.equal(charDataCalls, 2);

  // 3) childList inside sidebar -> wakes sidebar
  rootObs.emit([{ type: "childList", target: sidebarEl, addedNodes: [makeFakeElement({ parent: sidebarEl })] }]);
  env.flushRaf();
  assert.equal(sidebarCalls, 1);

  // 4) Hidden tab defers mutations completely and runs 1 catch-up dispatch on return to visible
  env.doc.setVisibility("hidden");
  rootObs.emit([{ type: "childList", target: sidebarEl, addedNodes: [makeFakeElement({ parent: sidebarEl })] }]);
  rootObs.emit([{ type: "childList", target: sidebarEl, addedNodes: [makeFakeElement({ parent: sidebarEl })] }]);
  assert.equal(env.pendingRafCount(), 0);
  assert.equal(getDomObserverBusSnapshot().skippedHiddenBatches, 2);
  assert.equal(sidebarCalls, 1);

  env.doc.setVisibility("visible");
  assert.equal(env.pendingRafCount(), 1, "returning to visible schedules one catch-up rAF");
  env.flushRaf();
  assert.equal(sidebarCalls, 2);
  assert.equal((lastSidebarCtx as DomMutationBatchContext | null)?.fromVisibilityCatchup, true);

  subSidebar.unsubscribe();
  subTimeline.unsubscribe();
  subCharData.unsubscribe();
});

test("5. createVisibilityAwareInterval skips when hidden, catches up once on visible, and supports Pattern #16 shouldRun gate", () => {
  resetDomObserverBusForTests();
  const env = createFakeDomEnv();

  let uiTicks = 0;
  const uiInterval = createVisibilityAwareInterval(
    "ui-poll",
    () => {
      uiTicks += 1;
    },
    1_000,
    { doc: env.doc, win: env.win, catchUpDebounceMs: 100 },
  );

  // Visible ticks fire normally
  env.advanceTimers(2_500);
  assert.equal(uiTicks, 2);
  assert.equal(getDomObserverBusSnapshot().activeIntervals, 1);
  assert.equal(getDomObserverBusSnapshot().intervalTicks, 2);

  // Hidden ticks are skipped (0 callback executions over 5 seconds)
  env.doc.setVisibility("hidden");
  env.advanceTimers(5_000);
  assert.equal(uiTicks, 2);
  assert.equal(getDomObserverBusSnapshot().intervalSkippedHidden, 5);

  // Returning to visible runs ONE debounced catch-up tick (not 5!)
  env.doc.setVisibility("visible");
  assert.equal(uiTicks, 2, "catch-up is debounced");
  env.advanceTimers(100);
  assert.equal(uiTicks, 3);
  assert.equal(getDomObserverBusSnapshot().intervalVisibilityCatchups, 1);

  uiInterval.stop();
  assert.equal(uiInterval.active, false);
  assert.equal(env.activeIntervalCount(), 0);
  assert.equal(env.doc.listenerCount("visibilitychange"), 0);

  // Pattern #16 safety guard: runWhenHidden=true + in-memory shouldRun gate
  let hasQueuedWork = false;
  let guardTicks = 0;
  const guardInterval = createVisibilityAwareInterval(
    "queue-safety-guard",
    () => {
      guardTicks += 1;
    },
    500,
    {
      doc: env.doc,
      win: env.win,
      runWhenHidden: true,
      shouldRun: () => hasQueuedWork,
    },
  );

  env.doc.setVisibility("hidden");
  env.advanceTimers(1_500);
  assert.equal(guardTicks, 0, "idle queue guard skips when in-memory state has no queued work");
  assert.equal(getDomObserverBusSnapshot().intervalSkippedGate, 3);

  hasQueuedWork = true;
  env.advanceTimers(1_000);
  assert.equal(guardTicks, 2, "queue guard runs even while hidden when work is queued");

  guardInterval.stop();
  assert.equal(getDomObserverBusSnapshot().activeIntervals, 0);
});

test("6. Static contract: client/ has <= 1 document.body MutationObserver and 0 raw setInterval calls outside dom-observer-bus.ts", () => {
  const files = fs.readdirSync(CLIENT_DIR).filter((f) => f.endsWith(".ts") || f.endsWith(".tsx"));
  const bodyObserverFiles: string[] = [];
  const rawMutationObserverFiles: string[] = [];
  const rawSetIntervalFiles: string[] = [];

  // Strictly justified scoped non-document.body observers (0 streaming body fanout):
  // - chart-width-web.ts: ephemeral 15s single-<table> observer during user column drag-reorder
  // - model-quick-switch-web.ts: ephemeral open-picker container observer (disconnected on close)
  // - swarm-workflow-web.ts: non-subtree <html> theme attribute observer while iframe mounted
  const ALLOWED_SCOPED_OBSERVERS = new Set([
    "dom-observer-bus.ts",
    "chart-width-web.ts",
    "model-quick-switch-web.ts",
    "swarm-workflow-web.ts",
  ]);

  for (const file of files) {
    const src = fs.readFileSync(path.join(CLIENT_DIR, file), "utf8");
    if (/\.observe(?:\?\.)?\(\s*(?:doc|document|dom)\.body\b/.test(src)) {
      bodyObserverFiles.push(file);
    }
    if (
      /\bnew\s+(?:[A-Za-z0-9_$.]+\.)?(?:MutationObserver|ObserverCtor|MutationObsCtor)\b/.test(
        src,
      ) &&
      !ALLOWED_SCOPED_OBSERVERS.has(file)
    ) {
      rawMutationObserverFiles.push(file);
    }
    if (file !== "dom-observer-bus.ts" && /\bsetInterval\s*\(/.test(src)) {
      rawSetIntervalFiles.push(file);
    }
  }

  assert.deepEqual(
    bodyObserverFiles,
    [],
    `Direct document.body MutationObservers found outside dom-observer-bus.ts: ${bodyObserverFiles.join(", ")}`,
  );
  assert.deepEqual(
    rawMutationObserverFiles,
    [],
    `Unapproved MutationObserver instantiations found in client/: ${rawMutationObserverFiles.join(", ")}`,
  );
  assert.deepEqual(
    rawSetIntervalFiles,
    [],
    `Raw setInterval calls found outside dom-observer-bus.ts: ${rawSetIntervalFiles.join(", ")}. Use createVisibilityAwareInterval().`,
  );
});

test("7. Per-subscriber minIntervalMs throttles sustained bursts with guaranteed trailing delivery", () => {
  resetDomObserverBusForTests();
  const env = createFakeDomEnv();
  const batches: number[] = [];

  const sub = subscribeDomMutations(
    "throttled-decorator",
    (ctx) => batches.push(ctx.records.length),
    { doc: env.doc, win: env.win, minIntervalMs: 200 },
  );

  const hostEl = makeFakeElement({ parent: env.doc.body });
  const rootObs = env.createdObservers[0]!;

  // Frame 1 (leading): executes immediately
  rootObs.emit([{ type: "childList", target: hostEl, addedNodes: [makeFakeElement({ parent: hostEl })] }]);
  env.flushRaf();
  assert.deepEqual(batches, [1]);

  // Frames 2, 3, 4 within minIntervalMs: deferred and merged for 1 trailing delivery
  for (let i = 0; i < 3; i += 1) {
    rootObs.emit([{ type: "childList", target: hostEl, addedNodes: [makeFakeElement({ parent: hostEl })] }]);
    env.flushRaf();
  }
  assert.deepEqual(batches, [1], "burst frames inside minIntervalMs must not fire immediately");

  // Advancing timers flushes the merged trailing batch once
  env.advanceTimers(250);
  assert.deepEqual(batches, [1, 3], "trailing timer delivers merged deferred records once");

  sub.unsubscribe();
});

test("8. D13 syncDispatch: synchronous microtask delivery, self-mutation filtering, per-frame hard cap with rAF fallback + event, flap semantics, and hidden/unsubscribed safety", () => {
  resetDomObserverBusForTests();
  const maxSyncPerFrame = MAX_SYNC_DISPATCHES_PER_FRAME;
  assert.equal(
    typeof maxSyncPerFrame,
    "number",
    "MAX_SYNC_DISPATCHES_PER_FRAME named constant must be exported from dom-observer-bus.ts",
  );
  assert.ok(maxSyncPerFrame >= 2 && maxSyncPerFrame <= 16);

  let scenariosRun = 0;

  // Scenario 1: syncDispatch subscriber runs BEFORE first rAF; async subscriber waits for rAF with identical filtered records
  {
    scenariosRun += 1;
    resetDomObserverBusForTests();
    const env = createFakeDomEnv({ withRaf: true });
    const syncReceived: DomMutationBatchContext[] = [];
    const asyncReceived: DomMutationBatchContext[] = [];

    const syncSub = subscribeDomMutations("sync-turn-time", (ctx) => syncReceived.push(ctx), {
      doc: env.doc,
      win: env.win,
      characterData: true,
      syncDispatch: true,
    });
    const asyncSub = subscribeDomMutations("async-peer", (ctx) => asyncReceived.push(ctx), {
      doc: env.doc,
      win: env.win,
      characterData: true,
    });

    const hostEl = makeFakeElement({ parent: env.doc.body });
    const rec: DomMutationRecordLike = { type: "characterData", target: hostEl };
    env.createdObservers[0]!.emit([rec]);

    assert.equal(syncReceived.length, 1, "syncDispatch subscriber must run synchronously before first animation frame");
    assert.equal(syncReceived[0]!.records.length, 1);
    assert.equal(syncReceived[0]!.records[0], rec);
    assert.equal(asyncReceived.length, 0, "default (non-sync) subscriber must still wait for rAF");
    assert.ok(env.pendingRafCount() >= 1, "async subscriber must have rAF scheduled");

    env.flushRaf();
    assert.equal(asyncReceived.length, 1, "non-sync subscriber must receive records on the next animation frame");
    assert.equal(asyncReceived[0]!.records.length, 1);
    assert.equal(asyncReceived[0]!.records[0], rec);
    assert.equal(syncReceived.length, 1, "sync subscriber must NOT be called a second time on rAF for the same batch");

    syncSub.unsubscribe();
    asyncSub.unsubscribe();
  }

  // Scenario 2: sync subscriber's own DOM write does NOT trigger a second sync dispatch (both re-entrant & settled microtask)
  {
    scenariosRun += 1;
    resetDomObserverBusForTests();
    const env = createFakeDomEnv({ withRaf: true });
    const rootObsRef = () => env.createdObservers[0]!;

    const span = makeFakeElement({ parent: env.doc.body });
    let textVal = "Worked for 5m · 14:27";
    Object.defineProperty(span, "textContent", {
      get: () => textVal,
      set: (v: string) => {
        textVal = v;
      },
      configurable: true,
    });
    (span.setAttribute as (k: string, v: string) => void)(PLUGIN_OWNER_ATTR, "sync-self-test:turn-footer");
    (span.setAttribute as (k: string, v: string) => void)(PLUGIN_DESIRED_TEXT_ATTR, "Worked for 5m · 14:27");
    const textNode = { nodeType: 3, parentElement: span };

    let syncCalls = 0;
    const sub = subscribeDomMutations(
      "sync-self-test",
      () => {
        syncCalls += 1;
        // Write back desired text and simulate a re-entrant mutation record from our own write
        textVal = "Worked for 5m · 14:27";
        rootObsRef().emit([{ type: "characterData", target: textNode }]);
      },
      {
        doc: env.doc,
        win: env.win,
        characterData: true,
        syncDispatch: true,
      } as any,
    );

    // Host overwrites span back to native text
    textVal = "Worked for 5m";
    rootObsRef().emit([{ type: "characterData", target: textNode }]);
    assert.equal(syncCalls, 1, "re-entrant self-write must NOT trigger a second sync dispatch");
    assert.equal(textVal, "Worked for 5m · 14:27");

    // Subsequent microtask carrying our own settled write (actual === desired) must also NOT re-trigger sync dispatch
    rootObsRef().emit([{ type: "characterData", target: textNode }]);
    assert.equal(syncCalls, 1, "settled own-write microtask must NOT trigger a second sync dispatch");

    // Self-owned attribute write (`data-paseo-*`) must also NOT re-trigger sync dispatch
    rootObsRef().emit([{ type: "attributes", target: span, attributeName: PLUGIN_DESIRED_TEXT_ATTR }]);
    assert.equal(syncCalls, 1, "plugin-owned attribute mutation must NOT trigger a second sync dispatch");

    sub.unsubscribe();
  }

  // Scenario 3: artificial sync loop hits MAX_SYNC_DISPATCHES_PER_FRAME, falls back to rAF, records sync-cap event (0 flaps), and resets next frame
  {
    scenariosRun += 1;
    resetDomObserverBusForTests();
    const env = createFakeDomEnv({ withRaf: true });
    const hostA = makeFakeElement({ parent: env.doc.body });
    let loopCalls = 0;
    let shouldLoop = true;

    const sub = subscribeDomMutations(
      "sync-loop-test",
      () => {
        loopCalls += 1;
        if (shouldLoop && loopCalls < 20) {
          // Simulate a third-party/host mutation cycle triggered by a bug or external code
          const freshHost = makeFakeElement({ parent: env.doc.body });
          env.createdObservers[0]!.emit([
            { type: "childList", target: hostA, addedNodes: [freshHost] },
          ]);
        }
      },
      {
        doc: env.doc,
        win: env.win,
        characterData: true,
        syncDispatch: true,
      } as any,
    );

    // Trigger initial host mutation -> causes artificial loop across external nodes
    env.createdObservers[0]!.emit([
      { type: "childList", target: hostA, addedNodes: [makeFakeElement({ parent: hostA })] },
    ]);

    assert.equal(
      loopCalls,
      maxSyncPerFrame,
      `sync loop must stop at MAX_SYNC_DISPATCHES_PER_FRAME (${maxSyncPerFrame}) before rAF`,
    );
    assert.ok(env.pendingRafCount() >= 1, "capped sync subscriber must fall back to rAF");

    const flaps = getFlapAggregate(env.win);
    assert.equal(flaps.totalFlaps, 0, "hitting sync cap must record an event, NEVER a flap");
    assert.equal(
      flaps.eventCounts["sync-loop-test|dom-bus|sync-cap|self"],
      1,
      `expected 1 sync-cap event in eventCounts, got ${JSON.stringify(flaps.eventCounts)}`,
    );

    // Flushing rAF delivers the deferred fallback batch once and resets per-frame counter
    shouldLoop = false;
    env.flushRaf();
    assert.equal(loopCalls, maxSyncPerFrame! + 1, "rAF fallback must deliver deferred batch once");

    // In the next frame, sync dispatch works again immediately
    env.createdObservers[0]!.emit([
      { type: "childList", target: hostA, addedNodes: [makeFakeElement({ parent: hostA })] },
    ]);
    assert.equal(loopCalls, maxSyncPerFrame! + 2, "next frame must restore sync dispatch after reset");

    sub.unsubscribe();
  }

  // Scenario 4: host rewrite + in-frame sync re-apply preserves D13.3 semantics (0 flaps, 1 native-refresh event)
  {
    scenariosRun += 1;
    resetDomObserverBusForTests();
    const env = createFakeDomEnv({ withRaf: true });
    const span = makeFakeElement({ parent: env.doc.body });
    let textVal = "Worked for 3m · 14:10";
    Object.defineProperty(span, "textContent", {
      get: () => textVal,
      set: (v: string) => {
        textVal = v;
      },
      configurable: true,
    });
    (span.setAttribute as (k: string, v: string) => void)(PLUGIN_OWNER_ATTR, "session-time:turn-footer");
    (span.setAttribute as (k: string, v: string) => void)(PLUGIN_DESIRED_TEXT_ATTR, "Worked for 3m · 14:10");
    const textNode = { nodeType: 3, parentElement: span };

    const sub = subscribeDomMutations(
      "session-time",
      () => {
        textVal = "Worked for 3m · 14:10";
      },
      {
        doc: env.doc,
        win: env.win,
        characterData: true,
        syncDispatch: true,
      } as any,
    );

    // Host reverts text -> sync subscriber re-applies in microtask before any rAF
    textVal = "Worked for 3m";
    env.createdObservers[0]!.emit([{ type: "characterData", target: textNode }]);
    assert.equal(textVal, "Worked for 3m · 14:10", "desired text restored before rAF");
    const agg = getFlapAggregate(env.win);
    assert.equal(agg.totalFlaps, 0, "in-frame host rewrite + re-apply must record 0 flaps");
    assert.equal(
      agg.eventCounts["session-time|turn-footer|native-refresh|native"],
      1,
      `expected 1 native-refresh event, got ${JSON.stringify(agg.eventCounts)}`,
    );

    sub.unsubscribe();
  }

  // Scenario 5: hidden document skips sync dispatch and catches up on visible (D13.6)
  {
    scenariosRun += 1;
    resetDomObserverBusForTests();
    const env = createFakeDomEnv({ withRaf: true });
    let calls = 0;
    const sub = subscribeDomMutations("sync-hidden", () => (calls += 1), {
      doc: env.doc,
      win: env.win,
      characterData: true,
      syncDispatch: true,
    });

    const hostEl = makeFakeElement({ parent: env.doc.body });
    env.doc.setVisibility("hidden");
    env.createdObservers[0]!.emit([{ type: "characterData", target: hostEl }]);
    assert.equal(calls, 0, "sync subscriber must NOT run while document is hidden");
    assert.equal(env.pendingRafCount(), 0);

    env.doc.setVisibility("visible");
    env.flushRaf();
    assert.equal(calls, 1, "sync subscriber catches up cleanly when returning to visible");
    sub.unsubscribe();
  }

  // Scenario 6: unsubscribed subscriber & bus teardown leave no pending callbacks or rAFs (D13.6)
  {
    scenariosRun += 1;
    resetDomObserverBusForTests();
    const env = createFakeDomEnv({ withRaf: true });
    let calls = 0;
    const sub = subscribeDomMutations("sync-unsub", () => (calls += 1), {
      doc: env.doc,
      win: env.win,
      characterData: true,
      syncDispatch: true,
    });

    const obs = env.createdObservers[0]!;
    const hostEl = makeFakeElement({ parent: env.doc.body });
    obs.emit([{ type: "characterData", target: hostEl }]);
    assert.equal(calls, 1);

    sub.unsubscribe();
    assert.equal(env.pendingRafCount(), 0, "teardown must cancel pending sync frame-reset rAF");
    obs.emit([{ type: "characterData", target: hostEl }]);
    assert.equal(calls, 1, "unsubscribed sync subscriber must not run on late emissions");
  }

  console.log(`D13 dom-observer-bus scenarios run: ${scenariosRun}`);
  assert.equal(scenariosRun, 6);
});

test("9. D25 (W1): per-frame write cap ignores read-only sync dispatches (N=4, N=10), caps read-only burst at named limit, and keeps adversary write cap intact", () => {
  resetDomObserverBusForTests();
  const maxReadonly = MAX_SYNC_READONLY_DISPATCHES_PER_FRAME;
  assert.equal(
    typeof maxReadonly,
    "number",
    "MAX_SYNC_READONLY_DISPATCHES_PER_FRAME named constant must be exported from dom-observer-bus.ts (D25)",
  );
  assert.ok(maxReadonly >= 16 && maxReadonly <= 256);

  // (A) W1 sequence: N=4 and N=10 unrelated read-only sync dispatches in one frame, then a real host rewrite -> restores synchronously with 0 sync-cap
  for (const n of [4, 10]) {
    resetDomObserverBusForTests();
    const env = createFakeDomEnv({ withRaf: true });
    const chatNode = makeFakeElement({ parent: env.doc.body });
    const footerSpan = makeFakeElement({ parent: env.doc.body });
    let footerText = "Worked for 5m · 14:27";
    Object.defineProperty(footerSpan, "textContent", {
      get: () => footerText,
      set: (v: string) => {
        footerText = v;
      },
      configurable: true,
    });
    (footerSpan.setAttribute as (k: string, v: string) => void)(
      PLUGIN_OWNER_ATTR,
      "session-time:turn-footer",
    );
    (footerSpan.setAttribute as (k: string, v: string) => void)(
      PLUGIN_DESIRED_TEXT_ATTR,
      "Worked for 5m · 14:27",
    );
    const footerTextNode = { nodeType: 3, parentElement: footerSpan };

    let readonlyCalls = 0;
    let writeCalls = 0;
    const sub = subscribeDomMutations(
      "session-time",
      (ctx) => {
        const hitFooter = ctx.records.some((r) => r.target === footerTextNode);
        if (!hitFooter) {
          readonlyCalls += 1;
          return;
        }
        writeCalls += 1;
        footerText = "Worked for 5m · 14:27";
        env.createdObservers[0]!.enqueueRecord({ type: "characterData", target: footerTextNode });
      },
      { doc: env.doc, win: env.win, characterData: true, syncDispatch: true },
    );

    const obs = env.createdObservers[0]!;
    for (let i = 0; i < n; i += 1) {
      obs.emit([{ type: "characterData", target: chatNode }]);
    }
    assert.equal(readonlyCalls, n, `all ${n} read-only streaming callbacks ran`);
    assert.equal(writeCalls, 0);

    // Host rewrites turn footer in the SAME frame before any rAF
    footerText = "Worked for 5m";
    obs.emit([{ type: "characterData", target: footerTextNode }]);

    assert.equal(
      footerText,
      "Worked for 5m · 14:27",
      `W1 (N=${n}): turn footer must still restore synchronously in microtask after ${n} read-only callbacks`,
    );
    assert.equal(writeCalls, 1);
    const agg = getFlapAggregate(env.win);
    assert.equal(
      agg.eventCounts["session-time|dom-bus|sync-cap|self"] ?? 0,
      0,
      `W1 (N=${n}): read-only callbacks must NOT trigger sync-cap`,
    );
    sub.unsubscribe();
  }

  // (B) 1000 read-only unrelated callbacks in one frame -> bounded by MAX_SYNC_READONLY_DISPATCHES_PER_FRAME + 1 rAF
  {
    resetDomObserverBusForTests();
    const env = createFakeDomEnv({ withRaf: true });
    const chatNode = makeFakeElement({ parent: env.doc.body });
    let calls = 0;
    const sub = subscribeDomMutations("readonly-burst", () => (calls += 1), {
      doc: env.doc,
      win: env.win,
      characterData: true,
      syncDispatch: true,
    });
    const obs = env.createdObservers[0]!;
    for (let i = 0; i < 1000; i += 1) {
      obs.emit([{ type: "characterData", target: chatNode }]);
    }
    assert.equal(
      calls,
      maxReadonly,
      `read-only burst must cap sync calls at MAX_SYNC_READONLY_DISPATCHES_PER_FRAME (${maxReadonly})`,
    );
    assert.equal(
      getFlapAggregate(env.win).eventCounts["readonly-burst|dom-bus|sync-cap|self"],
      1,
    );
    assert.equal(getFlapAggregate(env.win).totalFlaps, 0);
    env.flushRaf();
    assert.equal(calls, (maxReadonly ?? 0) + 1, "remaining burst coalesced into 1 rAF dispatch");
    sub.unsubscribe();
  }

  // (C) Adversary that rewrites back inside microtask still hits MAX_SYNC_DISPATCHES_PER_FRAME (4) writes/frame
  {
    resetDomObserverBusForTests();
    const env = createFakeDomEnv({ withRaf: true });
    const span = makeFakeElement({ parent: env.doc.body });
    let textVal = "Worked for 5m · 14:27";
    Object.defineProperty(span, "textContent", {
      get: () => textVal,
      set: (v: string) => {
        textVal = v;
      },
      configurable: true,
    });
    (span.setAttribute as (k: string, v: string) => void)(PLUGIN_OWNER_ATTR, "session-time:turn-footer");
    (span.setAttribute as (k: string, v: string) => void)(PLUGIN_DESIRED_TEXT_ATTR, "Worked for 5m · 14:27");
    const textNode = { nodeType: 3, parentElement: span };

    let ourWrites = 0;
    const sub = subscribeDomMutations(
      "session-time",
      () => {
        ourWrites += 1;
        textVal = "Worked for 5m · 14:27";
        env.createdObservers[0]!.enqueueRecord({ type: "characterData", target: textNode });
      },
      { doc: env.doc, win: env.win, characterData: true, syncDispatch: true },
    );

    const obs = env.createdObservers[0]!;
    for (let round = 0; round < 10; round += 1) {
      // Adversary overwrites back in each microtask within the same frame
      textVal = "Worked for 5m";
      obs.emit([{ type: "characterData", target: textNode }]);
    }
    assert.equal(
      ourWrites,
      MAX_SYNC_DISPATCHES_PER_FRAME,
      "adversary rewrite loop must still cap our sync writes at MAX_SYNC_DISPATCHES_PER_FRAME per frame",
    );
    assert.equal(getFlapAggregate(env.win).eventCounts["session-time|dom-bus|sync-cap|self"], 1);
    sub.unsubscribe();
  }
});

test("10. D28 (W3): realistic takeRecords() kills X4 (second rewrite -> 1 revert), X5 (async peer gets only host record), and X11 (hidden with runWhenHidden peer)", () => {
  // X4: drained self-writes pass through flap recorder so a second host rewrite is recorded as 1 revert flap
  {
    resetDomObserverBusForTests();
    const env = createFakeDomEnv({ withRaf: true });
    const span = makeFakeElement({ parent: env.doc.body });
    let textVal = "Worked for 5m · 14:27";
    Object.defineProperty(span, "textContent", {
      get: () => textVal,
      set: (v: string) => {
        textVal = v;
      },
      configurable: true,
    });
    (span.setAttribute as (k: string, v: string) => void)(PLUGIN_OWNER_ATTR, "session-time:turn-footer");
    (span.setAttribute as (k: string, v: string) => void)(PLUGIN_DESIRED_TEXT_ATTR, "Worked for 5m · 14:27");
    const textNode = { nodeType: 3, parentElement: span };

    const sub = subscribeDomMutations(
      "session-time",
      () => {
        textVal = "Worked for 5m · 14:27";
        // Simulate real browser MO queuing the subscriber's own write for takeRecords()
        env.createdObservers[0]!.enqueueRecord({ type: "characterData", target: textNode });
      },
      { doc: env.doc, win: env.win, characterData: true, syncDispatch: true },
    );

    const obs = env.createdObservers[0]!;
    // Rewrite #1 -> native-refresh event (0 flaps), subscriber restores and takeRecords() drains + observes restored state
    textVal = "Worked for 5m";
    obs.emit([{ type: "characterData", target: textNode }]);
    assert.equal(obs.pendingRecordCount(), 0, "takeRecords() must have drained subscriber's own write");
    assert.equal(getFlapAggregate(env.win).totalFlaps, 0);
    assert.equal(getFlapAggregate(env.win).eventCounts["session-time|turn-footer|native-refresh|native"], 1);

    // Rewrite #2 -> must be recorded as 1 revert flap (kills X4 if drained records skip observeFlapsInRawMutations)
    textVal = "Worked for 5m";
    obs.emit([{ type: "characterData", target: textNode }]);
    const agg = getFlapAggregate(env.win);
    assert.equal(agg.totalFlaps, 1, "X4: second host rewrite after drained self-restore must record 1 revert flap");
    assert.equal(agg.counts["session-time|turn-footer|revert|native"], 1);
    sub.unsubscribe();
  }

  // X5: takeRecords() drain prevents subscriber's own write from reaching async peer subscribers
  {
    resetDomObserverBusForTests();
    const env = createFakeDomEnv({ withRaf: true });
    const span = makeFakeElement({ parent: env.doc.body });
    let textVal = "Worked for 5m · 14:27";
    Object.defineProperty(span, "textContent", {
      get: () => textVal,
      set: (v: string) => {
        textVal = v;
      },
      configurable: true,
    });
    (span.setAttribute as (k: string, v: string) => void)(PLUGIN_OWNER_ATTR, "session-time:turn-footer");
    (span.setAttribute as (k: string, v: string) => void)(PLUGIN_DESIRED_TEXT_ATTR, "Worked for 5m · 14:27");
    const textNode = { nodeType: 3, parentElement: span };

    const asyncRecords: DomMutationRecordLike[] = [];
    const syncSub = subscribeDomMutations(
      "session-time",
      () => {
        textVal = "Worked for 5m · 14:27";
        env.createdObservers[0]!.enqueueRecord({ type: "characterData", target: textNode });
      },
      { doc: env.doc, win: env.win, characterData: true, syncDispatch: true },
    );
    const asyncSub = subscribeDomMutations(
      "async-observer",
      (ctx) => {
        asyncRecords.push(...ctx.records);
      },
      { doc: env.doc, win: env.win, characterData: true },
    );

    const obs = env.createdObservers[0]!;
    const hostRec: DomMutationRecordLike = { type: "characterData", target: textNode };
    textVal = "Worked for 5m";
    obs.emit([hostRec]);

    // Any undrained records left in the observer queue are delivered in the next microtask (browser semantics)
    const undrainedDelivered = obs.flushPendingRecords();
    assert.equal(undrainedDelivered, 0, "X5: subscriber's own write must be drained before next microtask");
    assert.ok(getDomObserverBusSnapshot().skippedOverlayBatches >= 1, "X5: drained self-batch increments skippedOverlayBatches");

    env.flushRaf();
    assert.equal(asyncRecords.length, 1, "X5: async subscriber must receive ONLY the 1 host record");
    assert.equal(asyncRecords[0], hostRec);
    syncSub.unsubscribe();
    asyncSub.unsubscribe();
  }

  // X11: hidden document with an active runWhenHidden peer must STILL skip non-runWhenHidden sync subscriber
  {
    resetDomObserverBusForTests();
    const env = createFakeDomEnv({ withRaf: true });
    let hiddenPeerCalls = 0;
    let syncCalls = 0;

    const peerSub = subscribeDomMutations("bg-peer", () => (hiddenPeerCalls += 1), {
      doc: env.doc,
      win: env.win,
      characterData: true,
      runWhenHidden: true,
    });
    const syncSub = subscribeDomMutations("session-time", () => (syncCalls += 1), {
      doc: env.doc,
      win: env.win,
      characterData: true,
      syncDispatch: true,
    });

    const hostEl = makeFakeElement({ parent: env.doc.body });
    env.doc.setVisibility("hidden");
    env.createdObservers[0]!.emit([{ type: "characterData", target: hostEl }]);

    assert.equal(
      syncCalls,
      0,
      "X11: sync subscriber without runWhenHidden must NOT fire while hidden even when a runWhenHidden peer exists",
    );
    env.advanceTimers(100);
    assert.equal(hiddenPeerCalls, 1, "runWhenHidden peer still runs while hidden");
    assert.equal(syncCalls, 0, "sync subscriber stays idle while hidden after fallback timer too");

    peerSub.unsubscribe();
    syncSub.unsubscribe();
  }
});
