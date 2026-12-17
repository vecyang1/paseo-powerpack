import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * Window stability & DOM flap ledger contract (T-196).
 *
 * Client aggregates flap counts per 10 s bucket and reports at most once per 30 s
 * when counts or leadership/legacy/conflict state change. Server writes:
 *   ~/.paseo/file-inspector-finder/flaps.json   (latest per window, 24 h retention, <=32 windows)
 *   ~/.paseo/file-inspector-finder/flaps.jsonl  (append ledger, trimmed atomically at 2 MB)
 *
 * Privacy invariant: rows carry only instanceId, role, protocol, version, buildId,
 * clientKind (never raw userAgent), sidebarConflictMode, counts/eventCounts by
 * `module|surface|kind|writer`, and sanitized short evidence tokens — never session
 * titles, file paths, emails, or host usernames.
 */

export const FLAP_REPORT_LATEST_FILENAME = "flaps.json";
export const FLAP_REPORT_LEDGER_FILENAME = "flaps.jsonl";
export const FLAP_LEDGER_DISPLAY_PATH = "~/.paseo/file-inspector-finder/flaps.json";
/**
 * Canonical stability surfaces monitored by the DOM flap recorder and surfaced in
 * Settings -> Window stability (T-196 Wave 5, E4).
 */
export const MONITORED_FLAP_SURFACES: readonly string[] = Object.freeze([
  "sidebar-child-sessions:tab-block",
  "session-time:turn-footer",
  "subagents-tree:left-sidebar-block",
  "subagents-tree:composer-pill-bar",
  "session-lineage:lineage-bar",
  "schedule-runs:sidebar-cadence-badge",
  "schedule-runs:header-cadence-badge",
  "quota-queue-guard:hold-banner",
  "commit-origin:commit-pill",
  "entity-link:entity-pill",
  "web:title-hold",
]);
export const MAX_FLAP_REPORT_KEYS = 64;
export const MAX_FLAP_REPORT_WINDOWS = 32;
export const MAX_FLAP_REPORT_FAILED_INSTALLERS = 16;
export const FLAP_REPORT_MIN_CHANGE_INTERVAL_MS = 30_000;
/** Periodic heartbeat interval (5 min) when signature is unchanged; paused while window is hidden. */
export const FLAP_REPORT_HEARTBEAT_INTERVAL_MS = 5 * 60 * 1000;
export const FLAP_REPORT_FAIL_BASE_BACKOFF_MS = 30_000;
export const FLAP_REPORT_FAIL_MAX_BACKOFF_MS = 5 * 60 * 1000;
/** D20 (R5): Maximum time to wait for a flap-ledger RPC to settle before treating it as a failure. */
export const FLAP_REPORT_RPC_TIMEOUT_MS = 30_000;

/** Numeric window-report keys for sidebar collapse and main-row click telemetry (numbers only). */
export const SIDEBAR_TELEMETRY_BLOCKS_ON_SCREEN_KEY = "sidebar-child-sessions|blocks|on-screen|self";
export const SIDEBAR_TELEMETRY_TOGGLES_ON_SCREEN_KEY = "sidebar-child-sessions|toggles|on-screen|self";
export const SIDEBAR_TELEMETRY_MAIN_CLICKS_CORRECTED_KEY = "sidebar-main-click|main-row|corrected|self";

export interface FlapEventDisplayLabels {
  kinds: Record<string, string>;
  writers: Record<string, string>;
}

/**
 * Item 7: Formats a `module|surface|kind|writer` event counter key for Settings display.
 * Recognizes known kinds (including `sync-cap`, `sync-backoff`) and writers (including `foreign`).
 * Unrecognized kind/writer or malformed keys return the raw key verbatim (never blank).
 */
export function formatFlapEventKeyLabel(key: string, labels: FlapEventDisplayLabels): string {
  const raw = String(key ?? "");
  if (!raw) return "unknown";
  const parts = raw.split("|");
  if (parts.length !== 4 || parts.some((p) => p.length === 0)) {
    return raw;
  }
  const [, surface, kind, writer] = parts;
  const kindLabel = Object.prototype.hasOwnProperty.call(labels.kinds, kind)
    ? labels.kinds[kind]?.trim()
    : "";
  const writerLabel = Object.prototype.hasOwnProperty.call(labels.writers, writer)
    ? labels.writers[writer]?.trim()
    : "";
  if (!kindLabel || !writerLabel) {
    return raw;
  }
  return `${surface} · ${kindLabel} (${writerLabel})`;
}

export const FlapRoleSchema = z.enum(["leader", "standby"]);
export const FlapClientKindSchema = z.enum(["electron", "browser", "headless", "unknown"]);
export const SidebarConflictModeSchema = z.enum(["active", "stood-down"]);
export const FlapRegistrationModeSchema = z.enum(["fallback-single", "fallback-passive"]);

export type FlapClientKind = z.infer<typeof FlapClientKindSchema>;
export type SidebarConflictMode = z.infer<typeof SidebarConflictModeSchema>;
export type FlapRegistrationMode = z.infer<typeof FlapRegistrationModeSchema>;

const BoundedCounterMapSchema = z
  .record(z.string().max(128), z.number().int().min(0))
  .refine((m) => Object.keys(m).length <= MAX_FLAP_REPORT_KEYS, {
    message: `counter map exceeds ${MAX_FLAP_REPORT_KEYS} keys`,
  });

export const FlapReportSchema = z.object({
  instanceId: z.string().min(1).max(64),
  role: FlapRoleSchema,
  protocol: z.number().int().min(1),
  version: z.string().min(1).max(32),
  buildId: z.string().max(32).optional(),
  // F9: optional so mixed-version Wave-2 clients omitting clientKind are accepted (stored as "unknown").
  clientKind: FlapClientKindSchema.optional(),
  sidebarConflictMode: SidebarConflictModeSchema.nullable().optional(),
  registeredCount: z.number().int().min(0),
  legacyPeerDetected: z.boolean(),
  evidence: z.array(z.string().max(80)).max(32),
  failedInstallers: z.array(z.string().max(80)).max(MAX_FLAP_REPORT_FAILED_INSTALLERS).optional(),
  registrationMode: FlapRegistrationModeSchema.optional(),
  registrationError: z.string().max(160).optional(),
  bucketWindowMs: z.number().int().positive(),
  totalFlaps: z.number().int().min(0),
  last10mTotal: z.number().int().min(0),
  counts: BoundedCounterMapSchema,
  last10mCounts: BoundedCounterMapSchema,
  eventCounts: BoundedCounterMapSchema.optional(),
  last10mEventCounts: BoundedCounterMapSchema.optional(),
  lastFlapAt: z.string().datetime().nullable(),
});

export type FlapReport = z.infer<typeof FlapReportSchema>;

export const reportFlapLedgerRpc = defineRpc({
  name: "finder.report_flaps",
  input: FlapReportSchema,
  output: z.object({ ok: z.boolean() }),
});

/**
 * Classifies the renderer environment from userAgent / webdriver without storing raw UA strings.
 */
export function detectClientKind(userAgent?: string | null, win?: unknown): FlapClientKind {
  const ua = typeof userAgent === "string" ? userAgent : "";
  const webdriver = Boolean(
    (win as { navigator?: { webdriver?: boolean } } | null | undefined)?.navigator?.webdriver,
  );
  if (webdriver || /HeadlessChrome|Playwright|Puppeteer|PhantomJS/i.test(ua)) {
    return "headless";
  }
  if (/Electron\//i.test(ua)) {
    return "electron";
  }
  return "browser";
}

/**
 * Strips any file-path-like, email-shaped, or username-bearing segments from evidence tokens
 * so no paths, emails, usernames, or session titles can leak into the flap ledger.
 */
export function sanitizeFlapEvidenceToken(raw: string): string {
  const withoutSensitive = String(raw ?? "")
    .replace(/\/Users\/[^\s,;]+/gi, "[path]")
    .replace(/\/home\/[^\s,;]+/gi, "[path]")
    .replace(/[A-Za-z]:\\[^\s,;]+/g, "[path]")
    .replace(/(?:^|[\s=:])~\/[^\s,;]+/g, "[path]")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]");
  const cleaned = withoutSensitive
    .trim()
    .replace(/[^a-zA-Z0-9._:\-|[\]]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return cleaned || "unknown";
}

const ALLOWED_REGISTRATION_ERROR_CLASSES = new Set<string>([
  "Error",
  "TypeError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "URIError",
  "EvalError",
  "AggregateError",
  "DOMException",
  "AbortError",
  "SecurityError",
  "QuotaExceededError",
  "TimeoutError",
]);

const SAFE_JS_IDENT = "[A-Za-z_$][A-Za-z0-9_$]{0,40}";
const SAFE_JS_MEMBER_CHAIN = `${SAFE_JS_IDENT}(?:\\.${SAFE_JS_IDENT}){0,3}`;

const KNOWN_REGISTRATION_ERROR_PATTERNS: readonly RegExp[] = [
  // V8 / Chromium / Electron TypeError property & object errors (quoted idents strictly identifier chars)
  new RegExp(`^Cannot read properties of (?:undefined|null) \\(reading '${SAFE_JS_IDENT}'\\)$`),
  new RegExp(`^Cannot set properties of (?:undefined|null) \\(setting '${SAFE_JS_IDENT}'\\)$`),
  new RegExp(`^Cannot read property '${SAFE_JS_IDENT}' of (?:undefined|null)$`),
  new RegExp(`^Cannot set property '${SAFE_JS_IDENT}' of (?:undefined|null)$`),
  new RegExp(`^Cannot destructure property '${SAFE_JS_IDENT}' of '(?:undefined|null|${SAFE_JS_IDENT})' as it is (?:undefined|null)\\.$`),
  /^Cannot convert undefined or null to object$/,
  new RegExp(`^Cannot define property ${SAFE_JS_IDENT}, object is not extensible$`),
  new RegExp(`^Cannot add property ${SAFE_JS_IDENT}, object is not extensible$`),
  new RegExp(`^Cannot assign to read only property '${SAFE_JS_IDENT}' of object '#<[A-Za-z0-9_]+>'$`),
  new RegExp(`^Cannot delete property '${SAFE_JS_IDENT}' of #<[A-Za-z0-9_]+>$`),
  new RegExp(`^${SAFE_JS_MEMBER_CHAIN} is not a function$`),
  new RegExp(`^${SAFE_JS_MEMBER_CHAIN} is not iterable$`),
  new RegExp(`^${SAFE_JS_MEMBER_CHAIN} is not a constructor$`),
  // JavaScriptCore / SpiderMonkey TypeError patterns
  new RegExp(`^(?:undefined|null) is not an object \\(evaluating '${SAFE_JS_MEMBER_CHAIN}'\\)$`),
  /^Right-hand side of 'instanceof' is not (?:an object|callable)$/,
  /^Converting circular structure to JSON$/,
  // RangeError / ReferenceError / DOMException / AbortError
  /^Maximum call stack size exceeded$/,
  /^Invalid array length$/,
  new RegExp(`^${SAFE_JS_IDENT} is not defined$`),
  new RegExp(`^Cannot access '${SAFE_JS_IDENT}' before initialization$`),
  /^(?:The|This) operation was aborted\.?$/,
  /^The quota has been exceeded\.?$/,
  /^The object is in an invalid state\.?$/,
  /^(?:Permission denied|Access is denied\.?)$/,
  // Internal Powerpack & flap-ledger RPC error vocabulary
  /^report_flaps timed out$/,
  /^report_flaps returned ok=false$/,
  /^report_flaps fallback returned ok=false$/,
  /^stop-writers-unavailable$/,
  /^registration-error$/,
  /^(?:Failed to fetch|Request timed out|RPC timed out|Connection closed|network error)$/,
  // Canonical redacted placeholder (idempotent across client -> server boundary)
  /^redacted#[0-9a-f]{8}$/,
];

function fnv1a32Hex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/**
 * D24 (R8): Strict error-class + known-message vocabulary sanitizer shared by client and server.
 * - Error class is taken from `ALLOWED_REGISTRATION_ERROR_CLASSES` (everything else becomes `"Error"`).
 * - Message MUST match a fixed engine or internal error pattern (quoted identifiers strictly JS
 *   identifier characters); any unrecognized message becomes `redacted#<8-hex-fnv1a32>`.
 * - Idempotent across client -> server re-sanitization; guarantees zero leaks of free text,
 *   secrets, hostnames, IPs, emails, or full-width path fragments.
 */
export function sanitizeRegistrationErrorFirstLine(err: unknown): string {
  let errClass = "Error";
  let rawMessage = "";

  if (err instanceof Error) {
    errClass = ALLOWED_REGISTRATION_ERROR_CLASSES.has(err.name) ? err.name : "Error";
    rawMessage = err.message || "";
  } else if (typeof err === "string") {
    rawMessage = err;
  } else {
    rawMessage = String(err ?? "");
  }

  const firstLine =
    rawMessage
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? "";

  let messagePart = firstLine;
  const prefixMatch = /^([A-Za-z][A-Za-z0-9_]{0,63}):\s*(.*)$/.exec(firstLine);
  if (prefixMatch) {
    if (!(err instanceof Error)) {
      errClass = ALLOWED_REGISTRATION_ERROR_CLASSES.has(prefixMatch[1]) ? prefixMatch[1] : "Error";
    }
    messagePart = prefixMatch[2].trim();
  }

  if (messagePart.length > 0) {
    for (const pattern of KNOWN_REGISTRATION_ERROR_PATTERNS) {
      if (pattern.test(messagePart)) {
        return `${errClass}: ${messagePart}`.slice(0, 160);
      }
    }
  }

  const hashInput = firstLine || (err instanceof Error ? err.name : "empty");
  return `${errClass}: redacted#${fnv1a32Hex(hashInput)}`;
}

/**
 * Item 9: Bounded exponential backoff after consecutive flap-ledger RPC failures (no retry storms).
 */
export function computeFlapReportBackoffMs(consecutiveFailures: number): number {
  if (!Number.isFinite(consecutiveFailures) || consecutiveFailures <= 0) return 0;
  const shift = Math.min(10, Math.floor(consecutiveFailures) - 1);
  return Math.min(FLAP_REPORT_FAIL_MAX_BACKOFF_MS, FLAP_REPORT_FAIL_BASE_BACKOFF_MS * Math.pow(2, shift));
}

export interface ShouldSendFlapReportInput {
  sig: string;
  lastSentSig: string;
  lastSentAtMs: number;
  nowMs: number;
  inFlight: boolean;
  consecutiveFailures: number;
  nextRetryAtMs: number;
  minChangeIntervalMs?: number;
  heartbeatIntervalMs?: number;
}

/**
 * Item 9: Decides whether the periodic flap reporter should send now.
 * Sends on signature change (throttled to >=30s), on heartbeat (every 5 min even when unchanged),
 * and suppresses retries while in-flight or within failure backoff.
 */
export function shouldSendFlapReport(input: ShouldSendFlapReportInput): boolean {
  if (input.inFlight) return false;
  if (input.consecutiveFailures > 0 && input.nowMs < input.nextRetryAtMs) {
    return false;
  }
  if (input.lastSentAtMs <= 0) return true;
  const elapsed = input.nowMs - input.lastSentAtMs;
  if (input.sig !== input.lastSentSig) {
    return elapsed >= (input.minChangeIntervalMs ?? FLAP_REPORT_MIN_CHANGE_INTERVAL_MS);
  }
  return elapsed >= (input.heartbeatIntervalMs ?? FLAP_REPORT_HEARTBEAT_INTERVAL_MS);
}

/**
 * Stable signature of counts + leadership/legacy/conflict state so the client only sends RPCs
 * when meaningful data changes (ignores `lastFlapAt`).
 */
export function flapReportSignature(report: Omit<FlapReport, "lastFlapAt"> | FlapReport): string {
  const sortEntries = (rec?: Record<string, number>) =>
    rec
      ? Object.keys(rec)
          .sort()
          .map((k) => [k, rec[k]])
      : [];
  return JSON.stringify([
    report.role,
    report.protocol,
    report.version,
    report.buildId ?? "",
    report.clientKind ?? "unknown",
    report.sidebarConflictMode ?? null,
    report.registeredCount,
    report.legacyPeerDetected,
    report.evidence,
    report.failedInstallers ?? [],
    report.registrationMode ?? null,
    report.registrationError ?? null,
    report.totalFlaps,
    report.last10mTotal,
    sortEntries(report.counts),
    sortEntries(report.last10mCounts),
    sortEntries(report.eventCounts),
    sortEntries(report.last10mEventCounts),
  ]);
}
