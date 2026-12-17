/**
 * Agent-side read of "sub-sessions in the sidebar" (T-055): runs the same planner the sidebar
 * uses (`shared/sidebar-child-sessions.ts`) over the daemon's files, so an agent can answer
 * "will this session nest under its parent, and if not, why?" without opening the app.
 *
 *   node --experimental-strip-types --no-warnings --import ./test/register-ts.mjs \
 *     scripts/sidebar-child-sessions-plan.mts [--agent <id or prefix>] [--json] [--no-colleagues] [--no-race]
 *
 * `via` is the signal that linked a child: `parent-label` (native), `colleague-of` (peers
 * review/spawn), `race-parent` (Multi-Model Race contender). `compactModel` is the sidebar
 * capsule text (`formatCompactSidebarModelBadge`).
 *
 * Reads `~/.paseo/agents/<bucket>/*.json` and `~/.paseo/projects/workspaces.json` (PASEO_HOME
 * overrides `~/.paseo`). Read-only. The app reads the live session store instead, which can be
 * a few seconds ahead of these files; Settings -> Plugins -> File Inspector & Finder ->
 * "Sub-sessions in the sidebar" shows the app's own answer.
 * Exit 0 = printed, 2 = `--agent` matched nothing.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  compareSessionBrands,
  type BrandComparisonResult,
} from "../shared/model-brand-icons.ts";
import { initiatingAgent, planChildSessions, type ChildSessionAgent } from "../shared/sidebar-child-sessions.ts";

const args = process.argv.slice(2);
const argValue = (flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const AGENT = argValue("--agent")?.replace(/^#/, "");
const JSON_OUT = args.includes("--json");
/** Same switch as Settings "Also list reviewers a session started" (T-156). */
const INCLUDE_COLLEAGUES = !args.includes("--no-colleagues");
/** Same switch as `planChildSessions({ includeRaceContenders })`. */
const INCLUDE_RACE = !args.includes("--no-race");
const HOME = process.env.PASEO_HOME ?? path.join(os.homedir(), ".paseo");

function readJson(file: string): any {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

const agents: Array<ChildSessionAgent & { serverHint?: string }> = [];
const agentsDir = path.join(HOME, "agents");
for (const bucket of fs.existsSync(agentsDir) ? fs.readdirSync(agentsDir) : []) {
  const dir = path.join(agentsDir, bucket);
  if (!fs.statSync(dir).isDirectory()) continue;
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith(".json")) continue;
    const rec = readJson(path.join(dir, f));
    if (!rec?.id || rec.internal || rec.labels?.["paseo.internal"] === "true") continue;
    const recCfg = rec.config && typeof rec.config === "object" ? rec.config : null;
    const recRt = rec.runtimeInfo && typeof rec.runtimeInfo === "object" ? rec.runtimeInfo : null;
    const recModel =
      (typeof recRt?.model === "string" && recRt.model.trim()) ||
      (typeof recCfg?.model === "string" && recCfg.model.trim()) ||
      (typeof rec.model === "string" && rec.model.trim()) ||
      null;
    agents.push({
      id: rec.id,
      workspaceId: rec.workspaceId ?? null,
      labels: rec.labels ?? null,
      archivedAt: rec.archivedAt ?? (bucket === "archived" ? rec.updatedAt ?? "archived" : null),
      title: rec.title ?? null,
      status: rec.lastStatus ?? null,
      requiresAttention: Boolean(rec.requiresAttention),
      createdAt: rec.createdAt ?? null,
      lastActivityAt: rec.lastActivityAt ?? rec.updatedAt ?? null,
      updatedAt: rec.updatedAt ?? null,
      attentionReason: rec.attentionReason ?? null,
      provider: typeof rec.provider === "string" ? rec.provider : null,
      model: recModel,
    });
  }
}
const workspaces: any[] = readJson(path.join(HOME, "projects", "workspaces.json")) ?? [];
const wsTitle = new Map<string, string>();
const archivedWs: string[] = [];
for (const ws of Array.isArray(workspaces) ? workspaces : []) {
  const id = String(ws.workspaceId ?? ws.id ?? "");
  if (!id) continue;
  const title = String(ws.title ?? "").trim() || (ws.displayName && ws.displayName !== "main" ? String(ws.displayName) : "");
  if (title) wsTitle.set(id, title);
  if (ws.archivedAt && !ws.pinnedAt) archivedWs.push(id);
}

// The files carry no server id of their own; a parent-server label is compared only when the
// whole store agrees on one, which is the single-host case this script is for.
const plan = planChildSessions(agents, {
  archivedWorkspaceIds: archivedWs,
  includeColleagues: INCLUDE_COLLEAGUES,
  includeRaceContenders: INCLUDE_RACE,
});
const byId = new Map(agents.map((a) => [a.id, a]));
const titleOf = (id: string) => byId.get(id)?.title || id.slice(0, 8);
const wsName = (id: string) => wsTitle.get(id) ?? id;

const brandInfo = (
  childProvider?: string | null,
  childModel?: string | null,
  parentProvider?: string | null,
  parentModel?: string | null,
): BrandComparisonResult =>
  compareSessionBrands(
    { provider: childProvider, model: childModel },
    { provider: parentProvider, model: parentModel },
  );

const nested = [...plan.childWorkspaces.values()].map((l) => ({
  workspaceId: l.workspaceId,
  workspace: wsName(l.workspaceId),
  parentWorkspaceId: l.parentWorkspaceId,
  parentWorkspace: wsName(l.parentWorkspaceId),
  sessions: l.linkRows.map((x) => {
    const cmp = brandInfo(x.provider, x.model, x.parentProvider, x.parentModel);
    return {
      agentId: x.agentId,
      title: titleOf(x.agentId),
      parentAgentId: x.parentAgentId,
      via: x.via,
      provider: x.provider ?? null,
      model: x.model ?? null,
      brand: cmp.child.brand,
      modelSummary: cmp.child.summary,
      compactModel: cmp.child.compactModel,
      differsModel: cmp.differsModel,
      differsFromParent: cmp.differsBrand || cmp.differsCompany,
      isTeamMember: Boolean(x.isTeamMember),
      raceId: x.raceId ?? null,
    };
  }),
}));
const tabs = [...plan.tabChildren.entries()].map(([ws, rows]) => ({
  workspaceId: ws,
  workspace: wsName(ws),
  rows: rows.map((r) => {
    const cmp = brandInfo(r.provider, r.model, r.parentProvider, r.parentModel);
    return {
      agentId: r.agentId,
      title: r.title,
      depth: r.depth,
      parentAgentId: r.parentAgentId,
      via: r.via,
      provider: r.provider ?? null,
      model: r.model ?? null,
      brand: cmp.child.brand,
      modelSummary: cmp.child.summary,
      compactModel: cmp.child.compactModel,
      differsModel: cmp.differsModel,
      differsFromParent: cmp.differsBrand || cmp.differsCompany,
      isTeamMember: Boolean(r.isTeamMember),
      raceId: r.raceId ?? null,
    };
  }),
}));
const skipped = plan.skipped.map((s) => ({ ...s, title: titleOf(s.agentId) }));

if (AGENT) {
  const match = agents.find((a) => a.id === AGENT || a.id.startsWith(AGENT));
  if (!match) {
    console.error(`no agent matches ${AGENT}`);
    process.exit(2);
  }
  const initiator = initiatingAgent(match);
  const parentId = initiator?.id ?? "";
  const asNested = nested.find((n) => n.sessions.some((s) => s.agentId === match.id));
  const asTab = tabs.find((t) => t.rows.some((r) => r.agentId === match.id));
  const skip = skipped.find((s) => s.agentId === match.id);
  const verdict = asNested
    ? { placement: "nested-workspace", under: asNested.parentWorkspace, parentWorkspaceId: asNested.parentWorkspaceId }
    : asTab
      ? { placement: "tab-row", under: asTab.workspace, workspaceId: asTab.workspaceId }
      : skip
        ? { placement: "top-level", reason: skip.reason }
        : match.archivedAt
          ? { placement: "hidden", reason: "archived (cleared)" }
          : { placement: "top-level", reason: parentId ? "parent row hidden" : "not started by a session (no parent label or colleague-of)" };
  const out = {
    agentId: match.id,
    title: match.title,
    workspaceId: match.workspaceId,
    parentAgentId: parentId || null,
    via: initiator?.via ?? null,
    ...verdict,
  };
  console.log(JSON_OUT ? JSON.stringify(out, null, 2) : Object.entries(out).map(([k, v]) => `${k}: ${v}`).join("\n"));
  process.exit(0);
}

if (JSON_OUT) {
  console.log(JSON.stringify({ nested, tabs, skipped }, null, 2));
} else {
  console.log(`Nested workspaces (${nested.length})  [* = model differs from parent]`);
  for (const n of nested) {
    const tags = n.sessions
      .map((s) => `${s.agentId.slice(0, 8)}:${s.compactModel || s.modelSummary}${s.differsModel ? " *" : ""} via ${s.via}`)
      .join(", ");
    console.log(`  ${n.workspace}  <-  ${n.parentWorkspace}  [${tags}]`);
  }
  console.log(`Tab sub-sessions (${tabs.reduce((a, t) => a + t.rows.length, 0)} in ${tabs.length} workspaces)`);
  for (const t of tabs) {
    for (const r of t.rows) {
      console.log(`  ${t.workspace}  ${"  ".repeat(r.depth - 1)}└ [${r.compactModel || r.modelSummary}${r.differsModel ? " *" : ""}] ${r.title} #${r.agentId.slice(0, 8)} via ${r.via}`);
    }
  }
  console.log(`Started by a session but kept at top level (${skipped.length})`);
  for (const s of skipped) console.log(`  ${s.title} #${s.agentId.slice(0, 8)}: ${s.reason}`);
}
