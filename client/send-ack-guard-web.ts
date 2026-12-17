/// <reference lib="dom" />
import {
  createVisibilityAwareInterval,
  type VisibilityAwareIntervalHandle,
} from "./dom-observer-bus";
import {
  DEFAULT_SEND_ACK_GUARD_PREFS,
  RETRY_MESSAGE_ID_TTL_MS,
  SEND_ACK_GUARD_EVENT,
  SEND_ACK_GUARD_PREFS_STORAGE_KEY,
  SEND_ACK_GUARD_RECEIPTS_STORAGE_KEY,
  type SendAckGuardPrefs,
  type SendAckGuardReceipt,
  buildRetryDraftKey,
  extractCanonicalUserMessageClientId,
  isAmbiguousSendError,
  normalizeSendAckGuardPrefs,
  resolveEffectiveRpcTimeout,
} from "../shared/send-ack-guard-contracts";
import { requireMetroExport, resolveExplicitWebWindow, type MetroWindow } from "./metro-registry";

const GLOBAL_BRIDGE_KEY = "__paseoFinderSendAckGuard";
const DISPATCH_PATCH_MARKER = "__paseoFinderSendAckDispatchPatched";
const CLIENT_PROTO_PATCH_MARKER = "__paseoFinderSendAckClientPatched";
const MAX_LOCAL_RECEIPTS = 25;
const ATTACH_POLL_MS = 2_500;
const CANONICAL_ACK_TTL_MS = 10 * 60_000;

export interface VerifySendReceiptClientResult {
  ok: boolean;
  delivered: boolean;
  evidence: string;
  receiptKey: string;
  receiptState: "completed" | "pending" | null;
  agentStatus: string | null;
  lastUserMessageAt: string | null;
  recentReceiptCount: number;
  message: string;
  durationMs: number;
}

export type VerifySendReceiptCaller = (input: {
  action: "verify" | "status" | "probe";
  agentId?: string;
  messageId?: string;
  textPrefix?: string;
  sentAtMs?: number;
}) => Promise<VerifySendReceiptClientResult>;

export interface SendAckGuardStatus {
  installed: boolean;
  hookedDispatch: boolean;
  hookedDaemonClientProto: boolean;
  hookedClientCount: number;
  prefs: SendAckGuardPrefs;
  stats: {
    extendedSendRequests: number;
    extendedControlRequests: number;
    earlyCanonicalAcks: number;
    reconciledDeliveries: number;
    reusedRetryIds: number;
    genuineFailures: number;
  };
  pendingRetryIds: number;
  recentReceipts: SendAckGuardReceipt[];
}

export interface SendAckGuardSelfTestResult {
  ok: boolean;
  checks: Array<{ name: string; pass: boolean; detail: string }>;
}

export interface SendAckGuardHandle {
  installed: boolean;
  getStatus: () => SendAckGuardStatus;
  getPrefs: () => SendAckGuardPrefs;
  setPrefs: (partial: Partial<SendAckGuardPrefs>) => SendAckGuardPrefs;
  resetPrefs: () => SendAckGuardPrefs;
  runSelfTest: () => Promise<SendAckGuardSelfTestResult>;
  dispose: () => void;
}

export interface InstallSendAckGuardOptions {
  win?: (Window & typeof globalThis) | null;
  verifyReceipt?: VerifySendReceiptCaller;
  now?: () => number;
}

interface SubmissionWriterLike {
  begin: (agentId: string, message: Record<string, unknown>) => unknown;
  accept: (agentId: string, clientMessageId: string) => unknown;
  reject: (agentId: string, clientMessageId: string) => unknown;
}

interface DispatchParamsLike {
  client: {
    sendAgentMessage: (
      agentId: string,
      text: string,
      options?: Record<string, unknown>,
    ) => Promise<unknown>;
    [key: string]: unknown;
  };
  agentId: string;
  text: string;
  attachments?: ReadonlyArray<unknown>;
  submission: SubmissionWriterLike;
  [key: string]: unknown;
}

interface DaemonClientLike {
  sendRequest?: (params: {
    requestId: string;
    message: Record<string, unknown>;
    timeout?: number;
    options?: Record<string, unknown>;
    transmit?: () => Promise<unknown>;
    select: (msg: unknown) => unknown;
  }) => Promise<unknown>;
  waiters?: Set<{
    predicate?: (msg: unknown) => unknown;
    resolve?: (val: unknown) => void;
    reject?: (err: unknown) => void;
    timeoutHandle?: ReturnType<typeof setTimeout> | null;
    requestId?: string;
  }>;
  [key: string]: unknown;
}

function readLocalStoragePrefs(win: Window | null | undefined): SendAckGuardPrefs {
  try {
    const raw = win?.localStorage?.getItem(SEND_ACK_GUARD_PREFS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_SEND_ACK_GUARD_PREFS };
    return normalizeSendAckGuardPrefs(JSON.parse(raw) as Partial<SendAckGuardPrefs>);
  } catch {
    return { ...DEFAULT_SEND_ACK_GUARD_PREFS };
  }
}

function writeLocalStoragePrefs(win: Window | null | undefined, prefs: SendAckGuardPrefs): void {
  try {
    win?.localStorage?.setItem(SEND_ACK_GUARD_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

function readLocalReceipts(win: Window | null | undefined): SendAckGuardReceipt[] {
  try {
    const raw = win?.localStorage?.getItem(SEND_ACK_GUARD_RECEIPTS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed.slice(0, MAX_LOCAL_RECEIPTS) as SendAckGuardReceipt[]) : [];
  } catch {
    return [];
  }
}

function writeLocalReceipts(
  win: Window | null | undefined,
  receipts: SendAckGuardReceipt[],
): void {
  try {
    win?.localStorage?.setItem(
      SEND_ACK_GUARD_RECEIPTS_STORAGE_KEY,
      JSON.stringify(receipts.slice(0, MAX_LOCAL_RECEIPTS)),
    );
  } catch {
    // Ignore storage errors
  }
}

function emitGuardUpdated(win: Window | null | undefined): void {
  try {
    if (win && typeof win.dispatchEvent === "function" && typeof CustomEvent === "function") {
      win.dispatchEvent(new CustomEvent(SEND_ACK_GUARD_EVENT));
    }
  } catch {
    // Ignore dispatch failures in non-DOM test environments
  }
}

function checkLocalSessionStoreForDelivery(
  win: (Window & typeof globalThis) | null | undefined,
  agentId: string,
  clientMessageId: string,
): { acknowledged: boolean; existsInStore: boolean; reason: string } {
  try {
    const sessionMod = requireMetroExport("useSessionStore", win as MetroWindow);
    const useSessionStore = sessionMod?.exports?.useSessionStore as
      | { getState?: () => { sessions?: Record<string, Record<string, unknown>> } }
      | undefined;
    const streamMod = requireMetroExport("isUnreconciledLocalUserMessage", win as MetroWindow);
    const isUnreconciled = streamMod?.exports?.isUnreconciledLocalUserMessage as
      | ((item: unknown) => boolean)
      | undefined;

    const sessions = useSessionStore?.getState?.()?.sessions ?? {};
    let existsInStore = false;
    for (const sess of Object.values(sessions)) {
      if (!sess || typeof sess !== "object") continue;

      const subsMap = sess.messageSubmissions as Map<string, Array<Record<string, unknown>>> | undefined;
      const subs = subsMap?.get?.(agentId) ?? [];
      for (const entry of subs) {
        if (entry?.clientMessageId === clientMessageId) {
          existsInStore = true;
          if (entry.providerAcknowledged === true) {
            return {
              acknowledged: true,
              existsInStore: true,
              reason: "messageSubmissions.providerAcknowledged",
            };
          }
        }
      }

      const tail = ((sess.agentStreamTail as Map<string, unknown[]> | undefined)?.get?.(agentId) ?? []);
      const head = ((sess.agentStreamHead as Map<string, unknown[]> | undefined)?.get?.(agentId) ?? []);
      for (const item of [...tail, ...head]) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        if ((rec.kind === "user_message" || rec.type === "user_message") && rec.clientMessageId === clientMessageId) {
          existsInStore = true;
          const unreconciled = typeof isUnreconciled === "function" ? isUnreconciled(rec) : rec.timelineCursor === undefined;
          if (!unreconciled) {
            return {
              acknowledged: true,
              existsInStore: true,
              reason: "agentStream.canonicalUserMessage",
            };
          }
        }
      }
    }
    return { acknowledged: false, existsInStore, reason: "none" };
  } catch {
    return { acknowledged: false, existsInStore: false, reason: "store_unavailable" };
  }
}

let activeHandle: SendAckGuardHandle | null = null;

export function getSendAckGuardHandle(
  win?: unknown,
): SendAckGuardHandle | null {
  const target = resolveExplicitWebWindow<Record<string, unknown>>(win as Record<string, unknown> | null | undefined);
  const bridged = target?.[GLOBAL_BRIDGE_KEY] as SendAckGuardHandle | undefined;
  return bridged ?? activeHandle;
}

export function installSendAckGuard(options: InstallSendAckGuardOptions = {}): SendAckGuardHandle {
  const win = resolveExplicitWebWindow<Window & typeof globalThis>(options.win);
  if (!win) {
    const emptyPrefs = { ...DEFAULT_SEND_ACK_GUARD_PREFS };
    return {
      installed: false,
      getStatus: () => ({
        installed: false,
        hookedDispatch: false,
        hookedDaemonClientProto: false,
        hookedClientCount: 0,
        prefs: { ...emptyPrefs },
        stats: {
          extendedSendRequests: 0,
          extendedControlRequests: 0,
          earlyCanonicalAcks: 0,
          reconciledDeliveries: 0,
          reusedRetryIds: 0,
          genuineFailures: 0,
        },
        pendingRetryIds: 0,
        recentReceipts: [],
      }),
      getPrefs: () => ({ ...emptyPrefs }),
      setPrefs: (partial) => normalizeSendAckGuardPrefs({ ...emptyPrefs, ...partial }),
      resetPrefs: () => ({ ...emptyPrefs }),
      runSelfTest: async () => ({
        ok: true,
        checks: [{ name: "web_only_guard", pass: true, detail: "Skipped on non-web host" }],
      }),
      dispose: () => {},
    };
  }
  const now = options.now ?? (() => Date.now());
  const verifyReceipt = options.verifyReceipt;

  const targetObj = win as unknown as Record<string, unknown> | null;
  const existing = targetObj?.[GLOBAL_BRIDGE_KEY] as SendAckGuardHandle | undefined;
  if (existing?.installed) {
    existing.dispose();
  }

  let prefs = readLocalStoragePrefs(win);
  let receipts = readLocalReceipts(win);
  let disposed = false;

  const canonicalAckByKey = new Map<string, number>();
  const retryMessageIdByDraft = new Map<string, { messageId: string; savedAtMs: number }>();

  const stats = {
    extendedSendRequests: 0,
    extendedControlRequests: 0,
    earlyCanonicalAcks: 0,
    reconciledDeliveries: 0,
    reusedRetryIds: 0,
    genuineFailures: 0,
  };

  let hookedDispatch = false;
  let hookedDaemonClientProto = false;
  let hookedClientCount = 0;

  let dispatchExportsObj: Record<string, unknown> | null = null;
  let origDispatchFn: ((params: DispatchParamsLike) => Promise<unknown>) | null = null;
  const patchedClientTargets: Array<{ target: DaemonClientLike; origSendRequest: NonNullable<DaemonClientLike["sendRequest"]> }> = [];

  function pruneMaps(): void {
    const ts = now();
    for (const [k, seenAt] of canonicalAckByKey) {
      if (ts - seenAt > CANONICAL_ACK_TTL_MS) canonicalAckByKey.delete(k);
    }
    for (const [k, entry] of retryMessageIdByDraft) {
      if (ts - entry.savedAtMs > RETRY_MESSAGE_ID_TTL_MS) retryMessageIdByDraft.delete(k);
    }
  }

  function recordCanonicalAck(agentId: string, clientMessageId: string): void {
    pruneMaps();
    canonicalAckByKey.set(`${agentId}::${clientMessageId}`, now());
  }

  function hasCanonicalAck(agentId: string, clientMessageId: string): boolean {
    pruneMaps();
    return canonicalAckByKey.has(`${agentId}::${clientMessageId}`);
  }

  function recordReceipt(
    agentId: string,
    messageId: string,
    action: SendAckGuardReceipt["action"],
    detail: string,
  ): void {
    receipts = [
      {
        at: new Date(now()).toISOString(),
        agentId,
        messageId,
        action,
        detail,
      },
      ...receipts,
    ].slice(0, MAX_LOCAL_RECEIPTS);
    writeLocalReceipts(win, receipts);
    emitGuardUpdated(win);
  }

  function wrapSendRequestTarget(target: DaemonClientLike | null | undefined, isProto: boolean): boolean {
    if (!target || typeof target.sendRequest !== "function") return false;
    if ((target as Record<string, unknown>)[CLIENT_PROTO_PATCH_MARKER]) return true;

    const origSendRequest = target.sendRequest;
    const wrappedSendRequest: NonNullable<DaemonClientLike["sendRequest"]> = async function (
      this: DaemonClientLike,
      params,
    ) {
      const reqType = typeof params?.message?.type === "string" ? params.message.type : "";
      const nextTimeout = resolveEffectiveRpcTimeout(reqType, params?.timeout, prefs);
      if (nextTimeout !== params?.timeout) {
        if (reqType === "send_agent_message_request") {
          stats.extendedSendRequests += 1;
        } else {
          stats.extendedControlRequests += 1;
        }
      }

      if (!prefs.enabled || reqType !== "send_agent_message_request") {
        return origSendRequest.call(this, nextTimeout !== params?.timeout ? { ...params, timeout: nextTimeout } : params);
      }

      const agentId = typeof params.message.agentId === "string" ? params.message.agentId : "";
      const messageId = typeof params.message.messageId === "string" ? params.message.messageId : "";
      const requestId = params.requestId;
      const origSelect = params.select;

      let earlyAckTimer: ReturnType<typeof setTimeout> | null = null;
      let earlyAckReady = false;
      let settled = false;

      const clearEarlyTimer = () => {
        if (earlyAckTimer !== null) {
          clearTimeout(earlyAckTimer);
          earlyAckTimer = null;
        }
      };

      const wrappedSelect = (sessionMsg: unknown) => {
        const direct = origSelect(sessionMsg);
        if (direct !== null && direct !== undefined) {
          settled = true;
          clearEarlyTimer();
          return direct;
        }
        if (earlyAckReady && !settled) {
          settled = true;
          clearEarlyTimer();
          stats.earlyCanonicalAcks += 1;
          recordReceipt(
            agentId,
            messageId,
            "early_canonical_ack",
            `Canonical user_message echoed on agent_stream; settled on subsequent stream tick after ${prefs.canonicalEarlyAckGraceMs}ms grace.`,
          );
          return {
            requestId,
            agentId,
            accepted: true,
            error: null,
          };
        }
        if (agentId && messageId && !settled) {
          const echoedId = extractCanonicalUserMessageClientId(sessionMsg, agentId);
          if (echoedId === messageId) {
            recordCanonicalAck(agentId, messageId);
            if (earlyAckTimer === null && prefs.canonicalEarlyAckGraceMs > 0) {
              const clientInstance = this;
              earlyAckTimer = setTimeout(() => {
                earlyAckTimer = null;
                if (settled || disposed) return;
                // Find the still-pending waiter for this exact requestId and settle it cleanly.
                const waiters = clientInstance?.waiters;
                if (waiters && typeof waiters[Symbol.iterator] === "function") {
                  for (const waiter of Array.from(waiters)) {
                    if (waiter?.requestId === requestId && typeof waiter.resolve === "function") {
                      waiters.delete(waiter);
                      if (waiter.timeoutHandle) clearTimeout(waiter.timeoutHandle);
                      settled = true;
                      stats.earlyCanonicalAcks += 1;
                      recordReceipt(
                        agentId,
                        messageId,
                        "early_canonical_ack",
                        `Canonical user_message echoed on agent_stream; settled after ${prefs.canonicalEarlyAckGraceMs}ms grace without waiting for delayed send_agent_message_response.`,
                      );
                      waiter.resolve({
                        kind: "ok",
                        value: {
                          requestId,
                          agentId,
                          accepted: true,
                          error: null,
                        },
                      });
                      return;
                    }
                  }
                }
                // Fallback if `waiters` field name changed: settle on next incoming wire frame.
                earlyAckReady = true;
              }, prefs.canonicalEarlyAckGraceMs);
            }
          }
        }
        return null;
      };

      try {
        return await origSendRequest.call(this, {
          ...params,
          timeout: nextTimeout,
          select: wrappedSelect,
        });
      } finally {
        settled = true;
        clearEarlyTimer();
      }
    };

    try {
      target.sendRequest = wrappedSendRequest;
      (target as Record<string, unknown>)[CLIENT_PROTO_PATCH_MARKER] = true;
      patchedClientTargets.push({ target, origSendRequest });
      if (isProto) hookedDaemonClientProto = true;
      else hookedClientCount += 1;
      return true;
    } catch {
      return false;
    }
  }

  function wrapDispatchComposerModule(exportsObj: Record<string, unknown> | null | undefined): boolean {
    if (!exportsObj || typeof exportsObj.dispatchComposerAgentMessage !== "function") return false;
    if (exportsObj[DISPATCH_PATCH_MARKER]) return true;

    const origDispatch = exportsObj.dispatchComposerAgentMessage as (
      params: DispatchParamsLike,
    ) => Promise<unknown>;

    const wrappedDispatch = async function (params: DispatchParamsLike): Promise<unknown> {
      if (!prefs.enabled || !params || !params.submission || !params.client) {
        return origDispatch(params);
      }

      pruneMaps();
      const agentId = String(params.agentId ?? "");
      const text = String(params.text ?? "");
      const draftKey = buildRetryDraftKey(agentId, text, params.attachments);
      const sentAtMs = now();

      // Determine whether a previous ambiguous attempt stored a reusable clientMessageId.
      let reusedId: string | null = null;
      if (prefs.preserveRetryMessageId) {
        const cached = retryMessageIdByDraft.get(draftKey);
        if (cached && now() - cached.savedAtMs <= RETRY_MESSAGE_ID_TTL_MS) {
          const storeCheck = checkLocalSessionStoreForDelivery(win, agentId, cached.messageId);
          if (storeCheck.acknowledged) {
            // Prior retry message was already delivered canonically — do not resend a duplicate.
            retryMessageIdByDraft.delete(draftKey);
            stats.reconciledDeliveries += 1;
            recordReceipt(
              agentId,
              cached.messageId,
              "reconciled_stream",
              `Blocked duplicate retry: prior clientMessageId already acknowledged (${storeCheck.reason}).`,
            );
            return;
          }
          if (!storeCheck.existsInStore) {
            reusedId = cached.messageId;
          }
        }
      }

      let originalMintedId = "";
      let effectiveMessageId = "";
      let deferredRejectRequested = false;

      const origSub = params.submission;
      const wrappedSub: SubmissionWriterLike = {
        begin(agId, userMsg) {
          originalMintedId = String(userMsg?.clientMessageId ?? "");
          effectiveMessageId = reusedId || originalMintedId;
          if (reusedId && originalMintedId && reusedId !== originalMintedId) {
            stats.reusedRetryIds += 1;
            recordReceipt(
              agId,
              effectiveMessageId,
              "retry_id_reused",
              "Reused prior clientMessageId across retry for daemon MessageReceipts idempotency.",
            );
            return origSub.begin(agId, { ...userMsg, clientMessageId: effectiveMessageId });
          }
          return origSub.begin(agId, userMsg);
        },
        accept(agId, cid) {
          const id = effectiveMessageId || cid;
          retryMessageIdByDraft.delete(draftKey);
          return origSub.accept(agId, id);
        },
        reject(_agId, cid) {
          // Defer rejecting until our catch block reconciles canonical stream & daemon receipts.
          if (!effectiveMessageId) effectiveMessageId = cid;
          deferredRejectRequested = true;
          return "deferred";
        },
      };

      const origClient = params.client;
      if (!hookedDaemonClientProto && origClient) {
        const proto = Object.getPrototypeOf(origClient) as DaemonClientLike | null;
        if (proto && typeof proto.sendRequest === "function") {
          wrapSendRequestTarget(proto, true);
        } else if (typeof (origClient as DaemonClientLike).sendRequest === "function") {
          wrapSendRequestTarget(origClient as DaemonClientLike, false);
        }
      }
      const wrappedClient = Object.create(origClient) as typeof origClient;
      wrappedClient.sendAgentMessage = async function (agId, msgText, sendOpts) {
        const opts = sendOpts ? { ...sendOpts } : {};
        if (effectiveMessageId) {
          opts.messageId = effectiveMessageId;
        }
        return origClient.sendAgentMessage(agId, msgText, opts);
      };

      try {
        const res = await origDispatch({
          ...params,
          submission: wrappedSub,
          client: wrappedClient,
        });
        retryMessageIdByDraft.delete(draftKey);
        return res;
      } catch (err) {
        const mid = effectiveMessageId || originalMintedId;
        const ambiguous = isAmbiguousSendError(err);

        // 1. Check live canonical echo (observed on DaemonClient stream or in useSessionStore)
        if (mid) {
          const seenOnStream = hasCanonicalAck(agentId, mid);
          const localCheck = checkLocalSessionStoreForDelivery(win, agentId, mid);
          if (seenOnStream || localCheck.acknowledged) {
            origSub.accept(agentId, mid);
            retryMessageIdByDraft.delete(draftKey);
            stats.reconciledDeliveries += 1;
            recordReceipt(
              agentId,
              mid,
              "reconciled_stream",
              `Suppressed false send error (${err instanceof Error ? err.message : String(err)}); confirmed via ${seenOnStream ? "agent_stream" : localCheck.reason}.`,
            );
            return;
          }
        }

        // 2. For ambiguous timeout/disconnect errors, check authoritative daemon receipt on disk
        if (mid && ambiguous && prefs.verifyServerReceiptOnTimeout && verifyReceipt) {
          try {
            const receiptRes = await verifyReceipt({
              action: "verify",
              agentId,
              messageId: mid,
              textPrefix: text.trim().slice(0, 160),
              sentAtMs,
            });
            if (receiptRes?.ok && receiptRes.delivered) {
              origSub.accept(agentId, mid);
              retryMessageIdByDraft.delete(draftKey);
              stats.reconciledDeliveries += 1;
              recordReceipt(
                agentId,
                mid,
                "reconciled_receipt",
                `Suppressed false timeout (${err instanceof Error ? err.message : String(err)}); daemon confirmed via ${receiptRes.evidence} (${receiptRes.receiptKey.slice(0, 10)}).`,
              );
              return;
            }
          } catch {
            // Fail open to final submission.reject check below
          }
        }

        // 3. Final check via Paseo's own submission.reject() return value ("accepted" vs "rejected")
        if (deferredRejectRequested && mid) {
          const outcome = origSub.reject(agentId, mid);
          if (outcome === "accepted") {
            retryMessageIdByDraft.delete(draftKey);
            stats.reconciledDeliveries += 1;
            recordReceipt(
              agentId,
              mid,
              "reconciled_reject_outcome",
              `Suppressed false send error because submission.reject returned "accepted" (provider already acknowledged).`,
            );
            return;
          }
        }

        // 4. Genuine failure: preserve clientMessageId on ambiguous errors so retry is idempotent
        stats.genuineFailures += 1;
        if (mid && ambiguous && prefs.preserveRetryMessageId) {
          retryMessageIdByDraft.set(draftKey, { messageId: mid, savedAtMs: now() });
          recordReceipt(
            agentId,
            mid,
            "retry_id_preserved",
            `Preserved clientMessageId for idempotent retry after ambiguous error: ${err instanceof Error ? err.message : String(err)}`,
          );
        } else if (mid) {
          recordReceipt(
            agentId,
            mid,
            "genuine_failure",
            `Propagated send failure: ${err instanceof Error ? err.message : String(err)}`,
          );
        }

        throw err;
      }
    };

    try {
      exportsObj.dispatchComposerAgentMessage = wrappedDispatch;
      exportsObj[DISPATCH_PATCH_MARKER] = true;
      dispatchExportsObj = exportsObj;
      origDispatchFn = origDispatch;
      hookedDispatch = true;
      return true;
    } catch {
      return false;
    }
  }

  function tryAttachHooks(): boolean {
    if (disposed || !win) return false;

    if (!hookedDispatch) {
      const hit = requireMetroExport("dispatchComposerAgentMessage", win as MetroWindow);
      if (hit?.exports) {
        wrapDispatchComposerModule(hit.exports);
      }
    }

    if (!hookedDaemonClientProto) {
      const hit = requireMetroExport("DaemonClient", win as MetroWindow);
      const DaemonClientCtor = hit?.exports?.DaemonClient as
        | { prototype?: DaemonClientLike }
        | undefined;
      if (DaemonClientCtor?.prototype) {
        wrapSendRequestTarget(DaemonClientCtor.prototype, true);
      }
    }

    // Also inspect any live client instances on __paseoHostRuntimeStore as fallback
    if (!hookedDaemonClientProto) {
      const store = (win as Record<string, any>).__paseoHostRuntimeStore;
      const controllers = store?.controllers?.values?.();
      if (controllers) {
        for (const ctrl of controllers) {
          const client = ctrl?.getClient?.() as DaemonClientLike | null | undefined;
          if (client) {
            const proto = Object.getPrototypeOf(client) as DaemonClientLike | null;
            if (proto && typeof proto.sendRequest === "function") {
              wrapSendRequestTarget(proto, true);
            } else {
              wrapSendRequestTarget(client, false);
            }
          }
        }
      }
    }

    return hookedDispatch && hookedDaemonClientProto;
  }

  tryAttachHooks();
  let attachAttempts = 0;
  let attachTimer: VisibilityAwareIntervalHandle | null = null;
  if (!hookedDispatch || !hookedDaemonClientProto) {
    attachTimer = createVisibilityAwareInterval(
      "send-ack-guard:attach-boot",
      () => {
        attachAttempts += 1;
        if (tryAttachHooks() || attachAttempts >= 24) {
          if (attachTimer !== null) {
            attachTimer.stop();
            attachTimer = null;
          }
        }
      },
      ATTACH_POLL_MS,
      {
        win: win as never,
        runWhenHidden: true,
        shouldRun: () => !disposed && (!hookedDispatch || !hookedDaemonClientProto),
      },
    );
  }

  const handle: SendAckGuardHandle = {
    installed: true,
    getStatus(): SendAckGuardStatus {
      pruneMaps();
      return {
        installed: !disposed,
        hookedDispatch,
        hookedDaemonClientProto,
        hookedClientCount,
        prefs: { ...prefs },
        stats: { ...stats },
        pendingRetryIds: retryMessageIdByDraft.size,
        recentReceipts: [...receipts],
      };
    },
    getPrefs(): SendAckGuardPrefs {
      return { ...prefs };
    },
    setPrefs(partial: Partial<SendAckGuardPrefs>): SendAckGuardPrefs {
      prefs = normalizeSendAckGuardPrefs({ ...prefs, ...partial });
      writeLocalStoragePrefs(win, prefs);
      emitGuardUpdated(win);
      return { ...prefs };
    },
    resetPrefs(): SendAckGuardPrefs {
      prefs = { ...DEFAULT_SEND_ACK_GUARD_PREFS };
      writeLocalStoragePrefs(win, prefs);
      emitGuardUpdated(win);
      return { ...prefs };
    },
    async runSelfTest(): Promise<SendAckGuardSelfTestResult> {
      const checks: Array<{ name: string; pass: boolean; detail: string }> = [];

      // 1. Hook attachment check
      tryAttachHooks();
      checks.push({
        name: "metro_hooks",
        pass: hookedDispatch && (hookedDaemonClientProto || hookedClientCount > 0),
        detail: `dispatchComposerAgentMessage=${hookedDispatch ? "hooked" : "missing"}, DaemonClient.sendRequest=${hookedDaemonClientProto ? "proto" : hookedClientCount > 0 ? "instance" : "missing"}`,
      });

      // 2. Timeout policy check
      const sendT = resolveEffectiveRpcTimeout("send_agent_message_request", undefined, prefs);
      checks.push({
        name: "timeout_policy",
        pass: !prefs.enabled || (typeof sendT === "number" && sendT >= 60_000),
        detail: `send_agent_message_request timeout=${sendT ?? 60_000}ms`,
      });

      // 3. Error classifier check
      const timeoutAmbiguous = isAmbiguousSendError(
        Object.assign(new Error("No response to send_agent_message_request after 60000ms"), {
          code: "DAEMON_REQUEST_TIMEOUT",
        }),
      );
      const rejectAmbiguous = isAmbiguousSendError(new Error("sendAgentMessage rejected"));
      checks.push({
        name: "error_classifier",
        pass: timeoutAmbiguous && !rejectAmbiguous,
        detail: `timeout=${timeoutAmbiguous}, explicitReject=${rejectAmbiguous}`,
      });

      // 4. Live daemon receipt store probe (real server RPC)
      if (verifyReceipt) {
        try {
          const probe = await verifyReceipt({ action: "probe" });
          checks.push({
            name: "daemon_receipt_store",
            pass: Boolean(probe?.ok),
            detail: probe?.message ?? "probe failed",
          });
        } catch (err) {
          checks.push({
            name: "daemon_receipt_store",
            pass: false,
            detail: err instanceof Error ? err.message : String(err),
          });
        }
      }

      const ok = checks.every((c) => c.pass);
      recordReceipt(
        "self-test",
        `probe_${now()}`,
        "self_test",
        checks.map((c) => `${c.name}:${c.pass ? "ok" : "fail"}`).join(" · "),
      );
      return { ok, checks };
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      if (attachTimer !== null) {
        attachTimer.stop();
        attachTimer = null;
      }
      if (dispatchExportsObj && origDispatchFn) {
        try {
          dispatchExportsObj.dispatchComposerAgentMessage = origDispatchFn;
          delete dispatchExportsObj[DISPATCH_PATCH_MARKER];
        } catch {
          // Ignore restore errors
        }
      }
      for (const { target, origSendRequest } of patchedClientTargets) {
        try {
          target.sendRequest = origSendRequest;
          delete (target as Record<string, unknown>)[CLIENT_PROTO_PATCH_MARKER];
        } catch {
          // Ignore restore errors
        }
      }
      patchedClientTargets.length = 0;
      if (targetObj && targetObj[GLOBAL_BRIDGE_KEY] === handle) {
        delete targetObj[GLOBAL_BRIDGE_KEY];
      }
      if (activeHandle === handle) {
        activeHandle = null;
      }
    },
  };

  activeHandle = handle;
  if (targetObj) {
    targetObj[GLOBAL_BRIDGE_KEY] = handle;
  }
  return handle;
}
