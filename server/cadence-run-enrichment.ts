import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
  classifyScheduleRunSource,
  extractStructuredRunPointers,
  isWritebackOnlyText,
} from "../shared/schedule-filter";
import type {
  ScheduleRunArtifactFile,
  ScheduleRunArtifactMetric,
  ScheduleRunFoldedMarker,
  ScheduleRunStatus,
  ScheduleRunTimelineMessage,
} from "../shared/schedule-runs-contracts";

interface CachedFileValue<T> {
  mtimeMs: number;
  size: number;
  value: T;
}

const MAX_FILE_CACHE_ENTRIES = 512;
const textFileCache = new Map<string, CachedFileValue<string>>();
const jsonFileCache = new Map<string, CachedFileValue<unknown>>();
const existsStatCache = new Map<string, { checkedAt: number; exists: boolean }>();
const EXISTS_TTL_MS = 10_000;

function trimMap<K, V>(map: Map<K, V>, maxEntries = MAX_FILE_CACHE_ENTRIES): void {
  if (map.size <= maxEntries) return;
  const excess = map.size - maxEntries;
  let removed = 0;
  for (const key of map.keys()) {
    map.delete(key);
    removed += 1;
    if (removed >= excess) break;
  }
}

export function resetCadenceEnrichmentCacheForTesting(): void {
  textFileCache.clear();
  jsonFileCache.clear();
  existsStatCache.clear();
}

export async function readTextFileCached(
  filePath: string,
  maxBytes = 256 * 1024,
): Promise<string | null> {
  try {
    const st = await fs.stat(filePath);
    if (!st.isFile() || st.size <= 0) return null;
    const hit = textFileCache.get(filePath);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
      return hit.value;
    }
    let text: string;
    if (st.size <= maxBytes) {
      text = await fs.readFile(filePath, "utf8");
    } else {
      const fh = await fs.open(filePath, "r");
      try {
        const buf = Buffer.allocUnsafe(maxBytes);
        const { bytesRead } = await fh.read(buf, 0, maxBytes, 0);
        text = buf.subarray(0, bytesRead).toString("utf8");
      } finally {
        await fh.close();
      }
    }
    textFileCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, value: text });
    trimMap(textFileCache);
    return text;
  } catch {
    textFileCache.delete(filePath);
    return null;
  }
}

export async function readScheduleJsonCached<T>(filePath: string): Promise<T | null> {
  try {
    const st = await fs.stat(filePath);
    if (!st.isFile() || st.size <= 0) return null;
    const hit = jsonFileCache.get(filePath);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
      return hit.value as T;
    }
    const raw = await fs.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as T;
    jsonFileCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, value: parsed });
    trimMap(jsonFileCache);
    return parsed;
  } catch {
    jsonFileCache.delete(filePath);
    return null;
  }
}

async function pathExistsCached(filePath: string): Promise<boolean> {
  const now = Date.now();
  const hit = existsStatCache.get(filePath);
  if (hit && now - hit.checkedAt < EXISTS_TTL_MS) {
    return hit.exists;
  }
  let exists = false;
  try {
    const st = await fs.stat(filePath);
    exists = st.isFile();
  } catch {
    exists = false;
  }
  existsStatCache.set(filePath, { checkedAt: now, exists });
  trimMap(existsStatCache, 1024);
  return exists;
}

const CADENCE_ID_RE = /\b(CAD-\d{8}-[a-z0-9][a-z0-9-]*)\b/i;
const STANDBY_SLUG_RE = /\[ag-standby\s+slug=([^\s\]]+)/i;
const SIDECAR_SLUG_RE = /\bsidecar=([a-z0-9][a-z0-9_-]*)/i;
const DATE_SUFFIX_RE = /(\d{4}-\d{2}-\d{2})/;

export function extractCadenceIdentity(input: {
  runId?: string | null;
  output?: string | null;
  prompt?: string | null;
  scheduleName?: string | null;
  standbySlug?: string | null;
}): { cadenceId: string | null; slug: string | null } {
  const sources = [input.runId, input.output, input.prompt, input.scheduleName];
  let cadenceId: string | null = null;
  for (const s of sources) {
    if (!s) continue;
    const m = CADENCE_ID_RE.exec(s);
    if (m?.[1]) {
      cadenceId = m[1].replace(/-\d{4}-\d{2}-\d{2}$/, "");
      break;
    }
  }

  let slug = input.standbySlug?.trim() || null;
  if (!slug) {
    for (const s of [input.prompt, input.output]) {
      if (!s) continue;
      const m = STANDBY_SLUG_RE.exec(s) ?? SIDECAR_SLUG_RE.exec(s);
      if (m?.[1]) {
        slug = m[1].trim();
        break;
      }
    }
  }
  if (!slug && cadenceId) {
    slug = cadenceId.replace(/^CAD-\d{8}-/i, "");
  }

  return { cadenceId, slug };
}

function candidateDatesForRun(
  runId?: string | null,
  startedAt?: string | null,
  endedAt?: string | null,
): string[] {
  const dates: string[] = [];
  const push = (d: string | null) => {
    if (d && /^\d{4}-\d{2}-\d{2}$/.test(d) && !dates.includes(d)) {
      dates.push(d);
    }
  };
  if (runId) {
    const m = DATE_SUFFIX_RE.exec(runId);
    if (m?.[1]) push(m[1]);
    const compactM = /ag-sidecar-(\d{4})(\d{2})(\d{2})_/.exec(runId);
    if (compactM) push(`${compactM[1]}-${compactM[2]}-${compactM[3]}`);
  }
  for (const iso of [startedAt, endedAt]) {
    if (!iso) continue;
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) continue;
    // Asia/Shanghai (+08:00) local date first, then UTC date
    const cstDate = new Date(ms + 8 * 3600 * 1000).toISOString().slice(0, 10);
    const utcDate = new Date(ms).toISOString().slice(0, 10);
    push(cstDate);
    push(utcDate);
  }
  return dates;
}

const SKIP_METRIC_KEYS = new Set([
  "cadence_id",
  "slug",
  "created_at",
  "updated_at",
  "last_run_at",
  "last_success_at",
  "last_run_ts",
  "date",
  "status",
  "last_status",
  "last_summary",
  "summary",
  "receipt_path",
  "report_path",
  "flight_log_path",
  "degraded_reasons",
  "exec_root",
  "local_dirs",
  "last_holder",
  "conversation_id",
  "workspace_id",
  "agent_id",
]);

function humanizeMetricKey(key: string): string {
  return key
    .replace(/_count$/i, "")
    .replace(/_/g, " ")
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

function extractMetricsFromStateJson(
  stateObj: Record<string, unknown>,
): ScheduleRunArtifactMetric[] {
  const metrics: ScheduleRunArtifactMetric[] = [];
  for (const [k, v] of Object.entries(stateObj)) {
    if (metrics.length >= 6) break;
    if (SKIP_METRIC_KEYS.has(k.toLowerCase())) continue;
    if (typeof v === "number" && Number.isFinite(v)) {
      metrics.push({ label: humanizeMetricKey(k), value: String(v) });
    } else if (typeof v === "boolean") {
      metrics.push({ label: humanizeMetricKey(k), value: v ? "yes" : "no" });
    } else if (typeof v === "string" && v.trim().length > 0 && v.trim().length <= 36) {
      if (!v.includes("/") && !v.includes("\\") && !/^\d{4}-\d{2}-\d{2}/.test(v.trim())) {
        metrics.push({ label: humanizeMetricKey(k), value: v.trim() });
      }
    }
  }
  return metrics;
}

function extractSummaryFromMarkdown(md: string, maxLen = 320): string | null {
  const lines = md.split(/\r?\n/);
  const picked: string[] = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^#{1,6}\s/.test(line)) continue;
    if (/^---+$/.test(line)) continue;
    if (/^-\s+\*\*(?:Cadence ID|任务编号|任务代号|执行时间|运行时间|运行状态|执行状态|状态|回溯窗口|配置真源)\*\*/i.test(line)) {
      continue;
    }
    const clean = line
      .replace(/^>\s*/, "")
      .replace(/^[-*]\s+/, "")
      .replace(/\*\*/g, "")
      .replace(/`/g, "")
      .trim();
    if (clean.length < 8) continue;
    picked.push(clean);
    if (picked.join(" · ").length >= maxLen) break;
  }
  if (picked.length === 0) return null;
  const joined = picked.join(" · ");
  return joined.length <= maxLen ? joined : `${joined.slice(0, maxLen - 1)}…`;
}

function parseRunLedgerEntry(
  ledgerMd: string,
  dates: string[],
  cwd: string,
): { summary: string | null; filePaths: string[] } {
  const sections = ledgerMd.split(/\n(?=##\s+\[)/);
  let matched: string | null = null;
  for (let i = sections.length - 1; i >= 0; i -= 1) {
    const sec = sections[i]!;
    if (!sec.startsWith("## [")) continue;
    if (dates.length === 0 || dates.some((d) => sec.includes(`[${d}`))) {
      matched = sec;
      break;
    }
  }
  if (!matched) return { summary: null, filePaths: [] };

  const sumM = /-\s+\*\*Summary\*\*:\s*(.+)/i.exec(matched);
  const summary = sumM?.[1]?.trim() || null;
  const filePaths: string[] = [];
  const artLineM = /-\s+\*\*Artifacts\s*\/\s*Files\*\*:\s*(.+)/i.exec(matched);
  if (artLineM?.[1]) {
    const linkRe = /\[[^\]]*\]\((?:file:\/\/)?([^)]+)\)/g;
    let lm: RegExpExecArray | null;
    while ((lm = linkRe.exec(artLineM[1])) !== null) {
      const rawTarget = (lm[1] ?? "").trim();
      if (!rawTarget || /^https?:\/\//i.test(rawTarget)) continue;
      let decoded = rawTarget;
      try {
        if (decoded.includes("%")) decoded = decodeURIComponent(decoded);
      } catch {
        // keep literal
      }
      const abs = path.isAbsolute(decoded) ? decoded : path.resolve(cwd, decoded);
      if (!filePaths.includes(abs)) filePaths.push(abs);
    }
  }
  return { summary, filePaths };
}

export interface CadenceRunArtifactEnrichment {
  artifactSummary: string | null;
  artifactMetrics: ScheduleRunArtifactMetric[];
  artifactFiles: ScheduleRunArtifactFile[];
  artifactReport: string | null;
  linkedConversationId: string | null;
  linkedWorkspaceId: string | null;
  linkedAgentId: string | null;
  trueDurationMs: number | null;
}

export async function loadCadenceArtifactsForRun(options: {
  cwd?: string | null;
  cadenceId?: string | null;
  slug?: string | null;
  runId?: string | null;
  startedAt?: string | null;
  endedAt?: string | null;
  output?: string | null;
  isLatestRun?: boolean;
  includeFullReport?: boolean;
  sidecarDataDir?: string;
}): Promise<CadenceRunArtifactEnrichment> {
  const cwd = (options.cwd ?? "").trim();
  const pointers = extractStructuredRunPointers(options.output);
  const dates = candidateDatesForRun(options.runId, options.startedAt, options.endedAt);

  const files: ScheduleRunArtifactFile[] = [];
  const seenFilePaths = new Set<string>();
  const addFile = async (
    rawPath: string | null | undefined,
    kind: ScheduleRunArtifactFile["kind"],
    customLabel?: string,
  ): Promise<string | null> => {
    if (!rawPath || !rawPath.trim()) return null;
    const resolved =
      path.isAbsolute(rawPath) || !cwd ? rawPath.trim() : path.resolve(cwd, rawPath.trim());
    if (seenFilePaths.has(resolved)) return resolved;
    if (!(await pathExistsCached(resolved))) return null;
    seenFilePaths.add(resolved);
    const label = customLabel ?? path.basename(resolved);
    files.push({ label, path: resolved, kind });
    return resolved;
  };

  let artifactSummary: string | null = null;
  let artifactMetrics: ScheduleRunArtifactMetric[] = [];
  let artifactReport: string | null = null;
  let linkedConversationId = pointers.linkedConversationId;
  let linkedWorkspaceId = pointers.linkedWorkspaceId;
  let linkedAgentId = pointers.linkedAgentId;
  let trueDurationMs: number | null = null;

  // 1. Register pointer paths already embedded in hydrated run.output (#6 format)
  if (pointers.receiptPath) {
    await addFile(pointers.receiptPath, "receipt");
  }
  for (const rp of pointers.reportPaths) {
    await addFile(rp, "report");
  }
  if (pointers.flightLogPath) {
    await addFile(pointers.flightLogPath, "flight-log", "FLIGHT_LOG.md");
  }
  if (pointers.ledgerPath) {
    await addFile(pointers.ledgerPath, "ledger", "run_ledger.md");
  }
  if (pointers.statePath) {
    await addFile(pointers.statePath, "state", "state.json");
  }

  // 2. Inspect sidecar event JSON for accurate e2e_verification duration & conversationId
  if (options.runId?.startsWith("ag-sidecar-") && options.slug) {
    const stem = options.runId.slice("ag-sidecar-".length);
    if (stem && /^[A-Za-z0-9._-]+$/.test(stem)) {
      const sidecarDir =
        options.sidecarDataDir ??
        path.join(os.homedir(), ".gemini", "antigravity", "sidecar_data");
      const evPath = path.join(sidecarDir, options.slug, "events", `${stem}.json`);
      const ev = await readScheduleJsonCached<{
        payload?: {
          newConversation?: {
            conversationId?: string;
            duration?: number;
            source?: string;
            command?: string;
            exitCode?: number;
          };
        };
      }>(evPath);
      const nc = ev?.payload?.newConversation;
      if (nc) {
        if (!linkedConversationId && typeof nc.conversationId === "string" && nc.conversationId.trim()) {
          linkedConversationId = nc.conversationId.trim();
        }
        if (typeof nc.duration === "number" && Number.isFinite(nc.duration) && nc.duration >= 0) {
          trueDurationMs = Math.round(nc.duration * 1000);
        }
      }
    }
  }

  // 3. Locate `<cwd>/.run/cadence/<cadenceId|slug>/` directories
  const candidateDirs: string[] = [];
  if (cwd) {
    const baseCadence = path.join(cwd, ".run", "cadence");
    for (const seg of [options.cadenceId, options.slug]) {
      if (!seg) continue;
      const d = path.join(baseCadence, seg);
      if (!candidateDirs.includes(d)) candidateDirs.push(d);
    }
  }

  // Expand `local_dirs` from claim.json if present
  for (const dir of [...candidateDirs]) {
    const claim = await readScheduleJsonCached<{
      local_dirs?: string[];
      last_summary?: string;
      cadence_id?: string;
    }>(path.join(dir, "claim.json"));
    if (claim) {
      if (Array.isArray(claim.local_dirs)) {
        for (const ld of claim.local_dirs) {
          if (typeof ld === "string" && ld.trim() && !candidateDirs.includes(ld.trim())) {
            candidateDirs.push(ld.trim());
          }
        }
      }
      if (!artifactSummary && typeof claim.last_summary === "string" && claim.last_summary.trim()) {
        artifactSummary = claim.last_summary.trim();
      }
    }
  }

  // Read state.json, receipts/<YYYY-MM-DD>.md, run_ledger.md, latest.md, FLIGHT_LOG.md
  let primaryReportPath: string | null = pointers.receiptPath
    ? (path.isAbsolute(pointers.receiptPath) || !cwd
        ? pointers.receiptPath
        : path.resolve(cwd, pointers.receiptPath))
    : null;

  for (const dir of candidateDirs) {
    const statePath = path.join(dir, "state.json");
    const stateObj = await readScheduleJsonCached<Record<string, unknown>>(statePath);
    if (stateObj) {
      const stateDate =
        typeof stateObj.date === "string"
          ? stateObj.date
          : typeof stateObj.last_run_at === "string"
            ? stateObj.last_run_at.slice(0, 10)
            : null;
      const stateMatchesDate =
        options.isLatestRun ||
        dates.length === 0 ||
        (stateDate !== null && dates.includes(stateDate));
      if (stateMatchesDate) {
        if (artifactMetrics.length === 0) {
          artifactMetrics = extractMetricsFromStateJson(stateObj);
        }
        if (
          !artifactSummary &&
          typeof stateObj.last_summary === "string" &&
          stateObj.last_summary.trim()
        ) {
          artifactSummary = stateObj.last_summary.trim();
        }
        if (typeof stateObj.receipt_path === "string" && stateObj.receipt_path.trim()) {
          const added = await addFile(stateObj.receipt_path.trim(), "receipt");
          if (added && !primaryReportPath) primaryReportPath = added;
        }
        if (!linkedConversationId && typeof stateObj.conversation_id === "string") {
          linkedConversationId = stateObj.conversation_id.trim() || null;
        }
        if (!linkedWorkspaceId && typeof stateObj.workspace_id === "string") {
          linkedWorkspaceId = stateObj.workspace_id.trim() || null;
        }
        if (!linkedAgentId && typeof stateObj.agent_id === "string") {
          linkedAgentId = stateObj.agent_id.trim() || null;
        }
        await addFile(statePath, "state", "state.json");
      }
    }

    // Date-matched receipt markdown
    for (const d of dates) {
      const receiptPath = path.join(dir, "receipts", `${d}.md`);
      const added = await addFile(receiptPath, "receipt", `receipts/${d}.md`);
      if (added) {
        primaryReportPath = added;
        break;
      }
    }

    // run_ledger.md for matching date summary + referenced reports
    const ledgerPath = path.join(dir, "run_ledger.md");
    const ledgerMd = await readTextFileCached(ledgerPath, 64 * 1024);
    if (ledgerMd) {
      const parsed = parseRunLedgerEntry(ledgerMd, dates, cwd);
      if (parsed.summary && !artifactSummary) {
        artifactSummary = parsed.summary;
      }
      for (const fp of parsed.filePaths) {
        await addFile(fp, "report");
      }
      await addFile(ledgerPath, "ledger", "run_ledger.md");
    }

    // latest.md (when date matches or latest run or no dated receipt found)
    const latestPath = path.join(dir, "latest.md");
    if (options.isLatestRun || !primaryReportPath) {
      const addedLatest = await addFile(latestPath, "receipt", "latest.md");
      if (addedLatest && !primaryReportPath) {
        primaryReportPath = addedLatest;
      }
    }

    await addFile(path.join(dir, "FLIGHT_LOG.md"), "flight-log", "FLIGHT_LOG.md");
  }

  // Hydrate markdown summary & full report excerpt from primaryReportPath
  if (primaryReportPath) {
    const md = await readTextFileCached(primaryReportPath, 32 * 1024);
    if (md) {
      if (!artifactSummary) {
        artifactSummary = extractSummaryFromMarkdown(md);
      }
      if (options.includeFullReport) {
        const trimmed = md.trim();
        artifactReport =
          trimmed.length <= 16_000 ? trimmed : `${trimmed.slice(0, 15_999)}…`;
      }
    }
  } else if (options.includeFullReport && files.length > 0) {
    const fallbackDoc = files.find((f) => f.kind === "report" || f.kind === "receipt" || f.kind === "flight-log");
    if (fallbackDoc) {
      const md = await readTextFileCached(fallbackDoc.path, 32 * 1024);
      if (md) {
        const trimmed = md.trim();
        artifactReport =
          trimmed.length <= 16_000 ? trimmed : `${trimmed.slice(0, 15_999)}…`;
        if (!artifactSummary) {
          artifactSummary = extractSummaryFromMarkdown(md);
        }
      }
    }
  }

  return {
    artifactSummary,
    artifactMetrics,
    artifactFiles: files.slice(0, 6),
    artifactReport,
    linkedConversationId,
    linkedWorkspaceId,
    linkedAgentId,
    trueDurationMs,
  };
}

export interface FoldCandidateRun {
  id: string;
  status: ScheduleRunStatus;
  startedAt: string | null;
  endedAt: string | null;
  workspaceId: string | null;
  agentId: string | null;
  outputPreview: string;
  foldedIntoRunId?: string | null;
  foldedMarkers?: ScheduleRunFoldedMarker[];
}

const FOLDABLE_SYNTHETIC_ID_RE = /^ag-(?:state|receipt|sidecar)-/i;

/**
 * Folds duplicate synthetic markers (`ag-state-*`, `ag-receipt-*`, `ag-sidecar-*`) onto their
 * same-slot / same-day real Paseo run (`workspaceId != null`).
 *
 * Non-regression invariant (#5 / `is_state_failed`): NEVER fold a `status === "failed"` marker
 * onto a non-failed real run so failed state contradictions always remain visible.
 */
export function foldDuplicateSyntheticRuns<T extends FoldCandidateRun>(
  runs: T[],
  options?: { collapse?: boolean },
): {
  runs: T[];
  foldedCount: number;
  syntheticCount: number;
  duplicateSyntheticIds: Set<string>;
} {
  const realRuns = runs.filter((r) => Boolean(r.workspaceId));
  const duplicateSyntheticIds = new Set<string>();
  let syntheticCount = 0;

  if (realRuns.length === 0) {
    for (const r of runs) {
      if (!r.workspaceId && !r.agentId && FOLDABLE_SYNTHETIC_ID_RE.test(r.id)) {
        syntheticCount += 1;
      }
    }
    return { runs, foldedCount: 0, syntheticCount, duplicateSyntheticIds };
  }

  const realMeta = realRuns.map((r) => {
    const startMs = r.startedAt ? Date.parse(r.startedAt) : NaN;
    const endMs = r.endedAt ? Date.parse(r.endedAt) : startMs;
    return {
      run: r,
      startMs,
      endMs: Number.isFinite(endMs) ? endMs : startMs,
      dates: new Set(candidateDatesForRun(r.id, r.startedAt, r.endedAt)),
    };
  });

  for (const r of runs) {
    if (r.workspaceId || r.agentId) continue;
    if (!FOLDABLE_SYNTHETIC_ID_RE.test(r.id)) continue;
    syntheticCount += 1;

    const synMs = r.startedAt ? Date.parse(r.startedAt) : NaN;
    const synDates = candidateDatesForRun(r.id, r.startedAt, r.endedAt);
    const isDateKeyedMarker = /^ag-(?:state|receipt)-/i.test(r.id);

    let bestTarget: (typeof realMeta)[number] | null = null;
    let bestDist = Infinity;

    for (const cand of realMeta) {
      // Preserve failed state contradiction (`is_state_failed` invariant)
      if (r.status === "failed" && cand.run.status !== "failed") {
        continue;
      }
      let matched = false;
      let dist = Infinity;

      if (Number.isFinite(synMs) && Number.isFinite(cand.startMs)) {
        const windowStart = cand.startMs - 30 * 60_000;
        const windowEnd = Math.max(cand.startMs, cand.endMs) + 2 * 3600_000;
        if (synMs >= windowStart && synMs <= windowEnd) {
          matched = true;
          dist = Math.abs(synMs - cand.startMs);
        }
      }
      if (!matched && isDateKeyedMarker && synDates.length > 0) {
        if (synDates.some((d) => cand.dates.has(d))) {
          matched = true;
          dist =
            Number.isFinite(synMs) && Number.isFinite(cand.startMs)
              ? Math.abs(synMs - cand.startMs)
              : 3600_000;
        }
      }
      if (matched && dist < bestDist) {
        bestDist = dist;
        bestTarget = cand;
      }
    }

    if (bestTarget) {
      duplicateSyntheticIds.add(r.id);
      r.foldedIntoRunId = bestTarget.run.id;
      const markers = bestTarget.run.foldedMarkers ?? [];
      markers.push({
        id: r.id,
        kind: classifyScheduleRunSource(r),
        status: r.status,
        timestamp: r.startedAt ?? r.endedAt ?? null,
        summary: r.outputPreview,
      });
      bestTarget.run.foldedMarkers = markers;
    }
  }

  const outRuns = options?.collapse
    ? runs.filter((r) => !duplicateSyntheticIds.has(r.id))
    : runs;

  return {
    runs: outRuns,
    foldedCount: duplicateSyntheticIds.size,
    syntheticCount,
    duplicateSyntheticIds,
  };
}

export function pickSubstantiveAssistantSummary(
  timeline: ReadonlyArray<{ role: string; text: string }>,
  fallbackSummary?: string | null,
): string | null {
  for (let i = timeline.length - 1; i >= 0; i -= 1) {
    const entry = timeline[i];
    if (!entry) continue;
    if (entry.role !== "assistant") continue;
    const t = entry.text.trim();
    if (!t) continue;
    if (isWritebackOnlyText(t)) continue;
    return t;
  }
  const fb = (fallbackSummary ?? "").trim();
  return fb || null;
}

// ---------------------------------------------------------------------------
// Read-only local index db fallback (`semantic.db` + `conversation_summaries.db`)
// for rotated/evicted Antigravity transcripts.
// ---------------------------------------------------------------------------

type DatabaseSyncCtor = new (
  location: string,
  options?: { readOnly?: boolean; timeout?: number },
) => {
  prepare(sql: string): { get(...params: unknown[]): unknown };
  close(): void;
};

const NODE_DB_MODULE = ["node", "sqlite"].join(":");
let cachedDatabaseSync: DatabaseSyncCtor | null | undefined;

function loadDatabaseSync(): DatabaseSyncCtor | null {
  if (cachedDatabaseSync !== undefined) return cachedDatabaseSync;
  try {
    const procWithBuiltin = process as typeof process & {
      getBuiltinModule?: (id: string) => unknown;
    };
    const builtinMod =
      typeof procWithBuiltin.getBuiltinModule === "function"
        ? (procWithBuiltin.getBuiltinModule(NODE_DB_MODULE) as
            | { DatabaseSync?: DatabaseSyncCtor }
            | undefined)
        : undefined;
    if (typeof builtinMod?.DatabaseSync === "function") {
      cachedDatabaseSync = builtinMod.DatabaseSync;
      return cachedDatabaseSync;
    }
  } catch {
    // ignore
  }
  try {
    const req = Function("return typeof require === 'function' ? require : null")() as
      | ((id: string) => unknown)
      | null;
    if (req) {
      const mod = req(NODE_DB_MODULE) as { DatabaseSync?: DatabaseSyncCtor };
      cachedDatabaseSync = typeof mod?.DatabaseSync === "function" ? mod.DatabaseSync : null;
      return cachedDatabaseSync;
    }
  } catch {
    // ignore
  }
  cachedDatabaseSync = null;
  return null;
}

export function loadRotatedTranscriptFromDbs(
  conversationId: string,
  options?: {
    homeDir?: string;
    semanticDbPath?: string;
    cliSummariesDbPath?: string;
    ideSummariesDbPath?: string;
  },
): {
  source: "semantic-db" | "summaries-db";
  entries: ScheduleRunTimelineMessage[];
} | null {
  if (!/^[A-Za-z0-9-]+$/.test(conversationId)) return null;
  const DatabaseSync = loadDatabaseSync();
  if (!DatabaseSync) return null;

  const home = options?.homeDir ?? os.homedir();
  const semanticDbPath =
    options?.semanticDbPath ??
    path.join(home, ".gemini", "antigravity-conversation-index", "semantic.db");

  if (fsSync.existsSync(semanticDbPath)) {
    let db: InstanceType<DatabaseSyncCtor> | null = null;
    try {
      db = new DatabaseSync(semanticDbPath, { readOnly: true, timeout: 1000 });
      const row = db
        .prepare(
          "SELECT title, text, embedded_at FROM docs WHERE cid = ? LIMIT 1",
        )
        .get(conversationId) as
        | { title?: string | null; text?: string | null; embedded_at?: string | null }
        | undefined;
      const body = (row?.text ?? "").trim();
      const title = (row?.title ?? "").trim();
      if (body || title) {
        const display =
          title && body && !body.startsWith(title)
            ? `${title}\n\n${body}`
            : body || title;
        return {
          source: "semantic-db",
          entries: [
            {
              id: `semantic-db:${conversationId}`,
              role: "assistant",
              text: display.slice(0, 12_000),
              timestamp: row?.embedded_at ?? null,
            },
          ],
        };
      }
    } catch {
      // Fall through to conversation_summaries.db
    } finally {
      try {
        db?.close();
      } catch {
        // ignore close error
      }
    }
  }

  const summaryDbs = [
    options?.cliSummariesDbPath ??
      path.join(home, ".gemini", "antigravity-cli", "conversation_summaries.db"),
    options?.ideSummariesDbPath ??
      path.join(home, ".gemini", "antigravity", "conversation_summaries.db"),
  ];

  for (const dbPath of summaryDbs) {
    if (!fsSync.existsSync(dbPath)) continue;
    let db: InstanceType<DatabaseSyncCtor> | null = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1000 });
      const row = db
        .prepare(
          "SELECT title, preview, last_modified_time FROM conversation_summaries WHERE conversation_id = ? LIMIT 1",
        )
        .get(conversationId) as
        | {
            title?: string | null;
            preview?: string | null;
            last_modified_time?: string | null;
          }
        | undefined;
      const preview = (row?.preview ?? "").trim();
      const title = (row?.title ?? "").trim();
      if (preview || title) {
        const display =
          title && preview && !preview.startsWith(title)
            ? `${title}\n\n${preview}`
            : preview || title;
        return {
          source: "summaries-db",
          entries: [
            {
              id: `summaries-db:${conversationId}`,
              role: "assistant",
              text: display.slice(0, 12_000),
              timestamp: row?.last_modified_time ?? null,
            },
          ],
        };
      }
    } catch {
      // ignore missing table / lock errors
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }
  }

  return null;
}
