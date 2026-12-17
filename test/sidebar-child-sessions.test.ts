import assert from "node:assert/strict";
import test from "node:test";
import {
  agentStateBucket,
  auditRowStatusLights,
  childWorkspaceDepth,
  planGroupStatusRollups,
  initiatingAgent,
  orderSidebarRows,
  planChildSessions,
  type ChildSessionAgent,
} from "../shared/sidebar-child-sessions";
import { planSidebarLayout, snapshotSessionStore } from "../client/sidebar-child-sessions-web";
import { resolveModelBrandStatusPip } from "../shared/model-brand-icons";

const SERVER = "srv_A";
const at = (minute: number) => new Date(Date.UTC(2026, 10, 10, 10, minute)).toISOString();
const agent = (id: string, workspaceId: string, extra: Partial<ChildSessionAgent> = {}): ChildSessionAgent => ({
  id,
  workspaceId,
  title: `title ${id}`,
  createdAt: at(Number(id.replace(/\D/g, "") || 0)),
  ...extra,
});
const childOf = (parentId: string, extra: Record<string, string> = {}) => ({
  labels: { "paseo.parent-agent-id": parentId, ...extra },
});

test("a child in another workspace nests that workspace under the parent's", () => {
  const plan = planChildSessions(
    [agent("p1", "wks_A"), agent("c2", "wks_B", childOf("p1")), agent("c3", "wks_B", childOf("p1"))],
    { serverId: SERVER },
  );
  assert.deepEqual([...plan.childWorkspaces.keys()], ["wks_B"]);
  const link = plan.childWorkspaces.get("wks_B")!;
  assert.equal(link.parentWorkspaceId, "wks_A");
  assert.deepEqual(link.links, [
    { agentId: "c2", parentAgentId: "p1", via: "parent-label" },
    { agentId: "c3", parentAgentId: "p1", via: "parent-label" },
  ]);
  assert.equal(plan.tabChildren.size, 0);
  assert.equal(childWorkspaceDepth(plan, "wks_B"), 1);
  assert.equal(childWorkspaceDepth(plan, "wks_A"), 0);
});

test("the store's parentAgentId counts the same as the label", () => {
  const plan = planChildSessions([agent("p1", "wks_A"), agent("c2", "wks_B", { parentAgentId: "p1" })]);
  assert.equal(plan.childWorkspaces.get("wks_B")?.parentWorkspaceId, "wks_A");
});

test("an empty parent label (intake-routed, colleague) is not a child", () => {
  const plan = planChildSessions([
    agent("p1", "wks_A"),
    agent("c2", "wks_B", childOf("", { "relation-kind": "intake-routed", "routed-by-agent-id": "p1" })),
  ]);
  assert.equal(plan.childWorkspaces.size, 0);
  assert.deepEqual(plan.skipped, []);
});

test("intake tasks and referenced sessions never nest, even when the daemon left a parent label", () => {
  const plan = planChildSessions([
    agent("p1", "wks_A"),
    agent("i2", "wks_B", childOf("p1", { "relation-kind": "intake-routed" })),
    agent("i3", "wks_C", { ...childOf("p1"), title: "Intake · Fix the cadence sync" }),
    agent("i4", "wks_D", childOf("p1", { brief: "intake-261109-0403-96e2e779-a1" })),
    agent("r5", "wks_E", childOf("p1", { "relation-kind": "referenced" })),
    agent("s7", "wks_F", childOf("p1", { "relation-kind": "subagent" })),
  ]);
  assert.deepEqual([...plan.childWorkspaces.keys()], ["wks_F"]);
  assert.deepEqual(
    plan.skipped.map((s) => s.agentId).sort(),
    ["i2", "i3", "i4", "r5"],
  );
  assert.ok(plan.skipped.every((s) => s.reason === "not-a-subagent"));
});

test("a reviewer or colleague a session started nests under it, keyed on colleague-of (T-156)", () => {
  // `peers review` / `peers spawn --relation colleague`: no native parent label, only colleague-of.
  const plan = planChildSessions([
    agent("p1", "wks_A"),
    agent("k2", "wks_B", { labels: { "relation-kind": "colleague", "colleague-of": "p1", "spawned-by": "p1" } }),
    agent("k3", "wks_A", { labels: { "relation-kind": "colleague", "colleague-of": "p1" } }),
    agent("k4", "wks_C", childOf("p1", { "relation-kind": "colleague" })),
  ]);
  assert.deepEqual([...plan.childWorkspaces.keys()].sort(), ["wks_B", "wks_C"]);
  assert.deepEqual(plan.childWorkspaces.get("wks_B")!.links, [{ agentId: "k2", parentAgentId: "p1", via: "colleague-of" }]);
  assert.deepEqual(plan.childWorkspaces.get("wks_C")!.links, [{ agentId: "k4", parentAgentId: "p1", via: "parent-label" }]);
  assert.deepEqual(plan.tabChildren.get("wks_A")!.map((r) => [r.agentId, r.via]), [["k3", "colleague-of"]]);
  assert.deepEqual(plan.skipped, []);
});

test("a colleague whose mother is archived or gone stays at top level and says why", () => {
  const plan = planChildSessions([
    agent("p1", "wks_A", { archivedAt: at(5) }),
    agent("k2", "wks_B", { labels: { "relation-kind": "colleague", "colleague-of": "p1" } }),
    agent("k3", "wks_C", { labels: { "relation-kind": "colleague", "colleague-of": "gone" } }),
  ]);
  assert.equal(plan.childWorkspaces.size, 0);
  assert.deepEqual(
    plan.skipped.map((s) => `${s.agentId}:${s.reason}`).sort(),
    ["k2:parent-archived", "k3:parent-unknown"],
  );
});

test("colleague nesting can be turned off; native sub-sessions still nest", () => {
  const plan = planChildSessions(
    [
      agent("p1", "wks_A"),
      agent("k2", "wks_B", { labels: { "relation-kind": "colleague", "colleague-of": "p1" } }),
      agent("s3", "wks_C", childOf("p1")),
    ],
    { includeColleagues: false },
  );
  assert.deepEqual([...plan.childWorkspaces.keys()], ["wks_C"]);
  assert.deepEqual(plan.skipped.map((s) => `${s.agentId}:${s.reason}`), ["k2:colleague-off"]);
});

test("a finished sub-session stays nested until it is archived, then leaves without a skip entry (T-156)", () => {
  const finished = (status: string) =>
    planChildSessions([
      agent("p1", "wks_A", { status: "idle" }),
      agent("c2", "wks_B", { ...childOf("p1"), status }),
      agent("c3", "wks_A", { ...childOf("p1"), status }),
      agent("k4", "wks_D", { labels: { "relation-kind": "colleague", "colleague-of": "p1" }, status }),
    ]);
  for (const status of ["idle", "closed", "error"]) {
    const plan = finished(status);
    assert.deepEqual([...plan.childWorkspaces.keys()].sort(), ["wks_B", "wks_D"], status);
    assert.deepEqual(plan.tabChildren.get("wks_A")!.map((r) => r.agentId), ["c3"], status);
  }
  const cleared = planChildSessions([
    agent("p1", "wks_A"),
    agent("c2", "wks_B", { ...childOf("p1"), archivedAt: at(9) }),
    agent("c3", "wks_A", { ...childOf("p1"), archivedAt: at(9) }),
    agent("k4", "wks_D", { labels: { "relation-kind": "colleague", "colleague-of": "p1" }, archivedAt: at(9) }),
  ]);
  assert.equal(cleared.childWorkspaces.size, 0);
  assert.equal(cleared.tabChildren.size, 0);
  assert.deepEqual(cleared.skipped, [], "a cleared child is gone, not 'kept at top level'");
});

test("initiatingAgent names who started a session and how it was read", () => {
  assert.deepEqual(initiatingAgent({ id: "a", workspaceId: "w", labels: { "paseo.parent-agent-id": " p1 " } }), { id: "p1", via: "parent-label" });
  assert.deepEqual(initiatingAgent({ id: "a", workspaceId: "w", parentAgentId: "p2" }), { id: "p2", via: "parent-label" });
  assert.deepEqual(
    initiatingAgent({ id: "a", workspaceId: "w", labels: { "relation-kind": "colleague", "colleague-of": "p3", "paseo.parent-agent-id": "" } }),
    { id: "p3", via: "colleague-of" },
  );
  assert.equal(initiatingAgent({ id: "a", workspaceId: "w", labels: { "relation-kind": "intake-routed", "routed-by-agent-id": "p4" } }), null);
  assert.equal(initiatingAgent({ id: "a", workspaceId: "w", labels: { "spawned-by": "p5" } }), null, "spawned-by alone survives native detach, so it is not a link");
  assert.equal(initiatingAgent({ id: "a", workspaceId: "w" }), null);
});

test("a parent that is archived, or not known at all, leaves the child at top level and says why", () => {
  const plan = planChildSessions([
    agent("p1", "wks_A", { archivedAt: at(5) }),
    agent("c2", "wks_B", childOf("p1", { "parent-workspace": "wks_A" })),
    agent("c3", "wks_C", childOf("gone")),
  ]);
  assert.equal(plan.childWorkspaces.size, 0);
  assert.deepEqual(
    plan.skipped.map((s) => `${s.agentId}:${s.reason}`).sort(),
    ["c2:parent-archived", "c3:parent-unknown"],
  );
});

test("a parent in an archived workspace counts as archived", () => {
  const plan = planChildSessions([agent("p1", "wks_A"), agent("c2", "wks_B", childOf("p1"))], {
    archivedWorkspaceIds: ["wks_A"],
  });
  assert.equal(plan.childWorkspaces.size, 0);
  assert.deepEqual(plan.skipped.map((s) => s.reason), ["parent-archived"]);
});

test("a workspace that also holds a session the user started stays at top level", () => {
  const plan = planChildSessions([
    agent("p1", "wks_A"),
    agent("c2", "wks_B", childOf("p1")),
    agent("u3", "wks_B"),
  ]);
  assert.equal(plan.childWorkspaces.size, 0);
  assert.deepEqual(plan.skipped.map((s) => `${s.agentId}:${s.reason}`), ["c2:mixed-roots"]);
});

test("roots whose parents live in two different workspaces are not nested under either", () => {
  const plan = planChildSessions([
    agent("p1", "wks_A"),
    agent("p2", "wks_X"),
    agent("c3", "wks_B", childOf("p1")),
    agent("c4", "wks_B", childOf("p2")),
  ]);
  assert.equal(plan.childWorkspaces.size, 0);
  assert.ok(plan.skipped.every((s) => s.reason === "parents-in-several-workspaces"));
});

test("a parent on another server is ignored; the same server is fine", () => {
  const other = planChildSessions(
    [agent("p1", "wks_A"), agent("c2", "wks_B", childOf("p1", { "paseo.parent-server-id": "srv_Z" }))],
    { serverId: SERVER },
  );
  assert.equal(other.childWorkspaces.size, 0);
  assert.deepEqual(other.skipped.map((s) => s.reason), ["parent-server-differs"]);
  const same = planChildSessions(
    [agent("p1", "wks_A"), agent("c2", "wks_B", childOf("p1", { "paseo.parent-server-id": SERVER }))],
    { serverId: SERVER },
  );
  assert.equal(same.childWorkspaces.size, 1);
});

test("children in the parent's own workspace become tab rows, in creation order, with depth", () => {
  const plan = planChildSessions([
    agent("p1", "wks_A"),
    agent("c5", "wks_A", { ...childOf("p1"), running: true }),
    agent("c2", "wks_A", { ...childOf("p1"), pendingPermissionCount: 1 }),
    agent("g7", "wks_A", childOf("c2")),
    agent("x9", "wks_A", { ...childOf("p1"), archivedAt: at(9) }),
  ]);
  const rows = plan.tabChildren.get("wks_A")!;
  assert.deepEqual(
    rows.map((r) => `${r.agentId}@${r.depth}:${r.state}`),
    ["c2@1:attention", "g7@2:idle", "c5@1:running"],
  );
  assert.equal(rows[1].parentAgentId, "c2");
  assert.equal(plan.childWorkspaces.size, 0, "a tab child does not make its workspace a child workspace");
});

// Paseo keeps `requiresAttention: true, attentionReason: "finished"` from the last turn until
// someone opens the session, also after the session has started its next turn. A row that read
// that flag before `running` showed the green "finished" pip on a session still at work
// (2026-11-28, colleague b117b9c under a pinned parent). Order mirrors native Paseo
// `deriveAgentStateBucket`: permission > error > running > unread finished > done.
test("a running child with a stale unread 'finished' flag shows running, not the green finished pip", () => {
  const stale = { requiresAttention: true, attentionReason: "finished" };
  const plan = planChildSessions(
    [
      agent("p1", "wks_P"),
      agent("t2", "wks_P", { ...childOf("p1"), running: true, ...stale }),
      agent("k3", "wks_K", { labels: { "relation-kind": "colleague", "colleague-of": "p1" }, status: "running", ...stale }),
    ],
    { serverId: SERVER },
  );
  const tab = plan.tabChildren.get("wks_P")!.find((r) => r.agentId === "t2")!;
  const listed = plan.childWorkspaces.get("wks_K")!.linkRows[0];
  for (const row of [tab, listed]) {
    assert.equal(row.state, "running", `${row.agentId} state`);
    assert.equal(
      resolveModelBrandStatusPip({ state: row.state, attentionReason: row.attentionReason }),
      "running",
      `${row.agentId} pip`,
    );
  }
});

test("child row state follows native precedence: permission > error > running > finished > idle", () => {
  const cases: Array<[string, Partial<ChildSessionAgent>, string, string]> = [
    ["permission while running", { running: true, pendingPermissionCount: 1 }, "attention", "attention"],
    ["permission reason", { requiresAttention: true, attentionReason: "permission" }, "attention", "attention"],
    ["error while running", { running: true, requiresAttention: true, attentionReason: "error" }, "attention", "error"],
    ["running", { running: true }, "running", "running"],
    ["unread finished, stopped", { requiresAttention: true, attentionReason: "finished" }, "attention", "finished"],
    ["read, stopped", {}, "idle", "none"],
  ];
  for (const [name, extra, state, pip] of cases) {
    const plan = planChildSessions([agent("p1", "wks_A"), agent("c2", "wks_A", { ...childOf("p1"), ...extra })]);
    const row = plan.tabChildren.get("wks_A")![0];
    assert.equal(row.state, state, `${name}: state`);
    assert.equal(resolveModelBrandStatusPip({ state: row.state, attentionReason: row.attentionReason }), pip, `${name}: pip`);
  }
});

test("the status-light audit flags a running session that shows finished, and a stopped one that shows running", () => {
  const agents = [
    agent("a1", "w", { running: true, requiresAttention: true, attentionReason: "finished" }),
    agent("a2", "w", {}),
    agent("a3", "w", { running: true, pendingPermissionCount: 1 }),
    agent("a4", "w", { status: "running" }),
  ];
  const bug = auditRowStatusLights(
    [
      { agentId: "a1", state: "attention", pip: "finished" },
      { agentId: "a2", state: "running", pip: "running" },
      { agentId: "a3", state: "attention", pip: "attention" },
      { agentId: "a4", state: "running", pip: "none" },
      { agentId: "gone", state: "idle", pip: "none" },
    ],
    agents,
  );
  assert.equal(bug.graded, 4, "unknown agents are not graded");
  assert.deepEqual(bug.wrong, ["a1: running but shows attention/finished", "a2: stopped but shows running/running"]);
  const fixed = auditRowStatusLights(
    [
      { agentId: "a1", state: "running", pip: "running" },
      { agentId: "a2", state: "idle", pip: "none" },
    ],
    agents,
  );
  assert.deepEqual(fixed, { graded: 2, wrong: [] });
  // End to end through the planner: the rows it produces pass the audit.
  const plan = planChildSessions([agent("p1", "wks_A"), ...agents.map((a) => ({ ...a, workspaceId: "wks_A", ...childOf("p1") }))]);
  const rows = plan.tabChildren.get("wks_A")!.map((r) => ({
    agentId: r.agentId,
    state: r.state,
    pip: resolveModelBrandStatusPip({ state: r.state, attentionReason: r.attentionReason }),
  }));
  assert.deepEqual(auditRowStatusLights(rows, agents), { graded: 4, wrong: [] });
  // Alone in its workspace, Paseo's workspace status is the truth the row is graded against.
  const solo = [agent("s1", "wks_S", { requiresAttention: true, attentionReason: "finished" })];
  const ws = new Map([["wks_S", "running"]]);
  assert.deepEqual(auditRowStatusLights([{ agentId: "s1", state: "running", pip: "running" }], solo, ws).wrong, []);
  assert.deepEqual(auditRowStatusLights([{ agentId: "s1", state: "attention", pip: "finished" }], solo, ws).wrong, [
    "s1: running but shows attention/finished",
  ]);
});

// Native Paseo colours a workspace row from the agents in that workspace only. A parent whose
// sub-sessions live in other workspaces therefore showed the green "Ready to review" dot over a
// group that was still working (2026-11-28: parent 6bef844 idle, colleagues b117b9c + f423457
// running). The group light rolls the nested children up into the parent's row.
test("a parent shown as finished, with sub-sessions running in other workspaces, rolls up to running", () => {
  const agents = [
    agent("p1", "wks_P", { requiresAttention: true, attentionReason: "finished" }),
    agent("k2", "wks_K", { labels: { "relation-kind": "colleague", "colleague-of": "p1" }, status: "running" }),
    agent("k3", "wks_L", { labels: { "relation-kind": "colleague", "colleague-of": "p1" }, running: true }),
    agent("g4", "wks_G", { ...childOf("k2"), running: true }),
    agent("q5", "wks_Q", { ...childOf("p1") }),
  ];
  const plan = planChildSessions(agents, { serverId: SERVER });
  assert.deepEqual(
    planGroupStatusRollups(plan, agents).map((r) => [r.workspaceId, r.ownBucket, r.runningAgentIds.join(",")]),
    // wks_K is running itself, so its own light already says so; only wks_P is rolled up, and it
    // counts the grandchild g4 too.
    [["wks_P", "attention", "k2,k3,g4"]],
  );
});

test("group rollup leaves the parent alone when it is running, blocked, or nothing below runs", () => {
  const kid = (extra: Partial<ChildSessionAgent>) =>
    agent("k2", "wks_K", { labels: { "relation-kind": "colleague", "colleague-of": "p1" }, ...extra });
  const cases: Array<[string, Partial<ChildSessionAgent>, Partial<ChildSessionAgent>, number]> = [
    ["parent running", { running: true }, { running: true }, 0],
    ["parent needs input", { pendingPermissionCount: 1 }, { running: true }, 0],
    ["parent failed", { requiresAttention: true, attentionReason: "error" }, { running: true }, 0],
    ["child stopped", {}, { requiresAttention: true, attentionReason: "finished" }, 0],
    ["child archived", {}, { running: true, archivedAt: at(5) }, 0],
    ["parent read and done, child running", {}, { running: true }, 1],
  ];
  for (const [name, parent, child, want] of cases) {
    const agents = [agent("p1", "wks_P", parent), kid(child)];
    const plan = planChildSessions(agents, { serverId: SERVER });
    assert.equal(planGroupStatusRollups(plan, agents).length, want, name);
  }
});

// The window's agent record can lag the daemon (measured 2026-11-28: `running` with a stale
// `finished`), while Paseo draws a workspace row from the workspace status it keeps live. A child
// alone in its workspace takes that same status, so its light always matches Paseo's own row.
test("a child alone in its workspace takes Paseo's workspace status over a lagging agent record", () => {
  const colleague = { labels: { "relation-kind": "colleague", "colleague-of": "p1" } };
  const cases: Array<[string, Partial<ChildSessionAgent>, string | undefined, string, string]> = [
    ["record says finished, workspace running", { requiresAttention: true, attentionReason: "finished" }, "running", "running", "running"],
    ["record says running, workspace done", { running: true }, "done", "idle", "none"],
    ["workspace needs input", { running: true }, "needs_input", "attention", "attention"],
    ["workspace failed", {}, "failed", "attention", "error"],
    ["workspace unread finish", {}, "attention", "attention", "finished"],
    ["no workspace status: record decides", { running: true }, undefined, "running", "running"],
    ["unknown workspace status: record decides", { running: true }, "weird", "running", "running"],
  ];
  for (const [name, record, wsStatus, state, pip] of cases) {
    const agents = [agent("p1", "wks_P"), agent("k2", "wks_K", { ...colleague, ...record })];
    const workspaceStatus = new Map(wsStatus ? [["wks_K", wsStatus]] : []);
    const plan = planChildSessions(agents, { serverId: SERVER, workspaceStatus });
    const row = plan.childWorkspaces.get("wks_K")!.linkRows[0];
    assert.equal(row.state, state, `${name}: state`);
    assert.equal(resolveModelBrandStatusPip({ state: row.state, attentionReason: row.attentionReason }), pip, `${name}: pip`);
  }
});

test("a workspace shared by several sessions keeps each session's own record", () => {
  const colleague = { labels: { "relation-kind": "colleague", "colleague-of": "p1" } };
  const agents = [
    agent("p1", "wks_P"),
    agent("k2", "wks_K", { ...colleague, running: true }),
    agent("k3", "wks_K", { ...colleague }),
  ];
  const plan = planChildSessions(agents, { serverId: SERVER, workspaceStatus: new Map([["wks_K", "running"]]) });
  assert.deepEqual(
    plan.childWorkspaces.get("wks_K")!.linkRows.map((r) => `${r.agentId}:${r.state}`),
    ["k2:running", "k3:idle"],
    "the workspace's running status is k2's, not k3's",
  );
});

test("group rollup reads the parent's and children's workspace status when Paseo has it", () => {
  const colleague = { labels: { "relation-kind": "colleague", "colleague-of": "p1" } };
  // Records lag: child looks finished, parent looks running. Paseo's rows say the opposite.
  const agents = [
    agent("p1", "wks_P", { running: true }),
    agent("k2", "wks_K", { ...colleague, requiresAttention: true, attentionReason: "finished" }),
  ];
  const ws = (p: string, k: string) => new Map([["wks_P", p], ["wks_K", k]]);
  const plan = planChildSessions(agents, { serverId: SERVER, workspaceStatus: ws("attention", "running") });
  assert.deepEqual(
    planGroupStatusRollups(plan, agents, ws("attention", "running")).map((r) => [r.workspaceId, r.ownBucket, r.runningAgentIds.join(",")]),
    [["wks_P", "attention", "k2"]],
  );
  assert.equal(planGroupStatusRollups(plan, agents, ws("running", "running")).length, 0, "parent row already running");
  assert.equal(planGroupStatusRollups(plan, agents, ws("done", "done")).length, 0, "nothing below is running");
});

test("agentStateBucket follows native deriveAgentStateBucket", () => {
  const cases: Array<[Partial<ChildSessionAgent>, string]> = [
    [{ running: true, pendingPermissionCount: 1 }, "needs_input"],
    [{ requiresAttention: true, attentionReason: "permission" }, "needs_input"],
    [{ running: true, requiresAttention: true, attentionReason: "error" }, "failed"],
    [{ running: true, requiresAttention: true, attentionReason: "finished" }, "running"],
    [{ status: "running" }, "running"],
    [{ requiresAttention: true, attentionReason: "finished" }, "attention"],
    [{}, "done"],
  ];
  for (const [extra, want] of cases) assert.equal(agentStateBucket(agent("a1", "w", extra)), want, JSON.stringify(extra));
});

test("store snapshot counts background work as running, like native isAgentRunning", () => {
  const store = {
    getState: () => ({
      sessions: {
        [SERVER]: {
          agents: new Map([
            ["a1", { id: "a1", status: "idle", turn: { phase: "idle" }, backgroundWork: { runningCount: 1 } }],
            ["a2", { id: "a2", status: "idle", turn: { phase: "idle" }, backgroundWork: { runningCount: 0 } }],
            ["a3", { id: "a3", status: "idle", turn: { phase: "open" } }],
          ]),
          workspaces: new Map(),
        },
      },
    }),
  };
  const byId = new Map(snapshotSessionStore(store as never)[0].agents.map((a) => [a.id, a.running]));
  assert.deepEqual(Object.fromEntries(byId), { a1: true, a2: false, a3: true });
});

test("a child workspace can itself hold tab children and be the parent of another workspace", () => {
  const plan = planChildSessions([
    agent("p1", "wks_A"),
    agent("c2", "wks_B", childOf("p1")),
    agent("g3", "wks_B", childOf("c2")),
    agent("h4", "wks_C", childOf("c2")),
  ]);
  assert.equal(plan.childWorkspaces.get("wks_B")?.parentWorkspaceId, "wks_A");
  assert.equal(plan.childWorkspaces.get("wks_C")?.parentWorkspaceId, "wks_B");
  assert.equal(childWorkspaceDepth(plan, "wks_C"), 2);
  assert.deepEqual(plan.tabChildren.get("wks_B")!.map((r) => r.agentId), ["g3"]);
});

test("a loop of workspaces is dropped instead of hiding rows", () => {
  const plan = planChildSessions([agent("a1", "wks_A", childOf("b2")), agent("b2", "wks_B", childOf("a1"))]);
  assert.equal(plan.childWorkspaces.size, 0);
  assert.ok(plan.skipped.some((s) => s.reason === "cycle"));
});

test("sidebar order puts each child right after its parent and keeps the rest native", () => {
  const parent: Record<string, string> = { child1: "top2", child2: "top2", grand: "child1" };
  assert.deepEqual(
    orderSidebarRows(["child1", "top1", "top2", "grand", "top3", "child2"], (k) => parent[k] ?? null),
    ["top1", "top2", "child1", "grand", "child2", "top3"],
  );
});

test("a child whose parent row is not in this list keeps its native place", () => {
  assert.deepEqual(
    orderSidebarRows(["a", "orphan", "b"], (k) => (k === "orphan" ? "elsewhere" : null)),
    ["a", "orphan", "b"],
  );
});

test("a loop of rows in one list keeps every row on screen", () => {
  const parent: Record<string, string> = { a: "b", b: "a" };
  const out = orderSidebarRows(["x", "a", "b"], (k) => parent[k] ?? null);
  assert.deepEqual([...out].sort(), ["a", "b", "x"]);
});

// ---------------------------------------------------------------------------
// Stylesheet builder against a fake sidebar list (client/sidebar-child-sessions-web.ts)
// ---------------------------------------------------------------------------


interface FakeEl {
  testId: string | null;
  parentElement: FakeEl | null;
  children: FakeEl[];
  getAttribute(name: string): string | null;
  closest(selector: string): FakeEl | null;
}

function fakeSidebar(listId: string, rowKeys: Array<string | null>) {
  return fakeSidebarLists([[listId, rowKeys]]);
}

/** Several sidebar lists, as Paseo draws them: one per project, plus the pinned list. */
function fakeSidebarLists(spec: Array<[string, Array<string | null>]>) {
  const rows: FakeEl[] = [];
  for (const [listId, rowKeys] of spec) rows.push(...fakeList(listId, rowKeys));
  return { querySelectorAll: () => rows } as unknown as Document;
}

function fakeList(listId: string, rowKeys: Array<string | null>): FakeEl[] {
  const list: FakeEl = {
    testId: listId,
    parentElement: null,
    children: [],
    getAttribute: (n) => (n === "data-testid" ? listId : null),
    closest: () => null,
  };
  const rows: FakeEl[] = [];
  for (const key of rowKeys) {
    const item: FakeEl = { testId: null, parentElement: list, children: [], getAttribute: () => null, closest: () => list };
    list.children.push(item);
    if (!key) continue; // a non-row list child, such as "New workspace"
    const row: FakeEl = {
      testId: `sidebar-workspace-row-${key}`,
      parentElement: item,
      children: [],
      getAttribute: (n) => (n === "data-testid" ? `sidebar-workspace-row-${key}` : null),
      closest: () => list,
    };
    item.children.push(row);
    rows.push(row);
  }
  return rows;
}

const colors = { name: "light", fg: "#111", muted: "#777", extraMuted: "#aaa", border: "#ddd", hover: "#eee", selected: "#ddd", running: "#06f", warning: "#f90" };

test("the stylesheet moves a child workspace row right after its parent row and indents it", () => {
  const plan = planChildSessions([agent("p1", "wks_P"), agent("c2", "wks_C", childOf("p1")), agent("u3", "wks_U")], { serverId: SERVER });
  const doc = fakeSidebar("sidebar-workspace-list-proj", [null, "srv_A:wks_C", "srv_A:wks_U", "srv_A:wks_P"]);
  const out = planSidebarLayout(doc, [{ serverId: SERVER, plan, titles: new Map([["wks_C", "Child"], ["wks_P", "Parent"]]) }], colors, { enabled: true, tabChildren: true, colleagues: true, defaultState: "expanded" });
  const orderOf = (key: string) => Number(out.css.match(new RegExp(`row-${key}"\\]\\)\\{order:(\\d+);`))?.[1]);
  assert.ok(orderOf("srv_A:wks_U") < orderOf("srv_A:wks_P"), "unrelated row keeps its place above the parent");
  assert.equal(orderOf("srv_A:wks_C"), orderOf("srv_A:wks_P") + 1, "child directly after parent");
  assert.match(out.css, /:nth-child\(1\):not\(:has/, "the non-row list child keeps slot 0");
  assert.match(out.css, /row-srv_A:wks_C"\]\)\{position:relative;padding-left:22px;\}/);
  assert.deepEqual(out.nested.map((n) => `${n.title}<-${n.parentTitle}:${n.onScreen}`), ["Child<-Parent:true"]);
});

test("no rules are written for a list where nothing moves", () => {
  const plan = planChildSessions([agent("p1", "wks_P"), agent("c2", "wks_C", childOf("p1"))], { serverId: SERVER });
  const doc = fakeSidebar("sidebar-workspace-list-other", ["srv_A:wks_C"]); // parent row not in this list
  const out = planSidebarLayout(doc, [{ serverId: SERVER, plan, titles: new Map() }], colors, { enabled: true, tabChildren: true, colleagues: true });
  assert.equal(out.cssRules, 0);
  assert.equal(out.nested[0].onScreen, false);
});

test("tab sub-sessions are offered for their workspace row unless turned off", () => {
  const plan = planChildSessions([agent("p1", "wks_P"), agent("c2", "wks_P", childOf("p1"))], { serverId: SERVER });
  const doc = fakeSidebar("sidebar-workspace-list-proj", ["srv_A:wks_P"]);
  const on = planSidebarLayout(doc, [{ serverId: SERVER, plan, titles: new Map() }], colors, { enabled: true, tabChildren: true, colleagues: true, defaultState: "expanded" });
  assert.deepEqual(on.tabBlocks.map((b) => `${b.key}:${b.rows.map((r) => r.agentId)}`), ["srv_A:wks_P:c2"]);
  const off = planSidebarLayout(doc, [{ serverId: SERVER, plan, titles: new Map() }], colors, { enabled: true, tabChildren: false, colleagues: true, defaultState: "expanded" });
  assert.equal(off.tabBlocks.length, 0);
});

test("a child whose parent row is in another list is listed under the parent, not left detached (T-156)", () => {
  // Paseo groups rows by project and keeps pinned rows in their own list; CSS order cannot cross lists.
  const plan = planChildSessions(
    [
      agent("p1", "wks_P"),
      agent("c2", "wks_C", { ...childOf("p1"), title: "Sub", status: "closed" }),
      agent("k3", "wks_K", { labels: { "relation-kind": "colleague", "colleague-of": "p1" }, title: "Reviewer" }),
    ],
    { serverId: SERVER },
  );
  assert.deepEqual(
    plan.childWorkspaces.get("wks_K")!.linkRows.map((r) => [r.agentId, r.workspaceId, r.depth, r.via]),
    [["k3", "wks_K", 1, "colleague-of"]],
  );
  const doc = fakeSidebarLists([
    ["sidebar-pinned-list", ["srv_A:wks_P"]],
    ["sidebar-workspace-list-other-project", ["srv_A:wks_C", "srv_A:wks_K"]],
  ]);
  for (const tabChildren of [true, false]) {
    const out = planSidebarLayout(doc, [{ serverId: SERVER, plan, titles: new Map([["wks_P", "Mother"]]) }], colors, { enabled: true, tabChildren, colleagues: true, defaultState: "expanded" });
    assert.equal(out.cssRules, 0, "nothing is moved across lists");
    assert.deepEqual(
      out.tabBlocks.map((b) => `${b.key}:${b.rows.map((r) => `${r.agentId}@${r.workspaceId}`).join(",")}`),
      ["srv_A:wks_P:c2@wks_C,k3@wks_K"],
      `tabChildren=${tabChildren}`,
    );
    assert.deepEqual(out.nested.map((n) => `${n.workspaceId}:${n.placement}:${n.onScreen}`).sort(), [
      "wks_C:listed:true",
      "wks_K:listed:true",
    ]);
  }
});

test("a child in its parent's list is moved, not also listed (no duplicate row)", () => {
  const plan = planChildSessions([agent("p1", "wks_P"), agent("c2", "wks_C", childOf("p1"))], { serverId: SERVER });
  const doc = fakeSidebar("sidebar-workspace-list-proj", ["srv_A:wks_C", "srv_A:wks_P"]);
  const out = planSidebarLayout(doc, [{ serverId: SERVER, plan, titles: new Map() }], colors, { enabled: true, tabChildren: true, colleagues: true });
  assert.deepEqual(out.tabBlocks, []);
  assert.deepEqual(out.nested.map((n) => n.placement), ["moved"]);
});

test("a child whose parent row is not on screen stays where it is and says so", () => {
  const plan = planChildSessions([agent("p1", "wks_P"), agent("c2", "wks_C", childOf("p1"))], { serverId: SERVER });
  const doc = fakeSidebar("sidebar-workspace-list-other", ["srv_A:wks_C"]);
  const out = planSidebarLayout(doc, [{ serverId: SERVER, plan, titles: new Map() }], colors, { enabled: true, tabChildren: true, colleagues: true });
  assert.deepEqual(out.tabBlocks, []);
  assert.deepEqual(out.nested.map((n) => `${n.placement}:${n.onScreen}`), ["hidden:false"]);
});

test("provider and model metadata propagate from parent and child into tab rows and moved badges", () => {
  const plan = planChildSessions(
    [
      agent("p1", "wks_P", { provider: "antigravity", model: "gemini-4-neon" }),
      agent("t2", "wks_P", {
        labels: { "relation-kind": "colleague", "colleague-of": "p1" },
        provider: "claude",
        model: "claude-opus-5-5",
      }),
      agent("c3", "wks_C", {
        ...childOf("p1"),
        provider: "claude",
        model: "claude-opus-5-5",
      }),
    ],
    { serverId: SERVER },
  );
  const tabRow = plan.tabChildren.get("wks_P")?.[0];
  assert.ok(tabRow);
  assert.equal(tabRow.provider, "claude");
  assert.equal(tabRow.model, "claude-opus-5-5");
  assert.equal(tabRow.parentProvider, "antigravity");
  assert.equal(tabRow.parentModel, "gemini-4-neon");

  const doc = fakeSidebar("sidebar-workspace-list-proj", ["srv_A:wks_C", "srv_A:wks_P"]);
  const out = planSidebarLayout(doc, [{ serverId: SERVER, plan, titles: new Map() }], colors, {
    enabled: true,
    tabChildren: true,
    colleagues: true,
    modelIcons: "always",
    defaultState: "expanded",
  });
  assert.equal(out.nested[0]?.brand, "claude");
  assert.equal(out.nested[0]?.modelSummary, "Claude · Opus 5.5");
  assert.equal(out.nested[0]?.differsFromParent, true);
  assert.equal(out.movedBadges.length, 1);
  assert.equal(out.movedBadges[0]?.workspaceId, "wks_C");
});

test("soft-cleared moved child hides via CSS rule and preserves a restore-only parent tab block", () => {
  const plan = planChildSessions(
    [
      agent("p1", "wks_P", { provider: "antigravity", model: "gemini-4-neon" }),
      agent("c2", "wks_C", { ...childOf("p1"), provider: "claude", model: "claude-opus-5-5" }),
    ],
    { serverId: SERVER },
  );
  const doc = fakeSidebar("sidebar-workspace-list-proj", ["srv_A:wks_C", "srv_A:wks_P"]);
  const out = planSidebarLayout(
    doc,
    [{ serverId: SERVER, plan, titles: new Map([["wks_P", "Parent"], ["wks_C", "Child"]]) }],
    colors,
    { enabled: true, tabChildren: true, colleagues: true, modelIcons: "always", modelBadges: "always", defaultState: "expanded" },
    new Set(),
    {
      dismissedAgentIds: new Set(["c2"]),
      dismissedCountByParentWs: new Map([["wks_P", 1]]),
    },
  );
  assert.match(out.css, /row-srv_A:wks_C"\]\)\{display:none !important;\}/);
  assert.equal(out.movedBadges.length, 0, "hidden moved workspace does not mount overlays");
  assert.equal(out.tabBlocks.length, 1);
  assert.equal(out.tabBlocks[0]!.rows.length, 0);
  assert.equal(out.tabBlocks[0]!.dismissedCount, 1);

  // P2-7: during drag suspend, order/indent rules pause, while soft-cleared rows stay hidden.
  const suspended = planSidebarLayout(
    doc,
    [{ serverId: SERVER, plan, titles: new Map([["wks_P", "Parent"], ["wks_C", "Child"]]) }],
    colors,
    { enabled: true, tabChildren: true, colleagues: true, modelIcons: "always", modelBadges: "always", defaultState: "expanded" },
    new Set(["sidebar-workspace-list-proj"]),
    {
      dismissedAgentIds: new Set(["c2"]),
      dismissedCountByParentWs: new Map([["wks_P", 1]]),
    },
  );
  assert.doesNotMatch(suspended.css, /\{order:\d+;\}/, "drag suspend pauses CSS order rules");
  assert.match(
    suspended.css,
    /row-srv_A:wks_C"\]\)\{display:none !important;\}/,
    "drag suspend keeps soft-cleared moved rows hidden",
  );
});

test("multi-model race contenders nest under launcher when enabled and respect toggle off", () => {
  const agents = [
    agent("p1", "wks_P", { provider: "antigravity", model: "gemini-4-neon" }),
    agent("r2", "wks_R", {
      provider: "claude",
      model: "claude-opus-5-5",
      labels: {
        "relation-kind": "race-contender",
        "race-parent-agent-id": "p1",
        "race-id": "race-123",
        "race-slot": "c1",
      },
    }),
  ];
  const on = planChildSessions(agents, { serverId: SERVER, includeRaceContenders: true });
  assert.deepEqual([...on.childWorkspaces.keys()], ["wks_R"]);
  assert.equal(on.childWorkspaces.get("wks_R")!.linkRows[0]!.isRaceContender, true);

  const off = planChildSessions(agents, { serverId: SERVER, includeRaceContenders: false });
  assert.equal(off.childWorkspaces.size, 0);
});
