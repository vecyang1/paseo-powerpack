import assert from "node:assert/strict";
import { test } from "node:test";
import {
  PLUGIN_DESIRED_TEXT_ATTR,
  PLUGIN_KEY_ATTR,
  PLUGIN_OWNER_ATTR,
  getFlapAggregate,
  isFlapKind,
  markOwned,
  recordFlap,
  resetDomObserverBusForTests,
  setFlapClockForTests,
  subscribeDomMutations,
  subscribeFlapEvents,
  type BusDocumentLike,
  type BusMutationObserverInstance,
  type BusWindowLike,
  type DomMutationBatchContext,
  type DomMutationRecordLike,
  type FlapEvent,
  type FlapWriter,
} from "../client/dom-observer-bus";
import { PLUGIN_INJECTED_ATTR } from "../client/dom-overlay-guard";

function makeEl(opts?: {
  textContent?: string;
  attrs?: Record<string, string>;
  children?: Element[];
  onQuerySelectorAll?: () => void;
}) {
  const attrs = new Map<string, string>(Object.entries(opts?.attrs ?? {}));
  const children = opts?.children ?? [];
  const el = {
    nodeType: 1,
    textContent: opts?.textContent ?? "",
    parentElement: null as unknown,
    children,
    setAttribute(k: string, v: string) {
      attrs.set(k, v);
    },
    getAttribute(k: string) {
      return attrs.get(k) ?? null;
    },
    querySelectorAll(selector?: string) {
      opts?.onQuerySelectorAll?.();
      const out: Element[] = [];
      const walk = (nodes: Element[]) => {
        for (const child of nodes) {
          if (
            !selector ||
            (selector.includes(PLUGIN_OWNER_ATTR) && child.getAttribute(PLUGIN_OWNER_ATTR))
          ) {
            out.push(child);
          }
          const sub = (child as unknown as { children?: Element[] }).children;
          if (sub && sub.length > 0) walk(sub);
        }
      };
      walk(children);
      return out;
    },
  };
  return el as unknown as Element & {
    nodeType: number;
    textContent: string;
    parentElement: unknown;
    children: Element[];
  };
}

function createFakeBusEnv() {
  const observers: Array<{ emit: (records?: DomMutationRecordLike[]) => void }> = [];
  class FakeObserver implements BusMutationObserverInstance {
    private cb: (records?: ArrayLike<DomMutationRecordLike>) => void;
    constructor(cb: (records?: ArrayLike<DomMutationRecordLike>) => void) {
      this.cb = cb;
      observers.push({ emit: (r) => this.cb(r) });
    }
    observe(): void {}
    disconnect(): void {}
    takeRecords(): DomMutationRecordLike[] {
      return [];
    }
  }
  const body = { nodeType: 1, tagName: "BODY" };
  const doc: BusDocumentLike & { visibilityState: string; hidden: boolean } = {
    body,
    visibilityState: "visible",
    hidden: false,
  };
  const win: BusWindowLike & Record<string, unknown> = {
    document: doc,
    MutationObserver: FakeObserver,
    requestAnimationFrame(cb) {
      cb();
      return 1;
    },
    cancelAnimationFrame() {},
  };
  doc.defaultView = win;
  return { doc, win: win as unknown as Window & Record<string, unknown>, observers };
}

test("markOwned sets injected, owner, and optional key attributes", () => {
  const el = makeEl();
  markOwned(el, "sidebar-child-sessions:tab-block", "ws-1");
  assert.equal(el.getAttribute(PLUGIN_INJECTED_ATTR), "true");
  assert.equal(el.getAttribute(PLUGIN_OWNER_ATTR), "sidebar-child-sessions:tab-block");
  assert.equal(el.getAttribute(PLUGIN_KEY_ATTR), "ws-1");

  const elNoKey = makeEl();
  markOwned(elNoKey, "sidebar-child-sessions:style");
  assert.equal(elNoKey.getAttribute(PLUGIN_INJECTED_ATTR), "true");
  assert.equal(elNoKey.getAttribute(PLUGIN_OWNER_ATTR), "sidebar-child-sessions:style");
  assert.equal(elNoKey.getAttribute(PLUGIN_KEY_ATTR), null);
});

test("R2 (RA-H3, D6): node move across 2 records is NOT a flap; recreation of a different node within 2s IS a remove flap (kills M2b)", () => {
  resetDomObserverBusForTests();
  let fakeNow = 1_700_000_000_000;
  setFlapClockForTests(() => fakeNow);

  try {
    const env = createFakeBusEnv();
    const sub = subscribeDomMutations("sidebar-child-sessions", () => {}, {
      doc: env.doc,
      win: env.win as unknown as BusWindowLike,
    });
    const hostContainer = makeEl();

    // 1. Initial legitimate insert -> 0 flaps
    const node1 = makeEl();
    markOwned(node1, "sidebar-child-sessions:tab-block", "ws-1");
    env.observers[0].emit([
      { type: "childList", target: hostContainer, addedNodes: [node1], removedNodes: [] },
    ]);
    assert.equal(getFlapAggregate(env.win).totalFlaps, 0);

    // 2. Real DOM move / React keyed reorder (2 records: remove record then add record for SAME node) -> 0 flaps!
    const badge = makeEl();
    markOwned(badge, "sidebar-child-sessions:moved-model-tag", "agent-1");
    env.observers[0].emit([
      { type: "childList", target: hostContainer, addedNodes: [], removedNodes: [badge] },
      { type: "childList", target: hostContainer, addedNodes: [badge], removedNodes: [] },
    ]);
    assert.equal(getFlapAggregate(env.win).totalFlaps, 0, "R2: a 2-record DOM move must not be counted as a remove flap");

    // 3. Same node moved across two separate callbacks within 2s -> still 0 flaps (same object identity)
    env.observers[0].emit([
      { type: "childList", target: hostContainer, addedNodes: [], removedNodes: [badge] },
    ]);
    fakeNow += 50;
    env.observers[0].emit([
      { type: "childList", target: hostContainer, addedNodes: [badge], removedNodes: [] },
    ]);
    assert.equal(getFlapAggregate(env.win).totalFlaps, 0, "moving the same node across ticks must not be a flap");

    // 4. Removed and DIFFERENT node with same owner+key added within 2s -> 1 remove flap (writer: unknown)
    env.observers[0].emit([
      { type: "childList", target: hostContainer, addedNodes: [], removedNodes: [node1] },
    ]);
    fakeNow += 500;
    const node2 = makeEl();
    markOwned(node2, "sidebar-child-sessions:tab-block", "ws-1");
    env.observers[0].emit([
      { type: "childList", target: hostContainer, addedNodes: [node2], removedNodes: [] },
    ]);
    const agg1 = getFlapAggregate(env.win);
    assert.equal(agg1.totalFlaps, 1);
    assert.equal(agg1.counts["sidebar-child-sessions|tab-block|remove|unknown"], 1);

    // 5. Removed and different node added > 2s later -> stays 1
    env.observers[0].emit([
      { type: "childList", target: hostContainer, addedNodes: [], removedNodes: [node2] },
    ]);
    fakeNow += 2_500;
    const node3 = makeEl();
    markOwned(node3, "sidebar-child-sessions:tab-block", "ws-1");
    env.observers[0].emit([
      { type: "childList", target: hostContainer, addedNodes: [node3], removedNodes: [] },
    ]);
    assert.equal(getFlapAggregate(env.win).totalFlaps, 1);

    // 6. Legitimate removal with no re-add -> stays 1
    env.observers[0].emit([
      { type: "childList", target: hostContainer, addedNodes: [], removedNodes: [node3] },
    ]);
    assert.equal(getFlapAggregate(env.win).totalFlaps, 1);

    sub.unsubscribe();
  } finally {
    setFlapClockForTests(null);
    resetDomObserverBusForTests();
  }
});


test("D5 (RB-M4): 1st desired-text mismatch is native-refresh event (0 flaps); 2nd identical mismatch with unchanged desired text is revert flap (kills M2a)", () => {
  resetDomObserverBusForTests();
  let fakeNow = 1_700_000_000_000;
  setFlapClockForTests(() => fakeNow);

  try {
    const env = createFakeBusEnv();
    const sub = subscribeDomMutations("session-time", () => {}, {
      doc: env.doc,
      win: env.win as unknown as BusWindowLike,
      characterData: true,
    });

    const span = makeEl({
      textContent: "Worked for 5m · 14:27",
      attrs: {
        [PLUGIN_OWNER_ATTR]: "session-time:turn-footer",
        [PLUGIN_DESIRED_TEXT_ATTR]: "Worked for 5m · 14:27",
      },
    });
    const textNode = { nodeType: 3, parentElement: span };

    // 1. Legitimate update: plugin updates both desired-text and textContent -> 0 flaps, 0 events
    span.setAttribute(PLUGIN_DESIRED_TEXT_ATTR, "Worked for 5m · 14:27 (1m ago)");
    span.textContent = "Worked for 5m · 14:27 (1m ago)";
    env.observers[0].emit([{ type: "characterData", target: textNode }]);
    assert.equal(getFlapAggregate(env.win).totalFlaps, 0);
    assert.equal(getFlapAggregate(env.win).totalEvents, 0);

    // 2. First sighting of non-desired text (e.g. native minute tick) -> native-refresh EVENT, 0 flaps!
    span.textContent = "2:27 PM";
    env.observers[0].emit([{ type: "characterData", target: textNode }]);
    let agg = getFlapAggregate(env.win);
    assert.equal(agg.totalFlaps, 0, "first sighting must be native-refresh event, not a flap");
    assert.equal(agg.totalEvents, 1);
    assert.equal(agg.eventCounts["session-time|turn-footer|native-refresh|native"], 1);

    // 3. Duplicate mutation record for same unchanged text -> does NOT escalate or double-count
    env.observers[0].emit([{ type: "characterData", target: textNode }]);
    assert.equal(getFlapAggregate(env.win).totalFlaps, 0);
    assert.equal(getFlapAggregate(env.win).totalEvents, 1);

    // 4. Plugin restores desired text, then React writes "2:27 PM" a SECOND time with desired unchanged -> REVERT flap!
    span.textContent = "Worked for 5m · 14:27 (1m ago)";
    env.observers[0].emit([{ type: "characterData", target: textNode }]);
    assert.equal(getFlapAggregate(env.win).totalFlaps, 0);

    span.textContent = "2:27 PM";
    env.observers[0].emit([{ type: "characterData", target: textNode }]);
    agg = getFlapAggregate(env.win);
    assert.equal(agg.totalFlaps, 1);
    assert.equal(agg.counts["session-time|turn-footer|revert|native"], 1);

    // 5. Plugin updates desired text to a new minute -> mismatch state resets (next mismatch is native-refresh again)
    span.setAttribute(PLUGIN_DESIRED_TEXT_ATTR, "Worked for 5m · 14:27 (2m ago)");
    span.textContent = "Worked for 5m · 14:27 (2m ago)";
    env.observers[0].emit([{ type: "characterData", target: textNode }]);
    span.textContent = "2:27 PM";
    env.observers[0].emit([{ type: "characterData", target: textNode }]);
    agg = getFlapAggregate(env.win);
    assert.equal(agg.totalFlaps, 1, "after desired-text changes, first mismatch is native-refresh again");
    assert.equal(agg.eventCounts["session-time|turn-footer|native-refresh|native"], 2);

    // 6. N13 (D5 memory reset A -> B -> A): returning to prior desired text A after visiting B must NOT remember A's old mismatch
    const desiredA = "Worked for 5m · 14:27 (2m ago)";
    const desiredB = "Worked for 5m · 14:27 (3m ago)";
    // desiredA currently has seenMismatchText="2:27 PM", seenMismatchDesired=desiredA
    // Move to desiredB (actual === desiredB) -> clears mismatch memory
    span.setAttribute(PLUGIN_DESIRED_TEXT_ATTR, desiredB);
    span.textContent = desiredB;
    env.observers[0].emit([{ type: "characterData", target: textNode }]);
    // Move BACK to desiredA (actual === desiredA)
    span.setAttribute(PLUGIN_DESIRED_TEXT_ATTR, desiredA);
    span.textContent = desiredA;
    env.observers[0].emit([{ type: "characterData", target: textNode }]);
    // Now native writes "2:27 PM" -> MUST be native-refresh event, NOT a revert flap!
    span.textContent = "2:27 PM";
    env.observers[0].emit([{ type: "characterData", target: textNode }]);
    agg = getFlapAggregate(env.win);
    assert.equal(
      agg.totalFlaps,
      1,
      "N13: after desired text changed A -> B -> A, first mismatch must be native-refresh (not revert)",
    );
    assert.equal(agg.eventCounts["session-time|turn-footer|native-refresh|native"], 3);

    sub.unsubscribe();
  } finally {
    setFlapClockForTests(null);
    resetDomObserverBusForTests();
  }
});


test("D4: only remove/revert/foreign-overwrite count as flaps; watchdog/selfcheck/native-refresh/stand-down/resume are events, bounded to 64 keys, exposed on __paseoFinderDomBus.flaps()", () => {
  resetDomObserverBusForTests();
  let fakeNow = 1_700_000_000_000;
  setFlapClockForTests(() => fakeNow);

  try {
    const env = createFakeBusEnv();
    const sub = subscribeDomMutations("bound-test", () => {}, {
      doc: env.doc,
      win: env.win as unknown as BusWindowLike,
    });

    // Record 8 non-flap event kinds (including D12 legacy-evidence, D13 sync-cap, D27 sync-backoff) -> totalFlaps MUST remain 0!
    for (const kind of [
      "watchdog",
      "selfcheck",
      "native-refresh",
      "stand-down",
      "resume",
      "legacy-evidence",
      "sync-cap",
      "sync-backoff",
    ] as const) {
      assert.equal(isFlapKind(kind), false, `${kind} must be an event, not a flap`);
      recordFlap({ module: "sidebar-child-sessions", surface: "tab-block", kind, writer: "self" }, env.win);
    }
    let agg = getFlapAggregate(env.win);
    assert.equal(agg.totalFlaps, 0);
    assert.equal(agg.last10mTotal, 0);
    assert.equal(agg.totalEvents, 8);
    assert.equal(agg.last10mEvents, 8);

    // Record 80 distinct flap keys -> capped at <= 64 keys
    for (let i = 0; i < 80; i += 1) {
      recordFlap(
        {
          module: `mod-${i}`,
          surface: "surf",
          kind: "foreign-overwrite",
          writer: "legacy",
        },
        env.win,
      );
    }

    agg = getFlapAggregate(env.win);
    assert.ok(
      Object.keys(agg.counts).length <= 64,
      `expected <= 64 flap counter keys, got ${Object.keys(agg.counts).length}`,
    );
    assert.equal(agg.totalFlaps, 80);
    assert.equal(agg.last10mTotal, 80);

    // Exposed identically on window.__paseoFinderDomBus.flaps()
    const domBus = env.win.__paseoFinderDomBus as { flaps?: () => ReturnType<typeof getFlapAggregate> };
    assert.equal(typeof domBus?.flaps, "function");
    assert.deepEqual(domBus.flaps!(), agg);

    // Advance 11 minutes: totalFlaps stays 80, last10mTotal & last10mEvents drop to 0
    fakeNow += 11 * 60 * 1000;
    const afterExpiry = getFlapAggregate(env.win);
    assert.equal(afterExpiry.totalFlaps, 80);
    assert.equal(afterExpiry.last10mTotal, 0);
    assert.equal(afterExpiry.last10mEvents, 0);
    assert.deepEqual(afterExpiry.last10mBySurface, {});

    sub.unsubscribe();
  } finally {
    setFlapClockForTests(null);
    resetDomObserverBusForTests();
  }
});


test("RB-H4: deliverOwnedMutations delivers plugin-internal removal and inner mutation to owning subscriber only", () => {
  resetDomObserverBusForTests();
  const env = createFakeBusEnv();
  const ownerCalls: DomMutationBatchContext[] = [];
  const bystanderCalls: DomMutationBatchContext[] = [];

  const ownerSub = subscribeDomMutations(
    "sidebar-child-sessions",
    (ctx) => ownerCalls.push(ctx),
    {
      doc: env.doc,
      win: env.win as unknown as BusWindowLike,
      childListOnly: true,
      deliverOwnedMutations: true,
    },
  );
  const bystanderSub = subscribeDomMutations(
    "other-module",
    (ctx) => bystanderCalls.push(ctx),
    {
      doc: env.doc,
      win: env.win as unknown as BusWindowLike,
      childListOnly: true,
    },
  );

  const nativeParent = makeEl();
  const ownedBlock = makeEl();
  markOwned(ownedBlock, "sidebar-child-sessions:tab-block", "ws-1");

  // 1. Batch removing ONLY our injected owned block -> delivered to ownerSub, dropped for bystanderSub
  env.observers[0].emit([
    { type: "childList", target: nativeParent, addedNodes: [], removedNodes: [ownedBlock] },
  ]);
  assert.equal(ownerCalls.length, 1, "owner subscriber must receive owned-only removal");
  assert.equal(ownerCalls[0].hasRemovedNodes, true);
  assert.equal(bystanderCalls.length, 0, "bystander must still skip plugin-internal removal");

  // 2. Batch mutating inside our owned block (e.g. legacy rewriting its rows) -> delivered to ownerSub only
  const legacyChild = makeEl();
  markOwned(legacyChild, "sidebar-child-sessions:tab-block", "row-1");
  env.observers[0].emit([
    { type: "childList", target: ownedBlock, addedNodes: [legacyChild], removedNodes: [] },
  ]);
  assert.equal(ownerCalls.length, 2, "owner subscriber must receive mutations inside its owned node");
  assert.equal(bystanderCalls.length, 0);

  // 3. Unrelated plugin overlay (toast/modal without sidebar-child-sessions owner) -> dropped for BOTH
  const toast = makeEl({ attrs: { [PLUGIN_INJECTED_ATTR]: "true" } });
  env.observers[0].emit([
    { type: "childList", target: nativeParent, addedNodes: [toast], removedNodes: [] },
  ]);
  assert.equal(ownerCalls.length, 2);
  assert.equal(bystanderCalls.length, 0);

  ownerSub.unsubscribe();
  bystanderSub.unsubscribe();
  resetDomObserverBusForTests();
});

test("RA-M9: recorder skips owned-node subtree scan when no owned node exists and while document is hidden", () => {
  resetDomObserverBusForTests();
  const env = createFakeBusEnv();
  const sub = subscribeDomMutations("perf-test", () => {}, {
    doc: env.doc,
    win: env.win as unknown as BusWindowLike,
  });

  let qsaCalls = 0;
  const bigSubtree = makeEl({
    onQuerySelectorAll: () => {
      qsaCalls += 1;
    },
  });
  const parent = makeEl();

  // 1. No owned nodes marked yet -> querySelectorAll MUST NOT be called
  env.observers[0].emit([
    { type: "childList", target: parent, addedNodes: [bigSubtree], removedNodes: [] },
  ]);
  assert.equal(qsaCalls, 0, "must skip descendant scan when no owned node has been marked");

  // 2. Mark an owned node, then hide document -> recorder skips while hidden
  const owned = makeEl();
  markOwned(owned, "sidebar-child-sessions:tab-block", "ws-1");
  env.doc.visibilityState = "hidden";
  env.doc.hidden = true;
  env.observers[0].emit([
    { type: "childList", target: parent, addedNodes: [bigSubtree], removedNodes: [] },
  ]);
  assert.equal(qsaCalls, 0, "must skip owned-node scan while document is hidden");

  sub.unsubscribe();
  resetDomObserverBusForTests();
});

test("D11 (QA N1): native container unmount with owned descendants + recreation within 1s gives 0 flaps and >=1 bounded host-unmount event", () => {
  resetDomObserverBusForTests();
  let fakeNow = 1_700_000_000_000;
  setFlapClockForTests(() => fakeNow);

  try {
    const env = createFakeBusEnv();
    const sub = subscribeDomMutations("sidebar-child-sessions", () => {}, {
      doc: env.doc,
      win: env.win as unknown as BusWindowLike,
    });
    const seenEvents: FlapEvent[] = [];
    const unsubEvents = subscribeFlapEvents((ev) => seenEvents.push(ev));

    const b1 = makeEl();
    const b2 = makeEl();
    const b3 = makeEl();
    markOwned(b1, "sidebar-child-sessions:tab-block", "ws-1");
    markOwned(b2, "sidebar-child-sessions:tab-block", "ws-2");
    markOwned(b3, "sidebar-child-sessions:tab-block", "ws-3");

    // Native ancestor container (NOT carrying PLUGIN_OWNER_ATTR) holds our 3 owned blocks
    const nativeSidebar = makeEl({ children: [b1, b2, b3] });
    const appShell = makeEl();

    // User navigates to Settings -> React unmounts the native sidebar container
    env.observers[0].emit([
      { type: "childList", target: appShell, addedNodes: [], removedNodes: [nativeSidebar] },
    ]);

    // 500 ms later (< 1s) user navigates back -> React mounts a new sidebar and plugin re-injects fresh blocks
    fakeNow += 500;
    const b1New = makeEl();
    const b2New = makeEl();
    const b3New = makeEl();
    markOwned(b1New, "sidebar-child-sessions:tab-block", "ws-1");
    markOwned(b2New, "sidebar-child-sessions:tab-block", "ws-2");
    markOwned(b3New, "sidebar-child-sessions:tab-block", "ws-3");
    const nativeSidebarNew = makeEl({ children: [b1New, b2New, b3New] });
    env.observers[0].emit([
      { type: "childList", target: appShell, addedNodes: [nativeSidebarNew], removedNodes: [] },
    ]);

    const agg = getFlapAggregate(env.win);
    assert.equal(
      agg.totalFlaps,
      0,
      `D11: native container unmount + re-injection must give 0 flaps, got ${JSON.stringify(agg.counts)}`,
    );
    assert.equal(agg.last10mTotal, 0);
    assert.equal(
      agg.totalEvents,
      1,
      "D11: host-unmount native-refresh event must be recorded and bounded to 1 per (module, surface) per batch",
    );
    assert.equal(agg.eventCounts["sidebar-child-sessions|tab-block|native-refresh|native"], 1);
    assert.ok(
      seenEvents.some((e) => e.kind === "native-refresh" && e.trigger === "host-unmount"),
      `D11: expected host-unmount trigger, got ${JSON.stringify(seenEvents)}`,
    );

    unsubEvents();
    sub.unsubscribe();
  } finally {
    setFlapClockForTests(null);
    resetDomObserverBusForTests();
  }
});


test("D11: direct removal of a plugin-owned node followed by re-creation within 2s gives 1 remove flap", () => {
  resetDomObserverBusForTests();
  let fakeNow = 1_700_000_000_000;
  setFlapClockForTests(() => fakeNow);

  try {
    const env = createFakeBusEnv();
    const sub = subscribeDomMutations("sidebar-child-sessions", () => {}, {
      doc: env.doc,
      win: env.win as unknown as BusWindowLike,
    });
    const nativeList = makeEl();

    const blockA = makeEl();
    markOwned(blockA, "sidebar-child-sessions:tab-block", "ws-direct-1");
    env.observers[0].emit([
      { type: "childList", target: nativeList, addedNodes: [], removedNodes: [blockA] },
    ]);

    fakeNow += 400;
    const blockB = makeEl();
    markOwned(blockB, "sidebar-child-sessions:tab-block", "ws-direct-1");
    env.observers[0].emit([
      { type: "childList", target: nativeList, addedNodes: [blockB], removedNodes: [] },
    ]);

    const agg = getFlapAggregate(env.win);
    assert.equal(agg.totalFlaps, 1, "direct removal + re-creation within 2s must record 1 remove flap");
    assert.equal(agg.counts["sidebar-child-sessions|tab-block|remove|unknown"], 1);

    sub.unsubscribe();
  } finally {
    setFlapClockForTests(null);
    resetDomObserverBusForTests();
  }
});

test("D27 (W2 amended v2): bus classifyDesiredTextWriter hook maps returned 'foreign', defaults to 'native' when omitted, and falls back to 'native' if classifier throws (S10)", () => {
  resetDomObserverBusForTests();
  let fakeNow = 1_700_000_000_000;
  setFlapClockForTests(() => fakeNow);

  try {
    const env = createFakeBusEnv();
    // 1. Subscriber with a test-local classifier returning "foreign" on matching text
    const classifiedSub = subscribeDomMutations("classified-mod", () => {}, {
      doc: env.doc,
      win: env.win as unknown as BusWindowLike,
      characterData: true,
      classifyDesiredTextWriter: (actual, desired): FlapWriter =>
        actual !== desired && actual.includes("[other-copy]") ? "foreign" : "native",
    });
    // 2. Subscriber without classifyDesiredTextWriter -> always "native"
    const unclassifiedSub = subscribeDomMutations("unclassified-mod", () => {}, {
      doc: env.doc,
      win: env.win as unknown as BusWindowLike,
      characterData: true,
    });
    // 3. Subscriber whose classifyDesiredTextWriter throws -> bus catches and records "native" (kills B6 S10)
    const throwingSub = subscribeDomMutations("throwing-mod", () => {}, {
      doc: env.doc,
      win: env.win as unknown as BusWindowLike,
      characterData: true,
      classifyDesiredTextWriter: () => {
        throw new Error("boom in classifier");
      },
    });

    const span1 = makeEl({
      textContent: "Desired label",
      attrs: {
        [PLUGIN_OWNER_ATTR]: "classified-mod:surface",
        [PLUGIN_DESIRED_TEXT_ATTR]: "Desired label",
      },
    });
    const text1 = { nodeType: 3, parentElement: span1 };

    // Classifier returns "native"
    span1.textContent = "Native update";
    env.observers[0].emit([{ type: "characterData", target: text1 }]);
    let agg = getFlapAggregate(env.win);
    assert.equal(agg.totalFlaps, 0);
    assert.equal(agg.eventCounts["classified-mod|surface|native-refresh|native"], 1);
    assert.equal(agg.eventCounts["classified-mod|surface|native-refresh|foreign"] ?? 0, 0);

    // Restore desired, then classifier returns "foreign" (1st sighting = native-refresh|foreign, 2nd = revert|foreign)
    span1.textContent = "Desired label";
    env.observers[0].emit([{ type: "characterData", target: text1 }]);
    span1.textContent = "Desired label [other-copy]";
    env.observers[0].emit([{ type: "characterData", target: text1 }]);
    agg = getFlapAggregate(env.win);
    assert.equal(agg.totalFlaps, 0);
    assert.equal(agg.eventCounts["classified-mod|surface|native-refresh|foreign"], 1);

    span1.textContent = "Desired label";
    env.observers[0].emit([{ type: "characterData", target: text1 }]);
    span1.textContent = "Desired label [other-copy]";
    env.observers[0].emit([{ type: "characterData", target: text1 }]);
    agg = getFlapAggregate(env.win);
    assert.equal(agg.totalFlaps, 1);
    assert.equal(agg.counts["classified-mod|surface|revert|foreign"], 1);

    // Unclassified subscriber always records "native"
    const span2 = makeEl({
      textContent: "Label A",
      attrs: {
        [PLUGIN_OWNER_ATTR]: "unclassified-mod:badge",
        [PLUGIN_DESIRED_TEXT_ATTR]: "Label A",
      },
    });
    const text2 = { nodeType: 3, parentElement: span2 };
    span2.textContent = "Label A [other-copy]";
    env.observers[0].emit([{ type: "characterData", target: text2 }]);
    agg = getFlapAggregate(env.win);
    assert.equal(agg.eventCounts["unclassified-mod|badge|native-refresh|native"], 1);
    assert.equal(agg.eventCounts["unclassified-mod|badge|native-refresh|foreign"] ?? 0, 0);

    // Throwing classifier MUST fall back to "native" and never propagate or label "foreign" (S10)
    const span3 = makeEl({
      textContent: "Label B",
      attrs: {
        [PLUGIN_OWNER_ATTR]: "throwing-mod:panel",
        [PLUGIN_DESIRED_TEXT_ATTR]: "Label B",
      },
    });
    const text3 = { nodeType: 3, parentElement: span3 };
    span3.textContent = "Label B changed";
    env.observers[0].emit([{ type: "characterData", target: text3 }]);
    agg = getFlapAggregate(env.win);
    assert.equal(
      agg.eventCounts["throwing-mod|panel|native-refresh|native"],
      1,
      `throwing classifier must fall back to writer 'native' (S10), got ${JSON.stringify(agg.eventCounts)}`,
    );
    assert.equal(agg.eventCounts["throwing-mod|panel|native-refresh|foreign"] ?? 0, 0);

    classifiedSub.unsubscribe();
    unclassifiedSub.unsubscribe();
    throwingSub.unsubscribe();
  } finally {
    setFlapClockForTests(null);
    resetDomObserverBusForTests();
  }
});
