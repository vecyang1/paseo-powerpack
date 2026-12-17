import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { pluginSettings } from "../shared/contracts";
import {
  evaluateQuotaQueueDrainGate,
  extractLatestTurnQuotaSignal,
  isQuotaOrRateLimitErrorText,
  parseQuotaCooldownMs,
} from "../shared/quota-queue-contracts";
import { handleManageQuotaQueue, readQuotaQueueStore } from "../server/quota-queue-handlers";
import {
  formatHoldBannerStatusText,
  installQuotaQueueGuard,
  reconcileQuotaQueueFromServer,
} from "../client/quota-queue-guard-web";
import { createFakeBrowserEnv } from "./quota-queue-fakes";
import { QUOTA_QUEUE_BANNER_ID } from "../shared/legacy-coexistence-dom";

test("settings defaults + quota error pattern & cooldown parsing", () => {
  const parsed = pluginSettings.schema.parse({});
  assert.equal(parsed.enableQuotaQueueGuard, true);
  assert.equal(parsed.quotaQueueAutoDrain, true);

  assert.equal(
    isQuotaOrRateLimitErrorText(
      "[System Error] agent executor error: generating and executing: Error 429, Message: Individual quota reached. Resets in 3h33m47s., Status: RESOURCE_EXHAUSTED",
    ),
    true,
  );
  assert.equal(
    isQuotaOrRateLimitErrorText(
      "[System Error] agent executor error: pre-invocation hook: context summarization: Error 503, Message: Token error: All accounts rate-limited. Cooldown wait 6343s.",
    ),
    true,
  );
  assert.equal(isQuotaOrRateLimitErrorText("You've hit your 5-hour limit · resets 8pm"), true);
  assert.equal(isQuotaOrRateLimitErrorText("apiError: usage_limit_reached"), true);
  assert.equal(isQuotaOrRateLimitErrorText("ENOENT: no such file or directory"), false);

  assert.equal(parseQuotaCooldownMs("Cooldown wait 6343s."), 6343 * 1000);
  assert.equal(parseQuotaCooldownMs("Resets in 3h33m47s."), ((3 * 3600) + (33 * 60) + 47) * 1000);
});

test("extractLatestTurnQuotaSignal catches Paseo notification error items and clears after completed reply", () => {
  const sigBlocked = extractLatestTurnQuotaSignal(
    { id: "a1", status: "error", lastError: "" },
    [
      { kind: "user_message", text: "/compact", timestamp: 1000 },
      {
        kind: "notification",
        sourceType: "error",
        level: "error",
        message: "Error 503, Message: Token error: All accounts rate-limited. Cooldown wait 6343s.",
        timestamp: 2000,
      },
    ],
    3000,
  );
  assert.equal(sigBlocked.hasQuotaError, true);
  assert.equal(sigBlocked.previousTurnIncomplete, true);
  assert.equal(sigBlocked.cooldownMs, 6343 * 1000);

  const sigRecovered = extractLatestTurnQuotaSignal(
    { id: "a1", status: "idle", lastError: null },
    [
      { kind: "user_message", text: "/compact", timestamp: 1000 },
      {
        kind: "notification",
        sourceType: "error",
        level: "error",
        message: "Error 503, Message: Token error: All accounts rate-limited. Cooldown wait 6343s.",
        timestamp: 2000,
      },
      { kind: "compaction", status: "completed", timestamp: 5000 },
      { kind: "user_message", text: "continue", timestamp: 6000 },
      { kind: "assistant_message", text: "Done.", timestamp: 7000 },
    ],
    8000,
  );
  assert.equal(sigRecovered.hasQuotaError, false);
  assert.equal(sigRecovered.previousTurnIncomplete, false);
});

test("evaluateQuotaQueueDrainGate holds on 429/incomplete turn and releases one-by-one after recovery", () => {
  const turnSignal = extractLatestTurnQuotaSignal(
    { id: "a1", status: "error", lastError: "Error 429: Too Many Requests" },
    [{ kind: "user_message", text: "step 1" }],
    10_000,
  );
  const held = evaluateQuotaQueueDrainGate({
    enabled: true,
    queuedCount: 2,
    initializing: false,
    agentRunning: false,
    hasPendingPermission: false,
    turnSignal,
    nowMs: 10_000,
  });
  assert.equal(held.allow, false);
  assert.equal(held.reasonCode, "quota_error_hold");

  const waitPrev = evaluateQuotaQueueDrainGate({
    enabled: true,
    queuedCount: 2,
    initializing: false,
    agentRunning: false,
    hasPendingPermission: false,
    turnSignal,
    serverReadyToDrain: true,
    serverPreviousTurnCompleted: false,
    nowMs: 15_000,
  });
  assert.equal(waitPrev.allow, false);
  assert.equal(waitPrev.reasonCode, "previous_turn_incomplete");

  const allowOne = evaluateQuotaQueueDrainGate({
    enabled: true,
    queuedCount: 2,
    initializing: false,
    agentRunning: false,
    hasPendingPermission: false,
    turnSignal,
    serverReadyToDrain: true,
    serverPreviousTurnCompleted: true,
    nowMs: 20_000,
  });
  assert.equal(allowOne.allow, true);
  assert.equal(allowOne.reasonCode, "ok");

  const serialGap = evaluateQuotaQueueDrainGate({
    enabled: true,
    queuedCount: 1,
    initializing: false,
    agentRunning: false,
    hasPendingPermission: false,
    turnSignal: extractLatestTurnQuotaSignal({ id: "a1", status: "idle" }, [], 20_200),
    serverReadyToDrain: true,
    serverPreviousTurnCompleted: true,
    lastDispatchedAtMs: 20_000,
    nowMs: 20_200,
  });
  assert.equal(serialGap.allow, false);
  assert.equal(serialGap.reasonCode, "drain_cooldown");
});

test("handleManageQuotaQueue persists held messages, triggers recovery before drain, and drains strictly one item", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-quota-queue-"));
  const stateFile = path.join(tmpDir, "quota-queued-messages.json");
  try {
    let phase: "deferred" | "recovering" | "completed" = "deferred";
    const sentPrompts: string[] = [];

    const fakeExec = async (cmd: string, args: string[]) => {
      if (cmd.endsWith("antigravity-ops") && args[0] === "paseo-recovery") {
        const sub = args[1];
        if (phase === "deferred") {
          return {
            stdout: JSON.stringify({
              ok: true,
              proxyHealthy: true,
              agents: [
                {
                  agentId: "agent-12345678",
                  status: "error",
                  classification: "QUOTA_COOLDOWN_DEFERRED",
                  reason: "Cooldown wait 6343s",
                  quotaCooldown: { deferred: true, remainingSecs: 6000, resumeAt: "2026-11-13T12:00:00Z" },
                },
              ],
            }),
          };
        }
        if (phase === "recovering") {
          if (sub === "heal") {
            return {
              stdout: JSON.stringify({
                ok: true,
                proxyHealthy: true,
                agents: [
                  {
                    agentId: "agent-12345678",
                    status: "running",
                    classification: "INTERRUPTED_NEEDS_PULLUP",
                    healed: true,
                    reason: "Pull-up started for Turn 0",
                  },
                ],
              }),
            };
          }
          return {
            stdout: JSON.stringify({
              ok: true,
              proxyHealthy: true,
              agents: [
                {
                  agentId: "agent-12345678",
                  status: "error",
                  classification: "INTERRUPTED_NEEDS_PULLUP",
                  reason: "Turn 0 needs pull-up",
                },
              ],
            }),
          };
        }
        return {
          stdout: JSON.stringify({
            ok: true,
            proxyHealthy: true,
            agents: [
              {
                agentId: "agent-12345678",
                status: "idle",
                classification: "HEALTHY_COMPLETED",
                reason: "Turn completed",
              },
            ],
          }),
        };
      }
      if (cmd.endsWith("paseo") && args[0] === "send") {
        sentPrompts.push(args[args.length - 1]);
        return { stdout: JSON.stringify({ ok: true }), exitCode: 0 };
      }
      return { stdout: "{}" };
    };

    const syncRes = await handleManageQuotaQueue(
      {
        action: "sync",
        agentId: "agent-12345678",
        serverId: "local",
        provider: "antigravity",
        model: "gemini-4-hydrogen-high",
        held: true,
        reasonCode: "quota_error_hold",
        holdReason: "Cooldown wait 6343s",
        queuedMessages: [
          { id: "m1", text: "First queued task", attachments: [] },
          { id: "m2", text: "Second queued task", attachments: [] },
        ],
      },
      undefined,
      { stateFile, execFn: fakeExec },
    );
    assert.equal(syncRes.heldCount, 1);
    assert.equal(syncRes.totalQueuedMessages, 2);

    const checkDeferred = await handleManageQuotaQueue(
      { action: "check", agentId: "agent-12345678", triggerRecoveryIfReady: true, source: "settings-ui" },
      undefined,
      { stateFile, execFn: fakeExec },
    );
    assert.equal(checkDeferred.readyToDrain, false);
    assert.equal(checkDeferred.quotaRefreshed, false);

    phase = "recovering";
    const checkRecovering = await handleManageQuotaQueue(
      { action: "check", agentId: "agent-12345678", triggerRecoveryIfReady: true, source: "settings-ui" },
      undefined,
      { stateFile, execFn: fakeExec },
    );
    assert.equal(checkRecovering.readyToDrain, false);
    assert.equal(checkRecovering.previousTurnCompleted, false);

    phase = "completed";
    const drain1 = await handleManageQuotaQueue(
      { action: "drain_one", agentId: "agent-12345678", source: "settings-ui" },
      undefined,
      { stateFile, execFn: fakeExec },
    );
    assert.deepEqual(sentPrompts, ["First queued task"]);
    assert.equal(drain1.totalQueuedMessages, 1);
    const persistedAfter1 = await readQuotaQueueStore(stateFile);
    assert.equal(persistedAfter1.agents["agent-12345678"].queuedMessages.length, 1);
    assert.equal(persistedAfter1.agents["agent-12345678"].queuedMessages[0].id, "m2");
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("installQuotaQueueGuard intercepts HostRuntimeStore.drainQueuedAgentMessage on 429 and drains serially after refresh + Turn 0 completion", async () => {
  const { doc, win, storage } = createFakeBrowserEnv();
  const bridgeRef = () =>
    win.__paseoFinderQuotaQueue as {
      status: () => { installed: boolean; heldAgents: unknown[] };
      checkNow: (aid: string) => Promise<{ allow: boolean } | null>;
    };

  type QueueItem = { id: string; text: string; attachments: unknown[] };
  const queuedMap = new Map<string, QueueItem[]>([
    [
      "agent-12345678",
      [
        { id: "m1", text: "First queued msg", attachments: [] },
        { id: "m2", text: "Second queued msg", attachments: [] },
      ],
    ],
  ]);
  const agentsMap = new Map<string, Record<string, unknown>>([
    [
      "agent-12345678",
      {
        id: "agent-12345678",
        provider: "antigravity",
        model: "gemini-4-hydrogen-high",
        status: "error",
        lastError: "All accounts rate-limited. Cooldown wait 6343s.",
        turn: { phase: "idle" },
      },
    ],
  ]);
  const tailMap = new Map<string, unknown[]>([
    [
      "agent-12345678",
      [
        { kind: "user_message", text: "/compact", timestamp: 1000 },
        {
          kind: "notification",
          sourceType: "error",
          level: "error",
          message: "Error 503, Message: Token error: All accounts rate-limited. Cooldown wait 6343s.",
          timestamp: 2000,
        },
      ],
    ],
  ]);

  const storeListeners = new Set<() => void>();
  const fakeSessionStore = {
    getState: () => ({
      sessions: {
        local: {
          agents: agentsMap,
          queuedMessages: queuedMap,
          initializingAgents: new Map<string, boolean>(),
          pendingPermissions: new Map(),
          agentStreamTail: tailMap,
          agentStreamHead: new Map(),
          client: {},
        },
      },
      setQueuedMessages: (
        _sid: string,
        updater: Map<string, QueueItem[]> | ((p: Map<string, QueueItem[]>) => Map<string, QueueItem[]>),
      ) => {
        const next = typeof updater === "function" ? updater(queuedMap) : updater;
        queuedMap.clear();
        for (const [k, v] of next.entries()) queuedMap.set(k, v);
      },
    }),
    subscribe: (fn: () => void) => {
      storeListeners.add(fn);
      return () => storeListeners.delete(fn);
    },
  };

  const drainedIds: string[] = [];
  class FakeHostRuntimeStore {
    drainQueuedAgentMessage(_serverId: string, agentId: string) {
      const list = queuedMap.get(agentId) ?? [];
      if (list.length === 0) return;
      const head = list[0];
      drainedIds.push(head.id);
      queuedMap.set(agentId, list.slice(1));
    }
  }
  const runtimeInstance = new FakeHostRuntimeStore();

  const moduleMap = new Map<number, { isInitialized: boolean; publicModule: { exports: Record<string, unknown> } }>([
    [1, { isInitialized: true, publicModule: { exports: { useSessionStore: fakeSessionStore } } }],
    [
      2,
      {
        isInitialized: true,
        publicModule: {
          exports: {
            HostRuntimeStore: FakeHostRuntimeStore,
            getHostRuntimeStore: () => runtimeInstance,
          },
        },
      },
    ],
  ]);
  win.__c = moduleMap;

  let serverReady = false;
  let serverPrevDone = false;
  let nowClock = 10_000;

  const dispose = installQuotaQueueGuard({
    win: win as unknown as Window,
    storage,
    nowFn: () => nowClock,
    rpcCall: async (input) => {
      if (input.action === "status") {
        return {
          ok: true,
          readyToDrain: false,
          quotaRefreshed: null,
          previousTurnCompleted: null,
          resumeAtIso: null,
          holdReason: "",
          entries: [],
        };
      }
      if (input.action === "check") {
        return {
          ok: true,
          readyToDrain: serverReady && serverPrevDone,
          quotaRefreshed: serverReady,
          previousTurnCompleted: serverPrevDone,
          resumeAtIso: null,
          holdReason: serverReady ? (serverPrevDone ? "" : "Waiting for previous turn") : "Still cooling down",
        };
      }
      return {
        ok: true,
        readyToDrain: false,
        quotaRefreshed: null,
        previousTurnCompleted: null,
        resumeAtIso: null,
        holdReason: "",
      };
    },
  });

  try {
    assert.equal(bridgeRef().status().installed, true);

    // 1. Agent stops running on 503 quota error -> Paseo calls drainQueuedAgentMessage -> MUST HOLD BOTH m1 and m2!
    runtimeInstance.drainQueuedAgentMessage("local", "agent-12345678");
    assert.deepEqual(drainedIds, []);
    assert.equal(queuedMap.get("agent-12345678")?.length, 2);
    assert.ok(doc.getElementById(QUOTA_QUEUE_BANNER_ID));

    // 2. Quota refreshes, but Turn 0 is still unfinished -> MUST STILL HOLD!
    serverReady = true;
    serverPrevDone = false;
    await bridgeRef().checkNow("agent-12345678");
    assert.deepEqual(drainedIds, []);
    assert.equal(queuedMap.get("agent-12345678")?.length, 2);

    // 3. Turn 0 finishes cleanly -> drains STRICTLY m1 (not m2!)
    serverPrevDone = true;
    agentsMap.set("agent-12345678", {
      id: "agent-12345678",
      provider: "antigravity",
      model: "gemini-4-hydrogen-high",
      status: "idle",
      lastError: null,
      turn: { phase: "idle" },
    });
    tailMap.set("agent-12345678", [
      { kind: "user_message", text: "/compact", timestamp: 1000 },
      { kind: "compaction", status: "completed", timestamp: 5000 },
    ]);
    await bridgeRef().checkNow("agent-12345678");
    assert.deepEqual(drainedIds, ["m1"]);
    assert.equal(queuedMap.get("agent-12345678")?.length, 1);
    assert.equal(queuedMap.get("agent-12345678")?.[0].id, "m2");
    assert.equal(doc.getElementById(QUOTA_QUEUE_BANNER_ID), null);

    // 4. Now suppose m1 runs and completes cleanly -> onAgentStoppedRunning fires -> drains m2 after settle window!
    nowClock += 2_000;
    runtimeInstance.drainQueuedAgentMessage("local", "agent-12345678");
    assert.deepEqual(drainedIds, ["m1", "m2"]);
    assert.equal(queuedMap.get("agent-12345678")?.length, 0);
  } finally {
    dispose();
  }
});


test("installQuotaQueueGuard restores persisted queues after late WebSocket hydration and reconciles Settings drain_one/reset", async () => {
  const { doc, win, storage } = createFakeBrowserEnv();
  (win.location as { pathname: string }).pathname = "/workspace/local:wks_1/agents/agent-late-1";
  type QueueItem = { id: string; text: string; attachments: unknown[] };
  const queuedMap = new Map<string, QueueItem[]>();
  const agentsMap = new Map<string, Record<string, unknown>>();
  const sessionsObj: Record<string, Record<string, unknown>> = {};
  const storeListeners = new Set<() => void>();

  const fakeSessionStore = {
    getState: () => ({
      sessions: sessionsObj,
      setQueuedMessages: (
        _sid: string,
        updater: Map<string, QueueItem[]> | ((p: Map<string, QueueItem[]>) => Map<string, QueueItem[]>),
      ) => {
        const next = typeof updater === "function" ? updater(queuedMap) : updater;
        queuedMap.clear();
        for (const [k, v] of next.entries()) queuedMap.set(k, v);
      },
    }),
    subscribe: (fn: () => void) => {
      storeListeners.add(fn);
      return () => storeListeners.delete(fn);
    },
  };

  class FakeHostRuntimeStore {
    drainQueuedAgentMessage() {}
  }
  const runtimeInstance = new FakeHostRuntimeStore();
  win.__c = new Map([
    [1, { isInitialized: true, publicModule: { exports: { useSessionStore: fakeSessionStore } } }],
    [2, { isInitialized: true, publicModule: { exports: { HostRuntimeStore: FakeHostRuntimeStore, getHostRuntimeStore: () => runtimeInstance } } }],
  ]);

  const dispose = installQuotaQueueGuard({
    win: win as unknown as Window,
    storage,
    rpcCall: async (input) => {
      if (input.action === "status") {
        return {
          ok: true,
          readyToDrain: false,
          quotaRefreshed: false,
          previousTurnCompleted: false,
          resumeAtIso: null,
          holdReason: "Cooldown wait 6343s",
          entries: [
            {
              agentId: "agent-late-1",
              serverId: "local",
              held: true,
              reasonCode: "quota_error_hold",
              holdReason: "Cooldown wait 6343s",
              queuedMessages: [
                { id: "r1", text: "Recovered 1", attachments: [] },
                { id: "r2", text: "Recovered 2", attachments: [] },
              ],
            },
          ],
        };
      }
      return {
        ok: true,
        readyToDrain: false,
        quotaRefreshed: null,
        previousTurnCompleted: null,
        resumeAtIso: null,
        holdReason: "",
      };
    },
  });

  try {
    // Allow initial status RPC to resolve while sessionsObj is still empty (reload hydration race)
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(queuedMap.get("agent-late-1"), undefined);

    // Now simulate WebSocket hydrating `sessions.local`
    agentsMap.set("agent-late-1", {
      id: "agent-late-1",
      status: "error",
      lastError: "Cooldown wait 6343s",
      turn: { phase: "idle" },
    });
    sessionsObj.local = {
      agents: agentsMap,
      queuedMessages: queuedMap,
      initializingAgents: new Map(),
      pendingPermissions: new Map(),
      agentStreamTail: new Map(),
      agentStreamHead: new Map(),
      client: {},
    };
    for (const fn of storeListeners) fn();

    assert.equal(queuedMap.get("agent-late-1")?.length, 2);
    assert.ok(doc.getElementById(QUOTA_QUEUE_BANNER_ID));

    // Simulate Settings `Check & Drain 1` reconciling server response -> removes r1, leaves r2
    reconcileQuotaQueueFromServer({
      ok: true,
      action: "drain_one",
      agentId: "agent-late-1",
      readyToDrain: false,
      quotaRefreshed: true,
      previousTurnCompleted: false,
      resumeAtIso: null,
      holdReason: "Sent 1 queued message; waiting for turn completion before next",
      entries: [
        {
          agentId: "agent-late-1",
          serverId: "local",
          held: false,
          reasonCode: "quota_error_hold",
          holdReason: "Sent 1 queued message; waiting for turn completion before next",
          queuedMessages: [{ id: "r2", text: "Recovered 2", attachments: [] }],
        },
      ],
    });
    assert.deepEqual(
      queuedMap.get("agent-late-1")?.map((q) => q.id),
      ["r2"],
    );
    assert.equal(doc.getElementById(QUOTA_QUEUE_BANNER_ID), null);
  } finally {
    dispose();
  }
});


test("quota banner uses canonical hyphenated theme CSS tokens (>= 4.5:1 across all 7 themes) and clears stale ETA once quota refreshes", async () => {
  const { PASEO_THEMES } = await import("../shared/paseo-theme");
  const { syncPaseoThemeCssVariables } = await import("../client/theme-web");

  // 1. Static guard: zero non-hyphenated `--paseo-finder-surface[0-4]` typos across client UI files
  for (const rel of [
    "client/quota-queue-guard-web.ts",
    "client/smart-copy-web.ts",
    "client/doc-preview-web.ts",
  ]) {
    const src = await fs.readFile(path.resolve(import.meta.dirname, "..", rel), "utf8");
    assert.equal(
      /--paseo-finder-surface[0-4]\b/.test(src),
      false,
      `${rel} must use --paseo-finder-surface-<n> with hyphen`,
    );
  }

  // 2. WCAG AA contrast (>= 4.5:1) for banner text (fgMuted on surface1) and Check now button (fg on surface2) across all 7 themes
  const relLum = (hex: string): number => {
    const clean = hex.replace("#", "");
    const toLin = (c: number) => {
      const s = c / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    const r = toLin(Number.parseInt(clean.slice(0, 2), 16));
    const g = toLin(Number.parseInt(clean.slice(2, 4), 16));
    const b = toLin(Number.parseInt(clean.slice(4, 6), 16));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrast = (fg: string, bg: string): number => {
    const l1 = relLum(fg);
    const l2 = relLum(bg);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  };
  for (const [name, tok] of Object.entries(PASEO_THEMES)) {
    assert.ok(
      contrast(tok.foregroundMuted, tok.surface1) >= 4.5,
      `${name} banner text contrast < 4.5:1`,
    );
    assert.ok(
      contrast(tok.foreground, tok.surface2) >= 7.0,
      `${name} Check now button contrast < 7.0:1`,
    );
  }

  // 3. Server check clears stale resumeAtIso + lastErrorText when quotaRefreshed becomes true
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "quota-queue-clear-"));
  const stateFile = path.join(tmpDir, "quota-queued-messages.json");
  let phase: "cooldown" | "running" = "cooldown";
  const fakeExec = async (_cmd: string, args: string[]) => {
    const sub = args[1];
    if (sub === "status") {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          proxyHealthy: true,
          agents: [
            phase === "cooldown"
              ? {
                  agentId: "agent-clear-1",
                  status: "error",
                  classification: "QUOTA_COOLDOWN_DEFERRED",
                  reason: "配额冷却中 (报错冷却 600s)",
                  quotaCooldown: { resumeAt: "2026-11-14T14:07:07Z", deferred: true, remainingSecs: 600 },
                }
              : {
                  agentId: "agent-clear-1",
                  status: "running",
                  classification: "RUNNING_ACTIVE",
                  reason: "Currently running in Paseo Daemon (step #520)",
                  quotaCooldown: null,
                },
          ],
        }),
      };
    }
    return { exitCode: 0, stdout: "{}" };
  };

  await handleManageQuotaQueue(
    {
      action: "sync",
      agentId: "agent-clear-1",
      serverId: "local",
      held: true,
      reasonCode: "quota_error_hold",
      holdReason: "Error 429",
      lastErrorText: "Error 429: Individual quota reached",
      resumeAtMs: Date.parse("2026-11-14T14:07:07Z"),
      queuedMessages: [{ id: "q1", text: "Queued item", attachments: [] }],
      source: "runtime-guard",
    },
    undefined,
    { stateFile, execFn: fakeExec, nowFn: () => 1_794_664_000_000 },
  );

  phase = "running";
  const afterRecovery = await handleManageQuotaQueue(
    {
      action: "check",
      agentId: "agent-clear-1",
      serverId: "local",
      triggerRecoveryIfReady: true,
      source: "settings-ui",
    },
    undefined,
    { stateFile, execFn: fakeExec, nowFn: () => 1_794_664_200_000 },
  );
  assert.equal(afterRecovery.quotaRefreshed, true);
  assert.equal(afterRecovery.previousTurnCompleted, false);
  assert.equal(afterRecovery.resumeAtIso, null);
  assert.equal(afterRecovery.entries[0]?.reasonCode, "agent_running");
  assert.equal(afterRecovery.entries[0]?.resumeAtIso, null);
  assert.equal(afterRecovery.entries[0]?.lastErrorText, null);

  // 4. Client banner in Dark theme sets --paseo-finder-surface-1/2 and shows healthy quota wording without ~10m ETA
  const { doc, win, storage } = createFakeBrowserEnv();
  (doc.documentElement as unknown as { className: string }).className = "dark";
  (win.location as { pathname: string }).pathname = "/agents/agent-clear-1";
  const theme = syncPaseoThemeCssVariables(doc as never, win as never);
  assert.equal(theme.name, "dark");
  assert.equal((doc.documentElement.style as Record<string, string>)["--paseo-finder-surface-1"], "#1E2120");
  assert.equal((doc.documentElement.style as Record<string, string>)["--paseo-finder-surface-2"], "#272A29");

  const queuedMap = new Map<string, Array<{ id: string; text: string; attachments: unknown[] }>>([
    ["agent-clear-1", [{ id: "q1", text: "Queued item", attachments: [] }]],
  ]);
  const agentsMap = new Map<string, Record<string, unknown>>([
    ["agent-clear-1", { id: "agent-clear-1", status: "running", turn: { phase: "open" } }],
  ]);
  class MockHostRuntime {}
  (MockHostRuntime.prototype as { drainQueuedAgentMessage?: (s: string, a: string) => void }).drainQueuedAgentMessage = () => {};
  const sessionStore = {
    getState: () => ({
      sessions: {
        local: {
          agents: agentsMap,
          queuedMessages: queuedMap,
          initializingAgents: new Map(),
          pendingPermissions: new Map(),
          agentStreamTail: new Map(),
          agentStreamHead: new Map(),
          client: {},
        },
      },
      setQueuedMessages: () => {},
    }),
    subscribe: () => () => {},
  };
  (win as unknown as { __c?: Map<number, unknown> }).__c = new Map<number, unknown>([
    [1, { isInitialized: true, publicModule: { exports: { useSessionStore: sessionStore } } }],
    [
      2,
      {
        isInitialized: true,
        publicModule: {
          exports: {
            HostRuntimeStore: MockHostRuntime,
            getHostRuntimeStore: () => new MockHostRuntime(),
          },
        },
      },
    ],
  ]);

  const dispose = installQuotaQueueGuard({
    win: win as unknown as Window,
    storage,
    getLocale: () => "en",
    nowFn: () => 1_794_664_200_000,
    rpcCall: async (req) => {
      if (req.action === "status") {
        return {
          ok: true,
          readyToDrain: false,
          quotaRefreshed: true,
          previousTurnCompleted: false,
          resumeAtIso: null,
          holdReason: "Currently running in Paseo Daemon",
          entries: afterRecovery.entries,
        };
      }
      return afterRecovery;
    },
  });
  try {
    await new Promise((r) => setTimeout(r, 25));
    const banner = doc.getElementById(QUOTA_QUEUE_BANNER_ID);
    assert.ok(banner, "Banner should mount on active agent route");
    const statusText = banner?.querySelector('[data-role="status"]')?.textContent ?? "";
    assert.ok(statusText.includes("Quota healthy"), `Expected Quota healthy copy, got: ${statusText}`);
    assert.ok(!statusText.includes("Waiting for quota refresh"), "Must not show stale quota refresh message");
    assert.ok(banner?.style?.cssText?.includes("--paseo-finder-surface-1"), "Must reference --paseo-finder-surface-1");
    const checkBtn = banner?.querySelector('[data-role="check"]') as { style?: { cssText?: string } } | null;
    assert.ok(checkBtn?.style?.cssText?.includes("--paseo-finder-surface-2"), "Button must reference --paseo-finder-surface-2");
  } finally {
    dispose();
  }
});

test("hold banner renders real hold reason (waiting_on_subagent / probe_unavailable) and offers Send 1 now override on idle agents", async () => {
  const baseHold = {
    serverId: "local",
    agentId: "agent-sub-1",
    held: true,
    reasonCode: "waiting_on_subagent",
    reason: "Waiting on 1 active subagent(s) (L1 Swarm Worker)",
    resumeAtMs: null,
    lastErrorText: null,
    checkedAtMs: 1_795_000_000_000,
    quotaRefreshed: true,
    previousTurnCompleted: false,
    readyToDrain: false,
    queuedCount: 2,
  };
  const subTextEn = formatHoldBannerStatusText(baseHold, 2, 1_795_000_000_000, false);
  assert.match(subTextEn, /waiting on active subagent/i);
  assert.ok(!/Quota healthy/i.test(subTextEn), "Must not mislead with Quota healthy when held for subagent");

  const probeTextZh = formatHoldBannerStatusText(
    { ...baseHold, reasonCode: "probe_unavailable", reason: "Unable to query antigravity-ops recovery state" },
    2,
    1_795_000_000_000,
    true,
  );
  assert.match(probeTextZh, /恢复状态探测超时/);

  // Clicking Send 1 now on an idle held agent releases hold and dispatches strictly 1 message
  const { win, doc, storage } = createFakeBrowserEnv();
  (win as unknown as { location: { pathname: string; hash: string } }).location = {
    pathname: "/agents/agent-sub-1",
    hash: "",
  };
  const queuedMap = new Map<string, Array<{ id: string; text: string; attachments: unknown[] }>>([
    [
      "agent-sub-1",
      [
        { id: "m1", text: "First prompt", attachments: [] },
        { id: "m2", text: "Second prompt", attachments: [] },
      ],
    ],
  ]);
  const agentsMap = new Map<string, Record<string, unknown>>([
    ["agent-sub-1", { id: "agent-sub-1", status: "idle", turn: { phase: "idle" } }],
  ]);
  const drained: string[] = [];
  class MockHostRuntime {
    drainQueuedAgentMessage(_s: string, a: string) {
      const cur = queuedMap.get(a) ?? [];
      if (cur.length > 0) {
        drained.push(cur[0].id);
        queuedMap.set(a, cur.slice(1));
      }
    }
  }
  const rt = new MockHostRuntime();
  const sessionStore = {
    getState: () => ({
      sessions: {
        local: {
          agents: agentsMap,
          queuedMessages: queuedMap,
          initializingAgents: new Map(),
          pendingPermissions: new Map(),
          agentStreamTail: new Map(),
          agentStreamHead: new Map(),
          client: {},
        },
      },
      setQueuedMessages: () => {},
    }),
    subscribe: () => () => {},
  };
  (win as unknown as { __c?: Map<number, unknown> }).__c = new Map<number, unknown>([
    [1, { isInitialized: true, publicModule: { exports: { useSessionStore: sessionStore } } }],
    [2, { isInitialized: true, publicModule: { exports: { HostRuntimeStore: MockHostRuntime, getHostRuntimeStore: () => rt } } }],
  ]);

  let releaseCalls = 0;
  const dispose = installQuotaQueueGuard({
    win: win as unknown as Window,
    storage,
    getLocale: () => "en",
    nowFn: () => 1_795_000_000_000,
    heartbeatMs: 60_000,
    rpcCall: async (req) => {
      if (req.action === "release") releaseCalls += 1;
      if (req.action === "status") {
        return {
          ok: true,
          readyToDrain: false,
          quotaRefreshed: true,
          previousTurnCompleted: false,
          resumeAtIso: null,
          reasonCode: "waiting_on_subagent",
          holdReason: "Waiting on 1 active subagent(s) (L1 Swarm Worker)",
          entries: [
            {
              agentId: "agent-sub-1",
              serverId: "local",
              held: true,
              reasonCode: "waiting_on_subagent",
              holdReason: "Waiting on 1 active subagent(s) (L1 Swarm Worker)",
              quotaRefreshed: true,
              previousTurnCompleted: false,
              resumeAtIso: null,
              lastErrorText: null,
              queuedMessages: queuedMap.get("agent-sub-1") ?? [],
            },
          ],
        };
      }
      return {
        ok: true,
        readyToDrain: true,
        quotaRefreshed: true,
        previousTurnCompleted: true,
        resumeAtIso: null,
        reasonCode: "ok",
        holdReason: "",
        entries: [],
      };
    },
  });
  try {
    await new Promise((r) => setTimeout(r, 25));
    const banner = doc.getElementById(QUOTA_QUEUE_BANNER_ID);
    assert.ok(banner, "Banner must mount for held idle agent");
    const statusText = banner?.querySelector('[data-role="status"]')?.textContent ?? "";
    assert.match(statusText, /waiting on active subagent/i);
    const sendOneBtn = banner?.querySelector('[data-role="send-one"]') as {
      style?: { display?: string };
      onclick?: (ev: { preventDefault(): void; stopPropagation(): void }) => void;
    } | null;
    assert.ok(sendOneBtn, "Send 1 now button must exist");
    assert.notEqual(sendOneBtn?.style?.display, "none", "Send 1 now must be visible when agent is idle");
    sendOneBtn?.onclick?.({ preventDefault() {}, stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(releaseCalls, 1);
    assert.deepEqual(drained, ["m1"], "Send 1 now must drain strictly the head queued message");
  } finally {
    dispose();
  }
});
