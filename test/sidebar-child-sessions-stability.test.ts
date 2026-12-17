import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  SIDEBAR_CONFLICT_STAND_DOWN_THRESHOLD,
  SIDEBAR_STYLE_MARKER_COMMENT,
  SIDEBAR_SUSPEND_WATCHDOG_MS,
  computeTabBlockSignature,
  createPointerSuspendState,
  createSidebarConflictState,
  evaluatePointerSuspendTransition,
  evaluateSidebarConflictStep,
  hasLegacyStyleFingerprint,
  isCurrentTabBlockSigFormat,
  planChildSessions,
  type ChildSessionAgent,
} from "../shared/sidebar-child-sessions";
import { getFlapAggregate } from "../client/dom-observer-bus";
import {
  GROUP_STATUS_TESTID,
  MOVED_BRAND_BADGE_TESTID,
  MOVED_MODEL_TAG_TESTID,
  ROW_KEY_ATTR,
  SIDEBAR_CHILD_SESSIONS_EVENT,
  SIDEBAR_CHILD_SESSIONS_PREFS_KEY,
  SIDEBAR_CHILD_SESSIONS_STYLE_ID,
  SIDEBAR_QUIET_REGIONS,
  TAB_BLOCK_TESTID,
  TAB_ROW_TESTID,
  getSidebarChildSessionsStatus,
  installSidebarChildSessions,
  planSidebarLayout,
  syncSidebarChildSessionsPrefs,
} from "../client/sidebar-child-sessions-web";

const PLUGIN_ROOT = path.resolve(import.meta.dirname, "..");
const SERVER = "srv_A";

const at = (minute: number) => new Date(Date.UTC(2026, 10, 10, 10, minute)).toISOString();
const agent = (
  id: string,
  workspaceId: string,
  extra: Partial<ChildSessionAgent> = {},
): ChildSessionAgent => ({
  id,
  workspaceId,
  title: `title ${id}`,
  createdAt: at(Number(id.replace(/\D/g, "") || 0)),
  ...extra,
});
const childOf = (parentId: string, extra: Record<string, string> = {}) => ({
  labels: { "paseo.parent-agent-id": parentId, ...extra },
});

const colors = {
  name: "light",
  fg: "#111",
  muted: "#777",
  extraMuted: "#aaa",
  border: "#ddd",
  hover: "#eee",
  selected: "#ddd",
  running: "#06f",
  warning: "#f90",
};

// ---------------------------------------------------------------------------
// 1. Pure seams: pointer suspend (with RB-M2 watchdog re-arm), scoped signature
//    (with R9 title & R10 model), suspend layout, unified conflict governor
// ---------------------------------------------------------------------------

test("stability 1: evaluatePointerSuspendTransition enforces primary button, buttons bitmask, drag threshold, touch hold, abort events, watchdog trip, and re-arms watchdog on active drag move (RB-M2)", () => {
  const init = createPointerSuspendState();

  // (a) Right-click (button: 2) + move >= 6px must NEVER suspend
  const r1 = evaluatePointerSuspendTransition(init, { type: "pointerdown", listId: "L1", x: 10, y: 10, button: 2, pointerType: "mouse" });
  assert.equal(r1.state.press, null, "right-click must not latch press");
  const r2 = evaluatePointerSuspendTransition(r1.state, { type: "pointermove", x: 24, y: 10, buttons: 2, pointerType: "mouse" });
  assert.equal(r2.state.suspendedList, null, "right-click move must not suspend");

  // (b) Left-click (button: 0) then off-window release (buttons: 0 on next move) must clear press without suspending
  const l1 = evaluatePointerSuspendTransition(init, { type: "pointerdown", listId: "L1", x: 10, y: 10, button: 0, pointerType: "mouse" });
  assert.ok(l1.state.press, "left-click latches press");
  const l2 = evaluatePointerSuspendTransition(l1.state, { type: "pointermove", x: 25, y: 10, buttons: 0, pointerType: "mouse" });
  assert.equal(l2.state.press, null, "buttons === 0 clears press");
  assert.equal(l2.state.suspendedList, null, "buttons === 0 must not suspend");

  // (c) Left-click + move with buttons: 1 respects DRAG_START_PX = 6
  const d1 = evaluatePointerSuspendTransition(init, { type: "pointerdown", listId: "L1", x: 10, y: 10, button: 0, pointerType: "mouse" });
  const dBelow = evaluatePointerSuspendTransition(d1.state, { type: "pointermove", x: 15, y: 10, buttons: 1, pointerType: "mouse" });
  assert.equal(dBelow.state.suspendedList, null, "5px move stays below DRAG_START_PX=6");
  const dAt = evaluatePointerSuspendTransition(dBelow.state, { type: "pointermove", x: 16, y: 10, buttons: 1, pointerType: "mouse" });
  assert.equal(dAt.state.suspendedList, "L1", "6px move with primary button held suspends L1");
  assert.equal(dAt.startWatchdog, true, "entering suspend starts 15s watchdog");

  // (c2) RB-M2: subsequent pointermove while suspended with primary button held re-arms 15s watchdog
  const dKeep = evaluatePointerSuspendTransition(dAt.state, { type: "pointermove", x: 42, y: 10, buttons: 1, pointerType: "mouse" });
  assert.equal(dKeep.state.suspendedList, "L1", "stays suspended during continued drag");
  assert.equal(dKeep.startWatchdog, true, "active drag move with primary button held must re-arm 15s watchdog (RB-M2)");
  assert.equal(dKeep.suspendChanged, false, "re-arming watchdog must not re-render");

  // (d) Touch press schedules 120ms touch timer, and touch-hold suspends
  const t1 = evaluatePointerSuspendTransition(init, { type: "pointerdown", listId: "L2", x: 0, y: 0, button: 0, pointerType: "touch" });
  assert.equal(t1.startTouchTimerForListId, "L2");
  const t2 = evaluatePointerSuspendTransition(t1.state, { type: "touch-hold", listId: "L2" });
  assert.equal(t2.state.suspendedList, "L2");
  assert.equal(t2.startWatchdog, true);

  // (e) blur, contextmenu, visibility-hidden each clear suspend and press
  for (const abortType of ["blur", "contextmenu", "visibility-hidden", "pointerup", "pointercancel"] as const) {
    const res = evaluatePointerSuspendTransition(dAt.state, { type: abortType });
    assert.equal(res.state.suspendedList, null, `${abortType} clears suspendedList`);
    assert.equal(res.state.press, null, `${abortType} clears press`);
    assert.equal(res.clearWatchdog, true, `${abortType} clears watchdog`);
    assert.equal(res.watchdogTripped, false, `${abortType} is not a watchdog trip`);
  }

  // (f) 15s watchdog clears stuck suspend and sets watchdogTripped=true
  const wd = evaluatePointerSuspendTransition(dAt.state, { type: "watchdog" });
  assert.equal(wd.state.suspendedList, null, "watchdog clears suspendedList");
  assert.equal(wd.state.press, null, "watchdog clears press");
  assert.equal(wd.watchdogTripped, true, "watchdog reports watchdogTripped=true");
});

test("stability 2: computeTabBlockSignature ignores unrelated activeAgentId and reacts to in-block activeAgentId, title (R9), and model (R10)", () => {
  const base = {
    visibleRows: [
      {
        agentId: "agentA",
        title: "Alpha",
        state: "idle" as const,
        attentionReason: null,
        depth: 1,
        provider: "claude",
        model: "claude-opus-5-5",
        parentProvider: "antigravity",
        parentModel: "gemini-4-neon",
        isRaceContender: false,
        isTeamMember: false,
        ageLabel: "5m",
      },
      {
        agentId: "agentB",
        title: "Beta",
        state: "running" as const,
        attentionReason: null,
        depth: 1,
        provider: "antigravity",
        model: "gemini-4-neon",
        parentProvider: "antigravity",
        parentModel: "gemini-4-neon",
        isRaceContender: false,
        isTeamMember: false,
        ageLabel: "1m",
      },
    ],
    hiddenCount: 0,
    isOpen: false,
    dismissedCount: 0,
    dismissedAgentIds: [] as string[],
    hasMovedChildren: false,
    themeName: "light",
    modelIconsMode: "always",
    modelBadgesMode: "always",
    zh: false,
    canArchive: true,
  };

  const sigUnrelated1 = computeTabBlockSignature({ ...base, activeAgentId: "unrelated-1" });
  const sigUnrelated2 = computeTabBlockSignature({ ...base, activeAgentId: "unrelated-2" });
  const sigNull = computeTabBlockSignature({ ...base, activeAgentId: null });
  const sigActiveA = computeTabBlockSignature({ ...base, activeAgentId: "agentA" });
  const sigActiveB = computeTabBlockSignature({ ...base, activeAgentId: "agentB" });

  assert.equal(sigUnrelated1, sigUnrelated2, "unrelated activeAgentId changes must produce identical signature");
  assert.equal(sigUnrelated1, sigNull, "unrelated activeAgentId matches null");
  assert.notEqual(sigActiveA, sigUnrelated1, "in-block activeAgentId must change signature");
  assert.notEqual(sigActiveA, sigActiveB, "switching between two rows in the same block must change signature");

  // R9: changing row title must change signature
  const sigTitleChanged = computeTabBlockSignature({
    ...base,
    activeAgentId: null,
    visibleRows: [{ ...base.visibleRows[0]!, title: "Alpha Renamed" }, base.visibleRows[1]!],
  });
  assert.notEqual(sigTitleChanged, sigNull, "changing a child row title must invalidate tab block signature (R9)");

  // R10: changing row model must change signature
  const sigModelChanged = computeTabBlockSignature({
    ...base,
    activeAgentId: null,
    visibleRows: [{ ...base.visibleRows[0]!, model: "claude-sonnet-4-6" }, base.visibleRows[1]!],
  });
  assert.notEqual(sigModelChanged, sigNull, "changing a child row model must invalidate tab block signature (R10)");

  // Format check helper distinguishes current "p2" signature from legacy 900c50c1 signatures
  assert.equal(isCurrentTabBlockSigFormat(sigNull), true, "current signature format recognized");
  assert.equal(
    isCurrentTabBlockSigFormat(JSON.stringify([[["a1", "t", "idle", "", 1, "c", "m", "", "", "1m"]], 0, false, null, false, "light", "always"])),
    false,
    "legacy 900c50c1 data-sig must be flagged as non-current format",
  );
  assert.equal(isCurrentTabBlockSigFormat(null), false);
});

test("stability 3: planSidebarLayout with a suspended list omits CSS order and does NOT duplicate moved rows into listed tabBlocks", () => {
  const plan = planChildSessions(
    [agent("p1", "wks_P"), agent("c2", "wks_C", childOf("p1"))],
    { serverId: SERVER },
  );

  const listId = "sidebar-workspace-list-proj";
  const list: any = {
    testId: listId,
    parentElement: null,
    children: [],
    getAttribute: (n: string) => (n === "data-testid" ? listId : null),
    closest: () => null,
  };
  const rows: any[] = [];
  for (const key of ["srv_A:wks_C", "srv_A:wks_P"]) {
    const item: any = { testId: null, parentElement: list, children: [], getAttribute: () => null, closest: () => list };
    list.children.push(item);
    const row: any = {
      testId: `sidebar-workspace-row-${key}`,
      parentElement: item,
      children: [],
      getAttribute: (n: string) => (n === "data-testid" ? `sidebar-workspace-row-${key}` : null),
      closest: () => list,
    };
    item.children.push(row);
    rows.push(row);
  }
  const doc = { querySelectorAll: () => rows } as unknown as Document;

  const suspended = planSidebarLayout(
    doc,
    [{ serverId: SERVER, plan, titles: new Map([["wks_P", "Parent"], ["wks_C", "Child"]]) }],
    colors,
    { enabled: true, tabChildren: true, colleagues: true },
    new Set([listId]),
  );

  assert.doesNotMatch(suspended.css, /\{order:\d+;\}/, "CSS order must be omitted while list is suspended");
  assert.equal(
    suspended.tabBlocks.length,
    0,
    "suspended same-list moved row must NOT duplicate itself into listed tabBlocks",
  );
  assert.equal(suspended.nested[0]?.placement, "moved", "placement stays moved during drag suspend");
});

test("stability 4: unified sidebar conflict governor uses positive fingerprints only, stands down as one module (2x/10m or 1x with legacyPeerDetected), never writes probes, and resumes passively after 5s quiet or resumeNow()", () => {
  assert.ok(SIDEBAR_STYLE_MARKER_COMMENT.startsWith("/*"), "SIDEBAR_STYLE_MARKER_COMMENT must be a CSS comment");

  // Positive fingerprint rules: missing style is NOT a fingerprint; leading whitespace before marker is tolerated (RB2-L3); unmarked existing style IS
  assert.equal(hasLegacyStyleFingerprint(null), false, "missing style element is NOT a legacy fingerprint");
  assert.equal(hasLegacyStyleFingerprint(`${SIDEBAR_STYLE_MARKER_COMMENT}\n.pff-row{}`), false, "style starting with marker comment is ours");
  assert.equal(
    hasLegacyStyleFingerprint(`\n  ${SIDEBAR_STYLE_MARKER_COMMENT}\n.pff-row{}`),
    false,
    "leading whitespace before marker comment must not count as legacy (RB2-L3)",
  );
  assert.equal(hasLegacyStyleFingerprint('[data-testid="paseo-finder-sidebar-child-row"]{height:32px;}'), true, "unmarked style IS a legacy fingerprint");

  let state = createSidebarConflictState();

  // Before our first write, a leftover fingerprint does NOT trigger stand-down
  const beforeWrite = evaluateSidebarConflictStep({
    state,
    nowMs: 1_000,
    hasWrittenSinceActive: false,
    fingerprintReason: "legacy-style",
    legacyPeerDetected: true,
    standDownEnabled: true,
  });
  assert.equal(beforeWrite.shouldWrite, true);
  assert.equal(beforeWrite.enteredStandDown, false);
  assert.equal(beforeWrite.snapshot.sightings, 0);
  assert.equal(beforeWrite.snapshot.lastSightingAt, null);
  state = beforeWrite.state;

  // Without legacyPeerDetected: 1st sighting records foreign-overwrite flap + sightings=1;
  // 2nd sighting 30s later (inside 10 min window, RB2-L1) stands down!
  const s1 = evaluateSidebarConflictStep({
    state,
    nowMs: 2_000,
    hasWrittenSinceActive: true,
    fingerprintReason: "legacy-style",
    legacyPeerDetected: false,
    standDownEnabled: true,
  });
  assert.equal(s1.shouldWrite, true);
  assert.equal(s1.enteredStandDown, false);
  assert.equal(s1.recordLegacyOverwriteFlap, true, "below-threshold overwrite must record foreign-overwrite|legacy (RB2-L1)");
  assert.equal(s1.snapshot.mode, "active");
  assert.equal(s1.snapshot.sightings, 1, "1st sighting increments sightings to 1 (RB2-L1)");
  assert.equal(s1.snapshot.lastSightingAt, 2_000, "1st sighting sets lastSightingAt (RB2-L1)");
  state = s1.state;

  const s2 = evaluateSidebarConflictStep({
    state,
    nowMs: 32_000, // 30s later — inside 10 min window (fails if window regresses to 10s)
    hasWrittenSinceActive: true,
    fingerprintReason: "legacy-block-button",
    legacyPeerDetected: false,
    standDownEnabled: true,
  });
  assert.equal(s2.shouldWrite, false, "2nd positive fingerprint 30s later (within 10 min window) must stand down (RB2-L1)");
  assert.equal(s2.enteredStandDown, true);
  assert.equal(s2.snapshot.mode, "stood-down");
  assert.equal(s2.snapshot.since, 32_000);
  assert.equal(s2.snapshot.reason, "legacy-block-button");
  assert.equal(s2.snapshot.sightings, 2);
  assert.equal(s2.snapshot.lastSightingAt, 32_000);
  state = s2.state;

  // While stood down with legacy fingerprint still present: NEVER writes (even after 60s; zero write probes — D3/H3!)
  const stillLegacy = evaluateSidebarConflictStep({
    state,
    nowMs: 92_000,
    hasWrittenSinceActive: false,
    fingerprintReason: "legacy-style",
    legacyPeerDetected: true,
    standDownEnabled: true,
  });
  assert.equal(stillLegacy.shouldWrite, false, "must NEVER perform write probes while legacy fingerprint remains (D3/H3)");
  assert.equal(stillLegacy.snapshot.mode, "stood-down");
  state = stillLegacy.state;

  // RB2-T2 / N4c: quiet timer resets whenever a fingerprint appears while stood down
  // t+1s none -> quiet starts; t+3s fingerprint -> resets; t+3.1s none -> restarts; t+6.1s STILL stood down; t+8.1s resumes
  const baseQuiet = 100_000;
  const r1 = evaluateSidebarConflictStep({
    state,
    nowMs: baseQuiet + 1_000,
    hasWrittenSinceActive: false,
    fingerprintReason: null,
    legacyPeerDetected: false,
    standDownEnabled: true,
  });
  assert.equal(r1.resumed, false);
  const r2 = evaluateSidebarConflictStep({
    state: r1.state,
    nowMs: baseQuiet + 3_000,
    hasWrittenSinceActive: false,
    fingerprintReason: "legacy-style",
    legacyPeerDetected: false,
    standDownEnabled: true,
  });
  assert.equal(r2.resumed, false);
  const r3 = evaluateSidebarConflictStep({
    state: r2.state,
    nowMs: baseQuiet + 3_100,
    hasWrittenSinceActive: false,
    fingerprintReason: null,
    legacyPeerDetected: false,
    standDownEnabled: true,
  });
  assert.equal(r3.resumed, false);
  const r4 = evaluateSidebarConflictStep({
    state: r3.state,
    nowMs: baseQuiet + 6_100,
    hasWrittenSinceActive: false,
    fingerprintReason: null,
    legacyPeerDetected: false,
    standDownEnabled: true,
  });
  assert.equal(r4.resumed, false, "must still be stood down at t+6.1s after fingerprint reset at t+3s (RB2-T2 / N4c)");
  assert.equal(r4.snapshot.mode, "stood-down");
  const r5 = evaluateSidebarConflictStep({
    state: r4.state,
    nowMs: baseQuiet + 8_100,
    hasWrittenSinceActive: false,
    fingerprintReason: null,
    legacyPeerDetected: false,
    standDownEnabled: true,
  });
  assert.equal(r5.shouldWrite, true);
  assert.equal(r5.resumed, true, "resumes at t+8.1s (5s after quiet restarted at t+3.1s)");
  assert.equal(r5.snapshot.mode, "active");
  assert.equal(r5.snapshot.since, null);
  assert.equal(r5.snapshot.sightings, 0);
  assert.equal(r5.snapshot.lastSightingAt, null);
  state = r5.state;

  // With legacyPeerDetected=true: 1st positive sighting after our write stands down immediately
  const fastSd = evaluateSidebarConflictStep({
    state,
    nowMs: 80_000,
    hasWrittenSinceActive: true,
    fingerprintReason: "legacy-style",
    legacyPeerDetected: true,
    standDownEnabled: true,
  });
  assert.equal(fastSd.shouldWrite, false);
  assert.equal(fastSd.enteredStandDown, true);
  assert.equal(fastSd.snapshot.mode, "stood-down");

  // Manual forceResume (resumeNow) leaves stand-down immediately and clears old sightings (X8b)
  const manual = evaluateSidebarConflictStep({
    state: fastSd.state,
    nowMs: 81_000,
    hasWrittenSinceActive: false,
    fingerprintReason: "legacy-style",
    legacyPeerDetected: true,
    standDownEnabled: true,
    forceResume: true,
  });
  assert.equal(manual.shouldWrite, true);
  assert.equal(manual.resumed, true);
  assert.equal(manual.snapshot.mode, "active");
  assert.equal(manual.snapshot.sightings, 0);
  assert.equal(manual.snapshot.lastSightingAt, null);

  // X8b (pure): first sighting after resumeNow() stays active with sightings=1 (old timestamps cleared)
  const afterManualResume = evaluateSidebarConflictStep({
    state: manual.state,
    nowMs: 82_000,
    hasWrittenSinceActive: true,
    fingerprintReason: "legacy-style",
    legacyPeerDetected: false,
    standDownEnabled: true,
  });
  assert.equal(afterManualResume.snapshot.mode, "active", "1st sighting after resumeNow must stay active (X8b)");
  assert.equal(afterManualResume.snapshot.sightings, 1, "1st sighting after resumeNow must have sightings=1 (X8b)");
  assert.equal(afterManualResume.shouldWrite, true);

  // X9, X10, X10b: exact 10-minute rolling window boundary (9 min -> stand down; 11 min -> active & sightings=1)
  {
    const baseWindow = 1_000_000;
    const w1 = evaluateSidebarConflictStep({
      state: createSidebarConflictState(),
      nowMs: baseWindow,
      hasWrittenSinceActive: true,
      fingerprintReason: "legacy-style",
      legacyPeerDetected: false,
      standDownEnabled: true,
    });
    assert.equal(w1.snapshot.mode, "active");
    assert.equal(w1.snapshot.sightings, 1);

    // +11 min (> 10 min window): 1st sighting expired -> stays active with sightings=1 (kills X9 & X10)
    const w2 = evaluateSidebarConflictStep({
      state: w1.state,
      nowMs: baseWindow + 11 * 60_000,
      hasWrittenSinceActive: true,
      fingerprintReason: "legacy-style",
      legacyPeerDetected: false,
      standDownEnabled: true,
    });
    assert.equal(w2.snapshot.mode, "active", "sighting 11 min later must not stand down (kills X9/X10)");
    assert.equal(w2.snapshot.sightings, 1, "sighting 11 min later must roll window back to sightings=1 (kills X9/X10)");
    assert.equal(w2.enteredStandDown, false);

    // +9 min after w2 (< 10 min window): 2nd sighting inside window -> stands down (kills X10b)
    const w3 = evaluateSidebarConflictStep({
      state: w2.state,
      nowMs: baseWindow + 20 * 60_000,
      hasWrittenSinceActive: true,
      fingerprintReason: "legacy-style",
      legacyPeerDetected: false,
      standDownEnabled: true,
    });
    assert.equal(w3.snapshot.mode, "stood-down", "sighting 9 min later must stand down (kills X10b)");
    assert.equal(w3.snapshot.sightings, 2);
    assert.equal(w3.enteredStandDown, true);
  }

  // standDownEnabled=false: never stands down, records foreign-overwrite flap on each render with fingerprint
  const optOut = evaluateSidebarConflictStep({
    state: createSidebarConflictState(),
    nowMs: 90_000,
    hasWrittenSinceActive: true,
    fingerprintReason: "legacy-style",
    legacyPeerDetected: true,
    standDownEnabled: false,
  });
  assert.equal(optOut.shouldWrite, true);
  assert.equal(optOut.enteredStandDown, false);
  assert.equal(optOut.recordLegacyOverwriteFlap, true);
  assert.equal(optOut.snapshot.mode, "active");

  // Side note (review-b3): 5000 consecutive sightings with standDownEnabled=false must cap fingerprintTimestamps
  // while keeping snapshot.sightings exact, and still roll to 1 after an 11 min gap.
  {
    let burstState = createSidebarConflictState();
    let lastNow = 5_000_000;
    let lastRes = optOut;
    for (let i = 0; i < 5_000; i += 1) {
      lastNow = 5_000_000 + i * 50; // 250 s total (< 10 min window)
      lastRes = evaluateSidebarConflictStep({
        state: burstState,
        nowMs: lastNow,
        hasWrittenSinceActive: true,
        fingerprintReason: "legacy-style",
        legacyPeerDetected: false,
        standDownEnabled: false,
      });
      burstState = lastRes.state;
    }
    assert.ok(
      burstState.fingerprintTimestamps.length <= SIDEBAR_CONFLICT_STAND_DOWN_THRESHOLD,
      `fingerprintTimestamps must stay capped at <= ${SIDEBAR_CONFLICT_STAND_DOWN_THRESHOLD}, got ${burstState.fingerprintTimestamps.length}`,
    );
    assert.equal(lastRes.snapshot.mode, "active");
    assert.equal(lastRes.snapshot.sightings, 5_000, "sightings counter must stay accurate at 5000 even when timestamps are capped");
    assert.equal(lastRes.snapshot.lastSightingAt, lastNow);

    // 11 min after the last burst sighting -> window rolled empty -> sightings resets to 1
    const afterRoll = evaluateSidebarConflictStep({
      state: burstState,
      nowMs: lastNow + 11 * 60_000,
      hasWrittenSinceActive: true,
      fingerprintReason: "legacy-style",
      legacyPeerDetected: false,
      standDownEnabled: false,
    });
    assert.equal(afterRoll.snapshot.sightings, 1, "sightings must roll to 1 once the 10-min window passes after a burst");
    assert.equal(afterRoll.state.fingerprintTimestamps.length, 1);
  }
});

// ---------------------------------------------------------------------------
// 2. DOM integration harness
// ---------------------------------------------------------------------------

class MiniDomEl {
  tagName: string;
  id = "";
  className = "";
  title = "";
  type = "";
  disabled = false;
  nodeType = 1;
  private _text = "";
  style: Record<string, string> = {};
  attrs = new Map<string, string>();
  children: MiniDomEl[] = [];
  parentElement: MiniDomEl | null = null;
  listeners = new Map<string, Array<(ev: any) => void>>();
  setAttributeLog: Array<{ name: string; value: string }> = [];
  clientLeft = 0;
  clientTop = 0;
  rect = { top: 0, left: 0, right: 20, bottom: 20, width: 20, height: 20 };

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }

  get textContent(): string {
    if (this.children.length === 0) return this._text;
    return this._text + this.children.map((c) => c.textContent).join("");
  }

  set textContent(v: string) {
    this._text = String(v ?? "");
    this.children = [];
  }

  get childNodes(): MiniDomEl[] {
    return this.children;
  }

  get firstElementChild(): MiniDomEl | null {
    return this.children[0] ?? null;
  }

  setAttribute(k: string, v: string): void {
    const val = String(v);
    this.setAttributeLog.push({ name: k, value: val });
    this.attrs.set(k, val);
    if (k === "id") this.id = val;
    if (k === "class") this.className = val;
  }

  getAttribute(k: string): string | null {
    if (k === "id" && this.id) return this.id;
    if (k === "class" && this.className) return this.className;
    return this.attrs.get(k) ?? null;
  }

  removeAttribute(k: string): void {
    this.attrs.delete(k);
  }

  appendChild<T extends MiniDomEl>(child: T): T {
    if (child.parentElement) child.remove();
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  append(...nodes: MiniDomEl[]): void {
    for (const n of nodes) this.appendChild(n);
  }

  remove(): void {
    if (!this.parentElement) return;
    const idx = this.parentElement.children.indexOf(this);
    if (idx >= 0) this.parentElement.children.splice(idx, 1);
    this.parentElement = null;
  }

  addEventListener(type: string, fn: (ev: any) => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(fn);
    this.listeners.set(type, arr);
  }

  getBoundingClientRect() {
    return this.rect;
  }

  matches(sel: string): boolean {
    for (const part of sel.split(",").map((s) => s.trim()).filter(Boolean)) {
      if (this._matchesSimple(part)) return true;
    }
    return false;
  }

  private _matchesSimple(sel: string): boolean {
    let rest = sel.trim();
    const tagMatch = rest.match(/^([a-zA-Z][a-zA-Z0-9-]*)/);
    if (tagMatch) {
      if (this.tagName.toLowerCase() !== tagMatch[1]!.toLowerCase()) return false;
      rest = rest.slice(tagMatch[0].length);
    }
    const tokens = rest.match(/\[[^\]]+\]|\.[A-Za-z0-9_-]+/g);
    if (!tokens) return Boolean(tagMatch);
    for (const tok of tokens) {
      if (tok.startsWith(".")) {
        const cls = tok.slice(1);
        if (!this.className.split(/\s+/).includes(cls)) return false;
        continue;
      }
      const mEq = tok.match(/^\[([^\]=^$]+)="([^"]*)"\]$/);
      if (mEq) {
        if (this.getAttribute(mEq[1]!) !== mEq[2]) return false;
        continue;
      }
      const mPrefix = tok.match(/^\[([^\]=^$]+)\^="([^"]*)"\]$/);
      if (mPrefix) {
        if (!(this.getAttribute(mPrefix[1]!) ?? "").startsWith(mPrefix[2]!)) return false;
        continue;
      }
      const mSuffix = tok.match(/^\[([^\]=^$]+)\$="([^"]*)"\]$/);
      if (mSuffix) {
        if (!(this.getAttribute(mSuffix[1]!) ?? "").endsWith(mSuffix[2]!)) return false;
        continue;
      }
      const mHas = tok.match(/^\[([^\]]+)\]$/);
      if (mHas) {
        if (this.getAttribute(mHas[1]!) === null) return false;
        continue;
      }
      return false;
    }
    return true;
  }

  closest(sel: string): MiniDomEl | null {
    let cur: MiniDomEl | null = this;
    while (cur) {
      if (cur.matches(sel)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  querySelectorAll(sel: string): MiniDomEl[] {
    const out: MiniDomEl[] = [];
    const walk = (n: MiniDomEl) => {
      for (const c of n.children) {
        if (c.matches(sel)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }

  querySelector(sel: string): MiniDomEl | null {
    return this.querySelectorAll(sel)[0] ?? null;
  }
}

function createSidebarHarness(initialPath = "/workspace/wks_P/agent/p1") {
  const head = new MiniDomEl("head");
  const body = new MiniDomEl("body");
  const root = new MiniDomEl("html");
  root.appendChild(head);
  root.appendChild(body);

  const docListeners = new Map<string, Array<(ev: any) => void>>();
  const winListeners = new Map<string, Array<(ev: any) => void>>();
  const storageMap = new Map<string, string>([
    [
      SIDEBAR_CHILD_SESSIONS_PREFS_KEY,
      JSON.stringify({ enabled: true, tabChildren: true, colleagues: true, defaultState: "expanded" }),
    ],
  ]);
  const observerCallbacks: Array<(records: any[]) => void> = [];
  const pendingTimers = new Map<number, { fn: () => void; ms: number }>();
  const activeIntervals = new Map<number, { fn: () => void; ms: number }>();
  let nextTimerId = 1;

  const win: any = {
    location: { pathname: initialPath, href: `http://localhost${initialPath}`, search: "", hash: "" },
    navigator: { language: "en-US", userAgent: "test-agent" },
    innerWidth: 1200,
    innerHeight: 800,
    localStorage: {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => storageMap.set(k, String(v)),
      removeItem: (k: string) => storageMap.delete(k),
    },
    setTimeout: (fn: () => void, ms = 0) => {
      const id = nextTimerId++;
      pendingTimers.set(id, { fn, ms });
      return id;
    },
    clearTimeout: (id: number) => {
      pendingTimers.delete(id);
    },
    setInterval: (fn: () => void, ms = 0) => {
      const id = nextTimerId++;
      activeIntervals.set(id, { fn, ms });
      return id;
    },
    clearInterval: (id: number) => {
      activeIntervals.delete(id);
    },
    requestAnimationFrame: (cb: () => void) => {
      cb();
      return 1;
    },
    cancelAnimationFrame: () => {},
    matchMedia: () => ({ matches: false }),
    getComputedStyle: () => ({ visibility: "visible", backgroundColor: "rgb(255, 255, 255)" }),
    addEventListener: (type: string, fn: (ev: any) => void) => {
      const arr = winListeners.get(type) ?? [];
      arr.push(fn);
      winListeners.set(type, arr);
    },
    removeEventListener: (type: string, fn: (ev: any) => void) => {
      const arr = winListeners.get(type) ?? [];
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    },
    dispatchEvent: (ev: any) => {
      for (const fn of [...(winListeners.get(ev.type) ?? [])]) fn(ev);
      return true;
    },
    MutationObserver: class {
      cb: (records: any[]) => void;
      constructor(cb: (records: any[]) => void) {
        this.cb = cb;
      }
      observe() {
        observerCallbacks.push(this.cb);
      }
      disconnect() {
        const idx = observerCallbacks.indexOf(this.cb);
        if (idx >= 0) observerCallbacks.splice(idx, 1);
      }
      takeRecords() {
        return [];
      }
    },
  };

  const doc: any = {
    head,
    body,
    documentElement: root,
    defaultView: win,
    visibilityState: "visible",
    hidden: false,
    createElement: (tag: string) => new MiniDomEl(tag),
    getElementById: (id: string) => {
      const find = (el: MiniDomEl): MiniDomEl | null => {
        if (el.id === id) return el;
        for (const c of el.children) {
          const hit = find(c);
          if (hit) return hit;
        }
        return null;
      };
      return find(root);
    },
    querySelectorAll: (sel: string) => root.querySelectorAll(sel),
    querySelector: (sel: string) => root.querySelector(sel),
    addEventListener: (type: string, fn: (ev: any) => void) => {
      const arr = docListeners.get(type) ?? [];
      arr.push(fn);
      docListeners.set(type, arr);
    },
    removeEventListener: (type: string, fn: (ev: any) => void) => {
      const arr = docListeners.get(type) ?? [];
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    },
    dispatchDocEvent: (type: string, ev: any) => {
      for (const fn of [...(docListeners.get(type) ?? [])]) fn(ev);
    },
  };
  win.document = doc;

  const list = new MiniDomEl("div");
  list.setAttribute("data-testid", "sidebar-workspace-list-proj");
  body.appendChild(list);

  const addWorkspaceRow = (wsId: string) => {
    const item = new MiniDomEl("div");
    const row = new MiniDomEl("div");
    row.setAttribute("data-testid", `sidebar-workspace-row-${SERVER}:${wsId}`);
    const iconWrap = new MiniDomEl("div");
    iconWrap.setAttribute("data-testid", `sidebar-row-project-icon-${SERVER}:${wsId}`);
    const iconBox = new MiniDomEl("div");
    iconBox.rect = { top: 10, left: 10, right: 26, bottom: 26, width: 16, height: 16 };
    iconWrap.appendChild(iconBox);
    row.appendChild(iconWrap);
    item.appendChild(row);
    list.appendChild(item);
    return { item, row };
  };

  return {
    doc,
    win,
    head,
    body,
    list,
    addWorkspaceRow,
    pendingTimers,
    activeIntervals,
    emitMutations: (records: any[]) => {
      for (const cb of [...observerCallbacks]) cb(records);
    },
  };
}

function makeStandardStore() {
  return {
    getState: () => ({
      sessions: {
        [SERVER]: {
          agents: new Map<string, any>([
            ["p1", { id: "p1", workspaceId: "wks_P", title: "Parent", status: "idle", createdAt: at(1) }],
            [
              "t1",
              {
                id: "t1",
                workspaceId: "wks_P",
                parentAgentId: "p1",
                title: "Tab child",
                status: "idle",
                createdAt: at(2),
                provider: "claude",
                model: "claude-opus-5-5",
              },
            ],
            [
              "c1",
              {
                id: "c1",
                workspaceId: "wks_C",
                parentAgentId: "p1",
                title: "Moved running child",
                status: "running",
                turn: { phase: "open" },
                createdAt: at(3),
                provider: "claude",
                model: "claude-opus-5-5",
              },
            ],
          ]),
          workspaces: new Map<string, any>([
            ["wks_P", { id: "wks_P", title: "Parent", status: "attention" }],
            ["wks_C", { id: "wks_C", title: "Child", status: "running" }],
          ]),
        },
      },
    }),
  };
}

test("stability 5: QUIET_REGIONS uses real 0.21.3 message-input-root (not dead composer-dock), publish/sync do not double-render, aria-label is guarded, unrelated nav keeps row nodes, AND injected-only block removal restores in same frame (RB-H4/P1)", () => {
  // RB-M1: dead composer-dock removed; real 0.21.3 message-input-root present
  assert.ok(!SIDEBAR_QUIET_REGIONS.includes("composer-dock"), "dead composer-dock must be removed (RB-M1)");
  assert.ok(SIDEBAR_QUIET_REGIONS.includes("message-input-root"), "real 0.21.3 message-input-root must be in SIDEBAR_QUIET_REGIONS (RB-M1)");

  const h = createSidebarHarness("/workspace/wks_P/agent/unrelated-1");
  const { item: parentItem } = h.addWorkspaceRow("wks_P");
  h.addWorkspaceRow("wks_C");

  const chatScroll = new MiniDomEl("div");
  chatScroll.setAttribute("data-testid", "agent-chat-scroll");
  const composerRoot = new MiniDomEl("div");
  composerRoot.setAttribute("data-testid", "message-input-root");
  h.body.appendChild(chatScroll);
  h.body.appendChild(composerRoot);

  const dispose = installSidebarChildSessions(h.doc, { win: h.win, storeOverride: makeStandardStore() as never });
  try {
    h.pendingTimers.clear();
    dispose.renderNow();

    // 1. publish() must NOT schedule a follow-up render
    assert.equal(h.pendingTimers.size, 0, "publish() must not schedule a render of itself");

    // 2. Unrelated activeAgentId change keeps exact same tab-row DOM node
    const blockBefore = h.doc.querySelector(`[data-testid="${TAB_BLOCK_TESTID}"]`) as MiniDomEl | null;
    assert.ok(blockBefore, "tab block must be mounted");
    const firstRowBefore = blockBefore!.querySelector(`[data-testid="${TAB_ROW_TESTID}"]`);
    assert.ok(firstRowBefore);

    h.win.location.pathname = "/workspace/wks_P/agent/unrelated-2";
    dispose.renderNow();
    assert.equal(
      blockBefore!.querySelector(`[data-testid="${TAB_ROW_TESTID}"]`),
      firstRowBefore,
      "unrelated activeAgentId navigation must keep exact same tab-row DOM node",
    );

    // 3. Group ring aria-label guard
    const ring = h.doc.querySelector(`[data-testid="${GROUP_STATUS_TESTID}"]`) as MiniDomEl | null;
    assert.ok(ring);
    const ariaWritesBefore = ring!.setAttributeLog.filter((x) => x.name === "aria-label").length;
    dispose.renderNow();
    const ariaWritesAfter = ring!.setAttributeLog.filter((x) => x.name === "aria-label").length;
    assert.equal(ariaWritesAfter, ariaWritesBefore, "unchanged group ring aria-label must not rewrite attribute");

    // 4. QUIET_REGIONS ignores mutations in real 0.21.3 agent-chat-scroll and message-input-root
    h.pendingTimers.clear();
    h.emitMutations([
      { type: "childList", target: chatScroll, addedNodes: [new MiniDomEl("span")], removedNodes: [] },
      { type: "childList", target: composerRoot, addedNodes: [new MiniDomEl("span")], removedNodes: [] },
    ]);
    assert.equal(
      h.pendingTimers.size,
      0,
      "mutations inside 0.21.3 agent-chat-scroll and message-input-root must be ignored by QUIET_REGIONS",
    );

    // 5. RB-H4 / P1: a batch that removes ONLY our own injected block (no native sibling!)
    //    must be delivered via deliverOwnedMutations: true and restored in the SAME frame!
    h.pendingTimers.clear();
    blockBefore!.remove();
    assert.equal(h.doc.querySelector(`[data-testid="${TAB_BLOCK_TESTID}"]`), null);
    h.emitMutations([
      { type: "childList", target: parentItem, addedNodes: [], removedNodes: [blockBefore] },
    ]);
    assert.ok(
      h.doc.querySelector(`[data-testid="${TAB_BLOCK_TESTID}"]`),
      "injected-only removal of our owned block must restore immediately in the same frame (RB-H4 / P1)",
    );
    assert.equal(h.pendingTimers.size, 0, "pre-paint recovery must not leave a 300ms timer pending");

    // 6. syncSidebarChildSessionsPrefs must NOT render twice
    const prevGlobalWin = (globalThis as any).window;
    (globalThis as any).window = h.win;
    try {
      h.pendingTimers.clear();
      syncSidebarChildSessionsPrefs({ colleagues: true });
      assert.equal(h.pendingTimers.size, 0, "syncSidebarChildSessionsPrefs must not schedule a second render");
      h.win.dispatchEvent(new CustomEvent(SIDEBAR_CHILD_SESSIONS_EVENT));
      assert.equal(h.pendingTimers.size, 1, "external SIDEBAR_CHILD_SESSIONS_EVENT still schedules render");
    } finally {
      (globalThis as any).window = prevGlobalWin;
    }

    // 7. All injected sidebar DOM families carry markOwned attributes
    const styleEl = h.doc.getElementById(SIDEBAR_CHILD_SESSIONS_STYLE_ID) as MiniDomEl | null;
    const blockEl = h.doc.querySelector(`[data-testid="${TAB_BLOCK_TESTID}"]`) as MiniDomEl | null;
    const movedBrand = h.doc.querySelector(`[data-testid="${MOVED_BRAND_BADGE_TESTID}"]`) as MiniDomEl | null;
    const movedTag = h.doc.querySelector(`[data-testid="${MOVED_MODEL_TAG_TESTID}"]`) as MiniDomEl | null;
    const groupRing = h.doc.querySelector(`[data-testid="${GROUP_STATUS_TESTID}"]`) as MiniDomEl | null;
    for (const [label, el] of [
      ["style", styleEl],
      ["tab-block", blockEl],
      ["moved-brand", movedBrand],
      ["moved-tag", movedTag],
      ["group-status", groupRing],
    ] as const) {
      assert.ok(el, `expected ${label} element to exist`);
      assert.equal(el!.getAttribute("data-paseo-finder-injected"), "true", `${label} must be marked injected`);
      assert.ok(
        (el!.getAttribute("data-paseo-finder-owner") ?? "").startsWith("sidebar-child-sessions:"),
        `${label} must carry sidebar-child-sessions:* owner`,
      );
      assert.ok(el!.getAttribute("data-paseo-finder-key"), `${label} must carry stable key`);
    }
  } finally {
    dispose();
  }
});

test("stability 6: ast-grep rule ts-no-untagged-sidebar-dom-injection flags untagged injection & unguarded pointerdown (RED), allows tagged code, and passes repo (GREEN)", () => {
  const rulePath = path.join(PLUGIN_ROOT, "rules", "ast-grep", "ts-no-untagged-sidebar-dom-injection.yml");
  assert.ok(fs.existsSync(rulePath), `missing ast-grep rule: ${rulePath}`);

  const astGrepBin =
    ["/opt/homebrew/bin/ast-grep", "/opt/homebrew/bin/sg", "/usr/local/bin/ast-grep"].find((p) =>
      fs.existsSync(p),
    ) ?? "ast-grep";

  const scanRule = (targets: string[], cwd: string) => {
    const res = spawnSync(astGrepBin, ["scan", "--rule", rulePath, "--json", ...targets], {
      cwd,
      encoding: "utf8",
    });
    assert.ok(
      res.error == null && (res.status === 0 || res.status === 1),
      `INCONCLUSIVE: ast-grep failed (status=${res.status}, err=${res.error?.message ?? res.stderr})`,
    );
    return JSON.parse(res.stdout || "[]") as Array<{ ruleId?: string; file?: string }>;
  };

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-sidebar-inject-sg-"));
  const tmpClient = path.join(tmpDir, "client");
  fs.mkdirSync(tmpClient, { recursive: true });
  try {
    fs.writeFileSync(
      path.join(tmpClient, "sidebar-child-sessions-web.ts"),
      [
        "function badMount(doc: any, host: any) {",
        '  const el = doc.createElement("div");',
        '  el.setAttribute("data-testid", TAB_BLOCK_TESTID);',
        "  host.appendChild(el);",
        "}",
        "function badStyle(doc: any) {",
        '  const el = doc.createElement("style");',
        "  el.id = STYLE_ID;",
        "  doc.head.appendChild(el);",
        "}",
        "const onPointerDown = (ev: any) => {",
        "  return ev.clientX;",
        "};",
      ].join("\n"),
    );

    const redHits = scanRule(["client/sidebar-child-sessions-web.ts"], tmpDir);
    assert.ok(
      redHits.filter((h) => h.ruleId === "ts-no-untagged-sidebar-dom-injection").length >= 2,
      `RED proof must catch untagged block and style mounts, got ${JSON.stringify(redHits)}`,
    );
    assert.ok(
      redHits.filter((h) => h.ruleId === "ts-no-sidebar-unguarded-pointerdown").length >= 1,
      `RED proof must catch unguarded onPointerDown, got ${JSON.stringify(redHits)}`,
    );

    fs.writeFileSync(
      path.join(tmpClient, "sidebar-child-sessions-web.ts"),
      [
        "function goodMount(doc: any, host: any, key: string) {",
        '  const el = doc.createElement("div");',
        '  el.setAttribute("data-testid", TAB_BLOCK_TESTID);',
        '  markOwned(el, "sidebar-child-sessions:tab-block", key);',
        "  host.appendChild(el);",
        "}",
        "function goodStyle(doc: any) {",
        '  const el = doc.createElement("style");',
        "  el.id = STYLE_ID;",
        '  markOwned(el, "sidebar-child-sessions:style", STYLE_ID);',
        "  doc.head.appendChild(el);",
        "}",
        "const onPointerDown = (ev: any) => {",
        "  return evaluatePointerSuspendTransition(state, ev);",
        "};",
      ].join("\n"),
    );

    const negHits = scanRule(["client/sidebar-child-sessions-web.ts"], tmpDir);
    assert.equal(negHits.length, 0, `Negative sample must have 0 hits, got ${JSON.stringify(negHits)}`);

    const repoHits = scanRule(["client/sidebar-child-sessions-web.ts"], PLUGIN_ROOT);
    assert.equal(
      repoHits.length,
      0,
      `GREEN proof expected 0 violations on repo client/sidebar-child-sessions-web.ts, got ${JSON.stringify(repoHits)}`,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("stability 7: live DOM listener wiring for blur (R4), contextmenu (R5), visibilitychange (R6), active drag watchdog re-arm (RB-M2), and idle watchdog flap", () => {
  const h = createSidebarHarness("/workspace/wks_P/agent/p1");
  const { row: parentRow } = h.addWorkspaceRow("wks_P");
  h.addWorkspaceRow("wks_C");

  const dispose = installSidebarChildSessions(h.doc, {
    win: h.win,
    storeOverride: makeStandardStore() as never,
  });
  try {
    h.pendingTimers.clear();
    dispose.renderNow();

    const startMouseSuspend = () => {
      h.pendingTimers.clear();
      h.doc.dispatchDocEvent("pointerdown", { target: parentRow, clientX: 10, clientY: 10, button: 0, pointerType: "mouse" });
      h.doc.dispatchDocEvent("pointermove", { target: parentRow, clientX: 20, clientY: 10, buttons: 1, pointerType: "mouse" });
      assert.equal(getSidebarChildSessionsStatus().suspendedList, "sidebar-workspace-list-proj");
    };

    // R4: window blur listener clears suspend
    startMouseSuspend();
    h.win.dispatchEvent({ type: "blur" });
    assert.equal(getSidebarChildSessionsStatus().suspendedList, null, "window blur must clear suspend (R4)");

    // R5: document contextmenu listener clears suspend
    startMouseSuspend();
    h.doc.dispatchDocEvent("contextmenu", {});
    assert.equal(getSidebarChildSessionsStatus().suspendedList, null, "contextmenu must clear suspend (R5)");

    // R6: document visibilitychange (hidden) listener clears suspend
    startMouseSuspend();
    h.doc.visibilityState = "hidden";
    h.doc.hidden = true;
    h.doc.dispatchDocEvent("visibilitychange", {});
    assert.equal(getSidebarChildSessionsStatus().suspendedList, null, "visibilitychange(hidden) must clear suspend (R6)");
    h.doc.visibilityState = "visible";
    h.doc.hidden = false;

    // RB-M2: continued pointermove with primary button held replaces/re-arms 15s watchdog timer
    startMouseSuspend();
    const firstWdId = [...h.pendingTimers.entries()].find(([, v]) => v.ms === SIDEBAR_SUSPEND_WATCHDOG_MS)?.[0];
    assert.ok(firstWdId !== undefined, "initial 15s watchdog scheduled");
    h.doc.dispatchDocEvent("pointermove", { target: parentRow, clientX: 40, clientY: 10, buttons: 1, pointerType: "mouse" });
    assert.equal(h.pendingTimers.has(firstWdId!), false, "previous watchdog timer must be cleared on active drag move (RB-M2)");
    const secondWd = [...h.pendingTimers.entries()].find(([, v]) => v.ms === SIDEBAR_SUSPEND_WATCHDOG_MS);
    assert.ok(secondWd, "new 15s watchdog timer must be armed on active drag move (RB-M2)");

    // Idle watchdog firing clears suspend and records watchdog event via recordFlap
    secondWd![1].fn();
    assert.equal(getSidebarChildSessionsStatus().suspendedList, null, "watchdog clears stuck suspend");
    const afterWd = getFlapAggregate(h.win);
    assert.ok(
      (afterWd.eventCounts["sidebar-child-sessions|pointer-suspend|watchdog|self"] ?? 0) >= 1,
      `watchdog must record event via recordFlap, got ${JSON.stringify(afterWd.eventCounts)}`,
    );
    assert.equal(afterWd.totalFlaps, 0, "watchdog event must not increment totalFlaps (D4)");
  } finally {
    dispose();
  }
});

test("stability 8: single-copy 4x parent item remount NEVER stands down and records ZERO flaps (RB-H1 / P2 / R1)", () => {
  const h = createSidebarHarness("/workspace/wks_P/agent/p1");
  let { item: parentItem } = h.addWorkspaceRow("wks_P");
  h.addWorkspaceRow("wks_C");

  const dispose = installSidebarChildSessions(h.doc, {
    win: h.win,
    storeOverride: makeStandardStore() as never,
    getLegacyPeerDetected: () => false,
  });
  try {
    h.pendingTimers.clear();
    dispose.renderNow();

    const presentAfterRemount: boolean[] = [];
    for (let i = 0; i < 4; i += 1) {
      // Simulate React remounting the parent list item (row.parentElement replaced with a fresh wrapper)
      const oldItem = parentItem;
      oldItem.remove();
      const fresh = h.addWorkspaceRow("wks_P");
      parentItem = fresh.item;
      h.emitMutations([
        { type: "childList", target: h.list, addedNodes: [fresh.item], removedNodes: [oldItem] },
      ]);
      presentAfterRemount.push(Boolean(h.doc.querySelector(`[data-testid="${TAB_BLOCK_TESTID}"]`)));
    }

    assert.deepEqual(
      presentAfterRemount,
      [true, true, true, true],
      "tab block must remain mounted across 4 consecutive parent-item remounts (RB-H1 / P2)",
    );
    const status = getSidebarChildSessionsStatus() as any;
    assert.equal(status.conflict?.mode, "active", "single-copy remounts must NEVER enter stood-down (RB-H1)");
    assert.equal(status.conflict?.sightings, 0, "single-copy sightings must remain 0 (RB2-L1)");
    assert.equal(status.conflict?.lastSightingAt, null, "single-copy lastSightingAt must remain null (RB2-L1)");
    const flaps = getFlapAggregate(h.win);
    assert.equal(flaps.totalFlaps, 0, `single-copy remounts must record 0 flaps, got ${JSON.stringify(flaps.counts)}`);
  } finally {
    dispose();
  }
});

test("stability 9: unified stand-down against legacy writer stops ALL surfaces, removes overlays once, performs zero write probes, and resumes on 5s quiet or resumeNow() (RB-H2, RB-H3, RB-L1, R2)", () => {
  const h = createSidebarHarness("/workspace/wks_P/agent/p1");
  const { item: parentItem } = h.addWorkspaceRow("wks_P");
  h.addWorkspaceRow("wks_C");

  let standDown = true;
  let legacyPeerDetected = false;
  const dispose = installSidebarChildSessions(h.doc, {
    win: h.win,
    storeOverride: makeStandardStore() as never,
    getStandDownOnConflict: () => standDown,
    getLegacyPeerDetected: () => legacyPeerDetected,
  });
  try {
    h.pendingTimers.clear();
    dispose.renderNow();

    // Verify all 4 surfaces mounted before legacy interference, and our written style starts with marker (RB2-L3)
    const styleEl = h.doc.getElementById(SIDEBAR_CHILD_SESSIONS_STYLE_ID) as MiniDomEl;
    assert.ok(styleEl);
    assert.ok(
      styleEl.textContent.startsWith(SIDEBAR_STYLE_MARKER_COMMENT),
      "written stylesheet must start with SIDEBAR_STYLE_MARKER_COMMENT (RB2-L3)",
    );
    assert.ok(h.doc.querySelector(`[data-testid="${TAB_BLOCK_TESTID}"]`), "tab block mounted");
    assert.ok(h.doc.querySelector(`[data-testid="${MOVED_MODEL_TAG_TESTID}"]`), "moved model tag mounted");
    assert.ok(h.doc.querySelector(`[data-testid="${GROUP_STATUS_TESTID}"]`), "group status ring mounted");
    assert.ok(h.doc.querySelector(`[data-testid="${MOVED_BRAND_BADGE_TESTID}"]`), "moved brand badge mounted");

    // Prepare an untagged legacy brand badge that the older copy renders when it overwrites (RB2-L4)
    const legacyBrandBadge = new MiniDomEl("span");
    legacyBrandBadge.setAttribute("data-testid", MOVED_BRAND_BADGE_TESTID);
    legacyBrandBadge.setAttribute("data-row-key", `${SERVER}:wks_legacy_badge`);

    const simulateLegacyOverwrite = () => {
      const legacyCss = '[data-testid="paseo-finder-sidebar-child-row"]{height:32px;font-size:14px;}';
      const curStyle = h.doc.getElementById(SIDEBAR_CHILD_SESSIONS_STYLE_ID) as MiniDomEl;
      curStyle.textContent = legacyCss;
      const block = h.doc.querySelector(`[data-testid="${TAB_BLOCK_TESTID}"]`) as MiniDomEl | null;
      if (block) {
        block.setAttribute("data-sig", JSON.stringify([[["t1", "Tab child", "idle"]], 0, false, null]));
        block.textContent = "";
        const legacyBtn = new MiniDomEl("button");
        legacyBtn.setAttribute("data-testid", TAB_ROW_TESTID);
        block.appendChild(legacyBtn);
      }
      if (!legacyBrandBadge.parentElement) {
        parentItem.appendChild(legacyBrandBadge);
      }
      return legacyCss;
    };

    const realNowOuter = Date.now;
    const baseT = realNowOuter();
    let legacyCss = "";
    try {
      // 1st legacy overwrite -> stays active, overwrites back once, records foreign-overwrite|legacy and sightings=1 (RB2-L1)
      Date.now = () => baseT;
      simulateLegacyOverwrite();
      dispose.renderNow();
      const s1Status = getSidebarChildSessionsStatus();
      assert.equal(s1Status.conflict.mode, "active");
      assert.equal(s1Status.conflict.sightings, 1, "1st overwrite sets sightings=1 (RB2-L1)");
      assert.equal(s1Status.conflict.lastSightingAt, baseT, "1st overwrite records lastSightingAt (RB2-L1)");
      const afterFirst = getFlapAggregate(h.win);
      assert.equal(
        afterFirst.counts["sidebar-child-sessions|sidebar|foreign-overwrite|legacy"],
        1,
        "below-threshold overwrite must record 1 foreign-overwrite|legacy flap (RB2-L1)",
      );

      // 2nd legacy overwrite 30s later (inside 10 min window, RB2-L1) -> stands down as ONE module (H2)
      Date.now = () => baseT + 30_000;
      legacyCss = simulateLegacyOverwrite();
      // Confirm both our owned brand badge AND legacy untagged badge exist right before stand-down
      assert.equal(
        h.doc.querySelectorAll(`[data-testid="${MOVED_BRAND_BADGE_TESTID}"]`).length,
        2,
        "both our owned brand badge and legacy untagged badge should be present before stand-down",
      );
      dispose.renderNow();
    } finally {
      Date.now = realNowOuter;
    }

    const sdStatus = getSidebarChildSessionsStatus();
    assert.equal(sdStatus.conflict.mode, "stood-down", "2nd legacy fingerprint 30s later enters stood-down (RB2-L1)");
    assert.ok(typeof sdStatus.conflict.since === "number");
    assert.ok(typeof sdStatus.conflict.reason === "string");
    assert.equal(sdStatus.conflict.sightings, 2);

    // On stand-down: OUR model tags, group rings, and brand badges are removed once (RB-H2),
    // while untagged legacy brand badge is preserved (RB2-L4)
    assert.equal(h.doc.querySelectorAll(`[data-testid="${MOVED_MODEL_TAG_TESTID}"]`).length, 0, "moved model tags removed on stand-down (H2)");
    assert.equal(h.doc.querySelectorAll(`[data-testid="${GROUP_STATUS_TESTID}"]`).length, 0, "group rings removed on stand-down (H2)");
    const remainingBrandBadges = h.doc.querySelectorAll(`[data-testid="${MOVED_BRAND_BADGE_TESTID}"]`) as MiniDomEl[];
    assert.equal(remainingBrandBadges.length, 1, "only legacy untagged brand badge should remain (RB2-L4)");
    assert.equal(remainingBrandBadges[0], legacyBrandBadge, "legacy untagged brand badge must not be deleted on stand-down (RB2-L4)");

    // RB2-T3 / N6: ALWAYS re-query getElementById(STYLE_ID) (never rely on a stale pre-captured reference!)
    const styleOnSd = h.doc.getElementById(SIDEBAR_CHILD_SESSIONS_STYLE_ID) as MiniDomEl | null;
    assert.equal(styleOnSd, styleEl, "stood-down module must keep the exact mounted style element (RB2-T3 / N6)");
    assert.equal(styleOnSd!.textContent, legacyCss, "stood-down module does not overwrite style (R3)");
    assert.ok(
      h.doc.querySelector(`button[data-testid="${TAB_ROW_TESTID}"]`),
      "stood-down module does not overwrite tab block (R2)",
    );

    // stand-down recorded as an event (not added to totalFlaps, which stays at 1 from the 1st below-threshold overwrite)
    const afterSd = getFlapAggregate(h.win);
    assert.ok(
      (afterSd.eventCounts["sidebar-child-sessions|sidebar|stand-down|legacy"] ?? 0) >= 1,
      `stand-down event must be recorded, got ${JSON.stringify(afterSd.eventCounts)}`,
    );
    assert.equal(afterSd.totalFlaps, 1, "stand-down event must not increment totalFlaps (D4)");

    // Calling renderNow() again while stood down writes NOTHING and keeps style mounted (R2 + H2 + H3 + RB2-T3/N6)
    dispose.renderNow();
    const styleAfterStoodDownRender = h.doc.getElementById(SIDEBAR_CHILD_SESSIONS_STYLE_ID) as MiniDomEl | null;
    assert.equal(styleAfterStoodDownRender, styleEl, "stood-down render must NOT remove or replace shared style (RB2-T3 / N6)");
    assert.equal(styleAfterStoodDownRender!.textContent, legacyCss);
    assert.ok(h.doc.querySelector(`button[data-testid="${TAB_ROW_TESTID}"]`), "tab block untouched while stood down (R2)");
    assert.equal(h.doc.querySelectorAll(`[data-testid="${MOVED_MODEL_TAG_TESTID}"]`).length, 0);
    assert.equal(h.doc.querySelectorAll(`[data-testid="${GROUP_STATUS_TESTID}"]`).length, 0);

    // Passive resume: legacy stops and clears its style + legacy block -> 5s quiet resumes with ZERO write probes (H3/D3)
    const realNow = Date.now;
    const t0 = realNow();
    try {
      styleEl.remove();
      h.doc.querySelectorAll(`[data-testid="${TAB_BLOCK_TESTID}"]`).forEach((n: MiniDomEl) => n.remove());
      Date.now = () => t0 + 1_000;
      for (const iv of h.activeIntervals.values()) iv.fn();
      assert.equal((getSidebarChildSessionsStatus() as any).conflict?.mode, "stood-down", "still stood down before 5s quiet");
      assert.equal(h.doc.getElementById(SIDEBAR_CHILD_SESSIONS_STYLE_ID), null, "no write probe before resume (H3)");

      Date.now = () => t0 + 6_100;
      for (const iv of h.activeIntervals.values()) iv.fn();
      assert.equal((getSidebarChildSessionsStatus() as any).conflict?.mode, "active", "resumed after 5s with no legacy fingerprint");
      assert.ok(h.doc.getElementById(SIDEBAR_CHILD_SESSIONS_STYLE_ID), "style restored on resume");
      assert.ok(h.doc.querySelector(`[data-testid="${TAB_BLOCK_TESTID}"]`), "tab block restored on resume");
      assert.ok(h.doc.querySelector(`[data-testid="${MOVED_MODEL_TAG_TESTID}"]`), "model tags restored on resume");
      assert.ok(h.doc.querySelector(`[data-testid="${GROUP_STATUS_TESTID}"]`), "group rings restored on resume");
      const afterResume = getFlapAggregate(h.win);
      assert.ok(
        (afterResume.eventCounts["sidebar-child-sessions|sidebar|resume|self"] ?? 0) >= 1,
        `resume event must be recorded (L1), got ${JSON.stringify(afterResume.eventCounts)}`,
      );
      assert.equal(afterResume.totalFlaps, 1, "resume event must not increment totalFlaps (D4)");
    } finally {
      Date.now = realNow;
    }

    // With legacyPeerDetected=true: 1st fingerprint stands down immediately; resumeNow() exits stand-down
    legacyPeerDetected = true;
    const styleEl2 = h.doc.getElementById(SIDEBAR_CHILD_SESSIONS_STYLE_ID) as MiniDomEl;
    styleEl2.textContent = '[data-testid="paseo-finder-sidebar-child-row"]{height:32px;}';
    dispose.renderNow();
    assert.equal((getSidebarChildSessionsStatus() as any).conflict?.mode, "stood-down", "1st sighting stands down when legacyPeerDetected=true");

    const api = (h.win as any).__paseoFinderSidebarChildSessions;
    assert.equal(typeof api?.resumeNow, "function", "window.__paseoFinderSidebarChildSessions.resumeNow must exist");
    api.resumeNow();
    assert.equal(getSidebarChildSessionsStatus().conflict.mode, "active", "resumeNow() leaves stand-down once");
    assert.equal(getSidebarChildSessionsStatus().conflict.sightings, 0, "resumeNow() resets sightings to 0 (X8b)");

    // X8b (live DOM): after resumeNow(), a single sighting (with legacyPeerDetected=false) stays active with sightings=1
    legacyPeerDetected = false;
    const styleAfterResumeNow = h.doc.getElementById(SIDEBAR_CHILD_SESSIONS_STYLE_ID) as MiniDomEl;
    styleAfterResumeNow.textContent = '[data-testid="paseo-finder-sidebar-child-row"]{height:32px;}';
    dispose.renderNow();
    const afterOnePostResume = getSidebarChildSessionsStatus();
    assert.equal(afterOnePostResume.conflict.mode, "active", "1st sighting after resumeNow must remain active (X8b)");
    assert.equal(afterOnePostResume.conflict.sightings, 1, "1st sighting after resumeNow must have sightings=1 (X8b)");

    // With standDown=false: never stands down, records foreign-overwrite flap with writer=legacy, overwrites
    standDown = false;
    const styleEl3 = h.doc.getElementById(SIDEBAR_CHILD_SESSIONS_STYLE_ID) as MiniDomEl;
    styleEl3.textContent = '[data-testid="paseo-finder-sidebar-child-row"]{height:32px;}';
    dispose.renderNow();
    assert.equal((getSidebarChildSessionsStatus() as any).conflict?.mode, "active", "standDown=false never stands down");
    assert.notEqual(styleEl3.textContent, '[data-testid="paseo-finder-sidebar-child-row"]{height:32px;}', "standDown=false overwrites back");
    const afterOptOut = getFlapAggregate(h.win);
    assert.ok(
      (afterOptOut.counts["sidebar-child-sessions|sidebar|foreign-overwrite|legacy"] ?? 0) >= 1,
      `standDown=false must record foreign-overwrite with writer=legacy, got ${JSON.stringify(afterOptOut.counts)}`,
    );
  } finally {
    dispose();
  }
});

test("stability 10: isolated fingerprint branches (RB2-T1: N2 button-row, N3 non-p2 sig), quiet-timer reset in live DOM (RB2-T2: N4c), and stood-down dispose preserves legacy DOM (RB2-M1)", () => {
  // (A) RB2-T1 / N2: ONLY legacy <button> row (current "p2" sig + marker style intact)
  {
    const h = createSidebarHarness("/workspace/wks_P/agent/p1");
    h.addWorkspaceRow("wks_P");
    h.addWorkspaceRow("wks_C");
    const dispose = installSidebarChildSessions(h.doc, {
      win: h.win,
      storeOverride: makeStandardStore() as never,
    });
    try {
      dispose.renderNow();
      const injectButtonOnly = () => {
        const block = h.doc.querySelector(`[data-testid="${TAB_BLOCK_TESTID}"]`) as MiniDomEl;
        assert.ok(isCurrentTabBlockSigFormat(block.getAttribute("data-sig")), "sig stays current p2 format");
        const style = h.doc.getElementById(SIDEBAR_CHILD_SESSIONS_STYLE_ID) as MiniDomEl;
        assert.ok(style.textContent.startsWith(SIDEBAR_STYLE_MARKER_COMMENT), "style keeps our marker");
        const btn = new MiniDomEl("button");
        btn.setAttribute("data-testid", TAB_ROW_TESTID);
        block.appendChild(btn);
      };
      injectButtonOnly();
      dispose.renderNow();
      assert.equal((getSidebarChildSessionsStatus() as any).conflict?.mode, "active");
      injectButtonOnly();
      dispose.renderNow();
      const st = getSidebarChildSessionsStatus() as any;
      assert.equal(st.conflict?.mode, "stood-down", "button-row fingerprint alone must trigger stand-down (RB2-T1 / N2)");
      assert.equal(st.conflict?.reason, "legacy-block-button");
    } finally {
      dispose();
    }
  }

  // (B) RB2-T1 / N3: ONLY non-p2 data-sig (div rows + marker style intact)
  {
    const h = createSidebarHarness("/workspace/wks_P/agent/p1");
    h.addWorkspaceRow("wks_P");
    h.addWorkspaceRow("wks_C");
    const dispose = installSidebarChildSessions(h.doc, {
      win: h.win,
      storeOverride: makeStandardStore() as never,
    });
    try {
      dispose.renderNow();
      const injectLegacySigOnly = () => {
        const block = h.doc.querySelector(`[data-testid="${TAB_BLOCK_TESTID}"]`) as MiniDomEl;
        const style = h.doc.getElementById(SIDEBAR_CHILD_SESSIONS_STYLE_ID) as MiniDomEl;
        assert.ok(style.textContent.startsWith(SIDEBAR_STYLE_MARKER_COMMENT), "style keeps our marker");
        assert.equal(block.querySelector(`button[data-testid="${TAB_ROW_TESTID}"]`), null, "rows stay div, no button");
        block.setAttribute("data-sig", JSON.stringify([[["t1", "Tab child", "idle"]], 0, false, null]));
      };
      injectLegacySigOnly();
      dispose.renderNow();
      assert.equal((getSidebarChildSessionsStatus() as any).conflict?.mode, "active");
      injectLegacySigOnly();
      dispose.renderNow();
      const st = getSidebarChildSessionsStatus() as any;
      assert.equal(st.conflict?.mode, "stood-down", "non-p2 data-sig fingerprint alone must trigger stand-down (RB2-T1 / N3)");
      assert.equal(st.conflict?.reason, "legacy-block-sig");
    } finally {
      dispose();
    }
  }

  // (C) RB2-T2 / N4c: quiet-timer reset in live DOM (t+1s none, t+3s fingerprint, t+3.1s none, t+6.1s STILL stood-down, t+8.1s resumes)
  {
    const h = createSidebarHarness("/workspace/wks_P/agent/p1");
    h.addWorkspaceRow("wks_P");
    h.addWorkspaceRow("wks_C");
    const dispose = installSidebarChildSessions(h.doc, {
      win: h.win,
      storeOverride: makeStandardStore() as never,
      getLegacyPeerDetected: () => true,
    });
    const realNow = Date.now;
    const t0 = realNow();
    try {
      Date.now = () => t0;
      dispose.renderNow();
      const style = h.doc.getElementById(SIDEBAR_CHILD_SESSIONS_STYLE_ID) as MiniDomEl;
      style.textContent = '[data-testid="paseo-finder-sidebar-child-row"]{height:32px;}';
      dispose.renderNow();
      assert.equal((getSidebarChildSessionsStatus() as any).conflict?.mode, "stood-down");

      // t+1s: no fingerprint -> quiet starts
      style.remove();
      Date.now = () => t0 + 1_000;
      for (const iv of h.activeIntervals.values()) iv.fn();
      assert.equal((getSidebarChildSessionsStatus() as any).conflict?.mode, "stood-down");

      // t+3s: legacy fingerprint reappears -> resets quiet timer
      const legacyStyleAgain = new MiniDomEl("style");
      legacyStyleAgain.id = "paseo-finder-sidebar-child-sessions-style";
      legacyStyleAgain.textContent = '[data-testid="paseo-finder-sidebar-child-row"]{height:32px;}';
      h.head.appendChild(legacyStyleAgain);
      Date.now = () => t0 + 3_000;
      for (const iv of h.activeIntervals.values()) iv.fn();
      assert.equal((getSidebarChildSessionsStatus() as any).conflict?.mode, "stood-down");

      // t+3.1s: fingerprint clears -> quiet restarts from t+3.1s
      legacyStyleAgain.remove();
      Date.now = () => t0 + 3_100;
      for (const iv of h.activeIntervals.values()) iv.fn();
      assert.equal((getSidebarChildSessionsStatus() as any).conflict?.mode, "stood-down");

      // t+6.1s: only 3s quiet since reset -> MUST STILL BE stood-down (kills N4c!)
      Date.now = () => t0 + 6_100;
      for (const iv of h.activeIntervals.values()) iv.fn();
      assert.equal(
        (getSidebarChildSessionsStatus() as any).conflict?.mode,
        "stood-down",
        "must remain stood down at t+6.1s after fingerprint at t+3s reset quiet timer (RB2-T2 / N4c)",
      );

      // t+8.1s: 5s quiet since t+3.1s -> resumes!
      Date.now = () => t0 + 8_100;
      for (const iv of h.activeIntervals.values()) iv.fn();
      assert.equal(
        (getSidebarChildSessionsStatus() as any).conflict?.mode,
        "active",
        "must resume at t+8.1s once 5s quiet has elapsed since reset",
      );
    } finally {
      Date.now = realNow;
      dispose();
    }
  }

  // (D) RB2-M1: dispose() while stood down must NOT delete older copy's shared style, button rows, or brand badges
  {
    const h = createSidebarHarness("/workspace/wks_P/agent/p1");
    const { item: parentItem } = h.addWorkspaceRow("wks_P");
    h.addWorkspaceRow("wks_C");
    const dispose = installSidebarChildSessions(h.doc, {
      win: h.win,
      storeOverride: makeStandardStore() as never,
      getLegacyPeerDetected: () => true,
    });
    dispose.renderNow();

    const styleEl = h.doc.getElementById(SIDEBAR_CHILD_SESSIONS_STYLE_ID) as MiniDomEl;
    const legacyCss = '[data-testid="paseo-finder-sidebar-child-row"]{height:32px;font-size:14px;}';
    styleEl.textContent = legacyCss;
    const block = h.doc.querySelector(`[data-testid="${TAB_BLOCK_TESTID}"]`) as MiniDomEl;
    block.setAttribute("data-sig", JSON.stringify([[["t1", "Tab child", "idle"]], 0, false, null]));
    block.textContent = "";
    const legacyBtn = new MiniDomEl("button");
    legacyBtn.setAttribute("data-testid", TAB_ROW_TESTID);
    block.appendChild(legacyBtn);
    const legacyBadge = new MiniDomEl("span");
    legacyBadge.setAttribute("data-testid", MOVED_BRAND_BADGE_TESTID);
    legacyBadge.setAttribute(ROW_KEY_ATTR, `${SERVER}:wks_C`);
    parentItem.appendChild(legacyBadge);

    dispose.renderNow();
    assert.equal((getSidebarChildSessionsStatus() as any).conflict?.mode, "stood-down");

    // Dispose while stood down -> legacy copy's style, button row, and untagged badge MUST survive!
    dispose();

    const styleAfterDispose = h.doc.getElementById(SIDEBAR_CHILD_SESSIONS_STYLE_ID) as MiniDomEl | null;
    assert.equal(styleAfterDispose, styleEl, "stood-down dispose() must NOT remove older copy's shared style (RB2-M1)");
    assert.equal(styleAfterDispose!.textContent, legacyCss, "older copy's style text must survive dispose() (RB2-M1)");
    assert.ok(
      h.doc.querySelector(`button[data-testid="${TAB_ROW_TESTID}"]`),
      "stood-down dispose() must NOT remove older copy's button child rows (RB2-M1)",
    );
    assert.equal(
      h.doc.querySelector(`[data-testid="${MOVED_BRAND_BADGE_TESTID}"]`),
      legacyBadge,
      "stood-down dispose() must NOT remove older copy's untagged brand badge (RB2-M1)",
    );
  }

  // (E) X2 isolated: stood-down dispose() with a legacy block carrying ONLY a non-p2 data-sig (0 <button> rows)
  {
    const h = createSidebarHarness("/workspace/wks_P/agent/p1");
    const { item: parentItem } = h.addWorkspaceRow("wks_P");
    h.addWorkspaceRow("wks_C");
    const dispose = installSidebarChildSessions(h.doc, {
      win: h.win,
      storeOverride: makeStandardStore() as never,
      getLegacyPeerDetected: () => true,
    });
    dispose.renderNow();

    const legacySigOnlyBlock = h.doc.querySelector(`[data-testid="${TAB_BLOCK_TESTID}"]`) as MiniDomEl;
    legacySigOnlyBlock.setAttribute("data-sig", JSON.stringify([[["t1", "Tab child", "idle"]], 0, false, null]));
    // Keep zero <button> rows inside so ONLY the non-p2 sig guard protects this block (kills X2)
    assert.equal(legacySigOnlyBlock.querySelector(`button[data-testid="${TAB_ROW_TESTID}"]`), null);

    // Also add one proven-ours block (p2 sig, no button rows) to confirm stood-down dispose() still cleans our own block
    const ourOwnBlock = new MiniDomEl("div");
    ourOwnBlock.setAttribute("data-testid", TAB_BLOCK_TESTID);
    ourOwnBlock.setAttribute(ROW_KEY_ATTR, `${SERVER}:wks_ours_only`);
    ourOwnBlock.setAttribute("data-sig", JSON.stringify(["p2", [], 0, false, 0, "", null, false, "dark", "auto", "auto", 0, 0]));
    parentItem.appendChild(ourOwnBlock);

    dispose.renderNow();
    assert.equal(getSidebarChildSessionsStatus().conflict.mode, "stood-down");

    dispose();
    const remainingBlocks = h.doc.querySelectorAll(`[data-testid="${TAB_BLOCK_TESTID}"]`) as MiniDomEl[];
    assert.equal(remainingBlocks.length, 1, "stood-down dispose() must keep non-p2 legacy block and remove our own p2 block (X2)");
    assert.equal(remainingBlocks[0], legacySigOnlyBlock, "non-p2-sig-only legacy block must survive stood-down dispose() (X2)");
  }

  // (F) X3 isolated: stood-down dispose() with a legacy block carrying current "p2" sig + legacy <button> row
  {
    const h = createSidebarHarness("/workspace/wks_P/agent/p1");
    h.addWorkspaceRow("wks_P");
    h.addWorkspaceRow("wks_C");
    const dispose = installSidebarChildSessions(h.doc, {
      win: h.win,
      storeOverride: makeStandardStore() as never,
      getLegacyPeerDetected: () => true,
    });
    dispose.renderNow();

    const legacyBtnOnlyBlock = h.doc.querySelector(`[data-testid="${TAB_BLOCK_TESTID}"]`) as MiniDomEl;
    assert.ok(isCurrentTabBlockSigFormat(legacyBtnOnlyBlock.getAttribute("data-sig")), "sig stays p2 so ONLY button guard protects it (X3)");
    const legacyBtn = new MiniDomEl("button");
    legacyBtn.setAttribute("data-testid", TAB_ROW_TESTID);
    legacyBtnOnlyBlock.appendChild(legacyBtn);

    dispose.renderNow();
    assert.equal(getSidebarChildSessionsStatus().conflict.mode, "stood-down");

    dispose();
    const remainingBlocks = h.doc.querySelectorAll(`[data-testid="${TAB_BLOCK_TESTID}"]`) as MiniDomEl[];
    assert.equal(remainingBlocks.length, 1, "stood-down dispose() must keep block containing legacy <button> row even with p2 sig (X3)");
    assert.equal(remainingBlocks[0], legacyBtnOnlyBlock, "legacy button-row block must survive stood-down dispose() (X3)");
  }
});
