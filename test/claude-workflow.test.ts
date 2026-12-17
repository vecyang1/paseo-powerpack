// T-160: Claude Workflow progress read from Claude's own files.
// Fixtures copy the shapes measured on disk 2026-11-20 (64 journals, 63 finished runs):
// journal types launched/started/result/failed, final status completed/killed, row states
// done/error/progress, and per-agent tokens = latest turn context.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, test } from "node:test";
import {
  buildClaudeWorkflowCardData,
  formatWorkflowDuration,
  formatWorkflowTokens,
} from "../shared/claude-workflow-contracts";
import { handleInspectClaudeWorkflow } from "../server/claude-workflow-handlers";
import {
  buildPhases,
  maskSecretAssignments,
  resetClaudeWorkflowReaderCaches,
  summarizeToolInput,
  type ClaudeWorkflowRoots,
} from "../server/claude-workflow-reader";
import { parseWorkflowScriptMeta } from "../server/claude-workflow-script-meta";

const SESSION = "23dcf112-f384-4e49-9f5f-2db46feffb3a";
const AGENT = "a971853b-13aa-46dc-8c77-e7fee1001fb9";
const CALL = "toolu_01WorkflowCallAAAAAAAAAA";
const RUN = "wf_93c71136-606";

interface Fixture {
  root: string;
  roots: ClaudeWorkflowRoots;
  sessionDir: string;
  runDir: string;
  transcript: string;
  clock: { now: number };
}

function line(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

function assistantTurn(at: string, tools: Array<{ name: string; input: Record<string, unknown> }>, usage: Record<string, number> | null, text?: string) {
  return line({
    type: "assistant",
    timestamp: at,
    message: {
      id: `msg_${at}`,
      model: "claude-opus-5-5",
      ...(usage ? { usage } : {}),
      content: [
        ...(text ? [{ type: "text", text }] : []),
        ...tools.map((t, i) => ({ type: "tool_use", id: `tu_${at}_${i}`, name: t.name, input: t.input })),
      ],
    },
  });
}

function makeFixture(): Fixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "claude-wf-"));
  const claudeHome = path.join(root, "claude");
  const paseoHome = path.join(root, "paseo");
  const project = path.join(claudeHome, "projects", "-Users-x-world-inspire-page-kit");
  const sessionDir = path.join(project, SESSION);
  const runDir = path.join(sessionDir, "subagents", "workflows", RUN);
  fs.mkdirSync(runDir, { recursive: true });
  fs.mkdirSync(path.join(sessionDir, "workflows", "scripts"), { recursive: true });
  fs.mkdirSync(path.join(paseoHome, "agents", "Users-x-world-inspire-page-kit"), { recursive: true });
  fs.writeFileSync(
    path.join(paseoHome, "agents", "Users-x-world-inspire-page-kit", `${AGENT}.json`),
    JSON.stringify({
      id: AGENT,
      provider: "claude",
      workspaceId: "wks_c061d59bafed0ee1",
      persistence: { provider: "claude", sessionId: SESSION },
    }),
  );
  const transcript = path.join(project, `${SESSION}.jsonl`);
  fs.writeFileSync(
    transcript,
    line({ type: "assistant", message: { content: [{ type: "tool_use", id: CALL, name: "Workflow", input: { script: "…" } }] } }) +
      line({
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: CALL,
              content: [{ type: "text", text: `Workflow launched in background.\nTranscript dir: ${runDir}\nRun ID: ${RUN}\nTo resume…` }],
            },
          ],
        },
      }),
  );
  fs.writeFileSync(
    path.join(sessionDir, "workflows", "scripts", `deal-desk-hardening-${RUN}.js`),
    [
      "// header comment",
      "export const meta = {",
      "  name: 'deal-desk-hardening',",
      '  description: "Deal Desk post-live hardening: tick budgets, read-path cuts",',
      "  phases: [",
      "    { title: 'Harden', detail: `H1 tick budgets, H2 read-path, H3 discover + UX` },",
      "    { title: 'Review', detail: 'adversarial verify' }, // trailing comment",
      "  ],",
      "}",
      "const x = await agent('ignored', { phase: 'Harden' })",
    ].join("\n"),
  );
  const clock = { now: Date.parse("2026-11-20T01:00:00.000Z") };
  return {
    root,
    sessionDir,
    runDir,
    transcript,
    clock,
    roots: { claudeHomes: [claudeHome], paseoHome, now: () => clock.now },
  };
}

function writeLiveRun(fx: Fixture): void {
  fs.writeFileSync(
    path.join(fx.runDir, "journal.jsonl"),
    line({ type: "launched" }) +
      line({ type: "started", key: "v2:a", agentId: "ad60c0fc109323f84", label: "H1 tick budgets", phase: "Harden" }) +
      line({ type: "started", key: "v2:b", agentId: "a59c6e1ec057c908b", label: "H2 read-path query counts", phase: "Harden" }) +
      line({ type: "started", key: "v2:c", agentId: "a10dbe9db6d694e25", label: "H3 discover + UX", phase: "Harden" }) +
      line({ type: "result", key: "v2:b", agentId: "a59c6e1ec057c908b", result: { lane: "h2", status: "done", summary: "Detail panel now runs 3 queries" } }) +
      line({ type: "failed", key: "v2:c", agentId: "a10dbe9db6d694e25" }),
  );
  for (const id of ["ad60c0fc109323f84", "a59c6e1ec057c908b", "a10dbe9db6d694e25"]) {
    fs.writeFileSync(
      path.join(fx.runDir, `agent-${id}.meta.json`),
      JSON.stringify({ agentType: "workflow-subagent", model: "claude-opus-5-5", workflowPhase: "Harden" }),
    );
  }
  fs.writeFileSync(
    path.join(fx.runDir, "agent-ad60c0fc109323f84.jsonl"),
    line({ type: "user", timestamp: "2026-11-20T00:41:06.381Z", message: { content: "You are lane H1" } }) +
      assistantTurn("2026-11-20T00:42:00.000Z", [{ name: "Read", input: { file_path: "/repo/src/tick.js" } }], {
        input_tokens: 2,
        cache_creation_input_tokens: 1000,
        cache_read_input_tokens: 300000,
        output_tokens: 500,
      }) +
      assistantTurn(
        "2026-11-20T00:58:27.701Z",
        [{ name: "Bash", input: { command: "cd /repo && API_TOKEN=abc123 npm test" } }],
        { input_tokens: 2, cache_creation_input_tokens: 1476, cache_read_input_tokens: 310098, output_tokens: 1037 },
        "Running the suite.\nSecond line of detail",
      ),
  );
  fs.writeFileSync(
    path.join(fx.runDir, "agent-a59c6e1ec057c908b.jsonl"),
    assistantTurn("2026-11-20T00:50:00.000Z", [{ name: "StructuredOutput", input: { lane: "h2", status: "done", summary: "3 queries" } }], {
      input_tokens: 2,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 200000,
      output_tokens: 100,
    }),
  );
  // a10dbe9…: no transcript at all — its numbers must read as unknown, not zero.
}

beforeEach(() => resetClaudeWorkflowReaderCaches());

test("card data matches only Claude Workflow calls", () => {
  assert.deepEqual(
    buildClaudeWorkflowCardData({
      type: "tool_call",
      callId: CALL,
      name: "Workflow",
      status: "completed",
      detail: { type: "sub_agent", subAgentType: "Workflow", description: "Deal Desk post-live hardening" },
    }),
    { callId: CALL, description: "Deal Desk post-live hardening", toolStatus: "completed" },
  );
  // Replay leaves the generic detail.
  assert.equal(
    buildClaudeWorkflowCardData({ type: "tool_call", callId: CALL, name: "Workflow", status: "completed", detail: { type: "unknown", input: {}, output: null } })?.callId,
    CALL,
  );
  // A Task subagent card is not a workflow, even though it is a sub_agent card.
  assert.equal(
    buildClaudeWorkflowCardData({ type: "tool_call", callId: "t1", name: "Agent", status: "running", detail: { type: "sub_agent", subAgentType: "general-purpose" } }),
    null,
  );
  assert.equal(buildClaudeWorkflowCardData({ type: "tool_call", callId: "t2", name: "Bash", detail: { type: "shell" } }), null);
  assert.equal(buildClaudeWorkflowCardData({ type: "assistant_message", text: "Workflow" }), null);
});

test("script meta parses a pure literal and refuses interpolation", () => {
  const meta = parseWorkflowScriptMeta(
    "export const meta = { name: 'a', description: \"b \\\"q\\\"\", phases: [{ title: 'P1', detail: `d1` }, { title: 'P2' },], }",
  );
  assert.deepEqual(meta, {
    name: "a",
    description: 'b "q"',
    phases: [
      { title: "P1", detail: "d1" },
      { title: "P2", detail: null },
    ],
  });
  assert.equal(parseWorkflowScriptMeta("export const meta = { name: `x${y}` }"), null);
  assert.equal(parseWorkflowScriptMeta("export const meta = { name: compute() }"), null);
  assert.equal(parseWorkflowScriptMeta("const nothing = 1"), null);
});

test("live run: phases, per-agent state, tokens, tool calls and last tool", () => {
  const fx = makeFixture();
  writeLiveRun(fx);
  const out = handleInspectClaudeWorkflow({ action: "inspect", agentId: AGENT, callId: CALL }, fx.roots);
  assert.equal(out.ok, true, out.message);
  const run = out.run!;
  assert.equal(run.runId, RUN);
  assert.equal(run.source, "live");
  assert.equal(run.status, "running");
  assert.equal(run.name, "deal-desk-hardening");
  assert.equal(run.paseoWorkspaceId, "wks_c061d59bafed0ee1");
  assert.deepEqual(
    run.phases.map((p) => [p.title, p.detail, p.state, p.agents.length]),
    [
      ["Harden", "H1 tick budgets, H2 read-path, H3 discover + UX", "running", 3],
      ["Review", "adversarial verify", "pending", 0],
    ],
  );
  const [h1, h2, h3] = run.phases[0]!.agents;
  assert.equal(h1!.label, "H1 tick budgets");
  assert.equal(h1!.state, "running");
  assert.equal(h1!.toolCalls, 2);
  assert.equal(h1!.tokens, 2 + 1476 + 310098 + 1037);
  assert.equal(h1!.lastTool, "Bash");
  assert.equal(h1!.lastToolSummary, "API_TOKEN=… npm test");
  assert.equal(h1!.model, "claude-opus-5-5");
  assert.equal(h2!.state, "done");
  assert.equal(h2!.resultPreview, "done: Detail panel now runs 3 queries");
  assert.equal(h3!.state, "failed");
  // No transcript: unknown, never a confident zero.
  assert.equal(h3!.toolCalls, null);
  assert.equal(h3!.tokens, null);
  assert.equal(h3!.model, "claude-opus-5-5");
  assert.deepEqual(run.totals, {
    agents: 3,
    running: 1,
    done: 1,
    failed: 1,
    tokens: h1!.tokens! + h2!.tokens!,
    toolCalls: 3,
  });
});

test("transcripts are read incrementally and a partial line waits for its newline", () => {
  const fx = makeFixture();
  writeLiveRun(fx);
  const file = path.join(fx.runDir, "agent-ad60c0fc109323f84.jsonl");
  const first = handleInspectClaudeWorkflow({ agentId: AGENT, callId: CALL }, fx.roots).run!;
  assert.equal(first.phases[0]!.agents[0]!.toolCalls, 2);
  const next = assistantTurn("2026-11-20T00:59:00.000Z", [{ name: "Grep", input: { pattern: "subrequest" } }], {
    input_tokens: 1,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 320000,
    output_tokens: 10,
  });
  fs.appendFileSync(file, next.slice(0, 40));
  assert.equal(handleInspectClaudeWorkflow({ agentId: AGENT, callId: CALL }, fx.roots).run!.phases[0]!.agents[0]!.toolCalls, 2);
  fs.appendFileSync(file, next.slice(40));
  const after = handleInspectClaudeWorkflow({ agentId: AGENT, callId: CALL }, fx.roots).run!.phases[0]!.agents[0]!;
  assert.equal(after.toolCalls, 3);
  assert.equal(after.lastTool, "Grep");
  assert.equal(after.tokens, 320011);
  // A replaced transcript is rescanned from zero, not added on top.
  fs.writeFileSync(file, assistantTurn("2026-11-20T01:00:00.000Z", [{ name: "Read", input: { file_path: "/a" } }], null));
  const replaced = handleInspectClaudeWorkflow({ agentId: AGENT, callId: CALL }, fx.roots).run!.phases[0]!.agents[0]!;
  assert.equal(replaced.toolCalls, 1);
  assert.equal(replaced.tokens, null);
});

test("a quiet run is stalled, not failed", () => {
  const fx = makeFixture();
  writeLiveRun(fx);
  fx.clock.now = Date.now() + 16 * 60_000;
  const run = handleInspectClaudeWorkflow({ agentId: AGENT, callId: CALL }, fx.roots).run!;
  assert.equal(run.status, "stalled");
  fx.clock.now = Date.now() + 60_000;
  resetClaudeWorkflowReaderCaches();
  assert.equal(handleInspectClaudeWorkflow({ agentId: AGENT, callId: CALL }, fx.roots).run!.status, "running");
});

test("finished run file wins: completed totals, logs, result; killed rows read as stopped", () => {
  const fx = makeFixture();
  writeLiveRun(fx);
  const finalFile = path.join(fx.sessionDir, "workflows", `${RUN}.json`);
  const row = (index: number, label: string, state: string, extra: Record<string, unknown> = {}) => ({
    type: "workflow_agent",
    index,
    label,
    phaseIndex: 1,
    phaseTitle: "Harden",
    agentId: `a${index}`,
    model: "claude-opus-5-5",
    state,
    startedAt: 1795119066947,
    attempt: 1,
    lastToolName: "StructuredOutput",
    lastToolSummary: "h1",
    lastProgressAt: 1795121798121,
    tokens: 552024,
    toolCalls: 138,
    durationMs: 2731173,
    resultPreview: '{"lane":"h1","status":"done"}',
    ...extra,
  });
  fs.writeFileSync(
    finalFile,
    JSON.stringify({
      runId: RUN,
      status: "completed",
      summary: "Deal Desk post-live hardening",
      workflowName: "deal-desk-hardening",
      startTime: 1795119066822,
      timestamp: "2026-11-19T23:52:10.581Z",
      durationMs: 13263704,
      phases: [{ title: "Harden", detail: "H1-H3" }, { title: "Review", detail: "verify" }],
      workflowProgress: [{ type: "workflow_phase", index: 1, title: "Harden" }, row(1, "H1", "done"), row(2, "H2", "error")],
      logs: ["H1 and H2 done"],
      totalTokens: 1104048,
      totalToolCalls: 276,
      result: { lane: "fix", status: "done" },
    }),
  );
  const run = handleInspectClaudeWorkflow({ agentId: AGENT, callId: CALL }, fx.roots).run!;
  assert.equal(run.source, "final");
  assert.equal(run.status, "completed");
  assert.equal(run.totals.tokens, 1104048);
  assert.equal(run.totals.toolCalls, 276);
  assert.deepEqual(run.logs, ["H1 and H2 done"]);
  assert.match(run.resultText ?? "", /"lane": "fix"/);
  assert.deepEqual(run.phases.map((p) => [p.title, p.state]), [["Harden", "failed"], ["Review", "pending"]]);
  assert.deepEqual(run.phases[0]!.agents.map((a) => a.state), ["done", "failed"]);

  const killed = JSON.parse(fs.readFileSync(finalFile, "utf8"));
  killed.status = "killed";
  killed.workflowProgress = [row(1, "H1", "progress")];
  fs.writeFileSync(finalFile, JSON.stringify(killed));
  fs.utimesSync(finalFile, new Date(), new Date(Date.now() + 5000));
  const killedRun = handleInspectClaudeWorkflow({ agentId: AGENT, runId: RUN }, fx.roots).run!;
  assert.equal(killedRun.status, "killed");
  assert.equal(killedRun.phases[0]!.agents[0]!.state, "stopped");
});

test("list_runs, agent_steps and refusals", () => {
  const fx = makeFixture();
  writeLiveRun(fx);
  const list = handleInspectClaudeWorkflow({ action: "list_runs", agentId: AGENT }, fx.roots);
  assert.equal(list.ok, true);
  assert.deepEqual(list.runs.map((r) => [r.runId, r.name, r.agents]), [[RUN, "deal-desk-hardening", 3]]);

  const steps = handleInspectClaudeWorkflow(
    { action: "agent_steps", agentId: AGENT, runId: RUN, workflowAgentId: "ad60c0fc109323f84" },
    fx.roots,
  );
  assert.equal(steps.ok, true);
  assert.deepEqual(
    steps.steps.map((s) => [s.kind, s.title, s.detail]),
    [
      ["tool", "Read", "/repo/src/tick.js"],
      ["text", "Running the suite.", "Second line of detail"],
      ["tool", "Bash", "API_TOKEN=… npm test"],
    ],
  );

  const pending = handleInspectClaudeWorkflow({ agentId: AGENT, callId: "toolu_not_launched_yet" }, fx.roots);
  assert.equal(pending.ok, false);
  assert.match(pending.message, /not in the transcript yet/);
  // Ids reach file paths, so anything but [A-Za-z0-9_-] is refused before any read.
  assert.match(handleInspectClaudeWorkflow({ agentId: AGENT, runId: "../../etc" }, fx.roots).message, /unexpected characters/);
  assert.match(
    handleInspectClaudeWorkflow({ action: "agent_steps", agentId: AGENT, runId: RUN, workflowAgentId: "../x" }, fx.roots).message,
    /Give workflowAgentId/,
  );
  assert.match(handleInspectClaudeWorkflow({ agentId: "../agents", callId: CALL }, fx.roots).message, /unexpected characters/);
  assert.match(handleInspectClaudeWorkflow({ agentId: "missing-agent", callId: CALL }, fx.roots).message, /No Paseo agent/);
});

test("a run id that appears in the transcript later is found on the next poll", () => {
  const fx = makeFixture();
  const laterCall = "toolu_02LaterWorkflow";
  assert.equal(handleInspectClaudeWorkflow({ agentId: AGENT, callId: laterCall }, fx.roots).ok, false);
  fs.mkdirSync(path.join(fx.sessionDir, "subagents", "workflows", "wf_later-001"), { recursive: true });
  fs.appendFileSync(
    fx.transcript,
    line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: laterCall, content: "Run ID: wf_later-001\n" }] } }),
  );
  const out = handleInspectClaudeWorkflow({ agentId: AGENT, callId: laterCall }, fx.roots);
  assert.equal(out.ok, true, out.message);
  assert.equal(out.run!.runId, "wf_later-001");
});

test("helpers: masking, summaries, phase order, formatting", () => {
  assert.equal(maskSecretAssignments("OPENAI_API_KEY=sk-1 X=1 password='p w'"), "OPENAI_API_KEY=… X=1 password=…");
  assert.equal(summarizeToolInput("Read", { file_path: "/a/b.ts" }, "/Users/me"), "/a/b.ts");
  assert.equal(summarizeToolInput("Read", { file_path: "/Users/me/repo/b.ts" }, "/Users/me"), "~/repo/b.ts");
  assert.equal(
    summarizeToolInput("Bash", { command: 'cd "/Users/me/repo x" && python3 - <<\'EOF\'' }, "/Users/me"),
    "python3 - <<'EOF'",
  );
  assert.equal(summarizeToolInput("Bash", { command: "cd /Users/me/repo; npm test" }, "/Users/me"), "npm test");
  // A bare cd is the whole command, so it stays.
  assert.equal(summarizeToolInput("Bash", { command: "cd /Users/me/repo" }, "/Users/me"), "cd ~/repo");
  // Only Bash commands lose their cd prefix.
  assert.equal(summarizeToolInput("Grep", { pattern: "cd x && y" }, "/Users/me"), "cd x && y");
  assert.equal(summarizeToolInput("Unknown", { foo: "  spaced\n text " }), "spaced text");
  assert.equal(summarizeToolInput("Bash", null), null);
  const agent = (label: string, phase: string | null, state: "running" | "done") => ({
    agentId: label,
    label,
    phase,
    state,
    model: null,
    tokens: null,
    toolCalls: null,
    lastTool: null,
    lastToolSummary: null,
    startedAtMs: null,
    lastActivityAtMs: null,
    durationMs: null,
    attempt: null,
    resultPreview: null,
  });
  // Unplanned phases follow planned ones; agents without a phase stay visible.
  assert.deepEqual(
    buildPhases([{ title: "A", detail: null }], [agent("x", "B", "done"), agent("y", null, "running"), agent("z", "A", "done")]).map(
      (p) => [p.title, p.state, p.agents.map((a) => a.label)],
    ),
    [
      ["A", "done", ["z"]],
      ["B", "done", ["x"]],
      ["", "running", ["y"]],
    ],
  );
  assert.equal(formatWorkflowTokens(623_400), "623k");
  assert.equal(formatWorkflowTokens(10_837_834), "10.8M");
  assert.equal(formatWorkflowTokens(null), null);
  assert.equal(formatWorkflowDuration(13_263_704), "3h 41m");
  assert.equal(formatWorkflowDuration(65_000), "1m 5s");
});
