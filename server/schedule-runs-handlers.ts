import type { RpcInput } from "@getpaseo/plugin";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { execFile, spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import {
  type ScheduleRunArtifactFile,
  type ScheduleRunArtifactMetric,
  type ScheduleRunCoverageLedger,
  type ScheduleRunEntry,
  type ScheduleRunResolutionSource,
  type ScheduleRunStatus,
  type ScheduleRunTimelineMessage,
  type ScheduleRunsSummary,
  type inspectScheduleRunsRpc,
  type openScheduleRunSessionRpc,
} from "../shared/schedule-runs-contracts";
import {
  classifyScheduleRunOutputQuality,
  classifyScheduleRunSource,
  extractStructuredRunPointers,
  isWritebackOnlyText,
  matchesScheduleFilter,
} from "../shared/schedule-filter";
import { sanitizeLeakedAntigravitySystemMessages } from "../shared/timeline-message-sanitizer";
import {
  cleanAntigravityReplayPromptText,
  extractConversationId,
  findAntigravityAgentRecordFast,
  parseAntigravityTranscriptForReplay,
  resolveBestAntigravityTranscriptPath,
} from "./agent-history-handlers";
import { getAgentIndex } from "./agent-index-cache";
import {
  extractCadenceIdentity,
  foldDuplicateSyntheticRuns,
  loadCadenceArtifactsForRun,
  loadRotatedTranscriptFromDbs,
  pickSubstantiveAssistantSummary,
  readScheduleJsonCached,
  resetCadenceEnrichmentCacheForTesting,
} from "./cadence-run-enrichment";
import {
  normalizeDaemonListenAddress,
  resolveDaemonClientModuleHref,
} from "./handlers";
import { readTranscriptTailChunk } from "./transcript-tail";

const STANDBY_MARKER_RE =
  /^\[ag-standby slug=(?<slug>[^\s\]]+)\s+sha=(?<sha>[0-9a-f]{12})\]/;
const STANDBY_FALLBACK_SLUG_RE =
  /\[ag-standby\s+slug=(?<slug>[^\s\]]+)/i;

export interface DaemonScheduleBridge {
  fetchWorkspaces?(options?: { limit?: number }): Promise<{
    entries: Array<{
      id: string;
      name: string;
      title?: string | null;
      workspaceDirectory?: string | null;
    }>;
  }>;
  inspectWorkspaceRecovery?(workspaceId: string): Promise<{
    kind?: string;
    workspaceId?: string;
    workspaceName?: string | null;
    action?: string;
    reason?: string;
    message?: string;
  }>;
  restoreWorkspace?(workspaceId: string): Promise<void>;
  fetchAgentTimeline?(
    agentId: string,
    options?: {
      limit?: number;
      direction?: "head" | "tail";
      projection?: string;
    },
  ): Promise<{
    entries?: Array<{
      timestamp?: string | null;
      item?: {
        type?: string;
        role?: string;
        text?: string;
        message?: string;
        content?: unknown;
        messageId?: string;
      };
    }>;
  }>;
  scheduleUpdate?(options: {
    id: string;
    newAgentConfig?: {
      provider?: string;
      model?: string | null;
      modeId?: string | null;
      archiveOnFinish?: boolean;
      cwd?: string;
    };
  }): Promise<unknown>;
  scheduleRunOnce?(options: { id: string }): Promise<unknown>;
}

interface RawScheduleRunOnDisk {
  id?: string;
  scheduledFor?: string | null;
  startedAt?: string | null;
  endedAt?: string | null;
  status?: string;
  agentId?: string | null;
  workspaceId?: string | null;
  output?: string | null;
  error?: string | null;
}

interface RawScheduleOnDisk {
  id?: string;
  name?: string | null;
  prompt?: string | null;
  cadence?: {
    type?: string;
    expression?: string;
    timezone?: string;
  };
  target?: {
    type?: string;
    config?: {
      provider?: string;
      cwd?: string;
      modeId?: string;
      model?: string;
      archiveOnFinish?: boolean;
    };
  };
  status?: string;
  createdAt?: string | null;
  updatedAt?: string | null;
  nextRunAt?: string | null;
  lastRunAt?: string | null;
  runs?: RawScheduleRunOnDisk[];
}

function formatDurationMs(durationMs: number | null): string {
  if (durationMs === null || !Number.isFinite(durationMs) || durationMs < 0) {
    return "-";
  }
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
  const totalSec = Math.round(durationMs / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hrs}h ${remMins}m`;
}

function normalizeRunStatus(raw?: string | null): ScheduleRunStatus {
  const s = (raw ?? "").trim().toLowerCase();
  if (s === "succeeded" || s === "failed" || s === "running" || s === "cancelled") {
    return s;
  }
  return "unknown";
}

function normalizeScheduleStatus(
  raw?: string | null,
): ScheduleRunsSummary["status"] {
  const s = (raw ?? "").trim().toLowerCase();
  if (
    s === "active" ||
    s === "paused" ||
    s === "expired" ||
    s === "completed"
  ) {
    return s;
  }
  return "unknown";
}

function compactPreview(raw: string, maxLen = 220): string {
  const oneLine = raw
    .replace(/\r?\n+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (oneLine.length <= maxLen) return oneLine;
  return `${oneLine.slice(0, maxLen - 1)}…`;
}

async function withScheduleDaemonBridge<T>(
  fn: (bridge: DaemonScheduleBridge) => Promise<T>,
  overrideBridge?: DaemonScheduleBridge,
): Promise<T> {
  if (overrideBridge) {
    return fn(overrideBridge);
  }
  const paseoDir = path.join(os.homedir(), ".paseo");
  const credRaw = await fs.readFile(
    path.join(paseoDir, "local-credential"),
    "utf-8",
  );
  const password = credRaw.trim();
  let listen = "127.0.0.1:6767";
  try {
    const cfgRaw = await fs.readFile(path.join(paseoDir, "config.json"), "utf-8");
    const cfg = JSON.parse(cfgRaw) as { daemon?: { listen?: string } };
    if (cfg.daemon?.listen) {
      listen = normalizeDaemonListenAddress(cfg.daemon.listen);
    }
  } catch {
    // Default loopback listen
  }
  const modPath = await resolveDaemonClientModuleHref(
    typeof import.meta !== "undefined" ? import.meta.url : undefined,
    paseoDir,
  );
  const { createHostClient } = (await import(modPath)) as {
    createHostClient: (
      url: string,
      opts: { clientId: string; password?: string },
    ) => DaemonScheduleBridge & { connect(): Promise<void>; close(): Promise<void> };
  };
  const client = createHostClient(`ws://${listen}/ws`, {
    clientId: `plugin-schedule-runs-${Date.now()}`,
    password,
  });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.close().catch(() => {});
  }
}

async function readSchedulesFromDisk(
  schedulesDir: string,
  filterScheduleId?: string,
): Promise<RawScheduleOnDisk[]> {
  let entries: string[] = [];
  try {
    entries = await fs.readdir(schedulesDir);
  } catch {
    return [];
  }
  const jsonFiles = entries
    .filter((f) => f.endsWith(".json"))
    .filter((f) =>
      filterScheduleId ? path.basename(f, ".json") === filterScheduleId : true,
    )
    .sort();

  const results = await Promise.all(
    jsonFiles.map(async (fileName) => {
      try {
        const parsed = await readScheduleJsonCached<RawScheduleOnDisk>(
          path.join(schedulesDir, fileName),
        );
        if (!parsed) return null;
        if (!parsed.id) {
          return { ...parsed, id: path.basename(fileName, ".json") };
        }
        return parsed;
      } catch {
        return null;
      }
    }),
  );
  return results.filter((item): item is RawScheduleOnDisk => item !== null);
}

function msToIsoUtc(rawMs: unknown): string | null {
  const n = typeof rawMs === "number" ? rawMs : Number(String(rawMs ?? ""));
  if (!Number.isFinite(n) || n <= 0) return null;
  return new Date(n).toISOString();
}

async function readFallbackSidecarRuns(
  slug: string,
  sidecarDataDir: string,
  maxEvents = 25,
): Promise<RawScheduleRunOnDisk[]> {
  const eventsDir = path.join(sidecarDataDir, slug, "events");
  let files: string[] = [];
  try {
    files = await fs.readdir(eventsDir);
  } catch {
    return [];
  }
  const jsonFiles = files
    .filter((f) => f.endsWith(".json"))
    .sort()
    .slice(-maxEvents);
  const loaded = await Promise.all(
    jsonFiles.map(async (fileName): Promise<RawScheduleRunOnDisk | null> => {
      try {
        const raw = JSON.parse(
          await fs.readFile(path.join(eventsDir, fileName), "utf-8"),
        ) as {
          timestampMs?: string | number;
          commandInvocationTimestampMs?: string | number;
          error?: string;
          payload?: { newConversation?: { conversationId?: string } };
        };
        const endedAt = msToIsoUtc(raw.timestampMs);
        const startedAt =
          msToIsoUtc(raw.commandInvocationTimestampMs) ?? endedAt;
        if (!startedAt) return null;
        const errText = (raw.error ?? "").trim();
        const convId = raw.payload?.newConversation?.conversationId;
        const stem = path.basename(fileName, ".json");
        return {
          id: `ag-sidecar-${stem}`,
          scheduledFor: startedAt,
          startedAt,
          endedAt: endedAt && endedAt >= startedAt ? endedAt : startedAt,
          status: errText ? "failed" : "succeeded",
          agentId: null,
          workspaceId: null,
          output: errText
            ? null
            : `Antigravity Automations historical run (sidecar=${slug}${
                convId ? `, conversationId=${convId}` : ""
              })`,
          error: errText || null,
        };
      } catch {
        // Ignore corrupt event JSON
        return null;
      }
    }),
  );
  return loaded.filter((r): r is RawScheduleRunOnDisk => r !== null);
}

async function resolveProjectLastActiveByKey(
  paseoProjectsDir: string,
  summaries: ReadonlyArray<Pick<ScheduleRunsSummary, "cwd" | "lastRunAt">>,
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const bump = (key: string | null | undefined, iso: string | null | undefined) => {
    if (!key || !iso) return;
    const trimmedKey = key.trim();
    const trimmedIso = iso.trim();
    if (!trimmedKey || !trimmedIso) return;
    const prev = out[trimmedKey];
    if (!prev || trimmedIso > prev) {
      out[trimmedKey] = trimmedIso;
    }
  };

  let projectsList: Array<{
    projectId?: string;
    rootPath?: string;
    displayName?: string;
    projectKey?: string;
    updatedAt?: string | null;
  }> = [];
  let workspacesList: Array<{
    projectId?: string;
    cwd?: string;
    updatedAt?: string | null;
    createdAt?: string | null;
  }> = [];

  try {
    const rawProjs = await fs.readFile(
      path.join(paseoProjectsDir, "projects.json"),
      "utf-8",
    );
    const parsed = JSON.parse(rawProjs);
    if (Array.isArray(parsed)) projectsList = parsed;
  } catch {
    // Ignore when projects.json is absent
  }

  try {
    const rawWs = await fs.readFile(
      path.join(paseoProjectsDir, "workspaces.json"),
      "utf-8",
    );
    const parsed = JSON.parse(rawWs);
    if (Array.isArray(parsed)) workspacesList = parsed;
  } catch {
    // Ignore when workspaces.json is absent
  }

  const maxByProjectId = new Map<string, string>();
  const maxByRootPath = new Map<string, string>();

  for (const w of workspacesList) {
    const ts = w.updatedAt || w.createdAt || null;
    if (!ts) continue;
    if (w.projectId) {
      const prev = maxByProjectId.get(w.projectId);
      if (!prev || ts > prev) maxByProjectId.set(w.projectId, ts);
    }
    if (w.cwd) {
      const prev = maxByRootPath.get(w.cwd);
      if (!prev || ts > prev) maxByRootPath.set(w.cwd, ts);
    }
  }

  for (const s of summaries) {
    if (s.cwd && s.lastRunAt) {
      const prev = maxByRootPath.get(s.cwd);
      if (!prev || s.lastRunAt > prev) {
        maxByRootPath.set(s.cwd, s.lastRunAt);
      }
    }
  }

  for (const p of projectsList) {
    const candidates = [
      p.updatedAt ?? null,
      p.projectId ? maxByProjectId.get(p.projectId) ?? null : null,
      p.rootPath ? maxByRootPath.get(p.rootPath) ?? null : null,
    ].filter((x): x is string => Boolean(x));
    if (candidates.length === 0) continue;
    candidates.sort();
    const latest = candidates[candidates.length - 1];
    bump(p.projectKey, latest);
    bump(p.displayName, latest);
    bump(p.projectId, latest);
  }

  return out;
}

interface ScannedScheduleAgent {
  scheduleId: string;
  agentId: string;
  workspaceId: string;
  isRunning: boolean;
  status: string;
  createdAt?: string;
  startedAt?: string;
}

async function scanActiveScheduleAgents(
  paseoDir: string,
  liveEntries?: Array<{
    agent?: {
      id?: string;
      workspaceId?: string;
      labels?: Record<string, string>;
      archivedAt?: string | null;
      status?: string;
      createdAt?: string;
      activeTurn?: { startedAt?: string | null } | null;
    };
  }>,
): Promise<ScannedScheduleAgent[]> {
  const byAgentId = new Map<string, ScannedScheduleAgent>();
  const cutoff = Date.now() - 48 * 3600 * 1000; // last 48 hours
  const agentsRoot = path.join(paseoDir, "agents");

  try {
    const buckets = await fs.readdir(agentsRoot, { withFileTypes: true });
    const filePaths: string[] = [];
    await Promise.all(
      buckets
        .filter((b) => b.isDirectory())
        .map(async (b) => {
          const bPath = path.join(agentsRoot, b.name);
          try {
            const files = await fs.readdir(bPath);
            for (const f of files) {
              if (f.endsWith(".json")) {
                filePaths.push(path.join(bPath, f));
              }
            }
          } catch {
            // ignore unreadable bucket
          }
        }),
    );

    const CHUNK_SIZE = 32;
    for (let i = 0; i < filePaths.length; i += CHUNK_SIZE) {
      const chunk = filePaths.slice(i, i + CHUNK_SIZE);
      await Promise.all(
        chunk.map(async (fp) => {
          try {
            const st = await fs.stat(fp);
            if (st.mtimeMs < cutoff) return;
            const content = await fs.readFile(fp, "utf8");
            const rec = JSON.parse(content) as {
              id?: string;
              workspaceId?: string;
              labels?: Record<string, string>;
              archivedAt?: string | null;
              lastStatus?: string;
              createdAt?: string;
            };
            const schedId = rec.labels?.["paseo.schedule-id"];
            if (schedId && rec.workspaceId) {
              const agentId = rec.id ?? path.basename(fp, ".json");
              const isRunning =
                !rec.archivedAt &&
                (rec.lastStatus === "running" ||
                  rec.lastStatus === "busy" ||
                  rec.lastStatus === "open" ||
                  !rec.lastStatus);
              byAgentId.set(agentId, {
                scheduleId: schedId,
                agentId,
                workspaceId: rec.workspaceId,
                isRunning,
                status: isRunning ? "running" : rec.lastStatus || "succeeded",
                createdAt: rec.createdAt,
              });
            }
          } catch {
            // ignore stat / read error
          }
        }),
      );
    }
  } catch {
    // ignore missing agents dir
  }

  // Overlay live in-memory daemon agent snapshots so turn.startedAt and live status win
  if (Array.isArray(liveEntries)) {
    for (const entry of liveEntries) {
      const a = entry?.agent;
      if (!a?.id || !a.workspaceId) continue;
      const schedId = a.labels?.["paseo.schedule-id"];
      if (!schedId) continue;
      const isRunning =
        !a.archivedAt &&
        (a.status === "running" ||
          a.status === "initializing" ||
          Boolean(a.activeTurn));
      byAgentId.set(a.id, {
        scheduleId: schedId,
        agentId: a.id,
        workspaceId: a.workspaceId,
        isRunning,
        status: isRunning ? "running" : a.status || "succeeded",
        createdAt: a.createdAt,
        startedAt: a.activeTurn?.startedAt ?? undefined,
      });
    }
  }

  return Array.from(byAgentId.values());
}

const SCHEDULE_RUNS_FRESH_TTL_MS = 15_000;
const SCHEDULE_RUNS_STALE_TTL_MS = 120_000;

type ScheduleRunsInspectResult = Awaited<ReturnType<typeof computeInspectScheduleRuns>>;

interface ScheduleRunsCacheEntry {
  cachedAt: number;
  payload: ScheduleRunsInspectResult;
}

const scheduleRunsCache = new Map<string, ScheduleRunsCacheEntry>();
const scheduleRunsInFlight = new Map<string, Promise<ScheduleRunsInspectResult>>();

export function resetScheduleRunsCacheForTesting(): void {
  scheduleRunsCache.clear();
  scheduleRunsInFlight.clear();
  resetCadenceEnrichmentCacheForTesting();
}

export function invalidateScheduleRunsCache(): void {
  scheduleRunsCache.clear();
}

function buildScheduleRunsCacheKey(
  schedulesDir: string,
  input: RpcInput<typeof inspectScheduleRunsRpc>,
  maxRuns: number,
  isCompact: boolean,
): string {
  return JSON.stringify([
    schedulesDir,
    input.scheduleId?.trim() || "",
    (input.query ?? "").trim().toLowerCase(),
    Boolean(input.onlyWithRuns),
    Boolean(input.includeWorkspaceNames),
    maxRuns,
    isCompact,
    Boolean(input.collapseDuplicateMarkers),
    input.enrichCadenceArtifacts !== false,
  ]);
}

export async function handleInspectScheduleRuns(
  input: RpcInput<typeof inspectScheduleRunsRpc>,
  context: PluginHandlerContext,
  options?: {
    schedulesDir?: string;
    bridge?: DaemonScheduleBridge;
    nowMs?: () => number;
    homeDir?: string;
    sidecarDataDir?: string;
  },
): Promise<ScheduleRunsInspectResult> {
  const schedulesDir =
    options?.schedulesDir ?? path.join(os.homedir(), ".paseo", "schedules");
  const filterId = input.scheduleId?.trim() || undefined;
  const maxRuns = input.maxRunsPerSchedule ?? 50;
  const isCompact = Boolean(input.compactSummary) && !filterId;

  // Bypass cache for single-schedule detail requests or explicit custom bridge overrides
  if (filterId || options?.bridge) {
    return computeInspectScheduleRuns(input, context, options);
  }

  const nowFn = options?.nowMs ?? (() => Date.now());
  const now = nowFn();
  const cacheKey = buildScheduleRunsCacheKey(schedulesDir, input, maxRuns, isCompact);
  const cached = scheduleRunsCache.get(cacheKey);
  const ageMs = cached ? now - cached.cachedAt : Infinity;

  if (cached && ageMs < SCHEDULE_RUNS_FRESH_TTL_MS) {
    return { ...cached.payload, durationMs: 0 };
  }

  const startRefresh = () => {
    const existing = scheduleRunsInFlight.get(cacheKey);
    if (existing) return existing;
    const promise = computeInspectScheduleRuns(input, context, options)
      .then((res) => {
        if (res.ok) {
          scheduleRunsCache.set(cacheKey, { cachedAt: nowFn(), payload: res });
        }
        return res;
      })
      .finally(() => {
        if (scheduleRunsInFlight.get(cacheKey) === promise) {
          scheduleRunsInFlight.delete(cacheKey);
        }
      });
    scheduleRunsInFlight.set(cacheKey, promise);
    return promise;
  };

  if (cached && ageMs < SCHEDULE_RUNS_STALE_TTL_MS) {
    void startRefresh().catch(() => {});
    return { ...cached.payload, durationMs: 0 };
  }

  return startRefresh();
}

async function computeInspectScheduleRuns(
  input: RpcInput<typeof inspectScheduleRunsRpc>,
  context: PluginHandlerContext,
  options?: {
    schedulesDir?: string;
    bridge?: DaemonScheduleBridge;
    nowMs?: () => number;
    homeDir?: string;
    sidecarDataDir?: string;
  },
) {
  const startMs = Date.now();
  const schedulesDir =
    options?.schedulesDir ?? path.join(os.homedir(), ".paseo", "schedules");
  const paseoDir = path.dirname(schedulesDir);
  const filterId = input.scheduleId?.trim() || undefined;
  const queryLower = (input.query ?? "").trim().toLowerCase();
  const maxRuns = input.maxRunsPerSchedule ?? 50;
  const isCompact = Boolean(input.compactSummary) && !filterId;
  const needLiveWorkspaceList = Boolean(input.includeWorkspaceNames || filterId);

  const workspacesJsonPath = path.join(
    paseoDir,
    "projects",
    "workspaces.json",
  );

  const [activeListRes, rawSchedules, liveAgentsRes, workspacesJsonRaw] =
    await Promise.all([
      needLiveWorkspaceList
        ? context.paseo?.workspaces?.list?.().catch(() => null) ?? Promise.resolve(null)
        : Promise.resolve(null),
      readSchedulesFromDisk(schedulesDir, filterId),
      context.paseo?.agents
        ?.list?.({
          includeBackground: true,
          filter: { includeArchived: false, includeBackground: true },
          page: { limit: 200 },
        })
        .catch(() => null) ?? Promise.resolve(null),
      fs.readFile(workspacesJsonPath, "utf8").catch(() => null),
    ]);

  const activeWorkspacesMap = new Map<string, string>();
  const allWorkspaceTitlesMap = new Map<string, string>();
  if (activeListRes?.entries) {
    for (const w of activeListRes.entries) {
      const title = w.title || w.name || w.id;
      activeWorkspacesMap.set(w.id, title);
      allWorkspaceTitlesMap.set(w.id, title);
    }
  }

  try {
    if (workspacesJsonRaw) {
      const parsedWorkspaces = JSON.parse(workspacesJsonRaw) as Array<{
        workspaceId?: string;
        title?: string;
        name?: string;
        displayName?: string;
        archivedAt?: string | null;
      }>;
      if (Array.isArray(parsedWorkspaces)) {
        for (const w of parsedWorkspaces) {
          if (!w.workspaceId) continue;
          const t = w.title || w.displayName || w.name || w.workspaceId;
          if (!allWorkspaceTitlesMap.has(w.workspaceId)) {
            allWorkspaceTitlesMap.set(w.workspaceId, t);
          }
          // Only treat workspaces with no archivedAt as active in the sidebar
          if (!w.archivedAt && !activeWorkspacesMap.has(w.workspaceId)) {
            activeWorkspacesMap.set(w.workspaceId, t);
          }
        }
      }
    }
  } catch {
    // Ignore workspaces.json parse errors
  }

  const recoveryNameMap = new Map<string, { name: string | null; archived: boolean }>();

  if (input.includeWorkspaceNames || filterId) {
    const workspaceIdsToInspect = new Set<string>();
    for (const sched of rawSchedules) {
      for (const r of sched.runs ?? []) {
        if (
          r.workspaceId &&
          !activeWorkspacesMap.has(r.workspaceId) &&
          !allWorkspaceTitlesMap.has(r.workspaceId)
        ) {
          workspaceIdsToInspect.add(r.workspaceId);
        }
      }
    }
    const maxRecoveryLookups = filterId ? 100 : 25;
    if (workspaceIdsToInspect.size > 0 && workspaceIdsToInspect.size <= maxRecoveryLookups) {
      try {
        await withScheduleDaemonBridge(async (bridge) => {
          if (!bridge.inspectWorkspaceRecovery) return;
          const idList = Array.from(workspaceIdsToInspect);
          const CHUNK = 15;
          for (let c = 0; c < idList.length; c += CHUNK) {
            await Promise.all(
              idList.slice(c, c + CHUNK).map(async (wid) => {
                try {
                  const rec = await bridge.inspectWorkspaceRecovery!(wid);
                  recoveryNameMap.set(wid, {
                    name: rec.workspaceName ?? null,
                    archived:
                      rec.action === "unarchive" ||
                      rec.kind === "recoverable" ||
                      (rec.kind === "unavailable" && rec.reason !== "workspace_not_archived"),
                  });
                } catch {
                  // Ignore individual workspace recovery lookup failures
                }
              }),
            );
          }
        }, options?.bridge);
      } catch {
        // Fallback gracefully if daemon bridge is offline
      }
    }
  }

  const sidecarDataDir = path.join(
    os.homedir(),
    ".gemini",
    "antigravity",
    "sidecar_data",
  );
  const slugsNeedingSidecar = new Set<string>();
  for (const raw of rawSchedules) {
    if (Array.isArray(raw.runs) && raw.runs.length > 0) continue;
    const prompt = raw.prompt ?? "";
    const m =
      STANDBY_MARKER_RE.exec(prompt) ?? STANDBY_FALLBACK_SLUG_RE.exec(prompt);
    const slug = m?.groups?.slug;
    if (slug) slugsNeedingSidecar.add(slug);
  }

  const sidecarRunsBySlug = new Map<string, RawScheduleRunOnDisk[]>();
  const [activeAgents] = await Promise.all([
    scanActiveScheduleAgents(paseoDir, liveAgentsRes?.entries),
    Promise.all(
      Array.from(slugsNeedingSidecar).map(async (slug) => {
        const runs = await readFallbackSidecarRuns(slug, sidecarDataDir, maxRuns);
        sidecarRunsBySlug.set(slug, runs);
      }),
    ),
  ]);

  const summaries: ScheduleRunsSummary[] = [];
  const allRecentRuns: ScheduleRunEntry[] = [];
  let totalRuns = 0;
  let succeededRuns = 0;
  let failedRuns = 0;
  let runningRuns = 0;
  let schedulesWithRuns = 0;

  const shouldEnrichArtifacts = !isCompact && input.enrichCadenceArtifacts !== false;
  const shouldCollapseDuplicates = Boolean(input.collapseDuplicateMarkers);
  const resolvedHomeDir = options?.homeDir ?? os.homedir();
  const resolvedSidecarDir =
    options?.sidecarDataDir ??
    path.join(resolvedHomeDir, ".gemini", "antigravity", "sidecar_data");

  const coverage: ScheduleRunCoverageLedger = {
    totalRuns: 0,
    realSessionRuns: 0,
    syntheticRuns: 0,
    foldedDuplicateRuns: 0,
    enrichedArtifactRuns: 0,
    writebackMaskedRuns: 0,
    rotatedTranscriptRuns: 0,
    hollowStubRuns: 0,
  };
  const agentIdsForRotationAudit = new Set<string>();

  for (const raw of rawSchedules) {
    const sid = raw.id ?? "unknown";
    const sname = (raw.name ?? "").trim() || sid;
    const prompt = raw.prompt ?? "";
    const standbyMatch =
      STANDBY_MARKER_RE.exec(prompt) ?? STANDBY_FALLBACK_SLUG_RE.exec(prompt);
    const isStandbyTwin = Boolean(standbyMatch || sname.startsWith("AG · "));
    const standbySlug = standbyMatch?.groups?.slug ?? null;
    const cfg = raw.target?.config ?? {};
    let rawRuns = Array.isArray(raw.runs) ? raw.runs : [];
    if (rawRuns.length === 0 && standbySlug) {
      rawRuns = sidecarRunsBySlug.get(standbySlug) ?? [];
    }

    const mappedRuns: ScheduleRunEntry[] = rawRuns.map((r, idx) => {
      const status = normalizeRunStatus(r.status);
      const startedMs = r.startedAt ? Date.parse(r.startedAt) : NaN;
      const endedMs = r.endedAt ? Date.parse(r.endedAt) : NaN;
      const durationMs =
        Number.isFinite(startedMs) && Number.isFinite(endedMs) && endedMs >= startedMs
          ? endedMs - startedMs
          : null;

      const wid = r.workspaceId ?? null;
      const activeTitle = wid ? activeWorkspacesMap.get(wid) ?? null : null;
      const knownTitle = wid ? allWorkspaceTitlesMap.get(wid) ?? null : null;
      const recoveryMeta = wid ? recoveryNameMap.get(wid) : undefined;
      const workspaceName = activeTitle ?? knownTitle ?? recoveryMeta?.name ?? null;
      const isArchived = wid
        ? !activeWorkspacesMap.has(wid) && (recoveryMeta?.archived ?? true)
        : false;
      const output = r.output ?? "";
      const errText = r.error ?? null;
      const runId = r.id ?? `${sid}-run-${idx + 1}`;
      const sourceKind = classifyScheduleRunSource({
        id: runId,
        workspaceId: wid,
        isArchived,
      });
      const outputQuality = classifyScheduleRunOutputQuality({
        id: runId,
        output,
        error: errText,
      });
      const pointers = extractStructuredRunPointers(output);

      return {
        id: runId,
        scheduleId: sid,
        scheduleName: sname,
        status,
        scheduledFor: r.scheduledFor ?? null,
        startedAt: r.startedAt ?? null,
        endedAt: r.endedAt ?? null,
        durationMs,
        durationFormatted: formatDurationMs(durationMs),
        agentId: r.agentId ?? null,
        workspaceId: wid,
        workspaceName,
        isArchived,
        output: isCompact ? "" : output,
        outputPreview: compactPreview(errText || output || `${sname} (${status})`),
        error: errText,
        sourceKind,
        outputQuality,
        ...(pointers.linkedConversationId
          ? { linkedConversationId: pointers.linkedConversationId }
          : {}),
        ...(pointers.linkedWorkspaceId
          ? { linkedWorkspaceId: pointers.linkedWorkspaceId }
          : {}),
        ...(pointers.linkedAgentId ? { linkedAgentId: pointers.linkedAgentId } : {}),
      };
    });

    // Sort runs newest first before folding & enrichment
    mappedRuns.sort((a, b) =>
      (b.startedAt ?? b.scheduledFor ?? "").localeCompare(
        a.startedAt ?? a.scheduledFor ?? "",
      ),
    );

    const foldResult = foldDuplicateSyntheticRuns(mappedRuns, {
      collapse: shouldCollapseDuplicates,
    });
    const visibleRuns = foldResult.runs;

    if (shouldEnrichArtifacts && visibleRuns.length > 0) {
      const enrichLimit = filterId ? Math.min(visibleRuns.length, maxRuns) : Math.min(visibleRuns.length, 4);
      const targetsToEnrich = visibleRuns.slice(0, enrichLimit);
      await Promise.all(
        targetsToEnrich.map(async (entry, entryIdx) => {
          const identity = extractCadenceIdentity({
            runId: entry.id,
            output: entry.output || entry.outputPreview,
            prompt,
            scheduleName: sname,
            standbySlug,
          });
          if (!identity.cadenceId && !identity.slug && !entry.output.includes("Receipt:")) {
            return;
          }
          const enriched = await loadCadenceArtifactsForRun({
            cwd: cfg.cwd ?? "",
            cadenceId: identity.cadenceId,
            slug: identity.slug,
            runId: entry.id,
            startedAt: entry.startedAt,
            endedAt: entry.endedAt,
            output: entry.output,
            isLatestRun: entryIdx === 0,
            includeFullReport: false,
            sidecarDataDir: resolvedSidecarDir,
          });
          if (enriched.artifactSummary) {
            entry.artifactSummary = enriched.artifactSummary;
            if (entry.outputQuality === "stub" || entry.outputQuality === "writeback-only") {
              entry.outputPreview = compactPreview(enriched.artifactSummary);
            }
          }
          if (enriched.artifactMetrics.length > 0) {
            entry.artifactMetrics = enriched.artifactMetrics;
          }
          if (enriched.artifactFiles.length > 0) {
            entry.artifactFiles = enriched.artifactFiles;
          }
          if (enriched.linkedConversationId && !entry.linkedConversationId) {
            entry.linkedConversationId = enriched.linkedConversationId;
          }
          if (enriched.linkedWorkspaceId && !entry.linkedWorkspaceId) {
            entry.linkedWorkspaceId = enriched.linkedWorkspaceId;
          }
          if (enriched.linkedAgentId && !entry.linkedAgentId) {
            entry.linkedAgentId = enriched.linkedAgentId;
          }
          if (
            enriched.trueDurationMs !== null &&
            entry.id.startsWith("ag-sidecar-")
          ) {
            entry.durationMs = enriched.trueDurationMs;
            entry.durationFormatted = formatDurationMs(enriched.trueDurationMs);
          }
        }),
      );
    }

    // Coverage ledger counts over ALL raw runs (raw totals, never hiding duplicates)
    coverage.totalRuns += mappedRuns.length;
    coverage.foldedDuplicateRuns += foldResult.foldedCount;
    for (const r of mappedRuns) {
      if (r.workspaceId) {
        coverage.realSessionRuns += 1;
        if (r.agentId && agentIdsForRotationAudit.size < 250) {
          agentIdsForRotationAudit.add(r.agentId);
        }
      } else {
        coverage.syntheticRuns += 1;
      }
      if (r.outputQuality === "writeback-only") {
        coverage.writebackMaskedRuns += 1;
      }
      const hasArtifact = Boolean(
        r.artifactSummary ||
          (r.artifactFiles && r.artifactFiles.length > 0) ||
          (r.artifactMetrics && r.artifactMetrics.length > 0),
      );
      if (hasArtifact) {
        coverage.enrichedArtifactRuns += 1;
      }
      const isHollow =
        !r.workspaceId &&
        !r.foldedIntoRunId &&
        (r.outputQuality === "stub" || r.outputQuality === "empty") &&
        !hasArtifact;
      if (isHollow) {
        coverage.hollowStubRuns += 1;
      }
    }

    let schedSucceeded = 0;
    let schedFailed = 0;
    let schedRunning = 0;
    for (const r of visibleRuns) {
      if (r.status === "succeeded") {
        schedSucceeded += 1;
        succeededRuns += 1;
      } else if (r.status === "failed") {
        schedFailed += 1;
        failedRuns += 1;
      } else if (r.status === "running") {
        schedRunning += 1;
        runningRuns += 1;
      }
      totalRuns += 1;
    }

    if (visibleRuns.length > 0) {
      schedulesWithRuns += 1;
    }

    for (const runEntry of visibleRuns) {
      allRecentRuns.push(runEntry);
    }

    if (input.onlyWithRuns && visibleRuns.length === 0) {
      continue;
    }

    if (queryLower) {
      const matched = matchesScheduleFilter(
        {
          id: sid,
          name: sname,
          status: normalizeScheduleStatus(raw.status),
          standbySlug,
          cronExpression: raw.cadence?.expression ?? "",
          timezone: raw.cadence?.timezone ?? "UTC",
          provider: cfg.provider ?? "antigravity",
          model: cfg.model ?? "default",
          cwd: cfg.cwd ?? "",
          promptPreview: compactPreview(prompt, 260),
          totalRuns: visibleRuns.length,
          failedRuns: schedFailed,
          runningRuns: schedRunning,
          lastRunStatus: visibleRuns[0]?.status ?? null,
          latestRunPreview: visibleRuns
            .map((r) => `${r.workspaceName ?? ""} ${r.outputPreview}`)
            .join(" "),
        },
        { query: queryLower, facet: "all" },
      );
      if (!matched) {
        continue;
      }
    }

    summaries.push({
      id: sid,
      name: sname,
      status: normalizeScheduleStatus(raw.status),
      isStandbyTwin,
      standbySlug,
      cronExpression: raw.cadence?.expression ?? "",
      timezone: raw.cadence?.timezone ?? "UTC",
      provider: cfg.provider ?? "antigravity",
      model: cfg.model ?? "default",
      modeId: cfg.modeId ?? "full-access",
      cwd: cfg.cwd ?? "",
      archiveOnFinish: cfg.archiveOnFinish !== false,
      prompt: isCompact ? "" : prompt,
      promptPreview: compactPreview(
        prompt.replace(STANDBY_MARKER_RE, "").replace(STANDBY_FALLBACK_SLUG_RE, "").trim(),
        260,
      ),
      nextRunAt: raw.nextRunAt ?? null,
      lastRunAt:
        raw.lastRunAt ??
        visibleRuns[0]?.endedAt ??
        visibleRuns[0]?.startedAt ??
        null,
      totalRuns: visibleRuns.length,
      succeededRuns: schedSucceeded,
      failedRuns: schedFailed,
      runningRuns: schedRunning,
      lastRunStatus: visibleRuns[0]?.status ?? null,
      runs: visibleRuns.slice(0, maxRuns),
    });
  }

  // Bounded rotated-transcript coverage check on non-compact inspection (Settings / detail)
  if (!isCompact && input.includeWorkspaceNames && agentIdsForRotationAudit.size > 0) {
    try {
      const idx = await getAgentIndex({ agentsRoot: path.join(paseoDir, "agents") });
      const cidsToCheck: string[] = [];
      for (const aid of agentIdsForRotationAudit) {
        const rec = idx.byId.get(aid);
        if (rec && rec.provider === "antigravity" && rec.conversationId) {
          cidsToCheck.push(rec.conversationId);
        }
      }
      const CHUNK = 32;
      for (let i = 0; i < cidsToCheck.length; i += CHUNK) {
        const hits = await Promise.all(
          cidsToCheck.slice(i, i + CHUNK).map(async (cid) => {
            const tp = await resolveBestAntigravityTranscriptPath(cid, resolvedHomeDir);
            return tp ? 0 : 1;
          }),
        );
        for (const miss of hits) {
          coverage.rotatedTranscriptRuns += miss;
        }
      }
    } catch {
      // Ignore agent index read error in isolated test dirs
    }
  }

  // Sort schedules: those with runs first (by latest run timestamp), then active before paused
  summaries.sort((a, b) => {
    if ((a.totalRuns > 0) !== (b.totalRuns > 0)) {
      return a.totalRuns > 0 ? -1 : 1;
    }
    if (a.lastRunAt && b.lastRunAt && a.lastRunAt !== b.lastRunAt) {
      return b.lastRunAt.localeCompare(a.lastRunAt);
    }
    if (a.status !== b.status) {
      return a.status === "active" ? -1 : 1;
    }
    return a.name.localeCompare(b.name);
  });

  allRecentRuns.sort((a, b) =>
    (b.startedAt ?? b.scheduledFor ?? "").localeCompare(
      a.startedAt ?? a.scheduledFor ?? "",
    ),
  );

  const paseoProjectsDir = path.join(paseoDir, "projects");
  const projectLastActiveByKey = await resolveProjectLastActiveByKey(
    paseoProjectsDir,
    summaries,
  );

  const workspaceScheduleMap: Record<
    string,
    { scheduleId: string; scheduleName: string; isRunning: boolean; runStatus: string }
  > = {};

  for (const active of activeAgents) {
    const s = summaries.find((x) => x.id === active.scheduleId);
    if (s) {
      const cleanWid = active.workspaceId.replace(/^(?:local|srv_[^:]+):/, "").trim();
      if (active.isRunning) {
        const existingMatchingRun = (s.runs ?? []).find(
          (r) =>
            r.agentId === active.agentId ||
            (cleanWid && r.workspaceId?.replace(/^(?:local|srv_[^:]+):/, "").trim() === cleanWid),
        );
        const wasAlreadyCountedRunning = existingMatchingRun?.status === "running";

        if (!wasAlreadyCountedRunning) {
          s.runningRuns = (s.runningRuns ?? 0) + 1;
          runningRuns += 1;
        }
        s.lastRunStatus = "running";

        if (cleanWid) {
          workspaceScheduleMap[cleanWid] = {
            scheduleId: s.id,
            scheduleName: s.name,
            isRunning: true,
            runStatus: "running",
          };
        }
        const bestStartedAt = active.startedAt ?? active.createdAt ?? new Date().toISOString();
        if (existingMatchingRun) {
          existingMatchingRun.status = "running";
          if (!existingMatchingRun.startedAt || active.startedAt) {
            existingMatchingRun.startedAt = bestStartedAt;
          }
          existingMatchingRun.endedAt = null;
          existingMatchingRun.durationFormatted = "running…";
        } else {
          const inFlightRun: ScheduleRunEntry = {
            id: `in-flight-${active.agentId}`,
            scheduleId: s.id,
            scheduleName: s.name,
            status: "running",
            scheduledFor: active.createdAt ?? bestStartedAt,
            startedAt: bestStartedAt,
            endedAt: null,
            durationMs: null,
            durationFormatted: "running…",
            agentId: active.agentId,
            workspaceId: active.workspaceId,
            workspaceName:
              activeWorkspacesMap.get(active.workspaceId) ??
              activeWorkspacesMap.get(cleanWid) ??
              null,
            isArchived: false,
            output: "",
            outputPreview: "Running…",
            error: null,
          };
          s.runs = [inFlightRun, ...(s.runs ?? [])];
          s.totalRuns = (s.totalRuns ?? 0) + 1;
          totalRuns += 1;
          allRecentRuns.unshift(inFlightRun);
        }
      } else if (cleanWid && !workspaceScheduleMap[cleanWid]) {
        workspaceScheduleMap[cleanWid] = {
          scheduleId: s.id,
          scheduleName: s.name,
          isRunning: false,
          runStatus: active.status,
        };
      }
    }
  }

  for (const r of allRecentRuns) {
    if (r.workspaceId) {
      const cleanWid = r.workspaceId.replace(/^(?:local|srv_[^:]+):/, "").trim();
      if (cleanWid && !workspaceScheduleMap[cleanWid]) {
        workspaceScheduleMap[cleanWid] = {
          scheduleId: r.scheduleId,
          scheduleName: r.scheduleName,
          isRunning: r.status === "running",
          runStatus: r.status,
        };
      }
    }
  }

  const durationMs = Date.now() - startMs;
  return {
    ok: true,
    schedulesDir,
    totalSchedules: rawSchedules.length,
    schedulesWithRuns,
    totalRuns,
    succeededRuns,
    failedRuns,
    runningRuns,
    schedules: summaries,
    recentRuns: isCompact ? [] : allRecentRuns.slice(0, 50),
    workspaceScheduleMap,
    projectLastActiveByKey,
    coverage,
    durationMs,
    message: `Inspected ${rawSchedules.length} schedules (${schedulesWithRuns} with runs, ${totalRuns} total runs) in ${durationMs}ms`,
  };
}

function extractTimelineItemText(item: {
  text?: string;
  message?: string;
  content?: unknown;
}): string {
  const direct = (item.text ?? item.message ?? "").trim();
  if (direct) return direct;
  if (typeof item.content === "string") {
    return item.content.trim();
  }
  if (Array.isArray(item.content)) {
    const parts: string[] = [];
    for (const part of item.content) {
      if (typeof part === "string") {
        parts.push(part);
      } else if (part && typeof part === "object") {
        const rec = part as { text?: unknown; content?: unknown };
        if (typeof rec.text === "string") parts.push(rec.text);
        else if (typeof rec.content === "string") parts.push(rec.content);
      }
    }
    return parts.join("\n").trim();
  }
  return "";
}

function cleanSchedulePreviewUserText(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const unwrapped = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(trimmed);
  const candidate = unwrapped?.[1]?.trim() ? unwrapped[1].trim() : trimmed;
  const cleaned = cleanAntigravityReplayPromptText(candidate);
  if (cleaned) return cleaned;
  const marker = "<user prompt>:";
  const idx = trimmed.indexOf(marker);
  if (idx !== -1 && trimmed.includes("<system starter prompt in paseo>")) {
    const after = trimmed.slice(idx + marker.length).trim();
    if (after) return after;
  }
  return trimmed;
}

function cleanSchedulePreviewAssistantText(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  return sanitizeLeakedAntigravitySystemMessages(trimmed).text.trim() || trimmed;
}

async function readClaudeSessionTranscriptFallback(
  sessionId: string,
  homeDir: string,
): Promise<ScheduleRunTimelineMessage[]> {
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(sessionId)) return [];
  const projectsDir = path.join(homeDir, ".claude", "projects");
  try {
    const dirs = await fs.readdir(projectsDir, { withFileTypes: true });
    for (const d of dirs) {
      if (!d.isDirectory()) continue;
      const cand = path.join(projectsDir, d.name, `${sessionId}.jsonl`);
      const tail = await readTranscriptTailChunk(cand, {
        initialBytes: 512 * 1024,
        maxBytes: 2 * 1024 * 1024,
      });
      if (!tail) continue;
      const out: ScheduleRunTimelineMessage[] = [];
      const lines = tail.text.split("\n");
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i]!.trim();
        if (!line) continue;
        try {
          const row = JSON.parse(line) as {
            type?: string;
            uuid?: string;
            timestamp?: string;
            message?: { role?: string; content?: unknown };
          };
          const role = row.message?.role ?? (row.type === "user" || row.type === "assistant" ? row.type : null);
          if (role !== "user" && role !== "assistant") continue;
          const text = extractTimelineItemText({ content: row.message?.content });
          if (!text) continue;
          out.push({
            id: row.uuid ?? `claude-${i}`,
            role,
            text: role === "user" ? cleanSchedulePreviewUserText(text) : text.slice(0, 12_000),
            timestamp: row.timestamp ?? null,
          });
        } catch {
          // skip malformed line
        }
      }
      if (out.length > 0) return out.slice(-80);
    }
  } catch {
    // ignore missing Claude projects directory
  }
  return [];
}

async function loadDiskTranscriptFallback(options: {
  paseoDir: string;
  homeDir: string;
  agentId: string | null;
  workspaceId: string | null;
  runOutput: string;
  linkedConversationId?: string | null;
  semanticDbPath?: string;
  cliSummariesDbPath?: string;
  ideSummariesDbPath?: string;
  restoreFromVault?: (conversationId: string) => Promise<boolean>;
}): Promise<{
  entries: ScheduleRunTimelineMessage[];
  source: "disk-transcript" | "vault-restore" | "semantic-db" | "summaries-db" | null;
  conversationId: string | null;
}> {
  const pointers = extractStructuredRunPointers(options.runOutput);
  let conversationId: string | null =
    options.linkedConversationId ?? pointers.linkedConversationId ?? null;
  let nonAgyProvider: string | null = null;
  let nonAgySessionId: string | null = null;

  if (!conversationId && (options.agentId || options.workspaceId)) {
    try {
      const idx = await getAgentIndex({ agentsRoot: path.join(options.paseoDir, "agents") });
      const byId = options.agentId ? idx.byId.get(options.agentId) ?? null : null;
      const byWs =
        !byId && options.workspaceId
          ? (idx.byWorkspaceId.get(options.workspaceId) ?? [])
              .filter((r) => !r.isTitleGenerator)
              .sort((a, b) => b.updatedAtMs - a.updatedAtMs)[0] ?? null
          : null;
      const matched = byId ?? byWs;
      if (matched) {
        if (matched.conversationId) {
          conversationId = matched.conversationId;
        } else if (matched.provider !== "antigravity" && matched.sessionId) {
          nonAgyProvider = matched.provider;
          nonAgySessionId = matched.sessionId;
        }
      }
    } catch {
      // Fall through to legacy Antigravity lookup
    }
  }

  if (!conversationId && !nonAgySessionId && (options.agentId || options.workspaceId)) {
    try {
      const rec = await findAntigravityAgentRecordFast(options.paseoDir, {
        agentId: options.agentId ?? undefined,
        workspaceId: options.workspaceId ?? undefined,
      });
      if (rec) {
        conversationId = extractConversationId(rec);
      }
    } catch {
      // Ignore agent lookup errors
    }
  }

  // Non-Antigravity transcript fallback (e.g. Claude Code JSONL)
  if (!conversationId && nonAgyProvider === "claude" && nonAgySessionId) {
    const claudeEntries = await readClaudeSessionTranscriptFallback(
      nonAgySessionId,
      options.homeDir,
    );
    if (claudeEntries.length > 0) {
      return {
        entries: claudeEntries,
        source: "disk-transcript",
        conversationId: nonAgySessionId,
      };
    }
  }

  if (!conversationId) {
    return { entries: [], source: null, conversationId: null };
  }

  const readParsedTranscript = async (
    tpPath: string,
    cid: string,
  ): Promise<ScheduleRunTimelineMessage[]> => {
    const tail = await readTranscriptTailChunk(tpPath, {
      initialBytes: 1024 * 1024,
      maxBytes: 4 * 1024 * 1024,
      stopWhen: (text) =>
        text.includes('"USER_INPUT"') || text.includes('"PLANNER_RESPONSE"'),
    });
    if (!tail) return [];
    const parsed = parseAntigravityTranscriptForReplay(tail.text, cid, {
      agentId: options.agentId ?? undefined,
      maxItems: 80,
      maxChars: 12_000,
    });
    const out: ScheduleRunTimelineMessage[] = [];
    for (const item of parsed) {
      if (item.kind !== "user_message" && item.kind !== "assistant_message") continue;
      const text =
        item.kind === "user_message"
          ? cleanSchedulePreviewUserText(item.text ?? "")
          : cleanSchedulePreviewAssistantText(item.text ?? "");
      if (!text) continue;
      out.push({
        id: item.id,
        role: item.kind === "user_message" ? "user" : "assistant",
        text,
        timestamp: item.timestamp ?? null,
      });
    }
    return out;
  };

  // Tier 2: Bounded local disk transcript
  try {
    const transcriptPath = await resolveBestAntigravityTranscriptPath(
      conversationId,
      options.homeDir,
    );
    if (transcriptPath) {
      const entries = await readParsedTranscript(transcriptPath, conversationId);
      if (entries.length > 0) {
        return { entries, source: "disk-transcript", conversationId };
      }
    }
  } catch {
    // Fall through to Tier 3 recovery
  }

  // Tier 3a: Webhook Hub CLI vault restore for rotated transcripts
  try {
    let restored = false;
    if (options.restoreFromVault) {
      restored = await options.restoreFromVault(conversationId);
    } else if (!process.env.NODE_TEST_CONTEXT) {
      const webhookHubBin =
        process.env.WEBHOOK_HUB_BIN || path.join(options.homeDir, ".local", "bin", "webhook-hub");
      try {
        await fs.access(webhookHubBin);
        await execFileAsync(webhookHubBin, ["antigravity", "restore", conversationId, "--root", "cli"], {
          timeout: 15_000,
        });
        restored = true;
      } catch {
        restored = false;
      }
    }
    if (restored) {
      const restoredPath = await resolveBestAntigravityTranscriptPath(
        conversationId,
        options.homeDir,
      );
      if (restoredPath) {
        const entries = await readParsedTranscript(restoredPath, conversationId);
        if (entries.length > 0) {
          return { entries, source: "vault-restore", conversationId };
        }
      }
    }
  } catch {
    // Fall through to local index db fallback
  }

  // Tier 3b: Read-only semantic.db / conversation_summaries.db fallback
  const fromDb = loadRotatedTranscriptFromDbs(conversationId, {
    homeDir: options.homeDir,
    semanticDbPath: options.semanticDbPath,
    cliSummariesDbPath: options.cliSummariesDbPath,
    ideSummariesDbPath: options.ideSummariesDbPath,
  });
  if (fromDb && fromDb.entries.length > 0) {
    return {
      entries: fromDb.entries,
      source: fromDb.source,
      conversationId,
    };
  }

  return { entries: [], source: null, conversationId };
}

export async function handleOpenScheduleRunSession(
  input: RpcInput<typeof openScheduleRunSessionRpc>,
  context: PluginHandlerContext,
  options?: {
    schedulesDir?: string;
    bridge?: DaemonScheduleBridge;
    spawnDetachedRunOnce?: (scheduleId: string) => void;
    homeDir?: string;
    sidecarDataDir?: string;
    semanticDbPath?: string;
    cliSummariesDbPath?: string;
    ideSummariesDbPath?: string;
    restoreFromVault?: (conversationId: string) => Promise<boolean>;
  },
) {
  const startMs = Date.now();
  const action = input.action ?? "open-run";
  if (
    action === "toggle-archive-on-finish" ||
    action === "recover-due" ||
    action === "auto-evolve" ||
    action === "run-now"
  ) {
    invalidateScheduleRunsCache();
  }
  const schedulesDir =
    options?.schedulesDir ?? path.join(os.homedir(), ".paseo", "schedules");
  const paseoDir = path.dirname(schedulesDir);
  const scheduleId = input.scheduleId.trim();

  const diskList = await readSchedulesFromDisk(schedulesDir, scheduleId);
  const sched = diskList[0];
  const scheduleName = (sched?.name ?? "").trim() || scheduleId;
  const runs = Array.isArray(sched?.runs) ? sched.runs : [];

  let targetRun: RawScheduleRunOnDisk | undefined;
  if (input.runId) {
    targetRun = runs.find((r) => r.id === input.runId);
    if (!targetRun && input.runId.startsWith("ag-sidecar-") && sched?.prompt) {
      const m =
        STANDBY_MARKER_RE.exec(sched.prompt) ?? STANDBY_FALLBACK_SLUG_RE.exec(sched.prompt);
      const slug = m?.groups?.slug;
      if (slug) {
        const sidecarDataDir = path.join(os.homedir(), ".gemini", "antigravity", "sidecar_data");
        const sidecarRuns = await readFallbackSidecarRuns(slug, sidecarDataDir, 100);
        targetRun = sidecarRuns.find((r) => r.id === input.runId);
      }
    }
  } else {
    targetRun = runs[runs.length - 1];
  }

  const resolvedRunId = targetRun?.id ?? input.runId ?? null;
  const resolvedWorkspaceId =
    input.workspaceId?.trim() || targetRun?.workspaceId || null;
  const resolvedAgentId = input.agentId?.trim() || targetRun?.agentId || null;
  const runOutput = targetRun?.output ?? "";
  const runError = targetRun?.error ?? null;

  if (action === "toggle-archive-on-finish") {
    const currentArchive = sched?.target?.config?.archiveOnFinish !== false;
    const desiredArchive =
      typeof input.archiveOnFinish === "boolean"
        ? input.archiveOnFinish
        : !currentArchive;

    if (!input.dryRun) {
      try {
        await withScheduleDaemonBridge(async (bridge) => {
          if (bridge.scheduleUpdate) {
            await bridge.scheduleUpdate({
              id: scheduleId,
              newAgentConfig: {
                provider: sched?.target?.config?.provider ?? "antigravity",
                model: sched?.target?.config?.model ?? null,
                modeId: sched?.target?.config?.modeId ?? null,
                cwd: sched?.target?.config?.cwd,
                archiveOnFinish: desiredArchive,
              },
            });
          }
        }, options?.bridge);
      } catch {
        // Fallback to direct JSON patch if daemon rejects partial update
      }
      if (sched) {
        const filePath = path.join(schedulesDir, `${scheduleId}.json`);
        try {
          const raw = JSON.parse(await fs.readFile(filePath, "utf-8"));
          raw.target = raw.target ?? { type: "new-agent", config: {} };
          raw.target.config = raw.target.config ?? {};
          raw.target.config.archiveOnFinish = desiredArchive;
          await fs.writeFile(filePath, `${JSON.stringify(raw, null, 2)}\n`, "utf-8");
        } catch {
          // Ignore if read-only in test
        }
      }
    }

    const durationMs = Date.now() - startMs;
    return {
      ok: true,
      action,
      scheduleId,
      scheduleName,
      runId: resolvedRunId,
      workspaceId: resolvedWorkspaceId,
      workspaceName: null,
      agentId: resolvedAgentId,
      unarchived: false,
      archiveOnFinish: desiredArchive,
      timelineEntries: [],
      output: runOutput,
      error: runError,
      durationMs,
      message: `Set archiveOnFinish=${desiredArchive} for schedule "${scheduleName}" (${scheduleId})`,
    };
  }

  if (action === "recover-due") {
    const scriptPath = path.join(
      os.homedir(),
      ".agents",
      "skills",
      "scheduled-task-rescheduler",
      "scripts",
      "paseo_cadence.py",
    );
    const args = ["-B", scriptPath, "recover", "--json"];
    if (!input.dryRun) {
      args.push("--execute");
    }
    if (scheduleId) {
      args.push(scheduleId);
    }
    try {
      const { stdout } = await execFileAsync("python3", args, {
        timeout: 45_000,
      }).catch((err: { stdout?: string; stderr?: string; message?: string }) => {
        if (err.stdout) return { stdout: err.stdout, stderr: err.stderr ?? "" };
        throw err;
      });
      const parsed = JSON.parse(stdout) as {
        graded?: number;
        counts?: Record<string, number>;
        due?: Array<{ schedule_id?: string; name?: string; slot?: string; detail?: string }>;
        fired?: Array<{ schedule_id?: string; name?: string; fired?: { run_id?: string } }>;
        fire_errors?: Array<{ detail?: string }>;
      };
      const dueCount = (parsed.due ?? []).length;
      const firedCount = (parsed.fired ?? []).length;
      const durationMs = Date.now() - startMs;
      return {
        ok: (parsed.fire_errors ?? []).length === 0,
        action,
        scheduleId: scheduleId || "all",
        scheduleName: scheduleId ? scheduleName : "All Active Paseo Schedules",
        runId: parsed.fired?.[0]?.fired?.run_id ?? null,
        workspaceId: null,
        workspaceName: null,
        agentId: null,
        unarchived: false,
        archiveOnFinish: null,
        timelineEntries: [],
        output: stdout,
        error: parsed.fire_errors?.[0]?.detail ?? null,
        durationMs,
        message: input.dryRun
          ? `[dry-run] Graded ${parsed.graded ?? 0} active schedules · ${dueCount} due for recovery`
          : `Recovered ${firedCount}/${dueCount} due schedule slot(s) across ${parsed.graded ?? 0} active schedules`,
      };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const durationMs = Date.now() - startMs;
      return {
        ok: false,
        action,
        scheduleId: scheduleId || "all",
        scheduleName: scheduleId ? scheduleName : "All Active Paseo Schedules",
        runId: null,
        workspaceId: null,
        workspaceName: null,
        agentId: null,
        unarchived: false,
        archiveOnFinish: null,
        timelineEntries: [],
        output: "",
        error: errMsg,
        durationMs,
        message: `Failed running paseo_cadence.py recover: ${errMsg}`,
      };
    }
  }

  if (action === "auto-evolve") {
    const scriptPath = path.join(
      os.homedir(),
      ".agents",
      "skills",
      "scheduled-task-rescheduler",
      "scripts",
      "cadence_ctl.py",
    );
    const args = ["-B", scriptPath, "evolve-sidecars"];
    if (input.dryRun) {
      args.push("--dry-run");
    }
    if (scheduleId) {
      const slug = sched?.prompt
        ? STANDBY_MARKER_RE.exec(sched.prompt)?.groups?.slug
        : undefined;
      args.push("--slug", slug || scheduleId);
    }
    try {
      const { stdout, stderr } = await execFileAsync("python3", args, {
        timeout: 90_000,
      }).catch((err: { stdout?: string; stderr?: string; message?: string }) => {
        if (err.stdout) return { stdout: err.stdout, stderr: err.stderr ?? "" };
        throw err;
      });
      const evolvedMatch = /Evolved:\s+(\d+)/.exec(stdout);
      const scannedMatch = /Total Scanned:\s+(\d+)/.exec(stdout);
      const evolvedCount = evolvedMatch ? Number(evolvedMatch[1]) : 0;
      const scannedCount = scannedMatch ? Number(scannedMatch[1]) : 0;
      const durationMs = Date.now() - startMs;
      return {
        ok: true,
        action,
        scheduleId: scheduleId || "all",
        scheduleName: scheduleId ? scheduleName : "All Cadences & Paseo Twins",
        runId: null,
        workspaceId: null,
        workspaceName: null,
        agentId: null,
        unarchived: false,
        archiveOnFinish: null,
        timelineEntries: [],
        output: stdout || stderr,
        error: null,
        durationMs,
        message: input.dryRun
          ? `[dry-run] Scanned ${scannedCount} cadence(s) · ${evolvedCount} would auto-evolve`
          : `Auto-evolved ${evolvedCount}/${scannedCount} cadence(s) & synchronized Paseo twins`,
      };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const durationMs = Date.now() - startMs;
      return {
        ok: false,
        action,
        scheduleId: scheduleId || "all",
        scheduleName: scheduleId ? scheduleName : "All Cadences & Paseo Twins",
        runId: null,
        workspaceId: null,
        workspaceName: null,
        agentId: null,
        unarchived: false,
        archiveOnFinish: null,
        timelineEntries: [],
        output: "",
        error: errMsg,
        durationMs,
        message: `Failed running cadence auto-evolve: ${errMsg}`,
      };
    }
  }

  if (action === "run-now") {
    if (!input.dryRun) {
      if (options?.spawnDetachedRunOnce) {
        options.spawnDetachedRunOnce(scheduleId);
      } else {
        const paseoBin = path.join(os.homedir(), ".local", "bin", "paseo");
        const child = spawn(paseoBin, ["schedule", "run-once", scheduleId, "--json"], {
          detached: true,
          stdio: "ignore",
        });
        child.unref();
      }
    }
    const durationMs = Date.now() - startMs;
    return {
      ok: true,
      action,
      scheduleId,
      scheduleName,
      runId: resolvedRunId,
      workspaceId: resolvedWorkspaceId,
      workspaceName: null,
      agentId: resolvedAgentId,
      unarchived: false,
      archiveOnFinish: sched?.target?.config?.archiveOnFinish !== false,
      timelineEntries: [],
      output: runOutput,
      error: runError,
      durationMs,
      message: input.dryRun
        ? `[dry-run] Would trigger run-once for "${scheduleName}" (${scheduleId})`
        : `Triggered immediate run for "${scheduleName}" (${scheduleId})`,
    };
  }

  let workspaceName: string | null = null;
  let unarchived = false;
  let restoreError: string | null = null;
  let workspaceUnavailableMessage: string | null = null;
  const timelineEntries: ScheduleRunTimelineMessage[] = [];

  try {
    await withScheduleDaemonBridge(async (bridge) => {
      if (resolvedWorkspaceId && bridge.inspectWorkspaceRecovery) {
        try {
          const rec = await bridge.inspectWorkspaceRecovery(resolvedWorkspaceId);
          workspaceName = rec.workspaceName ?? null;
          const needsUnarchive =
            rec.action === "unarchive" || rec.kind === "recoverable";
          if (
            action === "open-run" &&
            !input.dryRun &&
            needsUnarchive &&
            bridge.restoreWorkspace
          ) {
            try {
              await bridge.restoreWorkspace(resolvedWorkspaceId);
              unarchived = true;
              invalidateScheduleRunsCache();
            } catch (err) {
              restoreError = err instanceof Error ? err.message : String(err);
            }
          } else if (
            action === "open-run" &&
            rec.kind === "unavailable" &&
            rec.reason &&
            rec.reason !== "workspace_not_archived"
          ) {
            workspaceUnavailableMessage =
              rec.message || `Workspace ${resolvedWorkspaceId} is unavailable (${rec.reason})`;
          }
        } catch {
          // Workspace may already be active
        }
      }

      const shouldFetchTimeline =
        action === "preview-timeline" ||
        input.includeTimeline !== false ||
        Boolean(restoreError || workspaceUnavailableMessage);

      if (shouldFetchTimeline && resolvedAgentId && bridge.fetchAgentTimeline) {
        try {
          const tl = await bridge.fetchAgentTimeline(resolvedAgentId, {
            direction: "tail",
            limit: 200,
            projection: "projected",
          });
          for (const [idx, entry] of (tl.entries ?? []).entries()) {
            const item = entry.item;
            if (!item) continue;
            const rawText = extractTimelineItemText(item);
            if (!rawText) continue;
            const role =
              item.type === "user_message"
                ? "user"
                : item.type === "assistant_message"
                  ? "assistant"
                  : item.role ?? item.type ?? "event";
            const text =
              role === "user"
                ? cleanSchedulePreviewUserText(rawText)
                : role === "assistant"
                  ? cleanSchedulePreviewAssistantText(rawText)
                  : rawText;
            if (!text) continue;
            timelineEntries.push({
              id: item.messageId ?? `tl-${idx + 1}`,
              role,
              text,
              timestamp: entry.timestamp ?? null,
            });
          }
        } catch {
          // Ignore timeline fetch error if agent snapshot is unavailable
        }
      }
    }, options?.bridge);
  } catch {
    // Fallback to on-disk run output & local transcript when daemon bridge is unavailable
  }

  let resolutionSource: ScheduleRunResolutionSource | undefined =
    timelineEntries.length > 0 ? "daemon-timeline" : undefined;

  const resolvedHomeDir = options?.homeDir ?? os.homedir();
  const promptText = sched?.prompt ?? "";
  const standbyMatch =
    STANDBY_MARKER_RE.exec(promptText) ?? STANDBY_FALLBACK_SLUG_RE.exec(promptText);
  const identity = extractCadenceIdentity({
    runId: resolvedRunId,
    output: runOutput,
    prompt: promptText,
    scheduleName,
    standbySlug: standbyMatch?.groups?.slug ?? null,
  });

  // Tier 4 artifacts are always gathered on preview-timeline (and on open-run failure) so
  // users get clickable report/receipt/state chips and linked sessions alongside or in place of chat.
  let artifactReport: string | null = null;
  let artifactMetrics: ScheduleRunArtifactMetric[] = [];
  let artifactFiles: ScheduleRunArtifactFile[] = [];
  let artifactSummary: string | null = null;
  let linkedConversationId: string | null = null;
  let linkedWorkspaceId: string | null = null;
  let linkedAgentId: string | null = null;

  const shouldLoadArtifacts =
    action === "preview-timeline" ||
    Boolean(restoreError || workspaceUnavailableMessage) ||
    (!resolvedWorkspaceId && !resolvedAgentId);

  if (shouldLoadArtifacts) {
    try {
      const isLatestRun =
        runs.length === 0 ||
        runs[runs.length - 1]?.id === resolvedRunId ||
        runs[0]?.id === resolvedRunId;
      const enriched = await loadCadenceArtifactsForRun({
        cwd: sched?.target?.config?.cwd ?? "",
        cadenceId: identity.cadenceId,
        slug: identity.slug,
        runId: resolvedRunId,
        startedAt: targetRun?.startedAt ?? null,
        endedAt: targetRun?.endedAt ?? null,
        output: runOutput,
        isLatestRun,
        includeFullReport: action === "preview-timeline" || Boolean(restoreError),
        sidecarDataDir: options?.sidecarDataDir,
      });
      artifactReport = enriched.artifactReport;
      artifactMetrics = enriched.artifactMetrics;
      artifactFiles = enriched.artifactFiles;
      artifactSummary = enriched.artifactSummary;
      linkedConversationId = enriched.linkedConversationId;
      linkedWorkspaceId = enriched.linkedWorkspaceId;
      linkedAgentId = enriched.linkedAgentId;
    } catch {
      // Fail open on missing .run/cadence/ directory
    }
  }

  // Tier 2 & Tier 3: Disk/vault/local-db transcript fallback when daemon returned empty
  const needsTimelineFallback =
    (action === "preview-timeline" ||
      input.includeTimeline !== false ||
      Boolean(restoreError || workspaceUnavailableMessage)) &&
    timelineEntries.length === 0;
  if (needsTimelineFallback) {
    const fallback = await loadDiskTranscriptFallback({
      paseoDir,
      homeDir: resolvedHomeDir,
      agentId: resolvedAgentId ?? linkedAgentId,
      workspaceId: resolvedWorkspaceId ?? linkedWorkspaceId,
      runOutput,
      linkedConversationId,
      semanticDbPath: options?.semanticDbPath,
      cliSummariesDbPath: options?.cliSummariesDbPath,
      ideSummariesDbPath: options?.ideSummariesDbPath,
      restoreFromVault: options?.restoreFromVault,
    });
    if (fallback.conversationId && !linkedConversationId) {
      linkedConversationId = fallback.conversationId;
    }
    for (const entry of fallback.entries) {
      timelineEntries.push(entry);
    }
    if (fallback.source && fallback.entries.length > 0) {
      resolutionSource = fallback.source;
    }
  }

  if (!resolutionSource) {
    if (artifactReport || artifactSummary || artifactFiles.length > 0) {
      resolutionSource = "cadence-artifact";
    } else {
      const qual = classifyScheduleRunOutputQuality({
        id: resolvedRunId,
        output: runOutput,
        error: runError,
      });
      resolutionSource =
        qual === "rich" || qual === "writeback-only" || Boolean(runError)
          ? "run-output"
          : "hollow-stub";
    }
  }

  const substantiveSummary = isWritebackOnlyText(runOutput)
    ? pickSubstantiveAssistantSummary(timelineEntries, artifactSummary)
    : artifactSummary;

  if (!workspaceName && resolvedWorkspaceId && action !== "open-run") {
    try {
      const list = await context.paseo.workspaces.list();
      const found = list.entries.find((w) => w.id === resolvedWorkspaceId);
      if (found) {
        workspaceName = found.title || found.name || null;
      }
    } catch {
      // Ignore
    }
  }

  const durationMs = Date.now() - startMs;
  const openFailedError =
    action === "open-run" ? (restoreError ?? workspaceUnavailableMessage) : null;
  const hasAnyTarget = Boolean(
    resolvedWorkspaceId ||
      resolvedAgentId ||
      linkedWorkspaceId ||
      timelineEntries.length > 0 ||
      artifactReport ||
      artifactFiles.length > 0 ||
      runOutput ||
      runError,
  );
  const ok = openFailedError ? false : hasAnyTarget;
  return {
    ok,
    action,
    scheduleId,
    scheduleName,
    runId: resolvedRunId,
    workspaceId: resolvedWorkspaceId,
    workspaceName,
    agentId: resolvedAgentId,
    unarchived,
    archiveOnFinish: sched?.target?.config?.archiveOnFinish !== false,
    timelineEntries,
    output: runOutput,
    error: openFailedError ?? runError,
    resolutionSource,
    artifactReport,
    artifactMetrics,
    artifactFiles,
    linkedConversationId,
    linkedWorkspaceId,
    linkedAgentId,
    substantiveSummary,
    durationMs,
    message: openFailedError
      ? openFailedError
      : ok
        ? action === "open-run"
          ? `Ready to open run ${resolvedRunId ?? "(latest)"} in workspace ${resolvedWorkspaceId ?? "-"}${unarchived ? " (unarchived automatically)" : ""}`
          : `Loaded ${timelineEntries.length} timeline message(s) (${resolutionSource}) for run ${resolvedRunId ?? "(latest)"}`
        : `No recorded runs found for schedule "${scheduleName}" (${scheduleId})`,
  };
}
