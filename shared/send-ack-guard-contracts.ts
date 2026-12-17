import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const SEND_ACK_GUARD_PREFS_STORAGE_KEY = "paseo:finder-plugin:send-ack-guard-prefs";
export const SEND_ACK_GUARD_RECEIPTS_STORAGE_KEY = "paseo:finder-plugin:send-ack-guard-receipts";
export const SEND_ACK_GUARD_EVENT = "paseo-finder:send-ack-guard-updated";

export const MIN_SEND_TIMEOUT_MS = 60_000;
export const MAX_SEND_TIMEOUT_MS = 300_000;
export const DEFAULT_SEND_TIMEOUT_MS = 150_000;
export const DEFAULT_CONTROL_RPC_TIMEOUT_MS = 120_000;
export const DEFAULT_CANONICAL_EARLY_ACK_GRACE_MS = 2_500;
export const RETRY_MESSAGE_ID_TTL_MS = 15 * 60_000;

export interface SendAckGuardPrefs {
  enabled: boolean;
  sendTimeoutMs: number;
  extendControlRpcTimeout: boolean;
  canonicalEarlyAckGraceMs: number;
  verifyServerReceiptOnTimeout: boolean;
  preserveRetryMessageId: boolean;
}

export const DEFAULT_SEND_ACK_GUARD_PREFS: SendAckGuardPrefs = {
  enabled: true,
  sendTimeoutMs: DEFAULT_SEND_TIMEOUT_MS,
  extendControlRpcTimeout: true,
  canonicalEarlyAckGraceMs: DEFAULT_CANONICAL_EARLY_ACK_GRACE_MS,
  verifyServerReceiptOnTimeout: true,
  preserveRetryMessageId: true,
};

export type SendAckEvidence =
  | "receipt_completed"
  | "receipt_pending_active"
  | "timeline_client_id"
  | "timeline_text_match"
  | "receipt_pending_only"
  | "not_found"
  | "error";

export interface SendAckGuardReceipt {
  at: string;
  agentId: string;
  messageId: string;
  action:
    | "early_canonical_ack"
    | "reconciled_stream"
    | "reconciled_receipt"
    | "reconciled_reject_outcome"
    | "retry_id_preserved"
    | "retry_id_reused"
    | "genuine_failure"
    | "self_test";
  detail: string;
}

export const verifySendReceiptRpc = defineRpc({
  name: "finder.verify_send_receipt",
  input: z.object({
    action: z.enum(["verify", "status", "probe"]).optional(),
    agentId: z.string().optional(),
    messageId: z.string().optional(),
    textPrefix: z.string().optional(),
    sentAtMs: z.number().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    action: z.enum(["verify", "status", "probe"]),
    delivered: z.boolean(),
    evidence: z.enum([
      "receipt_completed",
      "receipt_pending_active",
      "timeline_client_id",
      "timeline_text_match",
      "receipt_pending_only",
      "not_found",
      "error",
    ]),
    receiptKey: z.string(),
    receiptState: z.enum(["completed", "pending"]).nullable(),
    agentStatus: z.string().nullable(),
    lastUserMessageAt: z.string().nullable(),
    recentReceiptCount: z.number().int(),
    message: z.string(),
    durationMs: z.number(),
  }),
});

export function clampSendTimeoutMs(raw: unknown): number {
  const num = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(num)) return DEFAULT_SEND_TIMEOUT_MS;
  return Math.max(MIN_SEND_TIMEOUT_MS, Math.min(MAX_SEND_TIMEOUT_MS, Math.round(num)));
}

export function clampEarlyAckGraceMs(raw: unknown): number {
  const num = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(num)) return DEFAULT_CANONICAL_EARLY_ACK_GRACE_MS;
  return Math.max(500, Math.min(15_000, Math.round(num)));
}

export function normalizeSendAckGuardPrefs(
  raw?: Partial<SendAckGuardPrefs> | null,
): SendAckGuardPrefs {
  const src = raw && typeof raw === "object" ? raw : {};
  return {
    enabled: typeof src.enabled === "boolean" ? src.enabled : DEFAULT_SEND_ACK_GUARD_PREFS.enabled,
    sendTimeoutMs:
      src.sendTimeoutMs !== undefined
        ? clampSendTimeoutMs(src.sendTimeoutMs)
        : DEFAULT_SEND_ACK_GUARD_PREFS.sendTimeoutMs,
    extendControlRpcTimeout:
      typeof src.extendControlRpcTimeout === "boolean"
        ? src.extendControlRpcTimeout
        : DEFAULT_SEND_ACK_GUARD_PREFS.extendControlRpcTimeout,
    canonicalEarlyAckGraceMs:
      src.canonicalEarlyAckGraceMs !== undefined
        ? clampEarlyAckGraceMs(src.canonicalEarlyAckGraceMs)
        : DEFAULT_SEND_ACK_GUARD_PREFS.canonicalEarlyAckGraceMs,
    verifyServerReceiptOnTimeout:
      typeof src.verifyServerReceiptOnTimeout === "boolean"
        ? src.verifyServerReceiptOnTimeout
        : DEFAULT_SEND_ACK_GUARD_PREFS.verifyServerReceiptOnTimeout,
    preserveRetryMessageId:
      typeof src.preserveRetryMessageId === "boolean"
        ? src.preserveRetryMessageId
        : DEFAULT_SEND_ACK_GUARD_PREFS.preserveRetryMessageId,
  };
}

/**
 * Classifies errors where the send request may already have been received and accepted by
 * the daemon even though the client did not receive `send_agent_message_response`.
 * Explicit daemon rejections (validation, conflict, missing agent, permission errors) return false.
 */
export function isAmbiguousSendError(err: unknown): boolean {
  if (!err) return false;
  const rec = typeof err === "object" ? (err as Record<string, unknown>) : null;
  const code = typeof rec?.code === "string" ? rec.code : "";
  const outcome = typeof rec?.outcome === "string" ? rec.outcome : "";
  const message =
    err instanceof Error
      ? err.message
      : typeof rec?.message === "string"
        ? rec.message
        : String(err);
  const lower = message.toLowerCase();

  // Explicit rejections must never be masked as ambiguous timeouts.
  if (
    lower.includes("rejected") ||
    lower.includes("agent_request_key_conflict") ||
    lower.includes("not found") ||
    lower.includes("permission") ||
    lower.includes("invalid") ||
    lower.includes("requires an agent sender")
  ) {
    return false;
  }

  if (code === "DAEMON_REQUEST_TIMEOUT" || code === "DAEMON_CONNECTION_LOST") {
    return true;
  }
  if (outcome === "unknown") {
    return true;
  }
  return (
    lower.includes("no response to send_agent_message_request") ||
    lower.includes("timeout waiting for message") ||
    lower.includes("timed out waiting for connection") ||
    lower.includes("agent_request_outcome_unknown") ||
    lower.includes("connection lost") ||
    lower.includes("transport closed") ||
    lower.includes("subscription request failed")
  );
}

export function buildRetryDraftKey(
  agentId: string,
  text: string,
  attachments?: ReadonlyArray<unknown> | null,
): string {
  const cleanAgent = String(agentId ?? "").trim();
  const cleanText = String(text ?? "").trim();
  const attParts = Array.isArray(attachments)
    ? attachments.map((item) => {
        if (!item || typeof item !== "object") return String(item ?? "");
        const r = item as Record<string, unknown>;
        return String(r.id ?? r.path ?? r.uri ?? r.name ?? r.kind ?? "");
      })
    : [];
  return JSON.stringify([cleanAgent, cleanText, attParts]);
}

export function resolveEffectiveRpcTimeout(
  requestType: string,
  explicitTimeout: number | undefined,
  prefs: SendAckGuardPrefs,
): number | undefined {
  if (!prefs.enabled) return explicitTimeout;
  if (typeof explicitTimeout === "number") return explicitTimeout;
  if (requestType === "send_agent_message_request") {
    return clampSendTimeoutMs(prefs.sendTimeoutMs);
  }
  if (
    prefs.extendControlRpcTimeout &&
    (requestType === "subscription.release.request" ||
      requestType === "get_providers_snapshot_request" ||
      requestType === "subscribe_terminals_request" ||
      requestType === "session.events.set_subscription.request")
  ) {
    return DEFAULT_CONTROL_RPC_TIMEOUT_MS;
  }
  return explicitTimeout;
}

export function extractCanonicalUserMessageClientId(sessionMsg: unknown, agentId: string): string | null {
  if (!sessionMsg || typeof sessionMsg !== "object") return null;
  const rec = sessionMsg as Record<string, unknown>;
  if (rec.type !== "agent_stream") return null;
  const payload = rec.payload as Record<string, unknown> | undefined;
  if (!payload || payload.agentId !== agentId) return null;
  const event = payload.event as Record<string, unknown> | undefined;
  if (!event || event.type !== "timeline") return null;
  const item = event.item as Record<string, unknown> | undefined;
  if (!item || item.type !== "user_message") return null;
  const cid = typeof item.clientMessageId === "string" ? item.clientMessageId.trim() : "";
  return cid || null;
}
