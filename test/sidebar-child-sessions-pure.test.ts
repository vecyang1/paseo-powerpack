import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_SUBSESSION_MODEL_BADGE_MODE,
  compareSessionBrands,
  formatCompactSidebarModelBadge,
  formatConciseModelName,
  MODEL_BRAND_CATALOG,
  MODEL_BRAND_CONTRAST_SURFACES,
  MODEL_BRAND_MIN_CONTRAST,
  normalizeSubsessionModelBadgeMode,
  resolveModelBrandStatusPip,
  resolveSessionModelBrand,
  shouldShowModelBadge,
  wcagContrastRatio,
} from "../shared/model-brand-icons";
import {
  MAX_DISMISSED_CHILD_ENTRIES,
  SIDEBAR_CLEARED_CHILDREN_STORAGE_KEY,
  initiatingAgent,
  normalizeDismissedChildrenState,
  planChildSessions,
  reconcileDismissedChildren,
  restoreDismissedChildren,
  shouldAutoReattachDismissedChild,
  upsertDismissedChildEntries,
  type ChildSessionAgent,
  type DismissedChildEntry,
} from "../shared/sidebar-child-sessions";

const BADGE_VECTORS: Array<[string, string]> = [
  ["gemini-4-neon", "Neon"],
  ["gemini-4-neon-xhigh", "Neon"],
  ["antigravity/gemini-4-neon", "Neon"],
  ["gemini-4-hydrogen-high", "Hydrogen"],
  ["gemini-4-carbon", "Carbon"],
  ["gemini-4-argon", "Argon"],
  ["gemini-3.8-flash-high", "3.8 Flash"],
  ["gemini-2.5-flash", "2.5 Flash"],
  ["gemini-flash", "Flash"],
  ["gemini-3.1-flash-lite-preview", "Flash Lite"],
  ["gemini-2.5-pro", "2.5 Pro"],
  ["claude-opus-5-5-high", "Opus 5.5"],
  ["claude-sonnet-5-5", "Sonnet 5.5"],
  ["claude-haiku-5-5", "Haiku 5.5"],
  ["claude-fable-5-2", "Fable 5.2"],
  ["codex/auto/gpt-6.3-astra", "Astra 6.3"],
  ["gpt-6.2-sol", "Sol 6.2"],
  ["gpt-6-luna", "Luna 6"],
  ["gpt-6-terra", "Terra 6"],
  ["gpt-5.4", "GPT-5.4"],
  ["gpt-5.4-mini", "5.4 Mini"],
  ["openai/o3-mini", "o3-mini"],
  ["grok-4", "Grok 4"],
  ["kimi-k2", "K2"],
  ["glm-4.5", "GLM 4.5"],
  ["qwen3-coder", "Qwen3"],
  ["devstral-small", "Devstral"],
  ["pro", "Pro"],
  ["flash", "Flash"],
  ["flash_lite", "Flash Lite"],
  ["inherit", ""],
  ["default", ""],
  ["", ""],
];

test("formatCompactSidebarModelBadge: fixed vectors (brand word and effort suffix dropped)", () => {
  const wrong = BADGE_VECTORS.filter(([raw, want]) => formatCompactSidebarModelBadge(raw) !== want).map(
    ([raw, want]) => `${raw} -> ${JSON.stringify(formatCompactSidebarModelBadge(raw))} (want ${want})`,
  );
  assert.deepEqual(wrong, []);
  assert.equal(formatCompactSidebarModelBadge(null), "");
  assert.equal(formatCompactSidebarModelBadge(undefined), "");
  // Legacy tooltip formatter unchanged.
  assert.equal(formatConciseModelName("gemini-4-neon-xhigh"), "Gemini 4 Neon");
  console.log(`graded ${BADGE_VECTORS.length} badge vectors`);
});

test("resolveSessionModelBrand fills compactModel; shouldShowModelBadge follows mode and base-model difference", () => {
  assert.equal(resolveSessionModelBrand({ provider: "antigravity", model: "gemini-4-hydrogen-high" }).compactModel, "Hydrogen");
  assert.equal(resolveSessionModelBrand({ provider: "claude" }).compactModel, "");

  const sameBrandOtherModel = compareSessionBrands(
    { provider: "antigravity", model: "gemini-4-hydrogen" },
    { provider: "antigravity", model: "gemini-4-neon" },
  );
  assert.equal(shouldShowModelBadge("different", sameBrandOtherModel), true, "Hydrogen under Neon shows");
  assert.equal(shouldShowModelBadge("always", sameBrandOtherModel), true);
  assert.equal(shouldShowModelBadge("off", sameBrandOtherModel), false);

  const sameModelOtherEffort = compareSessionBrands(
    { provider: "antigravity", model: "gemini-4-neon-high" },
    { provider: "antigravity", model: "gemini-4-neon-xhigh" },
  );
  assert.equal(shouldShowModelBadge("different", sameModelOtherEffort), false);
  assert.equal(shouldShowModelBadge("always", sameModelOtherEffort), true);

  const unknownChild = compareSessionBrands({ provider: "claude" }, { provider: "antigravity", model: "gemini-4-neon" });
  assert.equal(shouldShowModelBadge("always", unknownChild), false, "nothing to show without a model");
  assert.equal(shouldShowModelBadge("always", null, resolveSessionModelBrand({ model: "gpt-5.4" })), true);
  assert.equal(shouldShowModelBadge("always", null, null), false);

  assert.equal(DEFAULT_SUBSESSION_MODEL_BADGE_MODE, "always");
  assert.equal(normalizeSubsessionModelBadgeMode("different"), "different");
  assert.equal(normalizeSubsessionModelBadgeMode("bogus"), "always");
});

test("resolveModelBrandStatusPip: waiting/standby is a standby ring for opted-in renderers, never amber; urgent states still win", () => {
  const ring = { standbyRing: true };
  assert.equal(resolveModelBrandStatusPip({ state: "standby", ...ring }), "standby");
  assert.equal(resolveModelBrandStatusPip({ state: "waiting", ...ring }), "standby");
  // Renderers that have not opted in keep the old "no pip" (they would draw unknown pips amber).
  assert.equal(resolveModelBrandStatusPip({ state: "standby" }), "none");
  assert.equal(resolveModelBrandStatusPip({ state: "waiting" }), "none");
  assert.equal(resolveModelBrandStatusPip({ state: "running", ...ring }), "running");
  assert.equal(resolveModelBrandStatusPip({ state: "error", ...ring }), "error");
  assert.equal(resolveModelBrandStatusPip({ state: "standby", requiresAttention: true, attentionReason: "finished", ...ring }), "finished");
  assert.equal(resolveModelBrandStatusPip({ state: "waiting", requiresAttention: true, attentionReason: "permission", ...ring }), "attention");
  assert.equal(resolveModelBrandStatusPip({ state: "idle", ...ring }), "none");
});

const RACE_LABELS = (parent: string): Record<string, string> => ({
  "relation-kind": "race-contender",
  "race-parent-agent-id": parent,
  "race-parent-workspace-id": "wks_launcher",
  "race-id": "race-20261214-abc",
  "race-slot": "c2",
});

test("initiatingAgent links race contenders by race-parent, only with relation-kind race-contender", () => {
  assert.deepEqual(initiatingAgent({ id: "c", workspaceId: "w", labels: RACE_LABELS("p1") }), { id: "p1", via: "race-parent" });
  assert.equal(
    initiatingAgent({ id: "c", workspaceId: "w", labels: { "race-parent-agent-id": "p1" } }),
    null,
    "race-parent label alone is not a link",
  );
  assert.equal(initiatingAgent({ id: "c", workspaceId: "w", labels: { "relation-kind": "race-contender" } }), null);
  assert.deepEqual(
    initiatingAgent({ id: "c", workspaceId: "w", labels: { "relation-kind": "colleague", "colleague-of": "p2" } }),
    { id: "p2", via: "colleague-of" },
  );
});

test("planChildSessions nests race contenders under the launcher and carries row metadata", () => {
  const agents: ChildSessionAgent[] = [
    { id: "launcher", workspaceId: "wks_launcher", createdAt: 1, model: "gemini-4-neon", provider: "antigravity" },
    {
      id: "contender",
      workspaceId: "wks_race_1",
      createdAt: 2,
      labels: RACE_LABELS("launcher"),
      lastActivityAt: "2026-12-14T00:00:00Z",
      updatedAt: "2026-12-14T00:05:00Z",
      model: "claude-opus-5-5",
    },
    {
      id: "team",
      workspaceId: "wks_launcher",
      createdAt: 3,
      labels: { "paseo.parent-agent-id": "launcher", "paseo-team-manager.role": "backend" },
    },
  ];
  const plan = planChildSessions(agents);
  const link = plan.childWorkspaces.get("wks_race_1");
  assert.equal(link?.parentWorkspaceId, "wks_launcher");
  const row = link?.linkRows[0];
  assert.equal(row?.via, "race-parent");
  assert.equal(row?.isRaceContender, true);
  assert.equal(row?.raceId, "race-20261214-abc");
  assert.equal(row?.raceSlot, "c2");
  assert.equal(row?.isTeamMember, false);
  assert.equal(row?.lastActivityMs, Date.parse("2026-12-14T00:05:00Z"), "latest of lastActivityAt / updatedAt");
  const tab = plan.tabChildren.get("wks_launcher")?.[0];
  assert.equal(tab?.isTeamMember, true);
  assert.equal(tab?.teamRole, "backend");
  assert.equal(tab?.isRaceContender, false);

  const off = planChildSessions(agents, { includeRaceContenders: false });
  assert.equal(off.childWorkspaces.has("wks_race_1"), false);
  assert.ok(off.skipped.some((s) => s.agentId === "contender" && s.reason === "not-a-subagent"));
  assert.ok(off.tabChildren.get("wks_launcher")?.some((r) => r.agentId === "team"), "other children unaffected");
});

function entry(id: string, over: Partial<DismissedChildEntry> = {}): DismissedChildEntry {
  return { id, parentWorkspaceId: "wks_p", kind: "paseo-child", clearedAtMs: 1_000, lastActivityAtClearMs: 5_000, ...over };
}

test("normalizeDismissedChildrenState tolerates junk and keeps the newest 500", () => {
  assert.equal(SIDEBAR_CLEARED_CHILDREN_STORAGE_KEY, "paseo:finder-plugin:sidebar-cleared-children-v1");
  assert.deepEqual(normalizeDismissedChildrenState(null), { version: 1, entries: {} });
  assert.deepEqual(normalizeDismissedChildrenState("{not json"), { version: 1, entries: {} });
  const fromString = normalizeDismissedChildrenState(
    JSON.stringify({ version: 1, entries: { a: { id: "a", parentWorkspaceId: "w", kind: "weird", clearedAtMs: 5 }, b: { clearedAtMs: "x" } } }),
  );
  assert.deepEqual(Object.keys(fromString.entries), ["a"]);
  assert.equal(fromString.entries.a?.kind, "paseo-child");
  assert.equal(fromString.entries.a?.lastActivityAtClearMs, null);

  const many: Record<string, unknown> = {};
  for (let i = 0; i < MAX_DISMISSED_CHILD_ENTRIES + 20; i += 1) many[`id${i}`] = entry(`id${i}`, { clearedAtMs: i });
  const capped = normalizeDismissedChildrenState({ version: 1, entries: many });
  assert.equal(Object.keys(capped.entries).length, MAX_DISMISSED_CHILD_ENTRIES);
  assert.ok(capped.entries[`id${MAX_DISMISSED_CHILD_ENTRIES + 19}`], "newest kept");
  assert.equal(capped.entries.id0, undefined, "oldest dropped");
});

test("shouldAutoReattachDismissedChild: active, running, needs attention, or new activity brings it back", () => {
  const e = entry("k");
  assert.equal(shouldAutoReattachDismissedChild(e, {}), false);
  assert.equal(shouldAutoReattachDismissedChild(e, { state: "idle", lastActivityMs: 5_900 }), false, "within slack");
  assert.equal(shouldAutoReattachDismissedChild(e, { lastActivityMs: 6_001 }), true, "reused team member got a new task");
  assert.equal(shouldAutoReattachDismissedChild(e, { isActiveWorkspace: true }), true);
  assert.equal(shouldAutoReattachDismissedChild(e, { state: "running" }), true);
  assert.equal(shouldAutoReattachDismissedChild(e, { state: "working" }), true);
  assert.equal(shouldAutoReattachDismissedChild(e, { attentionReason: "permission" }), true);
  assert.equal(shouldAutoReattachDismissedChild(e, { attentionReason: "error", lastActivityMs: 9_000 }), true, "new error");
  assert.equal(shouldAutoReattachDismissedChild(e, { attentionReason: "finished" }), false);
  assert.equal(shouldAutoReattachDismissedChild(entry("n", { lastActivityAtClearMs: null }), { lastActivityMs: 99_999 }), false);
});

test("reconcile / upsert / restore round-trip", () => {
  let state = upsertDismissedChildEntries(normalizeDismissedChildrenState(null), [
    entry("quiet"),
    entry("woke"),
    entry("gone"),
    entry("other-parent", { parentWorkspaceId: "wks_q" }),
  ]);
  const live = [
    { id: "quiet", parentWorkspaceId: "wks_p", state: "idle", lastActivityMs: 5_000 },
    { id: "woke", parentWorkspaceId: "wks_p", state: "running" },
    { id: "fresh", parentWorkspaceId: "wks_p", state: "idle" },
  ];
  const noPrune = reconcileDismissedChildren(state, live);
  assert.deepEqual(noPrune.prunedIds, [], "nothing pruned without allLiveIds");
  const r = reconcileDismissedChildren(state, live, { allLiveIds: new Set(["quiet", "woke", "fresh", "other-parent"]) });
  assert.deepEqual(r.visible.map((x) => x.id), ["woke", "fresh"]);
  assert.deepEqual(r.dismissed.map((x) => x.item.id), ["quiet"]);
  assert.deepEqual(r.autoReattachedIds, ["woke"]);
  assert.deepEqual(r.prunedIds, ["gone"]);
  assert.equal(r.changed, true);
  assert.deepEqual(Object.keys(r.nextState.entries).sort(), ["other-parent", "quiet"]);
  assert.ok(state.entries.woke, "input state not mutated");

  const unchanged = reconcileDismissedChildren(r.nextState, [live[0]!]);
  assert.equal(unchanged.changed, false);
  assert.equal(unchanged.nextState, r.nextState);

  state = r.nextState;
  assert.equal(restoreDismissedChildren(state, {}).restoredCount, 0, "no filter restores nothing");
  const byParent = restoreDismissedChildren(state, { parentWorkspaceId: "wks_q" });
  assert.equal(byParent.restoredCount, 1);
  assert.deepEqual(Object.keys(byParent.nextState.entries), ["quiet"]);
  assert.equal(restoreDismissedChildren(state, { ids: ["quiet"], kind: "swarm-tree" }).restoredCount, 0, "filters AND");
  assert.equal(restoreDismissedChildren(state, { all: true }).restoredCount, 2);
});

test("a cleared error row stays cleared until a new error or new activity arrives after the clear", () => {
  const cleared = entry("err", { lastActivityAtClearMs: 5_000 });
  const sameError = { state: "idle", attentionReason: "error", lastActivityMs: 5_000 };
  assert.equal(shouldAutoReattachDismissedChild(cleared, sameError), false, "the error that was cleared");
  assert.equal(shouldAutoReattachDismissedChild(cleared, { attentionReason: "error" }), false, "no activity stamp: still the old error");
  assert.equal(
    shouldAutoReattachDismissedChild(cleared, { ...sameError, lastActivityMs: 5_000 + 1_000 }),
    false,
    "within slack is the same error",
  );
  assert.equal(shouldAutoReattachDismissedChild(cleared, { ...sameError, lastActivityMs: 7_500 }), true, "a new error");
  assert.equal(
    shouldAutoReattachDismissedChild(entry("legacy", { lastActivityAtClearMs: null }), { attentionReason: "error" }),
    true,
    "no stamp recorded at clear time: cannot tell, so show it",
  );
  // The urgent signals still win immediately.
  assert.equal(shouldAutoReattachDismissedChild(cleared, { ...sameError, state: "running" }), true);
  assert.equal(shouldAutoReattachDismissedChild(cleared, { ...sameError, attentionReason: "permission" }), true);
  assert.equal(shouldAutoReattachDismissedChild(cleared, { ...sameError, isActiveWorkspace: true }), true);

  const { visible, dismissed } = reconcileDismissedChildren(
    { version: 1, entries: { err: cleared } },
    [{ id: "err", parentWorkspaceId: "wks_p", ...sameError }],
  );
  assert.equal(visible.length, 0);
  assert.equal(dismissed.length, 1);
});

test("every brand colour meets WCAG AA (4.5:1) on the light and dark sidebar surfaces", () => {
  const brands = Object.values(MODEL_BRAND_CATALOG);
  let graded = 0;
  for (const spec of brands) {
    if (spec.colorLight == null && spec.colorDark == null) continue; // currentColor: theme text contrast
    assert.ok(spec.colorLight && spec.colorDark, `${spec.id}: both themes need a colour once one is set`);
    for (const bg of MODEL_BRAND_CONTRAST_SURFACES.light) {
      const r = wcagContrastRatio(spec.colorLight, bg);
      assert.ok(r >= MODEL_BRAND_MIN_CONTRAST, `${spec.id} light ${spec.colorLight} on ${bg} = ${r.toFixed(2)}`);
    }
    for (const bg of MODEL_BRAND_CONTRAST_SURFACES.dark) {
      const r = wcagContrastRatio(spec.colorDark, bg);
      assert.ok(r >= MODEL_BRAND_MIN_CONTRAST, `${spec.id} dark ${spec.colorDark} on ${bg} = ${r.toFixed(2)}`);
    }
    graded += 1;
  }
  assert.deepEqual([...MODEL_BRAND_CONTRAST_SURFACES.light].sort(), ["#f4f4f5", "#ffffff"]);
  assert.deepEqual([...MODEL_BRAND_CONTRAST_SURFACES.dark], ["#272a29"]);
  assert.ok(graded >= 9, `graded only ${graded} coloured brands`);
  // The measured QA failure, and the instrument itself.
  assert.ok(wcagContrastRatio("#c6613f", "#f4f4f5") < MODEL_BRAND_MIN_CONTRAST, "old Claude light fails");
  assert.equal(Number(wcagContrastRatio("#000000", "#ffffff").toFixed(1)), 21);
  console.log(`graded ${graded} coloured brands of ${brands.length} (others draw in currentColor)`);
});
