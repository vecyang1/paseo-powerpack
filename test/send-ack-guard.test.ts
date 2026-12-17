import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  DEFAULT_CONTROL_RPC_TIMEOUT_MS,
  DEFAULT_SEND_ACK_GUARD_PREFS,
  DEFAULT_SEND_TIMEOUT_MS,
  buildRetryDraftKey,
  clampSendTimeoutMs,
  extractCanonicalUserMessageClientId,
  isAmbiguousSendError,
  resolveEffectiveRpcTimeout,
} from "../shared/send-ack-guard-contracts";
import {
  computePaseoMessageReceiptKey,
  handleVerifySendReceipt,
} from "../server/send-ack-guard-handlers";
import { installSendAckGuard } from "../client/send-ack-guard-web";

function createFakeStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
    clear: () => map.clear(),
  };
}

function createFakeMetroEnv(options: {
  providerAcknowledgedOnTimeout?: boolean;
  canonicalInStream?: boolean;
  rejectOutcome?: "accepted" | "rejected" | "unknown";
  sendBehavior?: (
    agentId: string,
    text: string,
    opts: Record<string, unknown>,
  ) => Promise<unknown>;
}) {
  let mintedCounter = 0;
  const storage = createFakeStorage();

  const messageSubmissions = new Map<string, Array<Record<string, unknown>>>();
  const agentStreamTail = new Map<string, Array<Record<string, unknown>>>();
  const agentStreamHead = new Map<string, Array<Record<string, unknown>>>();

  const useSessionStore = {
    getState: () => ({
      sessions: {
        srv_local: {
          messageSubmissions,
          agentStreamTail,
          agentStreamHead,
        },
      },
    }),
  };

  class FakeDaemonClient {
    waiters = new Set<any>();
    lastSendRequestParams: any = null;
    async sendRequest(params: any) {
      this.lastSendRequestParams = params;
      return new Promise((resolve, reject) => {
        const waiter = {
          predicate: (msg: unknown) => {
            const val = params.select(msg);
            return val === null || val === undefined ? null : { kind: "ok", value: val };
          },
          resolve: (wrapped: any) => {
            if (wrapped?.kind === "ok") resolve(wrapped.value);
            else resolve(wrapped);
          },
          reject,
          timeoutHandle: null as ReturnType<typeof setTimeout> | null,
          requestId: params.requestId,
        };
        this.waiters.add(waiter);
      });
    }
    emitInbound(msg: unknown) {
      for (const waiter of Array.from(this.waiters)) {
        const res = waiter.predicate(msg);
        if (res !== null) {
          this.waiters.delete(waiter);
          waiter.resolve(res);
        }
      }
    }
    async sendAgentMessage(agentId: string, text: string, opts: Record<string, unknown> = {}) {
      if (options.sendBehavior) {
        return options.sendBehavior(agentId, text, opts);
      }
      return { deliveryStatus: "started" };
    }
  }

  // Exact replica of Paseo 0.17.3 Module 4405 `dispatchComposerAgentMessage`
  const dispatchExports: Record<string, unknown> = {
    dispatchComposerAgentMessage: async function (t: any) {
      const o = `msg_orig_${++mintedCounter}`;
      const c = {
        kind: "user_message",
        clientMessageId: o,
        text: t.text,
        timestamp: new Date(),
      };
      t.submission.begin(t.agentId, c);
      try {
        await t.client.sendAgentMessage(t.agentId, t.text, { messageId: o });
        t.submission.accept(t.agentId, o);
      } catch (err) {
        t.submission.reject(t.agentId, o);
        throw err;
      }
    },
  };

  const streamHelpersExports = {
    isUnreconciledLocalUserMessage: (item: any) => item?.timelineCursor === undefined,
  };

  const metroModules = new Map<number, { isInitialized: boolean; publicModule: { exports: Record<string, unknown> } }>([
    [101, { isInitialized: true, publicModule: { exports: { useSessionStore } } }],
    [102, { isInitialized: true, publicModule: { exports: { DaemonClient: FakeDaemonClient } } }],
    [103, { isInitialized: true, publicModule: { exports: dispatchExports } }],
    [104, { isInitialized: true, publicModule: { exports: streamHelpersExports } }],
  ]);

  const fakeWin: any = {
    localStorage: storage,
    __c: metroModules,
    __r: (id: number) => metroModules.get(id)?.publicModule.exports,
    dispatchEvent: () => true,
  };

  // Exact replica of Paseo 0.17.3 Module 5152 `submitAgentInput`
  async function runComposerSubmit(args: {
    client: FakeDaemonClient;
    agentId: string;
    text: string;
    attachments?: unknown[];
  }) {
    let composerText = args.text;
    let sendError: string | null = null;
    let clearedDraft = false;
    let processing = false;
    const acceptedIds: string[] = [];
    const rejectedIds: string[] = [];

    const submission = {
      begin(agId: string, msg: Record<string, unknown>) {
        const list = messageSubmissions.get(agId) ?? [];
        list.push({
          ...msg,
          providerAcknowledged: Boolean(options.providerAcknowledgedOnTimeout),
          rpcSettled: false,
        });
        messageSubmissions.set(agId, list);
        const tail = agentStreamTail.get(agId) ?? [];
        tail.push({
          ...msg,
          ...(options.canonicalInStream ? { timelineCursor: { seq: 1 } } : {}),
        });
        agentStreamTail.set(agId, tail);
      },
      accept(agId: string, cid: string) {
        acceptedIds.push(cid);
        const list = (messageSubmissions.get(agId) ?? []).filter((e) => e.clientMessageId !== cid);
        messageSubmissions.set(agId, list);
      },
      reject(agId: string, cid: string) {
        rejectedIds.push(cid);
        const list = (messageSubmissions.get(agId) ?? []).filter((e) => e.clientMessageId !== cid);
        messageSubmissions.set(agId, list);
        if (options.rejectOutcome) return options.rejectOutcome;
        return options.providerAcknowledgedOnTimeout ? "accepted" : "rejected";
      },
    };

    // Simulate submitAgentInput clearing composer optimistically on submit
    const trimmed = args.text.trim();
    composerText = "";
    sendError = null;
    processing = true;
    try {
      await (dispatchExports.dispatchComposerAgentMessage as any)({
        client: args.client,
        agentId: args.agentId,
        text: trimmed,
        attachments: args.attachments ?? [],
        submission,
      });
      clearedDraft = true;
      processing = false;
      return {
        status: "submitted" as const,
        composerText,
        sendError,
        clearedDraft,
        processing,
        acceptedIds,
        rejectedIds,
      };
    } catch (err) {
      composerText = trimmed;
      sendError = err instanceof Error ? err.message : String(err);
      processing = false;
      return {
        status: "failed" as const,
        composerText,
        sendError,
        clearedDraft,
        processing,
        acceptedIds,
        rejectedIds,
      };
    }
  }

  return {
    fakeWin,
    FakeDaemonClient,
    dispatchExports,
    runComposerSubmit,
    messageSubmissions,
    agentStreamTail,
  };
}

test("computePaseoMessageReceiptKey matches @getpaseo/server MessageReceipts SHA-256 contract", () => {
  const agentId = "31a44f58-a21b-41e7-b625-ce1d37604aca";
  const messageId = "msg_1795422364000_abc123";
  const expected = createHash("sha256")
    .update(JSON.stringify(["send", agentId, messageId]))
    .digest("hex");
  assert.equal(computePaseoMessageReceiptKey(agentId, messageId), expected);
});

test("handleVerifySendReceipt detects completed receipts, pending+running, timeline matches, and rejects unconfirmed pending", async () => {
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-send-ack-test-"));
  try {
    const reqDir = path.join(tmpHome, "agent-requests");
    const agDir = path.join(tmpHome, "agents");
    await fs.mkdir(reqDir, { recursive: true });
    await fs.mkdir(agDir, { recursive: true });

    const agentId = "agent-test-1";

    // Case 1: Completed receipt file
    const mid1 = "msg_completed_1";
    const key1 = computePaseoMessageReceiptKey(agentId, mid1);
    await fs.writeFile(
      path.join(reqDir, `${key1}.json`),
      JSON.stringify({ fingerprint: "fp1", agentId, state: "completed" }),
      "utf8",
    );
    const r1 = await handleVerifySendReceipt(
      { action: "verify", agentId, messageId: mid1 },
      { paseoHome: tmpHome },
    );
    assert.equal(r1.ok, true);
    assert.equal(r1.delivered, true);
    assert.equal(r1.evidence, "receipt_completed");
    assert.equal(r1.receiptState, "completed");

    // Case 2: Pending receipt while agent is idle -> MUST NOT falsely confirm!
    const mid2 = "msg_pending_idle";
    const key2 = computePaseoMessageReceiptKey(agentId, mid2);
    await fs.writeFile(
      path.join(reqDir, `${key2}.json`),
      JSON.stringify({ fingerprint: "fp2", agentId, state: "pending" }),
      "utf8",
    );
    await fs.writeFile(
      path.join(agDir, `${agentId}.json`),
      JSON.stringify({ id: agentId, status: "idle", timeline: [] }),
      "utf8",
    );
    const r2 = await handleVerifySendReceipt(
      { action: "verify", agentId, messageId: mid2 },
      { paseoHome: tmpHome },
    );
    assert.equal(r2.delivered, false);
    assert.equal(r2.evidence, "receipt_pending_only");

    // Case 3: Pending receipt while agent is actively running -> confirms delivery
    await fs.writeFile(
      path.join(agDir, `${agentId}.json`),
      JSON.stringify({ id: agentId, status: "running", timeline: [] }),
      "utf8",
    );
    const r3 = await handleVerifySendReceipt(
      { action: "verify", agentId, messageId: mid2 },
      { paseoHome: tmpHome },
    );
    assert.equal(r3.delivered, true);
    assert.equal(r3.evidence, "receipt_pending_active");

    // Case 4: No receipt file, but timeline contains clientMessageId
    const mid4 = "msg_in_timeline";
    await fs.writeFile(
      path.join(agDir, `${agentId}.json`),
      JSON.stringify({
        id: agentId,
        status: "idle",
        timeline: [
          {
            timestamp: new Date().toISOString(),
            event: {
              type: "timeline",
              item: { type: "user_message", clientMessageId: mid4, text: "hello world" },
            },
          },
        ],
      }),
      "utf8",
    );
    const r4 = await handleVerifySendReceipt(
      { action: "verify", agentId, messageId: mid4 },
      { paseoHome: tmpHome },
    );
    assert.equal(r4.delivered, true);
    assert.equal(r4.evidence, "timeline_client_id");

    // Case 5: Completely missing receipt and timeline
    const r5 = await handleVerifySendReceipt(
      { action: "verify", agentId, messageId: "msg_never_sent" },
      { paseoHome: tmpHome },
    );
    assert.equal(r5.delivered, false);
    assert.equal(r5.evidence, "not_found");

    // Case 6: Probe action
    const rProbe = await handleVerifySendReceipt(
      { action: "probe" },
      { paseoHome: tmpHome },
    );
    assert.equal(rProbe.ok, true);
    assert.equal(rProbe.recentReceiptCount, 2);
  } finally {
    await fs.rm(tmpHome, { recursive: true, force: true });
  }
});

test("error classifier and timeout resolution enforce safe boundaries", () => {
  assert.equal(
    isAmbiguousSendError(
      Object.assign(new Error("No response to send_agent_message_request after 60000ms"), {
        code: "DAEMON_REQUEST_TIMEOUT",
      }),
    ),
    true,
  );
  assert.equal(
    isAmbiguousSendError(Object.assign(new Error("Connection lost"), { code: "DAEMON_CONNECTION_LOST" })),
    true,
  );
  assert.equal(isAmbiguousSendError(new Error("sendAgentMessage rejected")), false);
  assert.equal(isAmbiguousSendError(new Error("agent_request_key_conflict")), false);
  assert.equal(isAmbiguousSendError(new Error("Agent not found")), false);

  assert.equal(clampSendTimeoutMs(10_000), 60_000);
  assert.equal(clampSendTimeoutMs(999_999), 300_000);
  assert.equal(
    resolveEffectiveRpcTimeout("send_agent_message_request", undefined, DEFAULT_SEND_ACK_GUARD_PREFS),
    DEFAULT_SEND_TIMEOUT_MS,
  );
  assert.equal(
    resolveEffectiveRpcTimeout("subscription.release.request", undefined, DEFAULT_SEND_ACK_GUARD_PREFS),
    DEFAULT_CONTROL_RPC_TIMEOUT_MS,
  );
  assert.equal(
    resolveEffectiveRpcTimeout("send_agent_message_request", 45_000, DEFAULT_SEND_ACK_GUARD_PREFS),
    45_000,
  );
  assert.equal(
    resolveEffectiveRpcTimeout("send_agent_message_request", undefined, {
      ...DEFAULT_SEND_ACK_GUARD_PREFS,
      enabled: false,
    }),
    undefined,
  );
  assert.equal(
    buildRetryDraftKey("ag1", "  hello  ", [{ id: "att1" }]),
    buildRetryDraftKey("ag1", "hello", [{ id: "att1" }]),
  );
  assert.equal(
    extractCanonicalUserMessageClientId(
      {
        type: "agent_stream",
        payload: {
          agentId: "ag1",
          event: { type: "timeline", item: { type: "user_message", clientMessageId: "m1" } },
        },
      },
      "ag1",
    ),
    "m1",
  );
});

test("reconciles timeout when provider already echoed canonical user_message (no repeated text, no red banner)", async () => {
  const env = createFakeMetroEnv({
    providerAcknowledgedOnTimeout: true,
    sendBehavior: async () => {
      throw Object.assign(new Error("No response to send_agent_message_request after 60000ms"), {
        code: "DAEMON_REQUEST_TIMEOUT",
      });
    },
  });
  const guard = installSendAckGuard({ win: env.fakeWin });
  try {
    const client = new env.FakeDaemonClient();
    const res = await env.runComposerSubmit({
      client,
      agentId: "ag-31a44f58",
      text: "generally i think there should be comments even via browser automation",
    });
    assert.equal(res.status, "submitted");
    assert.equal(res.composerText, "");
    assert.equal(res.sendError, null);
    assert.equal(res.clearedDraft, true);
    assert.equal(guard.getStatus().stats.reconciledDeliveries, 1);

    // Mutant check: disabling the guard reproduces Paseo's native bug (repeated text + timeout banner)
    guard.setPrefs({ enabled: false });
    const unguarded = await env.runComposerSubmit({
      client,
      agentId: "ag-31a44f58",
      text: "reproduces bug when disabled",
    });
    assert.equal(unguarded.status, "failed");
    assert.equal(unguarded.composerText, "reproduces bug when disabled");
    assert.match(String(unguarded.sendError), /No response to send_agent_message_request/);
  } finally {
    guard.dispose();
  }
});

test("reconciles timeout via server verify_send_receipt when stream echo has not arrived yet", async () => {
  let verifiedWith: any = null;
  const env = createFakeMetroEnv({
    providerAcknowledgedOnTimeout: false,
    sendBehavior: async () => {
      throw Object.assign(new Error("No response to send_agent_message_request after 60000ms"), {
        code: "DAEMON_REQUEST_TIMEOUT",
      });
    },
  });
  const guard = installSendAckGuard({
    win: env.fakeWin,
    verifyReceipt: async (input) => {
      verifiedWith = input;
      return {
        ok: true,
        delivered: true,
        evidence: "receipt_completed",
        receiptKey: "27fb3502dfc6",
        receiptState: "completed",
        agentStatus: "running",
        lastUserMessageAt: new Date().toISOString(),
        recentReceiptCount: 5,
        message: "Confirmed",
        durationMs: 2,
      };
    },
  });
  try {
    const client = new env.FakeDaemonClient();
    const res = await env.runComposerSubmit({
      client,
      agentId: "ag-31a44f58",
      text: "fix in paseo overtime and repeated text",
    });
    assert.equal(res.status, "submitted");
    assert.equal(res.composerText, "");
    assert.equal(res.sendError, null);
    assert.equal(verifiedWith?.agentId, "ag-31a44f58");
    assert.ok(String(verifiedWith?.messageId ?? "").startsWith("msg_orig_"));
    assert.equal(guard.getStatus().stats.reconciledDeliveries, 1);
  } finally {
    guard.dispose();
  }
});

test("reconciles timeout when submission.reject() itself returns 'accepted' in race window", async () => {
  const env = createFakeMetroEnv({
    providerAcknowledgedOnTimeout: false,
    rejectOutcome: "accepted",
    sendBehavior: async () => {
      throw Object.assign(new Error("No response to send_agent_message_request after 60000ms"), {
        code: "DAEMON_REQUEST_TIMEOUT",
      });
    },
  });
  const guard = installSendAckGuard({
    win: env.fakeWin,
    verifyReceipt: async () => ({
      ok: true,
      delivered: false,
      evidence: "not_found",
      receiptKey: "",
      receiptState: null,
      agentStatus: null,
      lastUserMessageAt: null,
      recentReceiptCount: 0,
      message: "not found",
      durationMs: 1,
    }),
  });
  try {
    const client = new env.FakeDaemonClient();
    const res = await env.runComposerSubmit({
      client,
      agentId: "ag-race",
      text: "race condition test prompt",
    });
    assert.equal(res.status, "submitted");
    assert.equal(res.composerText, "");
    assert.equal(res.sendError, null);
    assert.equal(guard.getStatus().stats.reconciledDeliveries, 1);
  } finally {
    guard.dispose();
  }
});

test("genuine unconfirmed failure restores draft, shows error, and reuses exact clientMessageId on retry (#8997)", async () => {
  const seenMessageIds: string[] = [];
  let attempt = 0;
  const env = createFakeMetroEnv({
    providerAcknowledgedOnTimeout: false,
    sendBehavior: async (_ag, _text, opts) => {
      seenMessageIds.push(String(opts.messageId));
      attempt += 1;
      if (attempt === 1) {
        throw Object.assign(new Error("Connection lost"), { code: "DAEMON_CONNECTION_LOST" });
      }
      return { deliveryStatus: "started" };
    },
  });
  const guard = installSendAckGuard({
    win: env.fakeWin,
    verifyReceipt: async () => ({
      ok: true,
      delivered: false,
      evidence: "not_found",
      receiptKey: "",
      receiptState: null,
      agentStatus: "idle",
      lastUserMessageAt: null,
      recentReceiptCount: 0,
      message: "not found",
      durationMs: 1,
    }),
  });
  try {
    const client = new env.FakeDaemonClient();
    const first = await env.runComposerSubmit({
      client,
      agentId: "ag-retry",
      text: "same prompt text on retry",
    });
    assert.equal(first.status, "failed");
    assert.equal(first.composerText, "same prompt text on retry");
    assert.equal(first.sendError, "Connection lost");
    assert.equal(guard.getStatus().pendingRetryIds, 1);

    // Clear the failed optimistic message from stream tail (mimicking Paseo's removeSubmittedUserMessage)
    env.agentStreamTail.set("ag-retry", []);

    const second = await env.runComposerSubmit({
      client,
      agentId: "ag-retry",
      text: "same prompt text on retry",
    });
    assert.equal(second.status, "submitted");
    assert.equal(second.composerText, "");
    assert.equal(seenMessageIds.length, 2);
    assert.equal(seenMessageIds[0], seenMessageIds[1], "Retry must reuse exact clientMessageId");
    assert.equal(guard.getStatus().stats.reusedRetryIds, 1);
    assert.equal(guard.getStatus().pendingRetryIds, 0);
  } finally {
    guard.dispose();
  }
});

test("explicit daemon rejection is never masked and never preserves retry id", async () => {
  const env = createFakeMetroEnv({
    providerAcknowledgedOnTimeout: false,
    sendBehavior: async () => {
      throw new Error("sendAgentMessage rejected");
    },
  });
  let verifyCalled = false;
  const guard = installSendAckGuard({
    win: env.fakeWin,
    verifyReceipt: async () => {
      verifyCalled = true;
      return {
        ok: true,
        delivered: true,
        evidence: "receipt_completed",
        receiptKey: "x",
        receiptState: "completed",
        agentStatus: null,
        lastUserMessageAt: null,
        recentReceiptCount: 0,
        message: "",
        durationMs: 1,
      };
    },
  });
  try {
    const client = new env.FakeDaemonClient();
    const res = await env.runComposerSubmit({
      client,
      agentId: "ag-reject",
      text: "explicitly rejected prompt",
    });
    assert.equal(res.status, "failed");
    assert.equal(res.sendError, "sendAgentMessage rejected");
    assert.equal(verifyCalled, false);
    assert.equal(guard.getStatus().pendingRetryIds, 0);
  } finally {
    guard.dispose();
  }
});

test("DaemonClient.sendRequest extends timeout to 150s and settles early when canonical agent_stream user_message arrives", async () => {
  const env = createFakeMetroEnv({});
  const guard = installSendAckGuard({ win: env.fakeWin });
  guard.setPrefs({ canonicalEarlyAckGraceMs: 500 });
  try {
    const client = new env.FakeDaemonClient();
    const reqPromise = client.sendRequest({
      requestId: "req-early-1",
      message: {
        type: "send_agent_message_request",
        requestId: "req-early-1",
        agentId: "ag-stream",
        messageId: "msg-early-1",
        text: "hello stream",
      },
      select: (m: any) =>
        m?.type === "send_agent_message_response" && m?.payload?.requestId === "req-early-1"
          ? m.payload
          : null,
    });

    assert.equal(client.lastSendRequestParams.timeout, DEFAULT_SEND_TIMEOUT_MS);

    // Emit canonical user_message on agent_stream WITHOUT ever emitting send_agent_message_response
    client.emitInbound({
      type: "agent_stream",
      payload: {
        agentId: "ag-stream",
        event: {
          type: "timeline",
          item: {
            type: "user_message",
            clientMessageId: "msg-early-1",
            text: "hello stream",
          },
        },
      },
    });

    const settled: any = await reqPromise;
    assert.equal(settled.accepted, true);
    assert.equal(settled.requestId, "req-early-1");
    assert.equal(guard.getStatus().stats.earlyCanonicalAcks, 1);
    assert.equal(guard.getStatus().stats.extendedSendRequests, 1);
  } finally {
    guard.dispose();
  }
});

test("dispose cleanly restores original dispatchComposerAgentMessage and DaemonClient.prototype.sendRequest", async () => {
  const env = createFakeMetroEnv({});
  const origDispatch = env.dispatchExports.dispatchComposerAgentMessage;
  const origSendReq = env.FakeDaemonClient.prototype.sendRequest;

  const guard = installSendAckGuard({ win: env.fakeWin });
  assert.notEqual(env.dispatchExports.dispatchComposerAgentMessage, origDispatch);
  assert.notEqual(env.FakeDaemonClient.prototype.sendRequest, origSendReq);

  guard.dispose();
  assert.equal(env.dispatchExports.dispatchComposerAgentMessage, origDispatch);
  assert.equal(env.FakeDaemonClient.prototype.sendRequest, origSendReq);
});
