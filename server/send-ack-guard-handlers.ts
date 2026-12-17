import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import {
  type SendAckEvidence,
  type verifySendReceiptRpc,
} from "../shared/send-ack-guard-contracts";

export type VerifySendReceiptInput = RpcInput<typeof verifySendReceiptRpc>;
export type VerifySendReceiptOutput = RpcOutput<typeof verifySendReceiptRpc>;

export interface VerifySendReceiptHandlerDeps {
  paseoHome?: string;
}

/**
 * Matches `@getpaseo/server/dist/server/server/message-receipts/index.js` `digest(["send", agentId, messageId])`.
 * Because the tuple contains plain strings, canonical JSON sorting matches `JSON.stringify(["send", agentId, messageId])`.
 */
export function computePaseoMessageReceiptKey(agentId: string, messageId: string): string {
  const canonical = JSON.stringify(["send", agentId, messageId], (_key, candidate) => {
    if (candidate !== null && typeof candidate === "object" && !Array.isArray(candidate)) {
      return Object.fromEntries(
        Object.entries(candidate as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)),
      );
    }
    return candidate;
  });
  return createHash("sha256").update(canonical).digest("hex");
}

function resolvePaseoHome(override?: string): string {
  if (override && override.trim()) return override.trim();
  const envHome = process.env.PASEO_HOME?.trim();
  if (envHome) return envHome;
  return path.join(os.homedir(), ".paseo");
}

async function readJsonSafe(filePath: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function countReceiptFiles(requestsDir: string): Promise<number> {
  try {
    const entries = await fs.readdir(requestsDir);
    return entries.filter((name) => name.endsWith(".json")).length;
  } catch {
    return 0;
  }
}

function inspectAgentJsonForDelivery(
  agentRecord: Record<string, unknown> | null,
  messageId: string,
  textPrefix: string,
  sentAtMs?: number,
): {
  agentStatus: string | null;
  lastUserMessageAt: string | null;
  matchedClientId: boolean;
  matchedRecentText: boolean;
  isActiveRunning: boolean;
} {
  if (!agentRecord) {
    return {
      agentStatus: null,
      lastUserMessageAt: null,
      matchedClientId: false,
      matchedRecentText: false,
      isActiveRunning: false,
    };
  }
  const agentStatus =
    typeof agentRecord.status === "string"
      ? agentRecord.status
      : typeof agentRecord.lastStatus === "string"
        ? agentRecord.lastStatus
        : null;
  const lastUserMessageAt =
    typeof agentRecord.lastUserMessageAt === "string" ? agentRecord.lastUserMessageAt : null;
  const isActiveRunning = agentStatus === "running" || agentStatus === "initializing";

  let matchedClientId = false;
  let matchedRecentText = false;
  const timeline = Array.isArray(agentRecord.timeline) ? agentRecord.timeline : [];
  const cleanPrefix = textPrefix.trim();
  const minWindowMs = typeof sentAtMs === "number" && Number.isFinite(sentAtMs) ? sentAtMs - 10_000 : 0;

  for (let i = timeline.length - 1; i >= Math.max(0, timeline.length - 40); i -= 1) {
    const entry = timeline[i];
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const ev =
      rec.event && typeof rec.event === "object"
        ? (rec.event as Record<string, unknown>)
        : rec;
    const item =
      ev.item && typeof ev.item === "object"
        ? (ev.item as Record<string, unknown>)
        : ev;
    const kind = String(item.type ?? item.kind ?? "");
    if (kind !== "user_message") continue;
    const itemCid = typeof item.clientMessageId === "string" ? item.clientMessageId.trim() : "";
    if (messageId && itemCid === messageId) {
      matchedClientId = true;
      break;
    }
    if (cleanPrefix.length >= 16) {
      const itemText = typeof item.text === "string" ? item.text.trim() : "";
      const rawTs = rec.timestamp ?? item.timestamp ?? lastUserMessageAt;
      const itemMs = typeof rawTs === "string" ? Date.parse(rawTs) : typeof rawTs === "number" ? rawTs : 0;
      if (
        itemText.startsWith(cleanPrefix.slice(0, Math.min(cleanPrefix.length, 80))) &&
        (minWindowMs === 0 || (Number.isFinite(itemMs) && itemMs >= minWindowMs))
      ) {
        matchedRecentText = true;
      }
    }
  }

  if (!matchedRecentText && lastUserMessageAt && typeof sentAtMs === "number" && Number.isFinite(sentAtMs)) {
    const lastMs = Date.parse(lastUserMessageAt);
    if (Number.isFinite(lastMs) && lastMs >= sentAtMs - 5_000 && lastMs <= sentAtMs + 180_000 && isActiveRunning) {
      // Only used together with a pending receipt; never alone without messageId or text match.
    }
  }

  return {
    agentStatus,
    lastUserMessageAt,
    matchedClientId,
    matchedRecentText,
    isActiveRunning,
  };
}

export async function handleVerifySendReceipt(
  input: VerifySendReceiptInput,
  deps: VerifySendReceiptHandlerDeps = {},
): Promise<VerifySendReceiptOutput> {
  const startedAt = Date.now();
  const action = input.action ?? "verify";
  const paseoHome = resolvePaseoHome(deps.paseoHome);
  const requestsDir = path.join(paseoHome, "agent-requests");
  const agentsDir = path.join(paseoHome, "agents");

  if (action === "status" || action === "probe") {
    const recentReceiptCount = await countReceiptFiles(requestsDir);
    if (action === "probe") {
      // Probe verifies deterministic SHA-256 receipt key resolution and reads the newest receipt file on disk.
      let sampleState: "completed" | "pending" | null = null;
      let sampleAgentId: string | null = null;
      let sampleKey = computePaseoMessageReceiptKey("probe-agent", "probe-message");
      try {
        const entries = (await fs.readdir(requestsDir)).filter((n) => n.endsWith(".json"));
        let newestPath: string | null = null;
        let newestMtime = -1;
        for (const name of entries.slice(-60)) {
          const full = path.join(requestsDir, name);
          const st = await fs.stat(full).catch(() => null);
          if (st && st.mtimeMs > newestMtime) {
            newestMtime = st.mtimeMs;
            newestPath = full;
            sampleKey = name.replace(/\.json$/, "");
          }
        }
        if (newestPath) {
          const rec = await readJsonSafe(newestPath);
          if (rec?.state === "completed" || rec?.state === "pending") {
            sampleState = rec.state;
          }
          if (typeof rec?.agentId === "string") {
            sampleAgentId = rec.agentId;
          }
        }
      } catch {
        // Directory may not exist yet on a fresh install.
      }
      const agentRec = sampleAgentId
        ? await readJsonSafe(path.join(agentsDir, `${sampleAgentId}.json`))
        : null;
      const inspected = inspectAgentJsonForDelivery(agentRec, "", "");
      return {
        ok: true,
        action,
        delivered: sampleState === "completed",
        evidence: sampleState === "completed" ? "receipt_completed" : "not_found",
        receiptKey: sampleKey,
        receiptState: sampleState,
        agentStatus: inspected.agentStatus,
        lastUserMessageAt: inspected.lastUserMessageAt,
        recentReceiptCount,
        message:
          sampleState === "completed"
            ? `Receipt store reachable (${recentReceiptCount} files); latest receipt completed.`
            : `Receipt store reachable (${recentReceiptCount} files).`,
        durationMs: Date.now() - startedAt,
      };
    }

    return {
      ok: true,
      action,
      delivered: false,
      evidence: "not_found",
      receiptKey: "",
      receiptState: null,
      agentStatus: null,
      lastUserMessageAt: null,
      recentReceiptCount,
      message: `Receipt store ready (${recentReceiptCount} files).`,
      durationMs: Date.now() - startedAt,
    };
  }

  const agentId = (input.agentId ?? "").trim();
  const messageId = (input.messageId ?? "").trim();
  if (!agentId || !messageId) {
    return {
      ok: false,
      action,
      delivered: false,
      evidence: "error",
      receiptKey: "",
      receiptState: null,
      agentStatus: null,
      lastUserMessageAt: null,
      recentReceiptCount: 0,
      message: "agentId and messageId are required to verify send receipt.",
      durationMs: Date.now() - startedAt,
    };
  }

  const receiptKey = computePaseoMessageReceiptKey(agentId, messageId);
  const receiptFile = path.join(requestsDir, `${receiptKey}.json`);
  const agentFile = path.join(agentsDir, `${agentId}.json`);

  const [receiptRecord, agentRecord, recentReceiptCount] = await Promise.all([
    readJsonSafe(receiptFile),
    readJsonSafe(agentFile),
    countReceiptFiles(requestsDir),
  ]);

  const receiptState: "completed" | "pending" | null =
    receiptRecord?.state === "completed"
      ? "completed"
      : receiptRecord?.state === "pending"
        ? "pending"
        : null;

  const inspected = inspectAgentJsonForDelivery(
    agentRecord,
    messageId,
    input.textPrefix ?? "",
    input.sentAtMs,
  );

  let delivered = false;
  let evidence: SendAckEvidence = "not_found";
  let message = "No daemon receipt or timeline confirmation found for this messageId.";

  if (receiptState === "completed") {
    delivered = true;
    evidence = "receipt_completed";
    message = `Daemon MessageReceipts confirmed completed (${receiptKey.slice(0, 12)}).`;
  } else if (inspected.matchedClientId) {
    delivered = true;
    evidence = "timeline_client_id";
    message = `Agent persistence timeline confirmed clientMessageId ${messageId}.`;
  } else if (receiptState === "pending" && (inspected.isActiveRunning || inspected.matchedRecentText)) {
    delivered = true;
    evidence = "receipt_pending_active";
    message = `Daemon receipt pending while agent is active (${inspected.agentStatus ?? "matched"}).`;
  } else if (inspected.matchedRecentText) {
    delivered = true;
    evidence = "timeline_text_match";
    message = "Agent persistence timeline matched recent user message text.";
  } else if (receiptState === "pending") {
    delivered = false;
    evidence = "receipt_pending_only";
    message = "Daemon receipt exists in pending state without active turn confirmation.";
  }

  return {
    ok: true,
    action,
    delivered,
    evidence,
    receiptKey,
    receiptState,
    agentStatus: inspected.agentStatus,
    lastUserMessageAt: inspected.lastUserMessageAt,
    recentReceiptCount,
    message,
    durationMs: Date.now() - startedAt,
  };
}
