import assert from "node:assert/strict";
import { test } from "node:test";
import {
  handleManageChildSessions,
  type ChildAgentRecord,
  type ChildWorkspaceRecord,
} from "../server/child-session-actions-handlers";

const P = "parent-agent";
const WS_P = "wks_parent";
const CHILD_WS_CREATED = "2026-12-01T00:00:30Z";

function a(id: string, workspaceId: string, extra: Partial<ChildAgentRecord> = {}, labels: Record<string, string> = { "paseo.parent-agent-id": P }): ChildAgentRecord {
  return { id, workspaceId, status: "idle", labels, title: id, createdAt: "2026-12-01T00:00:00Z", ...extra };
}

function fixture(): { agents: ChildAgentRecord[]; workspaces: ChildWorkspaceRecord[] } {
  const agents: ChildAgentRecord[] = [
    a(P, WS_P, { status: "running" }, {}),
    a("tab-idle", WS_P),
    a("solo-closed", "wks_solo", { status: "closed" }),
    a("shared-idle", "wks_shared"),
    a("bystander", "wks_shared", {}, {}),
    a("running-kid", "wks_run", { status: "running" }),
    a("perm-kid", "wks_perm", { requiresAttention: true, attentionReason: "permission" }),
    a("err-kid", "wks_err", { status: "error", requiresAttention: true, attentionReason: "error" }),
    a("archived-kid", "wks_arch", { archivedAt: "2026-12-02T00:00:00Z" }),
    a("team-kid", "wks_team", {}, { "paseo.parent-agent-id": P, "paseo-team-manager.role": "backend" }),
    a("pinned-kid", "wks_pin"),
    a("wt-kid", "wks_wt"),
    a("colleague-kid", "wks_col", {}, { "relation-kind": "colleague", "colleague-of": P }),
    a("race-kid", "wks_race", {}, { "relation-kind": "race-contender", "race-parent-agent-id": P, "race-id": "race-1", "race-slot": "c1" }),
    a("intake-kid", "wks_in", {}, { "relation-kind": "intake-routed", "paseo.parent-agent-id": P }),
    a("other-parent-kid", "wks_other", {}, { "paseo.parent-agent-id": "someone-else" }),
  ];
  // Workspaces made for their child: created 30 s after it (positive ownership proof).
  const owned = (id: string, extra: Partial<ChildWorkspaceRecord> = {}): ChildWorkspaceRecord => ({ id, createdAt: CHILD_WS_CREATED, ...extra });
  const workspaces: ChildWorkspaceRecord[] = [
    { id: WS_P, createdAt: "2026-11-01T00:00:00Z" },
    owned("wks_solo"),
    owned("wks_shared"),
    owned("wks_pin", { pinnedAt: "2026-12-01T00:00:00Z" }),
    owned("wks_wt", { kind: "worktree", isPaseoOwnedWorktree: true }),
    owned("wks_team"),
    owned("wks_col"),
    { id: "wks_race" },
  ];
  return { agents, workspaces };
}

/** Fake SDK recording every archive; `trap` makes any write throw (for dry run). */
function fakePaseo(opts: { trap?: boolean; onArchive?: (kind: "agent" | "workspace", id: string) => void } = {}) {
  const calls: Array<{ kind: "agent" | "workspace"; id: string }> = [];
  const hit = (kind: "agent" | "workspace", id: string) => {
    if (opts.trap) throw new Error(`dry run wrote: ${kind} ${id}`);
    calls.push({ kind, id });
    opts.onArchive?.(kind, id);
  };
  const paseo = {
    agents: {
      ref: (id: string) => ({
        archive: async () => {
          hit("agent", id);
          return { archivedAt: "2026-12-14T00:00:00Z" };
        },
      }),
    },
    workspaces: {
      ref: (id: string) => ({
        archive: async () => {
          hit("workspace", id);
          return { requestId: "r", workspaceId: id, archivedAt: "2026-12-14T00:00:00Z", error: null };
        },
      }),
    },
  };
  return { paseo, calls };
}

/** Loaders whose second read reflects the archives the fake performed (independent read-back). */
function liveStore(f = fixture()) {
  const archivedAgents = new Set<string>();
  const archivedWs = new Set<string>();
  return {
    onArchive: (kind: "agent" | "workspace", id: string) => (kind === "agent" ? archivedAgents : archivedWs).add(id),
    loadAgents: () =>
      f.agents.map((x) =>
        archivedAgents.has(x.id) || (x.workspaceId && archivedWs.has(x.workspaceId))
          ? { ...x, archivedAt: x.archivedAt ?? "2026-12-14T00:00:00Z" }
          : x,
      ),
    loadWorkspaces: () => f.workspaces.map((w) => (archivedWs.has(w.id) ? { ...w, archivedAt: "2026-12-14T00:00:00Z" } : w)),
  };
}

test("archive_finished: tab child archives the agent only and the parent workspace is never archived", async () => {
  const store = liveStore();
  const { paseo, calls } = fakePaseo({ onArchive: store.onArchive });
  const out = await handleManageChildSessions(
    { action: "archive_finished", parentAgentId: P },
    { paseo: paseo as never, loadAgents: store.loadAgents, loadWorkspaces: store.loadWorkspaces },
  );
  assert.equal(out.ok, true, out.summary);
  assert.ok(!calls.some((c) => c.kind === "workspace" && c.id === WS_P), "parent workspace archived");
  assert.deepEqual(calls.find((c) => c.id === "tab-idle"), { kind: "agent", id: "tab-idle" });
  const mode = Object.fromEntries(out.archived.map((r) => [r.agentId, r.mode]));
  assert.deepEqual(mode, {
    "tab-idle": "agent",
    "solo-closed": "workspace",
    "shared-idle": "agent",
    "colleague-kid": "workspace",
    "race-kid": "workspace",
  });
  assert.ok(out.archived.every((r) => r.verified), "read-back saw every archive");
  const reason = Object.fromEntries(out.skipped.map((s) => [s.agentId, s.reason]));
  assert.deepEqual(reason, {
    "running-kid": "running",
    "perm-kid": "needs_input",
    "err-kid": "error_unread",
    "team-kid": "team_member_protected",
    "pinned-kid": "pinned_protected",
    "wt-kid": "worktree_protected",
  });
  assert.ok(!calls.some((c) => c.id === "bystander" || c.id === "intake-kid" || c.id === "other-parent-kid" || c.id === P));
  console.log(`graded ${out.archived.length} archived + ${out.skipped.length} skipped of ${out.children.length} children`);
});

test("dryRun never writes but returns the same plan a real run executes", async () => {
  const { paseo } = fakePaseo({ trap: true });
  const f = fixture();
  const dry = await handleManageChildSessions(
    { action: "archive_finished", parentAgentId: P, dryRun: true },
    { paseo: paseo as never, loadAgents: () => f.agents, loadWorkspaces: () => f.workspaces },
  );
  assert.equal(dry.ok, true, dry.summary);
  assert.equal(dry.dryRun, true);
  const store = liveStore();
  const real = fakePaseo({ onArchive: store.onArchive });
  const wet = await handleManageChildSessions(
    { action: "archive_finished", parentAgentId: P },
    { paseo: real.paseo as never, loadAgents: store.loadAgents, loadWorkspaces: store.loadWorkspaces },
  );
  const shape = (o: typeof dry) => o.archived.map((r) => `${r.agentId}:${r.mode}`).sort();
  assert.deepEqual(shape(dry), shape(wet));
  assert.deepEqual(dry.skipped, wet.skipped);
  assert.ok(dry.archived.every((r) => r.archivedAt === null && r.verified === false));

  const inspect = await handleManageChildSessions(
    { action: "inspect_children", parentAgentId: P },
    { paseo: paseo as never, loadAgents: () => f.agents, loadWorkspaces: () => f.workspaces },
  );
  assert.equal(inspect.dryRun, true);
  const via = Object.fromEntries(inspect.children.map((c) => [c.agentId, c.via]));
  assert.equal(via["race-kid"], "race-parent");
  assert.equal(via["colleague-kid"], "colleague-of");
  assert.equal(via["intake-kid"], undefined, "intake-routed is never a child");
  assert.equal(inspect.children.find((c) => c.agentId === "tab-idle")?.sameWorkspaceAsParent, true);
});

test("opt-ins: team members, worktrees, pinned, colleagues and race contenders follow their switches", async () => {
  const f = fixture();
  const deps = { loadAgents: () => f.agents, loadWorkspaces: () => f.workspaces };
  const all = await handleManageChildSessions(
    { action: "archive_finished", parentAgentId: P, dryRun: true, includeTeamMembers: true, includeWorktrees: true, includePinned: true },
    deps,
  );
  const mode = Object.fromEntries(all.archived.map((r) => [r.agentId, r.mode]));
  assert.equal(mode["team-kid"], "workspace");
  assert.equal(mode["wt-kid"], "workspace");
  assert.equal(mode["pinned-kid"], "workspace");

  const narrow = await handleManageChildSessions(
    { action: "archive_finished", parentAgentId: P, dryRun: true, includeColleagues: false, includeRaceContenders: false },
    deps,
  );
  const reason = Object.fromEntries(narrow.skipped.map((s) => [s.agentId, s.reason]));
  assert.equal(reason["colleague-kid"], "colleague_excluded");
  assert.equal(reason["race-kid"], "race_contender_excluded");
});

test("archive_one: explicit single archive defaults team members in, keeps worktree workspaces, refuses unsafe targets", async () => {
  const f = fixture();
  const store = liveStore(f);
  const { paseo, calls } = fakePaseo({ onArchive: store.onArchive });
  const deps = { paseo: paseo as never, loadAgents: store.loadAgents, loadWorkspaces: store.loadWorkspaces };

  const team = await handleManageChildSessions({ action: "archive_one", targetAgentId: "team-kid" }, deps);
  assert.equal(team.archived[0]?.mode, "workspace");
  assert.deepEqual(team.parentAgentIds, [P], "parent derived from the target's own link");

  const wt = await handleManageChildSessions({ action: "archive_one", targetAgentId: "wt-kid" }, deps);
  assert.equal(wt.archived[0]?.mode, "agent", "worktree workspace (and its files) stays");
  assert.ok(!calls.some((c) => c.kind === "workspace" && c.id === "wks_wt"));

  const tab = await handleManageChildSessions({ action: "archive_one", parentAgentId: P, targetAgentId: "tab-idle" }, deps);
  assert.equal(tab.archived[0]?.mode, "agent");
  assert.ok(!calls.some((c) => c.kind === "workspace" && c.id === WS_P));

  const cases: Array<[string, string]> = [
    ["running-kid", "running"],
    ["perm-kid", "needs_input"],
    ["archived-kid", "already_archived"],
    ["pinned-kid", "pinned_protected"],
  ];
  for (const [id, want] of cases) {
    const out = await handleManageChildSessions({ action: "archive_one", targetAgentId: id }, deps);
    assert.equal(out.skipped[0]?.reason, want, id);
    assert.equal(out.archived.length, 0, id);
  }
  const notChild = await handleManageChildSessions({ action: "archive_one", parentAgentId: P, targetAgentId: "other-parent-kid" }, deps);
  assert.equal(notChild.skipped[0]?.reason, "not_a_child");
  const parentItself = await handleManageChildSessions({ action: "archive_one", parentAgentId: P, targetAgentId: P }, deps);
  assert.equal(parentItself.skipped[0]?.reason, "is_parent");
  const missing = await handleManageChildSessions({ action: "archive_one", targetAgentId: "nope" }, deps);
  assert.equal(missing.ok, false);
  assert.ok(!calls.some((c) => c.id === P || c.id === "other-parent-kid" || c.id === "running-kid"));
});

test("parentWorkspaceId alone: workspace roots are the parents, a tab child stays a child", async () => {
  const f = fixture();
  const out = await handleManageChildSessions(
    { action: "inspect_children", parentWorkspaceId: WS_P },
    { loadAgents: () => f.agents, loadWorkspaces: () => f.workspaces },
  );
  assert.deepEqual(out.parentAgentIds, [P]);
  assert.ok(out.children.some((c) => c.agentId === "tab-idle"));
});

test("two finished children alone in one workspace: neither archives the workspace out from under the other", async () => {
  const agents: ChildAgentRecord[] = [a(P, WS_P, { status: "running" }, {}), a("k1", "wks_pair"), a("k2", "wks_pair")];
  const out = await handleManageChildSessions(
    { action: "archive_finished", parentAgentId: P, dryRun: true },
    { loadAgents: () => agents, loadWorkspaces: () => [{ id: WS_P }, { id: "wks_pair" }] },
  );
  assert.deepEqual(out.archived.map((r) => r.mode), ["agent", "agent"]);
});

test("write path without an SDK reports an error instead of claiming success", async () => {
  const f = fixture();
  const out = await handleManageChildSessions(
    { action: "archive_finished", parentAgentId: P },
    { paseo: null, loadAgents: () => f.agents, loadWorkspaces: () => f.workspaces },
  );
  assert.equal(out.ok, false);
  assert.equal(out.archived.length, 0);
  assert.match(out.errors[0]?.message ?? "", /unavailable/);
});

test("red line holds on its own: a child alone in its (archived) parent's workspace never archives that workspace", async () => {
  // The parent is archived, so no other live session shares the workspace; only the
  // same-workspace rule stands between this child and `workspaces.ref(WS_P).archive()`.
  const agents: ChildAgentRecord[] = [a(P, WS_P, { archivedAt: "2026-12-10T00:00:00Z" }, {}), a("lone-tab", WS_P)];
  const { paseo, calls } = fakePaseo();
  const out = await handleManageChildSessions(
    { action: "archive_one", parentAgentId: P, parentWorkspaceId: WS_P, targetAgentId: "lone-tab" },
    { paseo: paseo as never, loadAgents: () => agents, loadWorkspaces: () => [{ id: WS_P }] },
  );
  assert.equal(out.archived[0]?.mode, "agent");
  assert.deepEqual(calls, [{ kind: "agent", id: "lone-tab" }]);
});

test("targetAgentIds: a batch evaluates exactly the listed ids and never touches unlisted finished siblings", async () => {
  const f = fixture();
  const store = liveStore(f);
  const { paseo, calls } = fakePaseo({ onArchive: store.onArchive });
  const out = await handleManageChildSessions(
    { action: "archive_finished", parentAgentId: P, targetAgentIds: ["solo-closed", "other-parent-kid", "ghost", P] },
    { paseo: paseo as never, loadAgents: store.loadAgents, loadWorkspaces: store.loadWorkspaces },
  );
  assert.deepEqual(out.archived.map((r) => r.agentId), ["solo-closed"]);
  assert.deepEqual(calls, [{ kind: "workspace", id: "wks_solo" }]);
  const reason = Object.fromEntries(out.skipped.map((s) => [s.agentId, s.reason]));
  assert.deepEqual(reason, { ghost: "not_found", "other-parent-kid": "not_a_child", [P]: "is_parent" });
  for (const untouched of ["tab-idle", "shared-idle", "colleague-kid", "race-kid"]) {
    assert.ok(!calls.some((c) => c.id === untouched), `${untouched} was not listed`);
  }

  const inspect = await handleManageChildSessions(
    { action: "inspect_children", parentAgentId: P, targetAgentIds: ["tab-idle"] },
    { loadAgents: () => f.agents, loadWorkspaces: () => f.workspaces },
  );
  assert.deepEqual(inspect.children.map((c) => c.agentId), ["tab-idle"]);
});

test("allParents: global dry run needs no parent, spans every live parent and writes nothing", async () => {
  const f = fixture();
  f.agents.push(
    a("other-parent", "wks_op", { status: "running" }, {}),
    a("op-kid", "wks_op_kid", {}, { "paseo.parent-agent-id": "other-parent" }),
    a("orphan-kid", "wks_orphan", {}, { "paseo.parent-agent-id": "gone-parent" }),
  );
  f.workspaces.push({ id: "wks_op_kid", createdAt: CHILD_WS_CREATED });
  const { paseo } = fakePaseo({ trap: true });
  const deps = { paseo: paseo as never, loadAgents: () => f.agents, loadWorkspaces: () => f.workspaces };

  const refused = await handleManageChildSessions({ action: "archive_finished", dryRun: true }, deps);
  assert.equal(refused.ok, false, "no parent and no allParents stays an explicit error");
  assert.match(refused.summary, /allParents/);

  const out = await handleManageChildSessions({ action: "archive_finished", allParents: true, dryRun: true }, deps);
  assert.equal(out.ok, true, out.summary);
  assert.equal(out.dryRun, true);
  assert.equal(out.parentWorkspaceId, null);
  assert.ok(out.parentAgentIds.includes(P) && out.parentAgentIds.includes("other-parent"));
  const mode = Object.fromEntries(out.archived.map((r) => [r.agentId, r.mode]));
  assert.equal(mode["op-kid"], "workspace");
  assert.equal(mode["tab-idle"], "agent", "red line holds per child's own parent");
  const same = Object.fromEntries(out.children.map((c) => [c.agentId, c.sameWorkspaceAsParent]));
  assert.equal(same["tab-idle"], true, "sameWorkspaceAsParent uses the child's own parent when there is no scope workspace");
  assert.equal(same["op-kid"], false);
  assert.equal(mode["orphan-kid"], undefined, "a child of a vanished parent is out of a parent-scoped sweep");
  assert.ok(out.archived.every((r) => r.archivedAt === null && r.verified === false));
});

test("unread finished results: batch skips them as finished_unread; includeUnreadFinished or archive_one lets them through", async () => {
  const f = fixture();
  f.agents.push(a("unread-kid", "wks_unread", { requiresAttention: true, attentionReason: "finished" }));
  f.workspaces.push({ id: "wks_unread", createdAt: CHILD_WS_CREATED });
  const deps = { loadAgents: () => f.agents, loadWorkspaces: () => f.workspaces };
  const batch = await handleManageChildSessions({ action: "archive_finished", parentAgentId: P, dryRun: true }, deps);
  assert.equal(batch.skipped.find((s) => s.agentId === "unread-kid")?.reason, "finished_unread");
  const optIn = await handleManageChildSessions(
    { action: "archive_finished", parentAgentId: P, dryRun: true, includeUnreadFinished: true },
    deps,
  );
  assert.ok(optIn.archived.some((r) => r.agentId === "unread-kid"));
  const one = await handleManageChildSessions({ action: "archive_one", targetAgentId: "unread-kid", dryRun: true }, deps);
  assert.equal(one.archived[0]?.agentId, "unread-kid");
});

test("no positive ownership proof: pre-existing checkout, internal occupant and unknown workspace all archive the agent only", async () => {
  const childCreated = "2026-12-01T00:00:00Z";
  const agents: ChildAgentRecord[] = [
    a(P, WS_P, { status: "running" }, {}),
    a("old-checkout-kid", "wks_old", { createdAt: childCreated }),
    a("internal-kid", "wks_int", { createdAt: childCreated }),
    { id: "daemon-helper", workspaceId: "wks_int", status: "idle", labels: {}, isInternal: true },
    a("unknown-kid", "wks_unknown", { createdAt: childCreated }),
    a("forked-kid", "wks_fork", { createdAt: childCreated }),
    a("fresh-kid", "wks_fresh", { createdAt: childCreated }),
  ];
  const workspaces: ChildWorkspaceRecord[] = [
    { id: WS_P },
    { id: "wks_old", kind: "local_checkout", createdAt: "2026-11-30T23:55:00Z" },
    { id: "wks_int", createdAt: "2026-12-01T00:00:10Z" },
    // Created long before the child, but Paseo recorded it was branched from the parent's workspace.
    { id: "wks_fork", createdAt: "2026-11-20T00:00:00Z", parentWorkspaceId: WS_P },
    { id: "wks_fresh", createdAt: "2026-12-01T00:01:00Z" },
  ];
  const { paseo, calls } = fakePaseo();
  const out = await handleManageChildSessions(
    { action: "archive_finished", parentAgentId: P },
    { paseo: paseo as never, loadAgents: () => agents, loadWorkspaces: () => workspaces },
  );
  const got = Object.fromEntries(out.archived.map((r) => [r.agentId, `${r.mode}:${r.modeReason}`]));
  assert.deepEqual(got, {
    "old-checkout-kid": "agent:workspace_not_owned",
    "internal-kid": "agent:workspace_shared",
    "unknown-kid": "agent:workspace_unknown",
    "forked-kid": "workspace:owned_workspace",
    "fresh-kid": "workspace:owned_workspace",
  });
  assert.ok(!out.children.some((c) => c.agentId === "daemon-helper"), "internal sessions are never listed");
  for (const ws of ["wks_old", "wks_int", "wks_unknown", WS_P]) {
    assert.ok(!calls.some((c) => c.kind === "workspace" && c.id === ws), `${ws} must not be archived`);
  }

  // workspaces.json unreadable: everything degrades to agent-only, nothing is skipped as pinned.
  const broken = await handleManageChildSessions(
    { action: "archive_finished", parentAgentId: P, dryRun: true },
    {
      loadAgents: () => agents,
      loadWorkspaces: () => {
        throw new Error("EACCES workspaces.json");
      },
    },
  );
  assert.ok(broken.archived.length > 0 && broken.archived.every((r) => r.mode === "agent"), broken.summary);
});

test("archive_one: an ambiguous short prefix is refused, a unique prefix resolves", async () => {
  const agents: ChildAgentRecord[] = [a(P, WS_P, { status: "running" }, {}), a("kid-aa11", WS_P), a("kid-aa22", WS_P), a("kid-bb33", WS_P)];
  const { paseo, calls } = fakePaseo();
  const deps = { paseo: paseo as never, loadAgents: () => agents, loadWorkspaces: () => [{ id: WS_P }] };
  const amb = await handleManageChildSessions({ action: "archive_one", targetAgentId: "kid-aa" }, deps);
  assert.equal(amb.ok, false);
  assert.match(amb.errors[0]?.message ?? "", /ambiguous.*2 sessions/);
  assert.deepEqual(calls, [], "nothing archived on an ambiguous prefix");
  const uniq = await handleManageChildSessions({ action: "archive_one", targetAgentId: "kid-bb" }, deps);
  assert.deepEqual(uniq.archived.map((r) => r.agentId), ["kid-bb33"]);
});
