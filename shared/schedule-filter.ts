export type ScheduleFilterFacet = "all" | "running" | "failed" | "with-runs";

export type ScheduleRunFilterFacet = "all" | "sessions" | "failed";

export type ScheduleRunSourceKind =
  | "active-workspace"
  | "archived-workspace"
  | "sidecar-run"
  | "state-snapshot"
  | "receipt"
  | "no-workspace";

export type ScheduleRunOutputQuality =
  | "rich"
  | "writeback-only"
  | "stub"
  | "error-only"
  | "empty";

export type ScheduleRunArtifactKind =
  | "report"
  | "receipt"
  | "state"
  | "flight-log"
  | "ledger"
  | "other";

export interface ExtractedRunPointers {
  receiptPath: string | null;
  reportPaths: string[];
  flightLogPath: string | null;
  ledgerPath: string | null;
  statePath: string | null;
  linkedAgentId: string | null;
  linkedWorkspaceId: string | null;
  linkedConversationId: string | null;
}

export interface ScheduleFilterCandidate {
  id: string;
  name?: string | null;
  status?: string | null;
  standbySlug?: string | null;
  cronExpression?: string | null;
  timezone?: string | null;
  provider?: string | null;
  model?: string | null;
  cwd?: string | null;
  promptPreview?: string | null;
  totalRuns?: number;
  failedRuns?: number;
  runningRuns?: number;
  lastRunStatus?: string | null;
  latestRunPreview?: string | null;
  domText?: string | null;
}

export interface ScheduleFilterSpec {
  query?: string | null;
  facet?: ScheduleFilterFacet | null;
}

export interface ScheduleRunFilterCandidate {
  id: string;
  status?: string | null;
  workspaceId?: string | null;
  workspaceName?: string | null;
  agentId?: string | null;
  outputPreview?: string | null;
  output?: string | null;
  error?: string | null;
  startedAt?: string | null;
}

export function normalizeScheduleSearchText(raw?: string | null): string {
  if (!raw) return "";
  return raw
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

export function tokenizeScheduleQuery(query?: string | null): string[] {
  const norm = normalizeScheduleSearchText(query);
  if (!norm) return [];
  return norm.split(/[\s\u3000]+/).filter((tok) => tok.length > 0);
}

export function buildScheduleSearchHaystack(candidate: ScheduleFilterCandidate): string {
  const cwd = candidate.cwd ?? "";
  const cwdBase = cwd ? cwd.split(/[\\/]/).filter(Boolean).pop() ?? "" : "";
  const parts = [
    candidate.id,
    candidate.name ?? "",
    candidate.status ?? "",
    candidate.standbySlug ?? "",
    candidate.cronExpression ?? "",
    candidate.timezone ?? "",
    candidate.provider ?? "",
    candidate.model ?? "",
    cwd,
    cwdBase,
    candidate.promptPreview ?? "",
    candidate.latestRunPreview ?? "",
    candidate.domText ?? "",
  ];
  const joined = parts.filter(Boolean).join(" ").toLowerCase();
  const relaxed = joined.replace(/[-_/·•:|]+/g, " ");
  return relaxed === joined ? joined : `${joined} ${relaxed}`;
}

export function isScheduleCandidateRunning(candidate: ScheduleFilterCandidate): boolean {
  return (candidate.runningRuns ?? 0) > 0 || candidate.lastRunStatus === "running";
}

export function isScheduleCandidateFailed(candidate: ScheduleFilterCandidate): boolean {
  return candidate.lastRunStatus === "failed";
}

export function hasScheduleCandidateRuns(candidate: ScheduleFilterCandidate): boolean {
  return (candidate.totalRuns ?? 0) > 0;
}

export function matchesScheduleFilter(
  candidate: ScheduleFilterCandidate,
  spec: ScheduleFilterSpec,
): boolean {
  const facet = spec.facet ?? "all";
  if (facet === "running" && !isScheduleCandidateRunning(candidate)) {
    return false;
  }
  if (facet === "failed" && !isScheduleCandidateFailed(candidate)) {
    return false;
  }
  if (facet === "with-runs" && !hasScheduleCandidateRuns(candidate)) {
    return false;
  }

  const tokens = tokenizeScheduleQuery(spec.query);
  if (tokens.length === 0) return true;

  const haystack = buildScheduleSearchHaystack(candidate);
  for (let i = 0; i < tokens.length; i += 1) {
    if (!haystack.includes(tokens[i]!)) {
      return false;
    }
  }
  return true;
}

export function classifyScheduleRunSource(run: {
  id?: string | null;
  workspaceId?: string | null;
  isArchived?: boolean | null;
}): ScheduleRunSourceKind {
  const wid = (run.workspaceId ?? "").trim();
  if (wid) {
    return run.isArchived ? "archived-workspace" : "active-workspace";
  }
  const id = (run.id ?? "").trim().toLowerCase();
  if (id.startsWith("ag-sidecar-")) return "sidecar-run";
  if (id.startsWith("ag-state-")) return "state-snapshot";
  if (id.startsWith("ag-receipt-")) return "receipt";
  return "no-workspace";
}

export function matchesScheduleRunFilter(
  run: ScheduleRunFilterCandidate,
  spec: { query?: string | null; facet?: ScheduleRunFilterFacet | null },
): boolean {
  const facet = spec.facet ?? "all";
  if (facet === "sessions" && !(run.workspaceId && run.workspaceId.trim())) {
    return false;
  }
  if (facet === "failed" && run.status !== "failed") {
    return false;
  }
  const tokens = tokenizeScheduleQuery(spec.query);
  if (tokens.length === 0) return true;

  const joined = [
    run.id,
    run.status ?? "",
    run.workspaceId ?? "",
    run.workspaceName ?? "",
    run.agentId ?? "",
    run.outputPreview ?? "",
    run.output ?? "",
    run.error ?? "",
    run.startedAt ?? "",
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  const relaxed = joined.replace(/[-_/·•:|]+/g, " ");
  const hay = relaxed === joined ? joined : `${joined} ${relaxed}`;
  for (let i = 0; i < tokens.length; i += 1) {
    if (!hay.includes(tokens[i]!)) return false;
  }
  return true;
}

export function buildHostWorkspacePathname(
  serverId: string,
  workspaceId: string,
): string {
  const cleanServer = serverId.trim() || "local";
  const cleanWs = workspaceId
    .trim()
    .replace(/^sidebar-workspace-row-/, "")
    .replace(/^(?:local|srv_[^:]+):/, "")
    .trim();
  return `/h/${encodeURIComponent(cleanServer)}/workspace/${encodeURIComponent(cleanWs)}`;
}

export function parseWorkspaceIdAndServerHint(rawWorkspaceId: string): {
  serverHint: string | null;
  workspaceId: string;
} {
  const trimmed = rawWorkspaceId.trim().replace(/^sidebar-workspace-row-/, "");
  const m = /^((?:local|srv_[^:]+)):(.+)$/.exec(trimmed);
  if (m?.[1] && m[2]) {
    return { serverHint: m[1].trim(), workspaceId: m[2].trim() };
  }
  return { serverHint: null, workspaceId: trimmed };
}

const SYNTHETIC_STUB_LINE_RE =
  /^(?:Cadence state snapshot\s*\([^)]+\)|Cadence receipt marker\s*\([^)]+\)|Antigravity Automations (?:historical )?run\s*\([^)]+\)(?:;\s*(?:slot receipt|co-slot Paseo run)[^\r\n]*)?)$/i;

const WRITEBACK_NOOP_RE =
  /(?:Writeback:\s*(?:no-op|无新增|无需|已更新[^\n]{0,120})|无需额外回写|无额外\s*writeback|无额外回写|no extra owner-surface|no beneficial owner-surface)/i;

export function isWritebackOnlyText(raw?: string | null): boolean {
  const trimmed = (raw ?? "").trim();
  if (!trimmed || trimmed.length > 360) return false;
  if (!WRITEBACK_NOOP_RE.test(trimmed)) return false;
  const nonEmptyLines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (nonEmptyLines.length > 5) return false;
  const hasStructuredReport = nonEmptyLines.some(
    (l) => /^#{1,3}\s+/.test(l) || /^[-*]\s+\*\*/.test(l) || /^\|.*\|$/.test(l),
  );
  return !hasStructuredReport;
}

export function classifyScheduleRunOutputQuality(run: {
  id?: string | null;
  output?: string | null;
  error?: string | null;
}): ScheduleRunOutputQuality {
  const out = (run.output ?? "").trim();
  const err = (run.error ?? "").trim();
  if (!out) {
    return err ? "error-only" : "empty";
  }
  if (!out.includes("\n") && !out.includes("\r") && SYNTHETIC_STUB_LINE_RE.test(out)) {
    return "stub";
  }
  if (isWritebackOnlyText(out)) {
    return "writeback-only";
  }
  return "rich";
}

function normalizeComparableText(raw: string): string {
  return raw.replace(/\r\n/g, "\n").replace(/\s+/g, " ").trim();
}

export function isOutputAlreadyInTranscript(
  runOutput?: string | null,
  timeline?: ReadonlyArray<{ role?: string | null; text?: string | null }> | null,
): boolean {
  const outNorm = normalizeComparableText(runOutput ?? "");
  if (!outNorm || !timeline || timeline.length === 0) return false;
  for (let i = timeline.length - 1; i >= 0; i -= 1) {
    const entry = timeline[i];
    if (!entry) continue;
    const role = (entry.role ?? "").toLowerCase();
    if (role !== "assistant" && role !== "report") continue;
    const msgNorm = normalizeComparableText(entry.text ?? "");
    if (!msgNorm) continue;
    if (msgNorm === outNorm) return true;
    if (outNorm.length >= 24 && msgNorm.includes(outNorm)) return true;
    if (msgNorm.length >= 40 && outNorm.includes(msgNorm)) return true;
  }
  return false;
}

function cleanExtractedPath(raw: string): string | null {
  let p = raw.trim();
  const mdLink = /\[[^\]]*\]\((?:file:\/\/)?([^)]+)\)/.exec(p);
  if (mdLink?.[1]) {
    p = mdLink[1].trim();
  }
  p = p.replace(/^`+|`+$/g, "").replace(/^file:\/\//i, "").trim();
  if (!p) return null;
  try {
    if (p.includes("%")) p = decodeURIComponent(p);
  } catch {
    // Keep literal path if percent sequence is malformed
  }
  return p || null;
}

/**
 * Parses machine-readable artifact & session pointer lines emitted by `paseo_standby.py`
 * (`Receipt:`, `Report:`, `Flight Log:`, `Ledger:`, `State:`, `Session: paseo:<agentId> ws=<wksId>`,
 * `Session: ag:<convId>`, `conversationId=<convId>`).
 */
export function extractStructuredRunPointers(raw?: string | null): ExtractedRunPointers {
  const result: ExtractedRunPointers = {
    receiptPath: null,
    reportPaths: [],
    flightLogPath: null,
    ledgerPath: null,
    statePath: null,
    linkedAgentId: null,
    linkedWorkspaceId: null,
    linkedConversationId: null,
  };
  const text = (raw ?? "").trim();
  if (!text) return result;

  const seenReports = new Set<string>();
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    const cleaned = line.replace(/^\s*[-*]\s*/, "").replace(/\*\*/g, "").trim();
    if (!cleaned) continue;

    const receiptM = /^Receipt:\s*(.+)$/i.exec(cleaned);
    if (receiptM?.[1] && !result.receiptPath) {
      result.receiptPath = cleanExtractedPath(receiptM[1]);
      continue;
    }
    const reportM = /^Report:\s*(.+)$/i.exec(cleaned);
    if (reportM?.[1]) {
      const rp = cleanExtractedPath(reportM[1]);
      if (rp && !seenReports.has(rp)) {
        seenReports.add(rp);
        result.reportPaths.push(rp);
      }
      continue;
    }
    const flightM = /^Flight\s*Log:\s*(.+)$/i.exec(cleaned);
    if (flightM?.[1] && !result.flightLogPath) {
      result.flightLogPath = cleanExtractedPath(flightM[1]);
      continue;
    }
    const ledgerM = /^(?:Run\s*)?Ledger:\s*(.+)$/i.exec(cleaned);
    if (ledgerM?.[1] && !result.ledgerPath) {
      result.ledgerPath = cleanExtractedPath(ledgerM[1]);
      continue;
    }
    const stateM = /^State:\s*(.+)$/i.exec(cleaned);
    if (stateM?.[1] && !result.statePath) {
      result.statePath = cleanExtractedPath(stateM[1]);
      continue;
    }
    const sessionM = /^Session:\s*(.+)$/i.exec(cleaned);
    if (sessionM?.[1]) {
      const body = sessionM[1];
      const paseoAgentM = /\bpaseo:([A-Za-z0-9_-]{6,64})\b/i.exec(body);
      if (paseoAgentM?.[1] && !result.linkedAgentId) {
        result.linkedAgentId = paseoAgentM[1];
      }
      const wsM = /\bws=(wks_[A-Za-z0-9_-]+|(?:local|srv_[^:\s]+):wks_[A-Za-z0-9_-]+)\b/i.exec(body);
      if (wsM?.[1] && !result.linkedWorkspaceId) {
        result.linkedWorkspaceId = wsM[1];
      }
      const agM = /\bag:([A-Za-z0-9-]{8,64})\b/i.exec(body);
      if (agM?.[1] && !result.linkedConversationId) {
        result.linkedConversationId = agM[1];
      }
    }
  }

  if (!result.linkedConversationId) {
    const cidM = /\bconversationId=([A-Za-z0-9-]{8,64})\b/.exec(text);
    if (cidM?.[1]) result.linkedConversationId = cidM[1];
  }
  if (!result.linkedWorkspaceId) {
    const wsFallbackM = /\b(wks_[a-f0-9]{8,32})\b/i.exec(text);
    if (wsFallbackM?.[1]) result.linkedWorkspaceId = wsFallbackM[1];
  }

  return result;
}
