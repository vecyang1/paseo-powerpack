import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const ThreadSearchScopeSchema = z.enum([
  "paseo_active",
  "paseo_archived",
  "antigravity_cli",
  "antigravity_ide",
  "claude",
  "codex",
  "cloud_vault",
]);
export type ThreadSearchScope = z.infer<typeof ThreadSearchScopeSchema>;

export const ALL_THREAD_SEARCH_SCOPES: readonly ThreadSearchScope[] = [
  "paseo_active",
  "paseo_archived",
  "antigravity_cli",
  "antigravity_ide",
  "claude",
  "codex",
  "cloud_vault",
];

export const ThreadHitKindSchema = z.enum([
  "paseo_active",
  "paseo_archived",
  "external_cli",
  "external_ide",
  "claude",
  "codex",
  "cloud_vault",
]);
export type ThreadHitKind = z.infer<typeof ThreadHitKindSchema>;

export const ThreadMatchFieldSchema = z.enum([
  "id",
  "title",
  "harness_title",
  "user_prompt",
  "assistant_reply",
  "transcript",
  "cwd",
]);
export type ThreadMatchField = z.infer<typeof ThreadMatchFieldSchema>;

export const ThreadStorageStateSchema = z.enum([
  "live",
  "archived_paseo",
  "local_transcript",
  "local_vault",
  "cloud_gdrive",
  "summary_only",
  "backup_snapshot",
]);
export type ThreadStorageState = z.infer<typeof ThreadStorageStateSchema>;

export const PastThreadSearchHitSchema = z.object({
  id: z.string(),
  kind: ThreadHitKindSchema,
  title: z.string(),
  harnessTitle: z.string().nullable(),
  subtitle: z.string(),
  matchSnippet: z.string(),
  matchField: ThreadMatchFieldSchema,
  score: z.number(),
  updatedAt: z.string().nullable(),
  workspaceId: z.string().nullable(),
  agentId: z.string().nullable(),
  provider: z.string().nullable(),
  conversationId: z.string().nullable(),
  archived: z.boolean(),
  storageState: ThreadStorageStateSchema,
  remoteArchive: z.string().nullable(),
  transcriptPath: z.string().nullable(),
  restoreCommand: z.string().nullable(),
  cwd: z.string().nullable(),
  projectName: z.string().nullable(),
  sourceHome: z.enum(["paseo", "cli", "ide", "claude", "codex", "backup"]),
});
export type PastThreadSearchHit = z.infer<typeof PastThreadSearchHitSchema>;

export const ThreadSearchIndexStatsSchema = z.object({
  paseoActiveWorkspaces: z.number().int(),
  paseoArchivedWorkspaces: z.number().int(),
  paseoAgents: z.number().int(),
  antigravityCliSummaries: z.number().int(),
  antigravityIdeSummaries: z.number().int(),
  semanticDbDocs: z.number().int(),
  cloudVaultEntries: z.number().int(),
  claudeSessions: z.number().int(),
  codexSessions: z.number().int(),
  backupSnapshotWorkspaces: z.number().int(),
  indexedDocs: z.number().int(),
  indexReady: z.boolean(),
  backfillInProgress: z.boolean(),
  backfillProcessed: z.number().int(),
  backfillTotal: z.number().int(),
  lastSyncAt: z.string().nullable(),
  indexBytes: z.number().int(),
});
export type ThreadSearchIndexStats = z.infer<typeof ThreadSearchIndexStatsSchema>;

export const ThreadSearchPrefsSchema = z.object({
  enabled: z.boolean().default(true),
  enhanceCommandCenter: z.boolean().default(true),
  demoteUrlSubsequenceNoise: z.boolean().default(true),
  includeArchivedPaseo: z.boolean().default(true),
  includeExternalHarnesses: z.boolean().default(true),
  includeCloudVault: z.boolean().default(true),
  includeClaudeCodex: z.boolean().default(true),
  maxCommandCenterResults: z.number().int().min(4).max(30).default(12),
});
export type ThreadSearchPrefs = z.infer<typeof ThreadSearchPrefsSchema>;

export const DEFAULT_THREAD_SEARCH_PREFS: ThreadSearchPrefs = {
  enabled: true,
  enhanceCommandCenter: true,
  demoteUrlSubsequenceNoise: true,
  includeArchivedPaseo: true,
  includeExternalHarnesses: true,
  includeCloudVault: true,
  includeClaudeCodex: true,
  maxCommandCenterResults: 12,
};

export const ThreadSearchTurnSchema = z.object({
  role: z.enum(["user", "assistant", "system"]),
  text: z.string(),
  timestamp: z.string().nullable(),
});
export type ThreadSearchTurn = z.infer<typeof ThreadSearchTurnSchema>;

export const searchPastThreadsRpc = defineRpc({
  name: "finder.search_past_threads",
  input: z.object({
    query: z.string(),
    scopes: z.array(ThreadSearchScopeSchema).optional(),
    limit: z.number().int().min(1).max(60).default(20),
    includeSnippets: z.boolean().default(true),
    source: z
      .enum(["command-center", "drawer", "slash-command", "settings-ui", "agent-tool"])
      .optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    query: z.string(),
    tokens: z.array(z.string()),
    elapsedMs: z.number(),
    usedLiveFallback: z.boolean(),
    hits: z.array(PastThreadSearchHitSchema),
    stats: ThreadSearchIndexStatsSchema,
    prefs: ThreadSearchPrefsSchema,
    configSource: z.enum(["default", "override"]),
    message: z.string(),
  }),
});

export const openPastThreadRpc = defineRpc({
  name: "finder.open_past_thread",
  input: z.object({
    action: z
      .enum([
        "open",
        "preview_transcript",
        "restore_cloud",
        "status",
        "rebuild_index",
        "config",
        "reset",
      ])
      .default("status"),
    workspaceId: z.string().nullable().optional(),
    agentId: z.string().nullable().optional(),
    conversationId: z.string().nullable().optional(),
    sourceHome: z.enum(["paseo", "cli", "ide", "claude", "codex", "backup"]).optional(),
    transcriptPath: z.string().nullable().optional(),
    maxTurns: z.number().int().min(2).max(80).optional(),
    prefs: ThreadSearchPrefsSchema.partial().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    action: z.string(),
    message: z.string(),
    elapsedMs: z.number(),
    unarchived: z.boolean().optional(),
    restoredLocalDb: z.boolean().optional(),
    restoredFromCloud: z.boolean().optional(),
    workspaceId: z.string().nullable().optional(),
    agentId: z.string().nullable().optional(),
    conversationId: z.string().nullable().optional(),
    transcriptPath: z.string().nullable().optional(),
    title: z.string().nullable().optional(),
    storageState: ThreadStorageStateSchema.optional(),
    remoteArchive: z.string().nullable().optional(),
    restoreCommand: z.string().nullable().optional(),
    turns: z.array(ThreadSearchTurnSchema).optional(),
    stats: ThreadSearchIndexStatsSchema.optional(),
    prefs: ThreadSearchPrefsSchema.optional(),
    configSource: z.enum(["default", "override"]).optional(),
  }),
});

const URL_TITLE_RE = /^https?:\/\/\S+$/i;
const URL_PREFIX_RE = /^https?:\/\//i;
const CJK_RUN_RE = /[\u3400-\u4dbf\u4e00-\u9fff]+/g;

/**
 * Tokenize a mixed English / alphanumeric / CJK search query cleanly.
 * Splits whitespace first, strips leading `#`, preserves tokens like `140w`, `a2697`, `充电器`.
 */
export function tokenizeThreadQuery(rawQuery: string): string[] {
  const trimmed = (rawQuery ?? "").trim();
  if (!trimmed) return [];
  const rawParts = trimmed
    .split(/\s+/)
    .map((p) => p.replace(/^#+/, "").trim())
    .filter(Boolean);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of rawParts) {
    const low = part.toLowerCase();
    if (!low) continue;
    if (!seen.has(low)) {
      seen.add(low);
      out.push(low);
    }
  }
  return out;
}

/**
 * Strip prompt scaffolding (`<system starter prompt...>`, `<USER_REQUEST>`, `<ADDITIONAL_METADATA>`,
 * `<USER_SETTINGS_CHANGE>`, `<SYSTEM_MESSAGE>`) so indexed text and snippets stay human-readable.
 */
export function cleanUserRequestText(raw: string): string {
  const input = String(raw ?? "");
  if (!input.trim()) return "";
  const reqMatch = input.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i);
  let text = reqMatch?.[1] ? reqMatch[1] : input;
  text = text
    .replace(/<system-instruction[\s\S]*?<\/system-instruction>/gi, " ")
    .replace(/<system starter prompt[\s\S]*?(?=<user prompt>:|$)/gi, " ")
    .replace(/<user prompt>:\s*/gi, " ")
    .replace(/<ADDITIONAL_METADATA>[\s\S]*$/gi, " ")
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, " ")
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<\/?[A-Z_]{3,}>/g, " ")
    .replace(/\r?\n+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return text;
}

/**
 * Extract a concise readable snippet centered around the best query token hit.
 */
export function extractCleanMatchSnippet(
  rawText: string,
  tokens: readonly string[],
  maxLen = 140,
): string {
  const cleaned = cleanUserRequestText(rawText);
  if (!cleaned) return "";
  if (tokens.length === 0) {
    return cleaned.length <= maxLen ? cleaned : `${cleaned.slice(0, maxLen - 1)}…`;
  }
  const low = cleaned.toLowerCase();
  let bestIdx = -1;
  let bestLen = 0;
  for (const tok of tokens) {
    if (!tok) continue;
    const idx = low.indexOf(tok);
    if (idx !== -1 && (bestIdx === -1 || tok.length > bestLen || (tok.length === bestLen && idx < bestIdx))) {
      bestIdx = idx;
      bestLen = tok.length;
    }
  }
  if (bestIdx === -1) {
    return cleaned.length <= maxLen ? cleaned : `${cleaned.slice(0, maxLen - 1)}…`;
  }
  const before = Math.floor((maxLen - bestLen) * 0.35);
  const start = Math.max(0, bestIdx - before);
  const end = Math.min(cleaned.length, start + maxLen);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < cleaned.length ? "…" : "";
  return `${prefix}${cleaned.slice(start, end).trim()}${suffix}`;
}

/**
 * Detect Paseo's scattered character-subsequence URL false positives in Command Center.
 *
 * Example: querying `140w` matches `https://x.com/mingzi206/status/2124437302068011026?a=uVarZWF`
 * because `1`, `4`, `0`, `W` appear as non-contiguous characters inside the URL string, while no
 * contiguous query token appears anywhere in the title or subtitle.
 */
export function isScatteredUrlSubsequenceRow(
  row: {
    title?: unknown;
    subtitle?: unknown;
    matchedAgent?: { title?: unknown } | null;
  } | null | undefined,
  rawQuery: string,
): boolean {
  if (!row) return false;
  const tokens = tokenizeThreadQuery(rawQuery);
  if (tokens.length === 0) return false;
  const title = String(row.title ?? "").trim();
  const subtitle = String(row.subtitle ?? "").trim();
  const matchedAgentTitle = String(row.matchedAgent?.title ?? "").trim();

  const combined = `${title} ${subtitle} ${matchedAgentTitle}`.toLowerCase();
  // If any contiguous query token actually appears in title/subtitle/agent, it is a real match.
  if (tokens.every((tok) => combined.includes(tok))) {
    return false;
  }

  // Flag URL-titled rows OR rows whose matchedAgent is a raw URL without contiguous match
  const hasUrlTitle = URL_PREFIX_RE.test(title) || URL_TITLE_RE.test(title);
  const hasUrlAgent = Boolean(matchedAgentTitle && URL_PREFIX_RE.test(matchedAgentTitle));
  if (hasUrlTitle || hasUrlAgent) {
    return true;
  }

  // Also demote pure scattered-subsequence rows for alphanumeric queries >= 3 chars when NO token
  // matches contiguously anywhere in title/subtitle/agent (e.g. `140w` matching `01-macos-warning.jpeg`).
  const hasAlphaNumToken = tokens.some((tok) => tok.length >= 3 && /[a-z0-9]/i.test(tok));
  if (hasAlphaNumToken && !tokens.some((tok) => combined.includes(tok))) {
    return true;
  }
  return false;
}

/**
 * Check whether every query token matches inside `haystack` (case-insensitive contiguous substring).
 */
export function matchesAllTokensContiguous(haystack: string, tokens: readonly string[]): boolean {
  if (tokens.length === 0) return false;
  const low = haystack.toLowerCase();
  return tokens.every((tok) => low.includes(tok));
}

/**
 * Build an FTS5 trigram MATCH expression for tokens with length >= 3.
 * Returns null if no token is eligible for trigram index lookup (e.g. 1-2 char CJK query).
 */
export function buildTrigramFtsQuery(tokens: readonly string[]): string | null {
  const eligible = tokens
    .map((t) => t.replace(/"/g, "").trim())
    .filter((t) => t.length >= 3 && !CJK_RUN_RE.test(t) || t.length >= 3);
  if (eligible.length === 0) return null;
  return eligible.map((t) => `"${t}"`).join(" AND ");
}
