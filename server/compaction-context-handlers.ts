import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import * as os from "node:os";
import * as path from "node:path";
import {
  type AntigravityContextSnapshot,
  type AntigravityRuntimeContextLimits,
  type CompactionSummaryItem,
  type inspectAntigravityContextRpc,
  resolveAntigravityAutoCompactCeilingTokens,
  resolveAntigravityModelContextMaxTokens,
} from "../shared/compaction-context-contracts";
import {
  type CachedAgentRecord,
  getAgentIndex,
  readJsonFileCached,
  runWithConcurrency,
} from "./agent-index-cache";
import {
  DEFAULT_TAIL_CHUNK_BYTES,
  DEFAULT_TAIL_MAX_BYTES,
  TranscriptMtimeCache,
  readTranscriptTailChunk,
  resetTranscriptPathCacheForTesting,
  resolveAntigravityTranscriptPathFast,
} from "./transcript-tail";

type ParsedTranscriptMetrics = Omit<
  AntigravityContextSnapshot,
  "agentId" | "workspaceId" | "conversationId" | "model" | "contextWindowMaxTokens" | "autoCompactCeilingTokens"
>;

const transcriptMetricsCache = new TranscriptMtimeCache<ParsedTranscriptMetrics>(512);

export function resetCompactionContextCacheForTesting(): void {
  transcriptMetricsCache.clear();
  resetTranscriptPathCacheForTesting();
}

export function getCompactionContextCacheStats() {
  return {
    hits: transcriptMetricsCache.hits,
    misses: transcriptMetricsCache.misses,
    coalesced: transcriptMetricsCache.coalesced,
    size: transcriptMetricsCache.size,
  };
}

async function readAntigravityContextLimits(homeDir: string): Promise<AntigravityRuntimeContextLimits> {
  const limPath =
    process.env.VEC_AGY_CONTEXT_LIMITS_PATH ||
    path.join(homeDir, ".gemini", "antigravity-cli", "context_limits.json");
  const raw = await readJsonFileCached<Record<string, unknown>>(limPath, { statTtlMs: 5_000 });
  if (!raw || typeof raw !== "object") return {};
  const num = (v: unknown): number | undefined =>
    typeof v === "number" && Number.isFinite(v) && v >= 32_000 && v <= 2_000_000 ? Math.round(v) : undefined;
  return {
    effectiveGeminiMaxTokens: num(raw.effective_gemini_max_tokens),
    fallbackMaxTokens: num(raw.fallback_max_tokens),
    claude4MaxTokens: num(raw.claude_4_max_tokens),
    gptOssMaxTokens: num(raw.gpt_oss_max_tokens),
  };
}

export function cleanUserPromptBody(raw: string): string {
  let text = raw;
  const reqMatch = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(text);
  if (reqMatch?.[1] !== undefined) text = reqMatch[1];
  const directiveIdx = text.indexOf("\n\n<!-- vec-slash-directive -->");
  if (directiveIdx !== -1) text = text.slice(0, directiveIdx);
  text = text.replace(/^[\s\u200b]*(?:\/(?:plan|goal|grill-me|browser|schedule|learn|deepagent)\s+)+(?=\u200b)/i, "");
  text = text.replace(/^[\s\u200b]+/, "");
  text = text.replace(/(?:^|\r?\n\r?\n)[\s\u200b]*<system starter prompt in paseo>[\s\S]*?<user prompt>:\s*/gi, "\n");
  text = text.replace(/(?:^|\r?\n\r?\n)[\s\u200b]*<system starter prompt in paseo>[\s\S]*?\r?\n[ \t]*-{15,}[ \t]*(?:\r?\n|$)/gi, "\n");
  text = text.replace(/\r?\n\r?\n[\s\u200b]*<system starter prompt in paseo>[\s\S]*$/i, "");
  text = text.replace(/<!--\s*paseo-peers:start[\s\S]*?(?:<!--\s*paseo-peers:end[^>]*-->|$)/gi, "");
  text = text.replace(/^[\s\u200b]*<user prompt>:\s*/i, "");
  return text.trim();
}

function parseTranscriptMetricsOnly(rawTranscript: string): ParsedTranscriptMetrics {
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens = 0;
  let contextWindowUsedTokens = 0;
  let stepCount = 0;
  let compactionCount = 0;
  let lastUserBody = "";
  let lastCompaction: CompactionSummaryItem | null = null;
  const compactions: CompactionSummaryItem[] = [];
  let awaitingPostStepCompaction: CompactionSummaryItem | null = null;

  for (const line of rawTranscript.split("\n")) {
    if (!line) continue;
    if (
      !line.includes('"PLANNER_RESPONSE"') &&
      !line.includes('"CHECKPOINT"') &&
      !line.includes('"USER_INPUT"')
    ) {
      if (line.includes('"step_index"')) {
        const sm = /"step_index"\s*:\s*(\d+)/.exec(line);
        if (sm) {
          const nextCount = Number(sm[1]) + 1;
          if (nextCount > stepCount) stepCount = nextCount;
        }
      }
      continue;
    }

    let row: Record<string, unknown>;
    try {
      row = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const stepIdx = typeof row.step_index === "number" ? row.step_index : -1;
    if (stepIdx + 1 > stepCount) stepCount = stepIdx + 1;

    if (row.type === "USER_INPUT" && row.source === "USER_EXPLICIT" && typeof row.content === "string") {
      lastUserBody = cleanUserPromptBody(row.content);
      continue;
    }

    const u = row.usage && typeof row.usage === "object" ? (row.usage as Record<string, unknown>) : null;
    const inTok =
      typeof row.input_tokens === "number"
        ? row.input_tokens
        : u && typeof u.input_tokens === "number"
          ? u.input_tokens
          : 0;
    const cacheTok =
      typeof row.cache_read_tokens === "number"
        ? row.cache_read_tokens
        : u && typeof u.cache_read_tokens === "number"
          ? u.cache_read_tokens
          : 0;
    const outTok =
      typeof row.output_tokens === "number"
        ? row.output_tokens
        : u && typeof u.output_tokens === "number"
          ? u.output_tokens
          : 0;

    if (row.type === "PLANNER_RESPONSE") {
      const sum = inTok + cacheTok + outTok;
      if (sum > 0) {
        inputTokens += inTok;
        cachedInputTokens += cacheTok;
        outputTokens += outTok;
        contextWindowUsedTokens = sum;
        if (awaitingPostStepCompaction) {
          const measuredPost = inTok + cacheTok;
          if (measuredPost > 0 && measuredPost < awaitingPostStepCompaction.preTokens) {
            awaitingPostStepCompaction.postTokens = measuredPost;
          }
          awaitingPostStepCompaction = null;
        }
      }
      continue;
    }

    if (row.type === "CHECKPOINT") {
      const preTokens = inTok + cacheTok + outTok;
      const isDone = row.status !== "ACTIVE" && row.status !== "RUNNING";
      if (preTokens > 0) {
        inputTokens += inTok;
        cachedInputTokens += cacheTok;
        outputTokens += outTok;
      }
      const postTokens =
        preTokens > 42_000
          ? Math.min(preTokens, (outTok || 4_000) + 38_000)
          : preTokens > 0
            ? Math.max(outTok || 1_000, Math.round(preTokens * 0.35))
            : contextWindowUsedTokens;
      if (isDone) {
        compactionCount += 1;
        if (postTokens > 0) contextWindowUsedTokens = postTokens;
        const isManual =
          /^\u200b?\/compact(?:\s|$)/i.test(lastUserBody) ||
          /(?:^|\r?\n)[ \t]*\u200b?\/compact[ \t]*$/i.test(lastUserBody);
        const rawSummary = typeof row.content === "string" ? row.content : "";
        const cleanedSummary = rawSummary
          .replace(/^#\s*Resuming from a compaction\s*/i, "")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 220);
        const item: CompactionSummaryItem = {
          stepIndex: stepIdx >= 0 ? stepIdx : stepCount,
          trigger: isManual ? "manual" : "auto",
          preTokens,
          postTokens,
          createdAt: typeof row.created_at === "string" ? row.created_at : null,
          summaryPreview: cleanedSummary,
        };
        compactions.push(item);
        lastCompaction = item;
        awaitingPostStepCompaction = item;
      }
    }
  }

  return {
    contextWindowUsedTokens,
    inputTokens,
    outputTokens,
    cachedInputTokens,
    stepCount,
    compactionCount,
    lastCompaction,
    compactions: compactions.slice(-25),
  };
}

export function parseAntigravityTranscriptContext(
  rawTranscript: string,
  modelId?: string | null,
  limits?: AntigravityRuntimeContextLimits | null,
): Omit<AntigravityContextSnapshot, "agentId" | "workspaceId" | "conversationId" | "model"> {
  const contextWindowMaxTokens = resolveAntigravityModelContextMaxTokens(modelId);
  const autoCompactCeilingTokens = resolveAntigravityAutoCompactCeilingTokens(modelId, limits);
  return {
    contextWindowMaxTokens,
    autoCompactCeilingTokens,
    ...parseTranscriptMetricsOnly(rawTranscript),
  };
}

async function readParsedTranscriptMetricsCached(
  transcriptPath: string,
  includeCompactionHistory: boolean,
): Promise<ParsedTranscriptMetrics | null> {
  const cacheKey = `${transcriptPath}|${includeCompactionHistory ? "hist" : "live"}`;
  return transcriptMetricsCache.getOrCompute(cacheKey, transcriptPath, async () => {
    const tail = await readTranscriptTailChunk(transcriptPath, {
      initialBytes: DEFAULT_TAIL_CHUNK_BYTES,
      maxBytes: includeCompactionHistory ? DEFAULT_TAIL_MAX_BYTES : 2 * 1024 * 1024,
      stopWhen: (text) => {
        const hasPlannerTokens =
          text.includes('"PLANNER_RESPONSE"') &&
          (text.includes('"input_tokens"') || text.includes('"cache_read_tokens"'));
        const hasCheckpoint = text.includes('"CHECKPOINT"');
        return hasPlannerTokens || hasCheckpoint;
      },
    });
    if (!tail) {
      return {
        contextWindowUsedTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        stepCount: 0,
        compactionCount: 0,
        lastCompaction: null,
        compactions: [],
      };
    }
    return parseTranscriptMetricsOnly(tail.text);
  });
}

export async function handleInspectAntigravityContext(
  input: RpcInput<typeof inspectAntigravityContextRpc>,
  options?: { homeDir?: string },
): Promise<RpcOutput<typeof inspectAntigravityContextRpc>> {
  const startMs = Date.now();
  const homeDir = options?.homeDir ?? os.homedir();
  const targetAgentSet =
    input.agentIds && input.agentIds.length > 0
      ? new Set(input.agentIds.map((x) => x.trim()).filter(Boolean))
      : null;
  const targetWorkspaceId = input.workspaceId?.trim() || null;

  const [agentIndex, runtimeLimits] = await Promise.all([
    getAgentIndex({ homeDir }),
    readAntigravityContextLimits(homeDir),
  ]);

  if (agentIndex.records.length === 0) {
    return {
      ok: true,
      items: [],
      message: "No Paseo agent records found on disk",
      durationMs: Date.now() - startMs,
    };
  }

  const maxScan = targetAgentSet ? targetAgentSet.size + 10 : targetWorkspaceId ? 1000 : 200;
  let candidates: CachedAgentRecord[];

  if (targetAgentSet) {
    candidates = [];
    for (const id of targetAgentSet) {
      const rec = agentIndex.byId.get(id);
      if (rec && rec.provider === "antigravity") {
        if (!targetWorkspaceId || rec.workspaceId === targetWorkspaceId) {
          candidates.push(rec);
        }
      }
    }
  } else if (targetWorkspaceId) {
    candidates = (agentIndex.byWorkspaceId.get(targetWorkspaceId) ?? []).filter(
      (rec) => rec.provider === "antigravity",
    );
  } else {
    candidates = agentIndex.antigravityRecords;
  }

  const bounded = candidates.slice(0, maxScan);
  const includeHistory = input.includeCompactionHistory !== false;

  const resolved = await runWithConcurrency(bounded, 12, async (record): Promise<AntigravityContextSnapshot | null> => {
    const agentId = record.id;
    const conversationId = record.conversationId;
    const model = record.model;
    const contextWindowMaxTokens = resolveAntigravityModelContextMaxTokens(model);
    const autoCompactCeilingTokens = resolveAntigravityAutoCompactCeilingTokens(model, runtimeLimits);

    if (!conversationId) {
      return {
        agentId,
        workspaceId: record.workspaceId,
        conversationId: null,
        model,
        contextWindowMaxTokens,
        autoCompactCeilingTokens,
        contextWindowUsedTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        stepCount: 0,
        compactionCount: 0,
        lastCompaction: null,
      };
    }

    const tp = await resolveAntigravityTranscriptPathFast(conversationId, homeDir, {
      preferCompact: true,
    });
    if (!tp) return null;

    const metrics = await readParsedTranscriptMetricsCached(tp, includeHistory);
    if (!metrics) return null;

    return {
      agentId,
      workspaceId: record.workspaceId,
      conversationId,
      model,
      contextWindowMaxTokens,
      autoCompactCeilingTokens,
      ...metrics,
      lastCompaction: includeHistory ? metrics.lastCompaction : null,
      compactions: includeHistory ? metrics.compactions : undefined,
    };
  });

  const items = resolved.filter((item): item is AntigravityContextSnapshot => item !== null);

  return {
    ok: true,
    items,
    message: `Inspected ${items.length} Antigravity session(s)`,
    durationMs: Date.now() - startMs,
  };
}
