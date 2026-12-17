// Claude Code `Workflow` runs, shown live in Paseo (T-160 / D-103).
//
// Paseo 0.16.2 declares a Workflow as one provider subagent and drops the
// `task_progress.workflow_progress` rows Claude Code sends, so the run reads
// "description + spinner" until it ends. This contract is the one view model
// behind the timeline card, the RPC and the agent tool. The server reads
// Claude's own files (see server/claude-workflow-reader.ts); nothing here
// guesses a value it could not read: absent numbers stay null.
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const CLAUDE_WORKFLOW_CARD_KIND = "claude-workflow";
export const CLAUDE_WORKFLOW_CARD_VERSION = 1;
/** A run with no finished file and no file written for this long is shown as stalled. */
export const CLAUDE_WORKFLOW_STALL_MS = 15 * 60_000;
export const CLAUDE_WORKFLOW_POLL_MS = 4_000;

export const ClaudeWorkflowAgentStateSchema = z.enum(["running", "done", "failed", "stopped"]);
export type ClaudeWorkflowAgentState = z.infer<typeof ClaudeWorkflowAgentStateSchema>;

export const ClaudeWorkflowAgentSchema = z.object({
  agentId: z.string(),
  label: z.string(),
  phase: z.string().nullable(),
  state: ClaudeWorkflowAgentStateSchema,
  model: z.string().nullable(),
  /** Context of the agent's latest turn (input + cache + output), as Claude counts it. */
  tokens: z.number().nullable(),
  toolCalls: z.number().nullable(),
  lastTool: z.string().nullable(),
  lastToolSummary: z.string().nullable(),
  startedAtMs: z.number().nullable(),
  lastActivityAtMs: z.number().nullable(),
  durationMs: z.number().nullable(),
  attempt: z.number().nullable(),
  resultPreview: z.string().nullable(),
});
export type ClaudeWorkflowAgent = z.infer<typeof ClaudeWorkflowAgentSchema>;

export const ClaudeWorkflowPhaseStateSchema = z.enum(["pending", "running", "done", "failed"]);
export type ClaudeWorkflowPhaseState = z.infer<typeof ClaudeWorkflowPhaseStateSchema>;

export const ClaudeWorkflowPhaseSchema = z.object({
  index: z.number(),
  title: z.string(),
  detail: z.string().nullable(),
  state: ClaudeWorkflowPhaseStateSchema,
  agents: z.array(ClaudeWorkflowAgentSchema),
});
export type ClaudeWorkflowPhase = z.infer<typeof ClaudeWorkflowPhaseSchema>;

export const ClaudeWorkflowStatusSchema = z.enum([
  "running",
  "stalled",
  "completed",
  "failed",
  "killed",
]);
export type ClaudeWorkflowStatus = z.infer<typeof ClaudeWorkflowStatusSchema>;

export const ClaudeWorkflowRunSchema = z.object({
  runId: z.string(),
  name: z.string().nullable(),
  description: z.string().nullable(),
  status: ClaudeWorkflowStatusSchema,
  /** `final`: read from Claude's finished run file. `live`: assembled from the journal and transcripts. */
  source: z.enum(["live", "final"]),
  startedAtMs: z.number().nullable(),
  endedAtMs: z.number().nullable(),
  lastWriteAtMs: z.number().nullable(),
  totals: z.object({
    agents: z.number(),
    running: z.number(),
    done: z.number(),
    failed: z.number(),
    tokens: z.number().nullable(),
    toolCalls: z.number().nullable(),
  }),
  phases: z.array(ClaudeWorkflowPhaseSchema),
  logs: z.array(z.string()),
  summary: z.string().nullable(),
  resultText: z.string().nullable(),
  error: z.string().nullable(),
  sessionId: z.string(),
  paseoWorkspaceId: z.string().nullable(),
  scriptPath: z.string().nullable(),
  transcriptDir: z.string().nullable(),
});
export type ClaudeWorkflowRun = z.infer<typeof ClaudeWorkflowRunSchema>;

export const ClaudeWorkflowRunBriefSchema = z.object({
  runId: z.string(),
  name: z.string().nullable(),
  status: ClaudeWorkflowStatusSchema,
  agents: z.number(),
  startedAtMs: z.number().nullable(),
  lastWriteAtMs: z.number().nullable(),
  sessionId: z.string(),
});
export type ClaudeWorkflowRunBrief = z.infer<typeof ClaudeWorkflowRunBriefSchema>;

export const ClaudeWorkflowStepSchema = z.object({
  atMs: z.number().nullable(),
  kind: z.enum(["tool", "text"]),
  title: z.string(),
  detail: z.string().nullable(),
});
export type ClaudeWorkflowStep = z.infer<typeof ClaudeWorkflowStepSchema>;

export const inspectClaudeWorkflowRpc = defineRpc({
  name: "finder.inspect_claude_workflow",
  input: z.object({
    action: z.enum(["inspect", "agent_steps", "list_runs"]).default("inspect"),
    /** Paseo agent id of the Claude session that launched the workflow. */
    agentId: z.string().optional(),
    /** Claude session id, when no Paseo agent is known. */
    sessionId: z.string().optional(),
    /** Workflow tool_use id (the timeline card's callId). */
    callId: z.string().optional(),
    runId: z.string().optional(),
    /** For `agent_steps`: the workflow agent's id (journal `agentId`). */
    workflowAgentId: z.string().optional(),
    limit: z.number().int().min(1).max(200).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    action: z.string(),
    message: z.string(),
    run: ClaudeWorkflowRunSchema.nullable(),
    runs: z.array(ClaudeWorkflowRunBriefSchema),
    steps: z.array(ClaudeWorkflowStepSchema),
    durationMs: z.number(),
  }),
});
export type InspectClaudeWorkflowInput = z.input<typeof inspectClaudeWorkflowRpc.input>;
export type InspectClaudeWorkflowOutput = z.infer<typeof inspectClaudeWorkflowRpc.output>;

export const ClaudeWorkflowCardDataSchema = z.object({
  callId: z.string(),
  description: z.string().nullable(),
  toolStatus: z.string().nullable(),
});
export type ClaudeWorkflowCardData = z.infer<typeof ClaudeWorkflowCardDataSchema>;

function readString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Card data for a Claude `Workflow` tool call, or null for anything else.
 *
 * Live, Paseo labels the card `sub_agent` with `subAgentType: "Workflow"`; replay leaves the
 * generic name `Workflow` with an `unknown` detail. A `sub_agent` card of another type
 * (`general-purpose`, `Explore`) is a Task call and is left alone.
 */
export function buildClaudeWorkflowCardData(item: unknown): ClaudeWorkflowCardData | null {
  const record = asRecord(item);
  if (!record || record.type !== "tool_call") return null;
  const callId = readString(record.callId);
  if (!callId) return null;
  const name = readString(record.name);
  const detail = asRecord(record.detail);
  const detailType = readString(detail?.type);
  const subAgentType = readString(detail?.subAgentType);
  const isWorkflow =
    detailType === "sub_agent" ? subAgentType === "Workflow" : name === "Workflow";
  if (!isWorkflow) return null;
  const input = asRecord(detail?.input);
  const description =
    readString(detail?.description) ??
    readString(input?.description) ??
    readString(input?.name) ??
    null;
  return { callId, description, toolStatus: readString(record.status) };
}

export function formatWorkflowTokens(tokens: number | null | undefined): string | null {
  if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens < 0) return null;
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(tokens >= 10_000_000 ? 1 : 2)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(tokens >= 100_000 ? 0 : 1)}k`;
  return String(Math.round(tokens));
}

export function formatWorkflowDuration(ms: number | null | undefined): string | null {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return null;
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

export function isClaudeWorkflowRunActive(status: ClaudeWorkflowStatus | null | undefined): boolean {
  return status === "running";
}
