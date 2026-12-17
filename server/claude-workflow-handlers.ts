// RPC `finder.inspect_claude_workflow` and agent tool `finder_inspect_claude_workflow` (T-160).
import type {
  InspectClaudeWorkflowInput,
  InspectClaudeWorkflowOutput,
} from "../shared/claude-workflow-contracts";
import {
  buildClaudeWorkflowRun,
  defaultClaudeWorkflowRoots,
  isSafeId,
  listClaudeWorkflowRuns,
  locateClaudeSession,
  readWorkflowAgentSteps,
  resolvePaseoAgent,
  resolveRunIdForCall,
  type ClaudeWorkflowRoots,
} from "./claude-workflow-reader";

function empty(action: string, message: string, startedAt: number): InspectClaudeWorkflowOutput {
  return {
    ok: false,
    action,
    message,
    run: null,
    runs: [],
    steps: [],
    durationMs: Date.now() - startedAt,
  };
}

export function handleInspectClaudeWorkflow(
  rawInput: InspectClaudeWorkflowInput,
  roots: ClaudeWorkflowRoots = defaultClaudeWorkflowRoots(),
): InspectClaudeWorkflowOutput {
  const startedAt = Date.now();
  const action = rawInput.action ?? "inspect";
  try {
    let sessionId = rawInput.sessionId?.trim() || null;
    let workspaceId: string | null = null;
    const agentId = rawInput.agentId?.trim() || null;
    if (!sessionId && agentId) {
      if (!isSafeId(agentId)) return empty(action, "agentId has unexpected characters", startedAt);
      const agent = resolvePaseoAgent(agentId, roots);
      if (!agent) return empty(action, `No Paseo agent record with a session id for ${agentId}`, startedAt);
      if (agent.provider && agent.provider !== "claude") {
        return empty(action, `Agent ${agentId} runs ${agent.provider}, not Claude`, startedAt);
      }
      sessionId = agent.sessionId;
      workspaceId = agent.workspaceId;
    }
    if (!sessionId) return empty(action, "Give agentId or sessionId", startedAt);
    if (!isSafeId(sessionId)) return empty(action, "sessionId has unexpected characters", startedAt);
    const session = locateClaudeSession(sessionId, roots);
    if (!session) return empty(action, `No Claude transcript found for session ${sessionId}`, startedAt);

    if (action === "list_runs") {
      const runs = listClaudeWorkflowRuns(sessionId, session.sessionDir, roots).slice(0, rawInput.limit ?? 50);
      return {
        ok: true,
        action,
        message: `${runs.length} workflow run(s) in session ${sessionId}`,
        run: null,
        runs,
        steps: [],
        durationMs: Date.now() - startedAt,
      };
    }

    let runId = rawInput.runId?.trim() || null;
    const callId = rawInput.callId?.trim() || null;
    if (!runId && callId) {
      if (!isSafeId(callId)) return empty(action, "callId has unexpected characters", startedAt);
      runId = resolveRunIdForCall(session.transcriptPath, callId);
      if (!runId) {
        return empty(action, `The launch result of Workflow call ${callId} is not in the transcript yet`, startedAt);
      }
    }
    if (!runId) return empty(action, "Give callId or runId", startedAt);
    if (!isSafeId(runId)) return empty(action, "runId has unexpected characters", startedAt);

    if (action === "agent_steps") {
      const workflowAgentId = rawInput.workflowAgentId?.trim() || null;
      if (!workflowAgentId || !isSafeId(workflowAgentId)) {
        return empty(action, "Give workflowAgentId (the journal agentId)", startedAt);
      }
      const steps = readWorkflowAgentSteps(session.sessionDir, runId, workflowAgentId, rawInput.limit ?? 20);
      return {
        ok: true,
        action,
        message: `${steps.length} recent step(s) of ${workflowAgentId}`,
        run: null,
        runs: [],
        steps,
        durationMs: Date.now() - startedAt,
      };
    }

    const run = buildClaudeWorkflowRun({
      sessionId,
      sessionDir: session.sessionDir,
      runId,
      paseoWorkspaceId: workspaceId,
      roots,
    });
    if (!run) return empty(action, `Run ${runId} has no files yet`, startedAt);
    const t = run.totals;
    return {
      ok: true,
      action,
      message: `${run.name ?? runId}: ${run.status}, ${t.agents} agent(s), ${t.running} running, ${t.done} done, ${t.failed} failed`,
      run,
      runs: [],
      steps: [],
      durationMs: Date.now() - startedAt,
    };
  } catch (error) {
    return empty(action, error instanceof Error ? error.message : String(error), startedAt);
  }
}
