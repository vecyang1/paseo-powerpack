// Reads a Claude Code `Workflow` run from Claude's own files (T-160 / D-103).
//
// Files per Claude session dir `<claudeHome>/projects/<cwd-slug>/<sessionId>/`:
//   workflows/scripts/<name>-<runId>.js        meta: name, description, planned phases
//   subagents/workflows/<runId>/journal.jsonl  launched / started / result / failed
//   subagents/workflows/<runId>/agent-<id>.*   per-agent meta + append-only transcript
//   workflows/<runId>.json                     finished run (status, rows, logs, totals)
// and the parent transcript `<sessionId>.jsonl`, whose Workflow tool_result names the run id.
//
// Transcripts only grow, so each one is read from where the previous poll stopped.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  CLAUDE_WORKFLOW_STALL_MS,
  type ClaudeWorkflowAgent,
  type ClaudeWorkflowAgentState,
  type ClaudeWorkflowPhase,
  type ClaudeWorkflowPhaseState,
  type ClaudeWorkflowRun,
  type ClaudeWorkflowRunBrief,
  type ClaudeWorkflowStatus,
  type ClaudeWorkflowStep,
} from "../shared/claude-workflow-contracts";
import { parseWorkflowScriptMeta, type WorkflowScriptMeta } from "./claude-workflow-script-meta";
import { peekCachedAgentByIdSync } from "./agent-index-cache";

export interface ClaudeWorkflowRoots {
  claudeHomes: string[];
  paseoHome: string;
  now: () => number;
}

export function defaultClaudeWorkflowRoots(): ClaudeWorkflowRoots {
  const home = os.homedir();
  const claudeHomes = [process.env.CLAUDE_CONFIG_DIR, path.join(home, ".claude")]
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .filter((v, i, all) => all.indexOf(v) === i);
  return {
    claudeHomes,
    paseoHome: process.env.PASEO_HOME || path.join(home, ".paseo"),
    now: () => Date.now(),
  };
}

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
export function isSafeId(value: string | null | undefined): value is string {
  return typeof value === "string" && SAFE_ID.test(value);
}

const RUN_ID_PATTERN = /(?:^|\n)Run ID:\s*(wf_[A-Za-z0-9-]+)/u;
const CHUNK_BYTES = 8 * 1024 * 1024;
const RESULT_PREVIEW_CHARS = 600;
const RESULT_TEXT_CHARS = 8000;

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
function readNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
function parseTimestamp(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}
function statOrNull(file: string): fs.Stats | null {
  try {
    return fs.statSync(file);
  } catch {
    return null;
  }
}
function readJsonOrNull(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}
function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
function oneLine(text: string, max: number): string {
  return truncate(text.replace(/\s+/g, " ").trim(), max);
}

/** Masks `NAME=value` where NAME looks like a credential, so a summary never carries one. */
export function maskSecretAssignments(text: string): string {
  return text.replace(
    /\b([A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASS|AUTH)[A-Z0-9_]*)=("[^"]*"|'[^']*'|\S+)/gi,
    "$1=…",
  );
}

const TOOL_INPUT_FIELDS: Record<string, string[]> = {
  Bash: ["command"],
  Read: ["file_path"],
  Write: ["file_path"],
  Edit: ["file_path"],
  MultiEdit: ["file_path"],
  NotebookEdit: ["notebook_path"],
  Grep: ["pattern"],
  Glob: ["pattern"],
  WebFetch: ["url"],
  WebSearch: ["query"],
  ToolSearch: ["query"],
  Agent: ["description"],
  Task: ["description"],
  Skill: ["skill"],
  StructuredOutput: ["summary", "status", "lane"],
};

/** `/Users/me/x` -> `~/x`, so a summary shows the part of a path that differs. */
export function compactHomePaths(text: string, home: string = os.homedir()): string {
  if (!home || home === "/") return text;
  return text.split(`${home}/`).join("~/").split(`"${home}"`).join('"~"');
}

/** Agents prefix nearly every command with `cd <their cwd> &&`; the command is what follows. */
export function stripLeadingCd(command: string): string {
  return command.replace(/^\s*cd\s+("[^"]*"|'[^']*'|[^\s;&|]+)\s*(?:&&|;)\s*/, "");
}

export function summarizeToolInput(name: string, input: unknown, home: string = os.homedir()): string | null {
  const record = asRecord(input);
  if (!record) return null;
  const tidy = (value: string) => {
    const command = name === "Bash" ? stripLeadingCd(value) || value : value;
    return oneLine(compactHomePaths(maskSecretAssignments(command), home), 140);
  };
  const preferred = TOOL_INPUT_FIELDS[name] ?? [];
  for (const key of preferred) {
    const value = readString(record[key]);
    if (value) return tidy(value);
  }
  for (const value of Object.values(record)) {
    const text = readString(value);
    if (text) return tidy(text);
  }
  return null;
}

// ---------------------------------------------------------------- resolution

const paseoAgentCache = new Map<string, { at: number; value: PaseoAgentFacts | null }>();
export interface PaseoAgentFacts {
  sessionId: string;
  workspaceId: string | null;
  provider: string | null;
}

export function resolvePaseoAgent(agentId: string, roots: ClaudeWorkflowRoots): PaseoAgentFacts | null {
  if (!isSafeId(agentId)) return null;
  const cached = paseoAgentCache.get(agentId);
  if (cached && roots.now() - cached.at < 30_000) return cached.value;
  let value: PaseoAgentFacts | null = null;
  const agentsDir = path.join(roots.paseoHome, "agents");
  const warmHit = peekCachedAgentByIdSync(agentsDir, agentId, 30_000);
  if (warmHit && warmHit.providerSessionId) {
    value = {
      sessionId: warmHit.sessionId ?? warmHit.providerSessionId,
      workspaceId: warmHit.workspaceId,
      provider: warmHit.provider || null,
    };
    paseoAgentCache.set(agentId, { at: roots.now(), value });
    return value;
  }
  let dirs: string[] = [];
  try {
    dirs = fs.readdirSync(agentsDir);
  } catch {
    dirs = [];
  }
  for (const dir of dirs) {
    const record = asRecord(readJsonOrNull(path.join(agentsDir, dir, `${agentId}.json`)));
    if (!record) continue;
    const persistence = asRecord(record.persistence);
    const runtime = asRecord(record.runtimeInfo);
    const sessionId = readString(persistence?.sessionId) ?? readString(runtime?.sessionId);
    if (!sessionId) break;
    value = {
      sessionId,
      workspaceId: readString(record.workspaceId),
      provider: readString(record.provider),
    };
    break;
  }
  paseoAgentCache.set(agentId, { at: roots.now(), value });
  return value;
}

export interface ClaudeSessionLocation {
  sessionId: string;
  transcriptPath: string;
  sessionDir: string;
}
const sessionLocationCache = new Map<string, ClaudeSessionLocation>();

export function locateClaudeSession(sessionId: string, roots: ClaudeWorkflowRoots): ClaudeSessionLocation | null {
  if (!isSafeId(sessionId)) return null;
  const cached = sessionLocationCache.get(sessionId);
  if (cached && (statOrNull(cached.transcriptPath) || statOrNull(cached.sessionDir))) return cached;
  for (const claudeHome of roots.claudeHomes) {
    const projectsDir = path.join(claudeHome, "projects");
    let projects: string[] = [];
    try {
      projects = fs.readdirSync(projectsDir);
    } catch {
      continue;
    }
    for (const project of projects) {
      const transcriptPath = path.join(projectsDir, project, `${sessionId}.jsonl`);
      const sessionDir = path.join(projectsDir, project, sessionId);
      if (statOrNull(transcriptPath) || statOrNull(sessionDir)) {
        const location = { sessionId, transcriptPath, sessionDir };
        sessionLocationCache.set(sessionId, location);
        return location;
      }
    }
  }
  return null;
}

interface LineScanState {
  offset: number;
  carry: string;
  ino: number;
}

/** Reads the complete lines appended since the last call. Restarts if the file shrank or was replaced. */
function readAppendedLines(
  file: string,
  state: LineScanState,
  onLine: (line: string) => void,
  onReset?: () => void,
): fs.Stats | null {
  const stat = statOrNull(file);
  if (!stat) return null;
  if (stat.size < state.offset || (state.ino !== 0 && stat.ino !== state.ino)) {
    state.offset = 0;
    state.carry = "";
    onReset?.();
  }
  state.ino = stat.ino;
  if (stat.size === state.offset) return stat;
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, "r");
    while (state.offset < stat.size) {
      const length = Math.min(CHUNK_BYTES, stat.size - state.offset);
      const buffer = Buffer.alloc(length);
      const read = fs.readSync(fd, buffer, 0, length, state.offset);
      if (read <= 0) break;
      state.offset += read;
      const text = state.carry + buffer.subarray(0, read).toString("utf8");
      const lines = text.split("\n");
      state.carry = lines.pop() ?? "";
      for (const line of lines) if (line) onLine(line);
    }
  } catch {
    // A partially readable file reports what it got so far.
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
  return stat;
}

const runIdScans = new Map<string, LineScanState & { runIdByCallId: Map<string, string> }>();

function collectRunIds(line: string, target: Map<string, string>): void {
  if (!line.includes("Run ID:")) return;
  let entry: unknown;
  try {
    entry = JSON.parse(line);
  } catch {
    return;
  }
  const content = asRecord(asRecord(entry)?.message)?.content;
  if (!Array.isArray(content)) return;
  for (const raw of content) {
    const block = asRecord(raw);
    if (block?.type !== "tool_result") continue;
    const toolUseId = readString(block.tool_use_id);
    if (!toolUseId) continue;
    const text = Array.isArray(block.content)
      ? block.content
          .map((part) => readString(asRecord(part)?.text) ?? "")
          .join("\n")
      : (readString(block.content) ?? "");
    const runId = RUN_ID_PATTERN.exec(text)?.[1];
    if (runId) target.set(toolUseId, runId);
  }
}

/** The run a Workflow tool call launched, read from its tool_result in the parent transcript. */
export function resolveRunIdForCall(transcriptPath: string, callId: string): string | null {
  let state = runIdScans.get(transcriptPath);
  if (!state) {
    state = { offset: 0, carry: "", ino: 0, runIdByCallId: new Map() };
    runIdScans.set(transcriptPath, state);
  }
  const known = state.runIdByCallId.get(callId);
  if (known) return known;
  const scan = state;
  readAppendedLines(transcriptPath, scan, (line) => collectRunIds(line, scan.runIdByCallId));
  return scan.runIdByCallId.get(callId) ?? null;
}

// ---------------------------------------------------------------- run files

function runTranscriptDir(sessionDir: string, runId: string): string {
  return path.join(sessionDir, "subagents", "workflows", runId);
}

function findScriptPath(sessionDir: string, runId: string): string | null {
  const dir = path.join(sessionDir, "workflows", "scripts");
  try {
    const hit = fs.readdirSync(dir).find((name) => name === `${runId}.js` || name.endsWith(`-${runId}.js`));
    return hit ? path.join(dir, hit) : null;
  } catch {
    return null;
  }
}

const scriptMetaCache = new Map<string, { mtimeMs: number; meta: WorkflowScriptMeta | null }>();
function readScriptMeta(scriptPath: string | null): WorkflowScriptMeta | null {
  if (!scriptPath) return null;
  const stat = statOrNull(scriptPath);
  if (!stat) return null;
  const cached = scriptMetaCache.get(scriptPath);
  if (cached && cached.mtimeMs === stat.mtimeMs) return cached.meta;
  let meta: WorkflowScriptMeta | null = null;
  try {
    meta = parseWorkflowScriptMeta(fs.readFileSync(scriptPath, "utf8"));
  } catch {
    meta = null;
  }
  scriptMetaCache.set(scriptPath, { mtimeMs: stat.mtimeMs, meta });
  return meta;
}

interface JournalAgent {
  agentId: string;
  label: string;
  phase: string | null;
  state: ClaudeWorkflowAgentState;
  order: number;
  result: unknown;
}
const journalScans = new Map<string, LineScanState & { agents: Map<string, JournalAgent>; launched: boolean }>();

function readJournal(runDir: string): { agents: JournalAgent[]; launched: boolean; mtimeMs: number | null } {
  const file = path.join(runDir, "journal.jsonl");
  let state = journalScans.get(file);
  if (!state) {
    state = { offset: 0, carry: "", ino: 0, agents: new Map(), launched: false };
    journalScans.set(file, state);
  }
  const scan = state;
  const stat = readAppendedLines(file, scan, (line) => {
    let entry: Record<string, unknown> | null;
    try {
      entry = asRecord(JSON.parse(line));
    } catch {
      return;
    }
    if (!entry) return;
    const type = readString(entry.type);
    if (type === "launched") {
      scan.launched = true;
      return;
    }
    const agentId = readString(entry.agentId);
    if (!agentId) return;
    const existing = scan.agents.get(agentId);
    if (type === "started") {
      scan.agents.set(agentId, {
        agentId,
        label: readString(entry.label) ?? existing?.label ?? agentId,
        phase: readString(entry.phase) ?? existing?.phase ?? null,
        state: existing && existing.state !== "running" ? existing.state : "running",
        order: existing?.order ?? scan.agents.size,
        result: existing?.result ?? null,
      });
    } else if (type === "result" || type === "failed") {
      const base: JournalAgent = existing ?? {
        agentId,
        label: agentId,
        phase: null,
        state: "running",
        order: scan.agents.size,
        result: null,
      };
      scan.agents.set(agentId, {
        ...base,
        state: type === "result" ? "done" : "failed",
        result: type === "result" ? entry.result : base.result,
      });
    }
  }, () => {
    scan.agents.clear();
    scan.launched = false;
  });
  return {
    agents: [...scan.agents.values()].sort((a, b) => a.order - b.order),
    launched: scan.launched,
    mtimeMs: stat?.mtimeMs ?? null,
  };
}

interface AgentTranscriptFacts {
  toolCalls: number;
  lastTool: string | null;
  lastToolSummary: string | null;
  tokens: number | null;
  model: string | null;
  firstAtMs: number | null;
  lastAtMs: number | null;
  mtimeMs: number | null;
}
const agentScans = new Map<string, LineScanState & AgentTranscriptFacts>();

function usageContextTokens(usage: Record<string, unknown> | null): number | null {
  if (!usage) return null;
  const parts = [
    readNumber(usage.input_tokens),
    readNumber(usage.cache_creation_input_tokens),
    readNumber(usage.cache_read_input_tokens),
    readNumber(usage.output_tokens),
  ];
  if (parts.every((v) => v === null)) return null;
  return parts.reduce<number>((sum, v) => sum + (v ?? 0), 0);
}

const TIMESTAMP_PATTERN = /"timestamp":"([^"]+)"/;

export function scanAgentTranscript(file: string): AgentTranscriptFacts {
  let state = agentScans.get(file);
  if (!state) {
    state = {
      offset: 0,
      carry: "",
      ino: 0,
      toolCalls: 0,
      lastTool: null,
      lastToolSummary: null,
      tokens: null,
      model: null,
      firstAtMs: null,
      lastAtMs: null,
      mtimeMs: null,
    };
    agentScans.set(file, state);
  }
  const scan = state;
  const stat = readAppendedLines(file, scan, (line) => {
    const ts = TIMESTAMP_PATTERN.exec(line)?.[1];
    const atMs = ts ? parseTimestamp(ts) : null;
    if (atMs !== null) {
      if (scan.firstAtMs === null) scan.firstAtMs = atMs;
      scan.lastAtMs = atMs;
    }
    if (!line.includes('"type":"assistant"')) return;
    let entry: Record<string, unknown> | null;
    try {
      entry = asRecord(JSON.parse(line));
    } catch {
      return;
    }
    if (entry?.type !== "assistant") return;
    const message = asRecord(entry.message);
    const model = readString(message?.model);
    if (model && !model.startsWith("<")) scan.model = model;
    const tokens = usageContextTokens(asRecord(message?.usage));
    if (tokens !== null) scan.tokens = tokens;
    const content = message?.content;
    if (!Array.isArray(content)) return;
    for (const raw of content) {
      const block = asRecord(raw);
      if (block?.type !== "tool_use") continue;
      const name = readString(block.name);
      if (!name) continue;
      scan.toolCalls += 1;
      scan.lastTool = name;
      scan.lastToolSummary = summarizeToolInput(name, block.input);
    }
  }, () => {
    scan.toolCalls = 0;
    scan.lastTool = null;
    scan.lastToolSummary = null;
    scan.tokens = null;
    scan.model = null;
    scan.firstAtMs = null;
    scan.lastAtMs = null;
  });
  scan.mtimeMs = stat?.mtimeMs ?? scan.mtimeMs;
  return { ...scan };
}

function readAgentModel(runDir: string, agentId: string): string | null {
  const meta = asRecord(readJsonOrNull(path.join(runDir, `agent-${agentId}.meta.json`)));
  return readString(meta?.model);
}

interface FinalRunFile {
  status: string | null;
  summary: string | null;
  workflowName: string | null;
  startTime: number | null;
  timestamp: number | null;
  durationMs: number | null;
  phases: Array<{ title: string; detail: string | null }>;
  rows: Record<string, unknown>[];
  logs: string[];
  totalTokens: number | null;
  totalToolCalls: number | null;
  result: unknown;
  error: string | null;
  scriptPath: string | null;
  agentCount: number | null;
  mtimeMs: number;
}
const finalCache = new Map<string, FinalRunFile>();

function readFinalRun(sessionDir: string, runId: string): FinalRunFile | null {
  const file = path.join(sessionDir, "workflows", `${runId}.json`);
  const stat = statOrNull(file);
  if (!stat) return null;
  const cached = finalCache.get(file);
  if (cached && cached.mtimeMs === stat.mtimeMs) return cached;
  const record = asRecord(readJsonOrNull(file));
  if (!record) return null;
  const phases = Array.isArray(record.phases)
    ? record.phases
        .map((raw) => asRecord(raw))
        .filter((p): p is Record<string, unknown> => p !== null && readString(p.title) !== null)
        .map((p) => ({ title: readString(p.title) as string, detail: readString(p.detail) }))
    : [];
  const rows = Array.isArray(record.workflowProgress)
    ? record.workflowProgress
        .map((raw) => asRecord(raw))
        .filter((r): r is Record<string, unknown> => r !== null && r.type === "workflow_agent")
    : [];
  const errorValue = record.error;
  const value: FinalRunFile = {
    status: readString(record.status),
    summary: readString(record.summary),
    workflowName: readString(record.workflowName),
    startTime: readNumber(record.startTime),
    timestamp: parseTimestamp(record.timestamp),
    durationMs: readNumber(record.durationMs),
    phases,
    rows,
    logs: Array.isArray(record.logs) ? record.logs.map((l) => (typeof l === "string" ? l : JSON.stringify(l))) : [],
    totalTokens: readNumber(record.totalTokens),
    totalToolCalls: readNumber(record.totalToolCalls),
    result: record.result,
    error:
      errorValue === undefined || errorValue === null
        ? null
        : typeof errorValue === "string"
          ? errorValue
          : JSON.stringify(errorValue),
    scriptPath: readString(record.scriptPath),
    agentCount: readNumber(record.agentCount),
    mtimeMs: stat.mtimeMs,
  };
  finalCache.set(file, value);
  return value;
}

function finalStatus(raw: string | null): ClaudeWorkflowStatus {
  switch (raw?.toLowerCase()) {
    case "completed":
      return "completed";
    case "killed":
    case "stopped":
    case "canceled":
    case "cancelled":
      return "killed";
    default:
      return "failed";
  }
}

function formatResultPreview(result: unknown): string | null {
  if (result === undefined || result === null) return null;
  if (typeof result === "string") return truncate(result.trim(), RESULT_PREVIEW_CHARS) || null;
  const record = asRecord(result);
  const summary = readString(record?.summary);
  if (summary) {
    const status = readString(record?.status);
    return truncate(status ? `${status}: ${summary}` : summary, RESULT_PREVIEW_CHARS);
  }
  try {
    return truncate(JSON.stringify(result), RESULT_PREVIEW_CHARS);
  } catch {
    return null;
  }
}

function formatResultText(result: unknown): string | null {
  if (result === undefined || result === null) return null;
  if (typeof result === "string") return truncate(result.trim(), RESULT_TEXT_CHARS) || null;
  try {
    return truncate(JSON.stringify(result, null, 2), RESULT_TEXT_CHARS);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- assembly

export function buildPhases(
  planned: Array<{ title: string; detail: string | null }>,
  agents: ClaudeWorkflowAgent[],
): ClaudeWorkflowPhase[] {
  const order: Array<{ title: string; detail: string | null }> = [...planned];
  for (const agent of agents) {
    const title = agent.phase ?? "";
    if (!order.some((p) => p.title === title)) order.push({ title, detail: null });
  }
  return order
    .map((phase, index) => {
      const members = agents.filter((a) => (a.phase ?? "") === phase.title);
      return {
        index: index + 1,
        title: phase.title,
        detail: phase.detail,
        state: phaseState(members),
        agents: members,
      };
    })
    .filter((phase) => phase.title !== "" || phase.agents.length > 0);
}

function phaseState(agents: ClaudeWorkflowAgent[]): ClaudeWorkflowPhaseState {
  if (agents.length === 0) return "pending";
  if (agents.some((a) => a.state === "running")) return "running";
  if (agents.every((a) => a.state === "done")) return "done";
  return "failed";
}

function sumOrNull(values: Array<number | null>): number | null {
  const present = values.filter((v): v is number => v !== null);
  return present.length === 0 ? null : present.reduce((a, b) => a + b, 0);
}

function totalsFor(agents: ClaudeWorkflowAgent[]): ClaudeWorkflowRun["totals"] {
  return {
    agents: agents.length,
    running: agents.filter((a) => a.state === "running").length,
    done: agents.filter((a) => a.state === "done").length,
    failed: agents.filter((a) => a.state === "failed" || a.state === "stopped").length,
    tokens: sumOrNull(agents.map((a) => a.tokens)),
    toolCalls: sumOrNull(agents.map((a) => a.toolCalls)),
  };
}

function agentFromFinalRow(row: Record<string, unknown>, runKilled: boolean): ClaudeWorkflowAgent {
  const rawState = readString(row.state);
  const state: ClaudeWorkflowAgentState =
    rawState === "done" ? "done" : rawState === "error" || rawState === "failed" ? "failed" : runKilled ? "stopped" : "running";
  return {
    agentId: readString(row.agentId) ?? String(row.index ?? ""),
    label: readString(row.label) ?? readString(row.agentId) ?? "agent",
    phase: readString(row.phaseTitle),
    state,
    model: readString(row.model),
    tokens: readNumber(row.tokens),
    toolCalls: readNumber(row.toolCalls),
    lastTool: readString(row.lastToolName),
    lastToolSummary: readString(row.lastToolSummary),
    startedAtMs: readNumber(row.startedAt),
    lastActivityAtMs: readNumber(row.lastProgressAt),
    durationMs: readNumber(row.durationMs),
    attempt: readNumber(row.attempt),
    resultPreview: readString(row.resultPreview) ? truncate(readString(row.resultPreview) as string, RESULT_PREVIEW_CHARS) : null,
  };
}

export interface BuildRunInput {
  sessionId: string;
  sessionDir: string;
  runId: string;
  paseoWorkspaceId: string | null;
  roots: ClaudeWorkflowRoots;
}

export function buildClaudeWorkflowRun(input: BuildRunInput): ClaudeWorkflowRun | null {
  const { sessionDir, runId, roots } = input;
  if (!isSafeId(runId)) return null;
  const runDir = runTranscriptDir(sessionDir, runId);
  const scriptPath = findScriptPath(sessionDir, runId);
  const meta = readScriptMeta(scriptPath);
  const final = readFinalRun(sessionDir, runId);
  const runDirExists = statOrNull(runDir) !== null;
  if (!final && !runDirExists && !scriptPath) return null;
  const base = {
    runId,
    name: meta?.name ?? final?.workflowName ?? null,
    description: meta?.description ?? final?.summary ?? null,
    sessionId: input.sessionId,
    paseoWorkspaceId: input.paseoWorkspaceId,
    scriptPath: scriptPath ?? final?.scriptPath ?? null,
    transcriptDir: runDirExists ? runDir : null,
  };

  if (final) {
    const status = finalStatus(final.status);
    const agents = final.rows.map((row) => agentFromFinalRow(row, status === "killed"));
    const planned = final.phases.length > 0 ? final.phases : (meta?.phases ?? []);
    const totals = totalsFor(agents);
    return {
      ...base,
      status,
      source: "final",
      startedAtMs: final.startTime,
      endedAtMs: final.timestamp,
      lastWriteAtMs: final.mtimeMs,
      totals: {
        ...totals,
        tokens: final.totalTokens ?? totals.tokens,
        toolCalls: final.totalToolCalls ?? totals.toolCalls,
      },
      phases: buildPhases(planned, agents),
      logs: final.logs,
      summary: final.summary,
      resultText: formatResultText(final.result),
      error: final.error,
    };
  }

  const journal = readJournal(runDir);
  let lastWrite = journal.mtimeMs;
  const agents: ClaudeWorkflowAgent[] = journal.agents.map((entry) => {
    const facts = scanAgentTranscript(path.join(runDir, `agent-${entry.agentId}.jsonl`));
    if (facts.mtimeMs !== null && (lastWrite === null || facts.mtimeMs > lastWrite)) lastWrite = facts.mtimeMs;
    const endAt = entry.state === "running" ? roots.now() : facts.lastAtMs;
    return {
      agentId: entry.agentId,
      label: entry.label,
      phase: entry.phase,
      state: entry.state,
      model: facts.model ?? readAgentModel(runDir, entry.agentId),
      tokens: facts.tokens,
      toolCalls: facts.mtimeMs === null ? null : facts.toolCalls,
      lastTool: facts.lastTool,
      lastToolSummary: facts.lastToolSummary,
      startedAtMs: facts.firstAtMs,
      lastActivityAtMs: facts.lastAtMs,
      durationMs: facts.firstAtMs !== null && endAt !== null ? Math.max(0, endAt - facts.firstAtMs) : null,
      attempt: null,
      resultPreview: formatResultPreview(entry.result),
    };
  });
  const scriptStat = scriptPath ? statOrNull(scriptPath) : null;
  if (lastWrite === null && scriptStat) lastWrite = scriptStat.mtimeMs;
  const idle = lastWrite === null ? null : roots.now() - lastWrite;
  const status: ClaudeWorkflowStatus = idle !== null && idle > CLAUDE_WORKFLOW_STALL_MS ? "stalled" : "running";
  const startCandidates = [scriptStat?.birthtimeMs ?? null, ...agents.map((a) => a.startedAtMs)].filter(
    (v): v is number => typeof v === "number" && v > 0,
  );
  return {
    ...base,
    status,
    source: "live",
    startedAtMs: startCandidates.length > 0 ? Math.min(...startCandidates) : null,
    endedAtMs: null,
    lastWriteAtMs: lastWrite,
    totals: totalsFor(agents),
    phases: buildPhases(meta?.phases ?? [], agents),
    logs: [],
    summary: null,
    resultText: null,
    error: null,
  };
}

export function listClaudeWorkflowRuns(sessionId: string, sessionDir: string, roots: ClaudeWorkflowRoots): ClaudeWorkflowRunBrief[] {
  const ids = new Set<string>();
  const add = (name: string, pattern: RegExp) => {
    const id = pattern.exec(name)?.[1];
    if (id && isSafeId(id)) ids.add(id);
  };
  const safeList = (dir: string) => {
    try {
      return fs.readdirSync(dir);
    } catch {
      return [];
    }
  };
  for (const name of safeList(path.join(sessionDir, "workflows"))) add(name, /^(wf_[A-Za-z0-9-]+)\.json$/);
  for (const name of safeList(path.join(sessionDir, "subagents", "workflows"))) add(name, /^(wf_[A-Za-z0-9-]+)$/);
  for (const name of safeList(path.join(sessionDir, "workflows", "scripts"))) add(name, /(wf_[A-Za-z0-9-]+)\.js$/);
  const briefs: ClaudeWorkflowRunBrief[] = [];
  for (const runId of ids) {
    const run = buildClaudeWorkflowRun({ sessionId, sessionDir, runId, paseoWorkspaceId: null, roots });
    if (!run) continue;
    briefs.push({
      runId,
      name: run.name,
      status: run.status,
      agents: run.totals.agents,
      startedAtMs: run.startedAtMs,
      lastWriteAtMs: run.lastWriteAtMs,
      sessionId,
    });
  }
  return briefs.sort((a, b) => (b.startedAtMs ?? 0) - (a.startedAtMs ?? 0));
}

const STEP_TAIL_BYTES = 512 * 1024;

/** The most recent steps of one workflow agent: its tool calls and what it wrote. */
export function readWorkflowAgentSteps(sessionDir: string, runId: string, agentId: string, limit: number): ClaudeWorkflowStep[] {
  if (!isSafeId(runId) || !isSafeId(agentId)) return [];
  const file = path.join(runTranscriptDir(sessionDir, runId), `agent-${agentId}.jsonl`);
  const stat = statOrNull(file);
  if (!stat) return [];
  const start = Math.max(0, stat.size - STEP_TAIL_BYTES);
  let text = "";
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, "r");
    const buffer = Buffer.alloc(stat.size - start);
    fs.readSync(fd, buffer, 0, buffer.length, start);
    text = buffer.toString("utf8");
  } catch {
    return [];
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
  const lines = text.split("\n");
  if (start > 0) lines.shift();
  const steps: ClaudeWorkflowStep[] = [];
  for (const line of lines) {
    if (!line.includes('"type":"assistant"')) continue;
    let entry: Record<string, unknown> | null;
    try {
      entry = asRecord(JSON.parse(line));
    } catch {
      continue;
    }
    if (entry?.type !== "assistant") continue;
    const atMs = parseTimestamp(entry.timestamp);
    const content = asRecord(entry.message)?.content;
    if (!Array.isArray(content)) continue;
    for (const raw of content) {
      const block = asRecord(raw);
      if (block?.type === "tool_use") {
        const name = readString(block.name) ?? "tool";
        steps.push({ atMs, kind: "tool", title: name, detail: summarizeToolInput(name, block.input) });
      } else if (block?.type === "text") {
        const body = readString(block.text);
        if (!body) continue;
        const [first, ...rest] = body.split("\n");
        steps.push({
          atMs,
          kind: "text",
          title: oneLine(first ?? "", 160),
          detail: rest.length > 0 ? truncate(rest.join("\n").trim(), 600) || null : null,
        });
      }
    }
  }
  return steps.slice(-limit);
}

/** Test seam: forget every incremental read. */
export function resetClaudeWorkflowReaderCaches(): void {
  paseoAgentCache.clear();
  sessionLocationCache.clear();
  runIdScans.clear();
  scriptMetaCache.clear();
  journalScans.clear();
  agentScans.clear();
  finalCache.clear();
}
