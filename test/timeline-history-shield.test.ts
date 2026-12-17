import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import {
  applyAntigravityPromptIdentities,
  cleanAntigravityReplayPromptText,
  extractConversationId,
  handleManageAgentHistory,
  parseAntigravityTranscriptForReplay,
} from "../server/agent-history-handlers";
import {
  dedupeHybridReplayAndLiveTail,
  detectCollapsedReplayTimestamps,
  hydrateReplayItemsForStore,
  installAgentTimelineHistoryShield,
  isAntigravityFullAccessNoticeItem,
  mergeReplayPrefixWithLiveTail,
  repairCollapsedTimelineItemsWithTurnTimings,
  sanitizeTimelineItemsSystemMessageLeaks,
  setSanitizeLeakedSystemMessagesEnabled,
} from "../client/timeline-history-shield-web";
import {
  extractTimestampFromReactFiber,
  syncSessionTimePreferences,
} from "../client/session-time-web";
import {
  decodeProtobufStepTimestamps,
  extractAntigravityTurnTimings,
  readAntigravityStepTimestampsFromDb,
  resetAntigravityDbStepCacheForTesting,
} from "../server/antigravity-step-timestamps";

const FULL_ACCESS_NOTICE = {
  id: "notice_1",
  kind: "notification",
  sourceType: "notification",
  level: "warning",
  message:
    "Antigravity is running with full access\nAntigravity's CLI cannot ask for permission when another app drives it, so Paseo starts it with --dangerously-skip-permissions. Every tool call, including shell commands, runs without asking.",
  timestamp: new Date("2026-11-16T23:58:00.000Z"),
};

function createFakeMetroWindow(initialSessions: Record<string, any>, pathname = "/") {
  type Listener = (next: any, prev: any) => void;
  const listeners = new Set<Listener>();
  let state: any = {
    sessions: initialSessions,
    applyAgentTimelineResponseState(serverId: string, agentId: string, patch: any) {
      const prev = state;
      const slice = prev.sessions[serverId];
      if (!slice) return;
      const nextTail = new Map(slice.agentStreamTail);
      nextTail.set(agentId, patch.items);
      const nextHead = new Map(slice.agentStreamHead);
      if (patch.head && patch.head.length > 0) nextHead.set(agentId, patch.head);
      else nextHead.delete(agentId);
      const nextCursor = new Map(slice.agentTimelineCursor);
      if (patch.range) nextCursor.set(agentId, patch.range);
      else nextCursor.delete(agentId);
      const nextApplied =
        slice.agentAuthoritativeHistoryApplied instanceof Map
          ? new Map(slice.agentAuthoritativeHistoryApplied)
          : undefined;
      if (nextApplied && patch.synchronized) {
        nextApplied.set(agentId, true);
      }
      state = {
        ...prev,
        sessions: {
          ...prev.sessions,
          [serverId]: {
            ...slice,
            agentStreamTail: nextTail,
            agentStreamHead: nextHead,
            agentTimelineCursor: nextCursor,
            ...(nextApplied ? { agentAuthoritativeHistoryApplied: nextApplied } : {}),
          },
        },
      };
      for (const l of listeners) l(state, prev);
    },
  };

  const useSessionStore = {
    getState: () => state,
    setState: (updater: any) => {
      const prev = state;
      state = typeof updater === "function" ? updater(prev) : updater;
      for (const l of listeners) l(state, prev);
    },
    subscribe: (fn: Listener) => {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
  };

  const hydrateStreamState = (events: any[]) =>
    events.map(({ event, timestamp }) => {
      const it = event.item;
      if (it.type === "compaction") {
        return {
          id: it.id,
          kind: "compaction",
          status: it.status,
          trigger: it.trigger,
          preTokens: it.preTokens,
          timestamp,
        };
      }
      return {
        id: it.id,
        kind: it.type,
        messageId: it.messageId ?? it.id,
        ...(it.clientMessageId ? { clientMessageId: it.clientMessageId } : {}),
        text: it.text ?? "",
        timestamp,
      };
    });

  const registry = new Map<number, any>();
  for (let i = 0; i < 60; i++) {
    registry.set(i, { isInitialized: true, publicModule: { exports: {} } });
  }
  registry.set(10, {
    isInitialized: true,
    publicModule: { exports: { useSessionStore } },
  });
  registry.set(11, {
    isInitialized: true,
    publicModule: { exports: { hydrateStreamState } },
  });

  const win = {
    __c: registry,
    location: { pathname },
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  return { win, useSessionStore };
}

test("Timeline History Shield 1: cleans Paseo starter boilerplate & parses user/assistant/compaction steps", () => {
  const rawPrompt = [
    "<USER_REQUEST>",
    "2026-11-16",
    "",
    "<system starter prompt in paseo>",
    "Current session is run in paseo via relevant native harness.",
    "<!-- paseo-peers:start v6 -->",
    "Peer instructions",
    "<!-- paseo-peers:end -->",
    "-----------------",
    "",
    "<user prompt>:",
    "my mum said when i got born i was 51 cm ; /memory-vault check",
    "",
    "<!-- vec-slash-directive -->",
    "<SKILL>expanded</SKILL>",
    "</USER_REQUEST>",
  ].join("\n");

  const cleaned = cleanAntigravityReplayPromptText(
    rawPrompt.replace(/^<USER_REQUEST>\n|\n<\/USER_REQUEST>$/g, ""),
  );
  assert.equal(cleaned, "my mum said when i got born i was 51 cm ; /memory-vault check");

  const jsonl = [
    JSON.stringify({
      step_index: 0,
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      created_at: "2026-11-16T12:38:08Z",
      content: rawPrompt,
    }),
    JSON.stringify({
      step_index: 15,
      type: "PLANNER_RESPONSE",
      created_at: "2026-11-16T12:40:00Z",
      input_tokens: 120000,
      cache_read_tokens: 30000,
      output_tokens: 1000,
      content: "### 核查结论\n已写入出生身长 51 cm。",
    }),
    JSON.stringify({
      step_index: 16,
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      created_at: "2026-11-16T12:41:00Z",
      content: "<USER_REQUEST>/compact</USER_REQUEST>",
    }),
    JSON.stringify({
      step_index: 17,
      type: "CHECKPOINT",
      created_at: "2026-11-16T12:41:05Z",
    }),
  ].join("\n");

  const parsed = parseAntigravityTranscriptForReplay(jsonl, "e5a9f05d-40ba-4763-adad-401455fd475c");
  assert.equal(parsed.length, 4);
  assert.equal(parsed[0]?.kind, "user_message");
  assert.equal(parsed[0]?.text, "my mum said when i got born i was 51 cm ; /memory-vault check");
  assert.equal(parsed[1]?.kind, "assistant_message");
  assert.match(parsed[1]?.text ?? "", /51 cm/);
  assert.equal(parsed[3]?.kind, "compaction");
  assert.equal(parsed[3]?.trigger, "manual");
  assert.equal(parsed[3]?.preTokens, 151000);
});

test("Timeline History Shield 2: server replay_timeline RPC resolves persisted transcript & distinguishes new drafts", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "finder-replay-tl-"));
  const prevHome = process.env.VEC_PASEO_TEST_HOME_USER;
  const prevPaseoHome = process.env.PASEO_HOME;
  const prevTestCtx = process.env.NODE_TEST_CONTEXT;
  process.env.VEC_PASEO_TEST_HOME_USER = tmp;
  process.env.PASEO_HOME = path.join(tmp, ".paseo");
  process.env.NODE_TEST_CONTEXT = "1";

  try {
    const cid = "e5a9f05d-40ba-4763-adad-401455fd475c";
    const agentId = "6dc53352-1186-47e9-bcc8-989cd8369a8f";
    const agentBucket = path.join(tmp, ".paseo", "agents", "2nd-brain");
    const brainLogs = path.join(
      tmp,
      ".gemini",
      "antigravity-cli",
      "brain",
      cid,
      ".system_generated",
      "logs",
    );
    await fs.mkdir(agentBucket, { recursive: true });
    await fs.mkdir(brainLogs, { recursive: true });

    await fs.writeFile(
      path.join(agentBucket, `${agentId}.json`),
      JSON.stringify({
        id: agentId,
        workspaceId: "wks_8be1284e936b05d7",
        provider: "antigravity",
        persistence: {
          sessionId: `plugin:${JSON.stringify({ version: 1, data: { conversationId: cid } })}`,
        },
      }),
      "utf8",
    );
    await fs.writeFile(
      path.join(brainLogs, "transcript_full.jsonl"),
      [
        JSON.stringify({
          step_index: 0,
          type: "USER_INPUT",
          source: "USER_EXPLICIT",
          created_at: "2026-11-16T12:38:08Z",
          content: "<USER_REQUEST>Record 51 cm newborn length</USER_REQUEST>",
        }),
        JSON.stringify({
          step_index: 5,
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-16T13:24:20Z",
          content: "Recorded 51 cm in Vec_personal_profile.md.",
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    // Draft agent without persistence
    const draftId = "11111111-2222-4333-8444-555555555555";
    await fs.writeFile(
      path.join(agentBucket, `${draftId}.json`),
      JSON.stringify({
        id: draftId,
        workspaceId: "wks_draft",
        provider: "antigravity",
      }),
      "utf8",
    );

    const persistedRes = await handleManageAgentHistory(
      { action: "replay_timeline", agentId, source: "timeline-shield" },
      {} as never,
    );
    assert.equal(persistedRes.ok, true);
    assert.equal(persistedRes.replayTimeline?.hasPersistence, true);
    assert.equal(persistedRes.replayTimeline?.conversationId, cid);
    assert.equal(persistedRes.replayTimeline?.items.length, 2);
    assert.equal(persistedRes.replayTimeline?.items[0]?.text, "Record 51 cm newborn length");

    const draftRes = await handleManageAgentHistory(
      { action: "replay_timeline", agentId: draftId, source: "timeline-shield" },
      {} as never,
    );
    assert.equal(draftRes.ok, true);
    assert.equal(draftRes.replayTimeline?.hasPersistence, false);
    assert.equal(draftRes.replayTimeline?.items.length, 0);
  } finally {
    if (prevHome === undefined) delete process.env.VEC_PASEO_TEST_HOME_USER;
    else process.env.VEC_PASEO_TEST_HOME_USER = prevHome;
    if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevPaseoHome;
    if (prevTestCtx === undefined) delete process.env.NODE_TEST_CONTEXT;
    else process.env.NODE_TEST_CONTEXT = prevTestCtx;
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("Timeline History Shield 3: prevents zero-frame ReplicaCache wipe on restart, strips full-access banner on resumed sessions, hydrates cold sessions, and keeps draft banner", async () => {
  const resumedAgentId = "6dc53352-1186-47e9-bcc8-989cd8369a8f";
  const coldAgentId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const draftAgentId = "99999999-8888-4777-8666-555555555555";

  const cachedHistory = [
    {
      id: "vec-replay:e5a9f05d:0",
      kind: "user_message",
      messageId: "vec-replay:e5a9f05d:0",
      text: "my mum said when i got born i was 51 cm",
      timestamp: new Date("2026-11-16T12:38:08Z"),
    },
    {
      id: "vec-replay:e5a9f05d:156",
      kind: "assistant_message",
      messageId: "vec-replay:e5a9f05d:156",
      text: "### 核查结论：已补充出生身长 51 cm",
      timestamp: new Date("2026-11-16T13:24:21Z"),
    },
  ];

  const { win, useSessionStore } = createFakeMetroWindow(
    {
      srv_local: {
        agents: new Map([
          [
            resumedAgentId,
            {
              agent: {
                id: resumedAgentId,
                provider: "antigravity",
                workspaceId: "wks_8be1284e936b05d7",
                createdAt: "2026-11-16T12:38:08Z",
                updatedAt: "2026-11-16T13:24:21Z",
              },
            },
          ],
          [
            coldAgentId,
            {
              agent: {
                id: coldAgentId,
                provider: "antigravity",
                workspaceId: "wks_cold",
                createdAt: "2026-11-16T10:00:00Z",
                updatedAt: "2026-11-16T11:00:00Z",
              },
            },
          ],
          [
            draftAgentId,
            {
              agent: {
                id: draftAgentId,
                provider: "antigravity",
                workspaceId: "wks_draft",
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
              },
            },
          ],
        ]),
        agentStreamTail: new Map<string, any[]>([
          [resumedAgentId, cachedHistory],
          [coldAgentId, [FULL_ACCESS_NOTICE]],
          [draftAgentId, [FULL_ACCESS_NOTICE]],
        ]),
        agentStreamHead: new Map(),
        agentTimelineCursor: new Map([
          [resumedAgentId, { epoch: "old_ep", startSeq: 1, endSeq: 2 }],
        ]),
        agentTimelineHasNewer: new Map(),
      },
    },
    `/workspace/local:wks_cold`,
  );

  const shield = installAgentTimelineHistoryShield({
    win,
    fetchReplayTimeline: async ({ agentId }) => {
      if (agentId === draftAgentId) {
        return {
          ok: true,
          replayTimeline: {
            agentId,
            conversationId: null,
            hasPersistence: false,
            noticePolicy: "once",
            historyReplayEnabled: true,
            items: [],
            sourcePath: null,
          },
        };
      }
      return {
        ok: true,
        replayTimeline: {
          agentId,
          conversationId: "cid_" + agentId.slice(0, 8),
          hasPersistence: true,
          noticePolicy: "once",
          historyReplayEnabled: true,
          items: [
            {
              id: `vec-replay:${agentId.slice(0, 8)}:0`,
              kind: "user_message",
              text: `Prompt for ${agentId.slice(0, 8)}`,
              timestamp: "2026-11-16T10:00:01Z",
            },
            {
              id: `vec-replay:${agentId.slice(0, 8)}:1`,
              kind: "assistant_message",
              text: `Answer for ${agentId.slice(0, 8)}`,
              timestamp: "2026-11-16T10:05:00Z",
            },
          ],
          sourcePath: "/tmp/transcript_full.jsonl",
        },
      };
    },
  });

  try {
    // Wait for initial cold-session hydration on wks_cold
    await new Promise((r) => setTimeout(r, 30));

    // A. Cold session was hydrated from disk AND its full-access notice was stripped!
    const coldTail = useSessionStore.getState().sessions.srv_local.agentStreamTail.get(coldAgentId);
    assert.equal(coldTail.length, 2);
    assert.equal(coldTail.some(isAntigravityFullAccessNoticeItem), false);
    assert.equal(coldTail[0]?.text, "Prompt for aaaaaaaa");
    assert.equal(coldTail[1]?.text, "Answer for aaaaaaaa");

    // B. Brand-new draft session keeps its one-time full-access notice!
    const draftTail = useSessionStore.getState().sessions.srv_local.agentStreamTail.get(draftAgentId);
    assert.equal(draftTail.some(isAntigravityFullAccessNoticeItem), true);

    // C. Simulate Paseo restart where unredirected daemon sends ONLY `[FULL_ACCESS_NOTICE]` under `new_ep`!
    useSessionStore.getState().applyAgentTimelineResponseState("srv_local", resumedAgentId, {
      items: [FULL_ACCESS_NOTICE],
      head: [],
      range: { epoch: "new_ep", startSeq: 1, endSeq: 1 },
      older: "none",
      newer: false,
      synchronized: true,
      acknowledgedClientMessageIds: [],
    });

    // Synchronously (0ms, before any await!), cachedHistory is preserved and banner is stripped while new_ep cursor stays intact!
    const immediateTail = useSessionStore
      .getState()
      .sessions.srv_local.agentStreamTail.get(resumedAgentId);
    assert.equal(immediateTail.length, 2);
    assert.equal(immediateTail[0]?.text, "my mum said when i got born i was 51 cm");
    assert.equal(immediateTail.some(isAntigravityFullAccessNoticeItem), false);
    assert.deepEqual(
      useSessionStore.getState().sessions.srv_local.agentTimelineCursor.get(resumedAgentId),
      { epoch: "new_ep", startSeq: 1, endSeq: 1 },
    );

    // D. Simulate post-restart follow-up tail sync returning only new live messages without vec-replay prefix
    useSessionStore.getState().applyAgentTimelineResponseState("srv_local", resumedAgentId, {
      items: [
        {
          id: "live_user_2",
          kind: "user_message",
          messageId: "live_user_2",
          text: "Follow-up after restart",
          timestamp: new Date("2026-11-17T02:00:00Z"),
        },
      ],
      head: [],
      range: { epoch: "new_ep", startSeq: 1, endSeq: 2 },
      older: "none",
      newer: false,
      synchronized: true,
      acknowledgedClientMessageIds: [],
    });

    const mergedAfterFollowUp = useSessionStore
      .getState()
      .sessions.srv_local.agentStreamTail.get(resumedAgentId);
    assert.equal(mergedAfterFollowUp.length, 3);
    assert.equal(mergedAfterFollowUp[0]?.id, "vec-replay:e5a9f05d:0");
    assert.equal(mergedAfterFollowUp[2]?.id, "live_user_2");

    const stats = shield.getStats();
    assert.ok(stats.preventedWipes >= 1);
    assert.ok(stats.preservedPrefixes >= 1);
    assert.ok(stats.suppressedFullAccessBanners >= 2);
    assert.ok(stats.restoredSessions >= 1);
  } finally {
    shield.dispose();
  }
});

test("Timeline History Shield 4: replay_timeline restores clientMessageId from prompt-identity and hydrateReplayItemsForStore preserves it", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "finder-replay-cid-"));
  const prevHome = process.env.VEC_PASEO_TEST_HOME_USER;
  const prevPaseoHome = process.env.PASEO_HOME;
  const prevTestCtx = process.env.NODE_TEST_CONTEXT;
  process.env.VEC_PASEO_TEST_HOME_USER = tmp;
  process.env.PASEO_HOME = path.join(tmp, ".paseo");
  process.env.NODE_TEST_CONTEXT = "1";

  try {
    const cid = "9c769f17-16bf-4237-ba51-36da21f40e1a";
    const agentId = "70988136-597b-427f-962a-c09b5fc5a561";
    const clientMsgId = "64fe6a3e-9679-4f13-9102-64971fb65f2b";
    const agentBucket = path.join(tmp, ".paseo", "agents", "2nd-brain");
    const promptIdDir = path.join(tmp, ".paseo", "vec-patches", "prompt-identity");
    const brainLogs = path.join(
      tmp,
      ".gemini",
      "antigravity-cli",
      "brain",
      cid,
      ".system_generated",
      "logs",
    );
    await fs.mkdir(agentBucket, { recursive: true });
    await fs.mkdir(promptIdDir, { recursive: true });
    await fs.mkdir(brainLogs, { recursive: true });

    await fs.writeFile(
      path.join(agentBucket, `${agentId}.json`),
      JSON.stringify({
        id: agentId,
        workspaceId: "wks_4a70253f741a4a65",
        provider: "antigravity",
        persistence: {
          sessionId: `plugin:${JSON.stringify({ version: 1, data: { conversationId: cid } })}`,
        },
      }),
      "utf8",
    );
    await fs.writeFile(
      path.join(promptIdDir, `${cid}.json`),
      JSON.stringify([
        {
          c: clientMsgId,
          at: Date.parse("2026-11-20T09:45:02.855Z"),
          p: "[ag-standby slug=high-level-warning-sentinel sha=a284e54d86a4]\nPaseo schedule for sentinel",
        },
      ]),
      "utf8",
    );
    await fs.writeFile(
      path.join(brainLogs, "transcript_full.jsonl"),
      [
        JSON.stringify({
          step_index: 0,
          type: "USER_INPUT",
          source: "USER_EXPLICIT",
          created_at: "2026-11-20T09:45:02Z",
          content:
            "<USER_REQUEST>[ag-standby slug=high-level-warning-sentinel sha=a284e54d86a4]\nPaseo schedule for sentinel</USER_REQUEST>",
        }),
        JSON.stringify({
          step_index: 42,
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-20T09:46:54Z",
          content: "CAD-20261110-high-level-warning-sentinel 巡检完成（NO_CHANGE）。",
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const res = await handleManageAgentHistory(
      { action: "replay_timeline", agentId, source: "timeline-shield" },
      {} as never,
    );
    assert.equal(res.ok, true);
    assert.equal(res.replayTimeline?.items.length, 2);
    assert.equal(res.replayTimeline?.items[0]?.id, `vec-replay:${cid}:0`);
    assert.equal(res.replayTimeline?.items[0]?.clientMessageId, clientMsgId);

    const { win } = createFakeMetroWindow({ srv_local: {} });
    const hydrated = hydrateReplayItemsForStore(res.replayTimeline?.items ?? [], win as never);
    assert.equal(hydrated[0]?.kind, "user_message");
    assert.equal(hydrated[0]?.clientMessageId, clientMsgId);

    // Direct helper test: out-of-window timestamps do not falsely attach identity
    const unmatched = applyAntigravityPromptIdentities(
      [
        {
          id: `vec-replay:${cid}:0`,
          kind: "user_message",
          text: "[ag-standby slug=high-level-warning-sentinel sha=a284e54d86a4]",
          timestamp: "2026-11-20T12:00:00Z",
        },
      ],
      [
        {
          c: clientMsgId,
          at: Date.parse("2026-11-20T09:45:02.855Z"),
          p: "[ag-standby slug=high-level-warning-sentinel sha=a284e54d86a4]",
        },
      ],
    );
    assert.equal(unmatched[0]?.clientMessageId, undefined);
  } finally {
    if (prevHome === undefined) delete process.env.VEC_PASEO_TEST_HOME_USER;
    else process.env.VEC_PASEO_TEST_HOME_USER = prevHome;
    if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevPaseoHome;
    if (prevTestCtx === undefined) delete process.env.NODE_TEST_CONTEXT;
    else process.env.NODE_TEST_CONTEXT = prevTestCtx;
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("Timeline History Shield 5: running agent awaiting initial authoritative sync does not race-inject vec-replay before daemon timeline arrives", async () => {
  const liveAgentId = "70988136-597b-427f-962a-c09b5fc5a561";
  let fetchCalls = 0;

  const { win, useSessionStore } = createFakeMetroWindow(
    {
      srv_local: {
        agents: new Map([
          [
            liveAgentId,
            {
              agent: {
                id: liveAgentId,
                provider: "antigravity",
                workspaceId: "wks_live_sentinel",
                status: "running",
                createdAt: "2026-11-20T09:45:02Z",
                updatedAt: "2026-11-20T09:46:54Z",
              },
            },
          ],
        ]),
        agentStreamTail: new Map<string, any[]>([[liveAgentId, []]]),
        agentStreamHead: new Map(),
        agentTimelineCursor: new Map(),
        agentTimelineHasNewer: new Map(),
        agentAuthoritativeHistoryApplied: new Map<string, boolean>(),
      },
    },
    `/workspace/local:wks_live_sentinel`,
  );

  const shield = installAgentTimelineHistoryShield({
    win,
    fetchReplayTimeline: async ({ agentId }) => {
      fetchCalls += 1;
      return {
        ok: true,
        replayTimeline: {
          agentId,
          conversationId: "9c769f17-16bf-4237-ba51-36da21f40e1a",
          hasPersistence: true,
          noticePolicy: "once",
          historyReplayEnabled: true,
          items: [
            {
              id: "vec-replay:9c769f17:0",
              kind: "user_message",
              clientMessageId: "64fe6a3e-9679-4f13-9102-64971fb65f2b",
              text: "[ag-standby slug=high-level-warning-sentinel sha=a284e54d86a4]",
              timestamp: "2026-11-20T09:45:02Z",
            },
            {
              id: "vec-replay:9c769f17:42",
              kind: "assistant_message",
              text: "CAD-20261110-high-level-warning-sentinel 巡检完成（NO_CHANGE）。",
              timestamp: "2026-11-20T09:46:54Z",
            },
          ],
          sourcePath: "/tmp/transcript_full.jsonl",
        },
      };
    },
  });

  try {
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(fetchCalls, 0, "must not race disk replay while running agent awaits initial sync");

    // Daemon delivers initial authoritative live timeline
    useSessionStore.getState().applyAgentTimelineResponseState("srv_local", liveAgentId, {
      items: [
        {
          id: "64fe6a3e-9679-4f13-9102-64971fb65f2b",
          kind: "user_message",
          clientMessageId: "64fe6a3e-9679-4f13-9102-64971fb65f2b",
          text: "[ag-standby slug=high-level-warning-sentinel sha=a284e54d86a4]",
          timestamp: new Date("2026-11-20T09:45:02Z"),
        },
        {
          id: "tool_1",
          kind: "tool_call",
          timestamp: new Date("2026-11-20T09:45:25Z"),
        },
        {
          id: "turn_1:42",
          kind: "assistant_message",
          messageId: "turn_1:42",
          text: "CAD-20261110-high-level-warning-sentinel 巡检完成（NO_CHANGE）。",
          timestamp: new Date("2026-11-20T09:46:54Z"),
        },
      ],
      head: [],
      range: { epoch: "ep_live", startSeq: 1, endSeq: 3 },
      older: "none",
      newer: false,
      synchronized: true,
      acknowledgedClientMessageIds: ["64fe6a3e-9679-4f13-9102-64971fb65f2b"],
    });

    await new Promise((r) => setTimeout(r, 30));
    const tail = useSessionStore.getState().sessions.srv_local.agentStreamTail.get(liveAgentId);
    assert.equal(tail.length, 3);
    assert.equal(tail.filter((x: any) => x.kind === "user_message").length, 1);
    assert.equal(fetchCalls, 0);
  } finally {
    shield.dispose();
  }
});

test("Timeline History Shield 6: deduplicates hybrid [vec-replay:..., live:...] incremental appends while preserving non-overlapping prior turns", async () => {
  const promptText = "[ag-standby slug=high-level-warning-sentinel sha=a284e54d86a4]\nRun sentinel";
  const replyText = "CAD-20261110-high-level-warning-sentinel 巡检完成（NO_CHANGE）。";

  // Unit check A: same-turn overlap where live assistant is still in head
  const hybridA = dedupeHybridReplayAndLiveTail(
    [
      { id: "vec-replay:cid:0", kind: "user_message", messageId: "vec-replay:cid:0", text: promptText },
      { id: "vec-replay:cid:42", kind: "assistant_message", messageId: "vec-replay:cid:42", text: replyText },
      { id: "64fe6a3e", kind: "user_message", clientMessageId: "64fe6a3e", text: promptText },
      { id: "agent_tool_1", kind: "tool_call" },
    ],
    [{ id: "turn_1:42", kind: "assistant_message", text: replyText }],
  );
  assert.equal(hybridA.removedCount, 2);
  assert.equal(hybridA.items.length, 2);
  assert.equal(hybridA.items[0]?.id, "64fe6a3e");
  assert.equal(hybridA.items[1]?.id, "agent_tool_1");

  // Unit check B: multi-turn session where Turn 1 is replay-only and Turn 2 is live
  const multiTurn = mergeReplayPrefixWithLiveTail(
    [
      { id: "vec-replay:cid:0", kind: "user_message", text: "Turn 1 prompt" },
      { id: "vec-replay:cid:5", kind: "assistant_message", text: "Turn 1 reply" },
      { id: "vec-replay:cid:6", kind: "user_message", clientMessageId: "cid_turn2", text: "Turn 2 prompt" },
      { id: "vec-replay:cid:12", kind: "assistant_message", text: "Turn 2 reply" },
    ],
    [
      { id: "live_u2", kind: "user_message", clientMessageId: "cid_turn2", text: "Turn 2 prompt" },
      { id: "live_tool2", kind: "tool_call" },
      { id: "live_a2", kind: "assistant_message", text: "Turn 2 reply" },
    ],
  );
  assert.equal(multiTurn.length, 5);
  assert.deepEqual(
    multiTurn.map((x) => x.id),
    ["vec-replay:cid:0", "vec-replay:cid:5", "live_u2", "live_tool2", "live_a2"],
  );

  // Store integration check: incremental Paseo append onto existing vec-replay items is auto-cleaned
  const agentId = "70988136-597b-427f-962a-c09b5fc5a561";
  const { win, useSessionStore } = createFakeMetroWindow({
    srv_local: {
      agents: new Map([
        [
          agentId,
          {
            agent: {
              id: agentId,
              provider: "antigravity",
              workspaceId: "wks_hybrid",
              createdAt: "2026-11-20T09:45:02Z",
              updatedAt: "2026-11-20T09:46:54Z",
            },
          },
        ],
      ]),
      agentStreamTail: new Map<string, any[]>([
        [
          agentId,
          [
            { id: "vec-replay:cid:0", kind: "user_message", messageId: "vec-replay:cid:0", text: promptText },
            { id: "vec-replay:cid:42", kind: "assistant_message", messageId: "vec-replay:cid:42", text: replyText },
          ],
        ],
      ]),
      agentStreamHead: new Map(),
      agentTimelineCursor: new Map(),
      agentTimelineHasNewer: new Map(),
      agentAuthoritativeHistoryApplied: new Map([[agentId, true]]),
    },
  });

  const shield = installAgentTimelineHistoryShield({
    win,
    fetchReplayTimeline: async () => ({ ok: true, replayTimeline: null }),
  });

  try {
    // Simulate Paseo incrementally appending live items after the vec-replay items
    useSessionStore.getState().applyAgentTimelineResponseState("srv_local", agentId, {
      items: [
        { id: "vec-replay:cid:0", kind: "user_message", messageId: "vec-replay:cid:0", text: promptText },
        { id: "vec-replay:cid:42", kind: "assistant_message", messageId: "vec-replay:cid:42", text: replyText },
        { id: "64fe6a3e", kind: "user_message", clientMessageId: "64fe6a3e", text: promptText },
        { id: "agent_tool_1", kind: "tool_call" },
        { id: "turn_1:42", kind: "assistant_message", messageId: "turn_1:42", text: replyText },
      ],
      head: [],
      range: { epoch: "ep_live", startSeq: 1, endSeq: 3 },
      older: "none",
      newer: false,
      synchronized: true,
      acknowledgedClientMessageIds: [],
    });

    const cleanedTail = useSessionStore.getState().sessions.srv_local.agentStreamTail.get(agentId);
    assert.equal(cleanedTail.length, 3);
    assert.equal(cleanedTail.filter((x: any) => x.kind === "user_message").length, 1);
    assert.deepEqual(
      cleanedTail.map((x: any) => x.id),
      ["64fe6a3e", "agent_tool_1", "turn_1:42"],
    );
    assert.ok(shield.getStats().dedupedReplayItems >= 2);
  } finally {
    shield.dispose();
  }
});

test("Timeline History Shield 6: Paseo 0.17+ ACP persistence (data.sessionId) resolves to the agy conversation id", () => {
  // 2026-11-22: 0.17.1 stores `plugin:{"version":1,"data":{"sessionId":<agy id>}}`; readers that only knew
  // `conversationId` could not restore, armor or replay any agent created after the upgrade.
  const acp = { persistence: { sessionId: 'plugin:{"version":1,"data":{"sessionId":"0890da66-ffff-427e-852b-cf9619bbbfe2"}}' } };
  const legacy = { persistence: { sessionId: 'plugin:{"version":1,"data":{"conversationId":"c9837f85-767b-4887-ae20-2b8099e104b3"}}' } };
  assert.equal(extractConversationId(acp as never), "0890da66-ffff-427e-852b-cf9619bbbfe2");
  assert.equal(extractConversationId(legacy as never), "c9837f85-767b-4887-ae20-2b8099e104b3");
  assert.equal(extractConversationId({ persistence: { sessionId: 'plugin:{"version":1,"data":{}}' } } as never), null);
  assert.equal(extractConversationId({ persistence: { sessionId: "claude-session-uuid" } } as never), null);
});

function encodeVarint(value: number): number[] {
  const bytes: number[] = [];
  let v = Math.floor(value);
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v = Math.floor(v / 128);
  }
  bytes.push(v & 0x7f);
  return bytes;
}

function encodeProtoTimestampField(fieldNum: number, iso: string): Buffer {
  const ms = Date.parse(iso);
  const secs = Math.floor(ms / 1000);
  const nanos = (ms % 1000) * 1_000_000;
  const sub = [
    ...encodeVarint((1 << 3) | 0),
    ...encodeVarint(secs),
    ...(nanos > 0 ? [...encodeVarint((2 << 3) | 0), ...encodeVarint(nanos)] : []),
  ];
  return Buffer.from([
    ...encodeVarint((fieldNum << 3) | 2),
    ...encodeVarint(sub.length),
    ...sub,
  ]);
}

test("Timeline History Shield 7: decodes conversation DB protobuf field 1/7 timestamps & preserves media-only user turns", async () => {
  const { createRequire } = await import("node:module");
  const req = createRequire(import.meta.url);
  const sqlite = req("node:sqlite") as { DatabaseSync: new (p: string) => any };

  const metaSingleStep = Buffer.concat([
    encodeProtoTimestampField(1, "2026-11-23T13:28:11.875Z"),
    encodeProtoTimestampField(7, "2026-11-23T13:29:21.228Z"),
  ]);
  const decoded = decodeProtobufStepTimestamps(metaSingleStep);
  assert.equal(decoded.createdAtMs, Date.parse("2026-11-23T13:28:11.875Z"));
  assert.equal(decoded.completedAtMs, Date.parse("2026-11-23T13:29:21.228Z"));

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "finder-db-ts-"));
  const cid = "aa15190f-3235-495a-a687-789ae464ff17";
  try {
    resetAntigravityDbStepCacheForTesting();
    const convDir = path.join(tmp, ".gemini", "antigravity-cli", "conversations");
    await fs.mkdir(convDir, { recursive: true });
    const dbPath = path.join(convDir, `${cid}.db`);
    const db = new sqlite.DatabaseSync(dbPath);
    db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB)");
    const ins = db.prepare("INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)");
    ins.run(43, 14, 3, encodeProtoTimestampField(1, "2026-11-23T13:28:11.350Z"));
    ins.run(44, 15, 3, metaSingleStep);
    ins.run(53, 14, 3, encodeProtoTimestampField(1, "2026-11-23T15:24:09.465Z"));
    ins.run(
      60,
      15,
      3,
      Buffer.concat([
        encodeProtoTimestampField(1, "2026-11-23T15:24:28.965Z"),
        encodeProtoTimestampField(7, "2026-11-23T15:25:18.661Z"),
      ]),
    );
    db.close();

    const dbTiming = readAntigravityStepTimestampsFromDb(cid, tmp);
    assert.equal(dbTiming.steps.size, 4);

    const jsonl = [
      JSON.stringify({
        step_index: 43,
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        created_at: "2026-11-23T13:28:11Z",
        content: "<USER_REQUEST>?combined</USER_REQUEST>",
      }),
      JSON.stringify({
        step_index: 44,
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-23T13:28:11Z",
        content: "### 合并结论\n综合评级 Lv.2.6",
      }),
      JSON.stringify({
        step_index: 53,
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        created_at: "2026-11-23T15:24:09Z",
        media: [{ mime_type: "image/jpeg", uri: "/tmp/uploaded_media_1.jpg" }],
        content: "<USER_REQUEST>  </USER_REQUEST>",
      }),
      JSON.stringify({
        step_index: 60,
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-23T15:24:28Z",
        content: "### 结论\n专业实力 Lv.2.3\nWriteback: 无新增记忆库写入",
      }),
    ].join("\n");

    const parsed = parseAntigravityTranscriptForReplay(jsonl, cid, { dbSteps: dbTiming.steps });
    assert.equal(parsed.length, 4);
    assert.equal(parsed[1]?.timestamp, "2026-11-23T13:29:21.228Z");
    assert.equal(parsed[2]?.kind, "user_message");
    assert.equal(parsed[2]?.text, "[Image attachment]");
    assert.equal(parsed[2]?.isMediaOnly, true);
    assert.equal(parsed[3]?.timestamp, "2026-11-23T15:25:18.661Z");

    const timings = extractAntigravityTurnTimings(parsed, true);
    assert.equal(timings.length, 2);
    assert.equal(timings[0]?.source, "db_proto");
    assert.equal(Math.floor((timings[0]?.durationMs ?? 0) / 1000), 69); // 1m 9s, NOT 0s!
    assert.equal(timings[1]?.isMediaOnlyUser, true);
    assert.equal(Math.floor((timings[1]?.durationMs ?? 0) / 1000), 69); // 1m 9s!
  } finally {
    resetAntigravityDbStepCacheForTesting();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("Timeline History Shield 8: repairs collapsed ACP reload timestamps, restores dropped media-only boundary, preserves live turns & stays idempotent", () => {
  const reloadTs = new Date("2026-11-23T22:46:44.545Z");
  const liveItems = [
    { id: "u1", kind: "user_message", text: "?", timestamp: reloadTs },
    { id: "tc1", kind: "tool_call", name: "read_file", timestamp: reloadTs },
    { id: "a1", kind: "assistant_message", text: "### 六维合拼总评\n三张图拼齐后的总评内容。", timestamp: reloadTs },
    // Turn 2's image-only user_message was dropped by agy acp session/load!
    { id: "tc2", kind: "tool_call", name: "read_file", timestamp: reloadTs },
    { id: "a2", kind: "assistant_message", text: " ### 结论\n这一项 专业实力 Lv.2.3\nWriteback: 无新增记忆库写入", timestamp: reloadTs },
    // Turn 3 ran live AFTER restart with genuine timestamps — must remain untouched!
    { id: "u3", kind: "user_message", text: "follow up question", timestamp: new Date("2026-11-24T02:10:00.000Z") },
    { id: "a3", kind: "assistant_message", text: "follow up reply with live timing", timestamp: new Date("2026-11-24T02:12:30.000Z") },
  ];

  assert.equal(detectCollapsedReplayTimestamps(liveItems), true);

  const turnTimings = [
    {
      turnIndex: 0,
      userStepIndex: 45,
      assistantStepIndex: 52,
      userTextFingerprint: "?",
      assistantTextFingerprint: "### 六维合拼总评 三张图拼齐后的总评内容。",
      assistantTailFingerprint: "三张图拼齐后的总评内容。",
      isMediaOnlyUser: false,
      userLabel: "?",
      startedAt: "2026-11-23T13:57:00.178Z",
      completedAt: "2026-11-23T13:58:39.662Z",
      durationMs: 99_484,
      source: "db_proto" as const,
    },
    {
      turnIndex: 1,
      userStepIndex: 53,
      assistantStepIndex: 60,
      userTextFingerprint: "[Image attachment]",
      assistantTextFingerprint: "### 结论 这一项 专业实力 Lv.2.3 Writeback: 无新增记忆库写入",
      assistantTailFingerprint: "Writeback: 无新增记忆库写入",
      isMediaOnlyUser: true,
      userLabel: "[Image attachment]",
      startedAt: "2026-11-23T15:24:09.465Z",
      completedAt: "2026-11-23T15:25:18.661Z",
      durationMs: 69_196,
      source: "db_proto" as const,
    },
  ];

  const repaired = repairCollapsedTimelineItemsWithTurnTimings(liveItems, turnTimings);
  assert.equal(repaired.changed, true);
  assert.equal(repaired.repairedTurns, 2);
  assert.equal(repaired.insertedMissingUserBoundaries, 1);
  assert.equal(repaired.items.length, 8);
  assert.equal((repaired.items[0]!.timestamp as Date).toISOString(), "2026-11-23T13:57:00.178Z");
  assert.equal((repaired.items[2]!.timestamp as Date).toISOString(), "2026-11-23T13:58:39.662Z");
  // Synthetic media-only user turn boundary inserted right before tc2!
  assert.equal(repaired.items[3]!.kind, "user_message");
  assert.equal(repaired.items[3]!.text, "[Image attachment]");
  assert.equal((repaired.items[3]!.timestamp as Date).toISOString(), "2026-11-23T15:24:09.465Z");
  assert.equal((repaired.items[5]!.timestamp as Date).toISOString(), "2026-11-23T15:25:18.661Z");
  // Live post-restart Turn 3 untouched!
  assert.equal((repaired.items[6]!.timestamp as Date).toISOString(), "2026-11-24T02:10:00.000Z");
  assert.equal((repaired.items[7]!.timestamp as Date).toISOString(), "2026-11-24T02:12:30.000Z");

  // Re-running on already repaired items is 100% idempotent
  assert.equal(detectCollapsedReplayTimestamps(repaired.items), false);
  const second = repairCollapsedTimelineItemsWithTurnTimings(repaired.items, turnTimings);
  assert.equal(second.changed, false);
  assert.equal(second.repairedTurns, 0);
});

test("Timeline History Shield 9: shield repairs collapsed live store timestamps and re-applies synchronously from cache on re-fetch", async () => {
  const agentId = "35d7e15a-5333-4fe3-816a-b17b43f0963f";
  const reloadTs = new Date("2026-11-23T22:46:44.545Z");
  const collapsedTail = [
    { id: "u1", kind: "user_message", text: "which url is the source search", timestamp: reloadTs },
    { id: "tc1", kind: "tool_call", name: "search_web", timestamp: reloadTs },
    { id: "a1", kind: "assistant_message", text: "### 来源定位\n四张截图来自孤独的阅读者孤星城 Astria 直播间。", timestamp: reloadTs },
  ];

  const { win, useSessionStore } = createFakeMetroWindow({
    srv_local: {
      agents: new Map([[agentId, { agent: { id: agentId, provider: "antigravity", workspaceId: "wks_7865" } }]]),
      agentStreamTail: new Map([[agentId, collapsedTail]]),
      agentStreamHead: new Map(),
      agentTimelineCursor: new Map(),
      agentTimelineHasNewer: new Map(),
      agentAuthoritativeHistoryApplied: new Map([[agentId, true]]),
    },
  });

  syncSessionTimePreferences({ repairCollapsedTurnTimings: true }, "plugin-settings");
  let rpcCount = 0;
  const shield = installAgentTimelineHistoryShield({
    win,
    fetchReplayTimeline: async () => {
      rpcCount += 1;
      return {
        ok: true,
        replayTimeline: {
          agentId,
          conversationId: "aa15190f-3235-495a-a687-789ae464ff17",
          hasPersistence: true,
          noticePolicy: "once",
          historyReplayEnabled: true,
          items: [],
          timingSource: "db_proto",
          turnTimings: [
            {
              turnIndex: 0,
              userTextFingerprint: "which url is the source search",
              assistantTextFingerprint: "### 来源定位 四张截图来自孤独的阅读者孤星城 Astria 直播间。",
              assistantTailFingerprint: "四张截图来自孤独的阅读者孤星城 Astria 直播间。",
              startedAt: "2026-11-23T15:40:53.128Z",
              completedAt: "2026-11-23T15:51:15.205Z",
              durationMs: 622_077,
              source: "db_proto",
            },
          ],
          sourcePath: "/tmp/transcript.jsonl",
        },
      };
    },
  });

  try {
    await new Promise((r) => setTimeout(r, 40));
    const repairedTail = useSessionStore.getState().sessions.srv_local.agentStreamTail.get(agentId);
    assert.equal(rpcCount, 1);
    assert.equal((repairedTail[0].timestamp as Date).toISOString(), "2026-11-23T15:40:53.128Z");
    assert.equal((repairedTail[2].timestamp as Date).toISOString(), "2026-11-23T15:51:15.205Z");
    assert.equal(shield.getStats().repairedTimingTurns, 1);
    assert.equal(shield.getStats().lastTimingSource, "db_proto");

    // Daemon re-sends collapsed snapshot (e.g. tab switch) -> repaired synchronously from cache without extra RPC!
    useSessionStore.getState().applyAgentTimelineResponseState("srv_local", agentId, {
      items: collapsedTail.map((it) => ({ ...it })),
      head: [],
      range: null,
      older: "none",
      newer: false,
      synchronized: true,
      acknowledgedClientMessageIds: [],
    });
    const reRepaired = useSessionStore.getState().sessions.srv_local.agentStreamTail.get(agentId);
    assert.equal(rpcCount, 1);
    assert.equal((reRepaired[2].timestamp as Date).toISOString(), "2026-11-23T15:51:15.205Z");
  } finally {
    shield.dispose();
  }
});

test("Timeline History Shield 10: extractTimestampFromReactFiber ignores non-29-slot memoCache slots[2]=0", () => {
  const realCompleted = new Date("2026-11-23T15:25:18.661Z");
  const parentFiber = {
    memoizedProps: { durationMs: 69_196, completedAt: realCompleted },
    return: null,
  };
  const innerFiber = {
    memoizedProps: {},
    updateQueue: {
      memoCache: {
        // Non-AssistantTurnFooter fiber with 10 slots whose slot[2] happens to be 0
        data: [[null, null, 0, null, null, null, null, null, null, null]],
      },
    },
    return: parentFiber,
  };
  const fakeEl = { __reactFiber$test: innerFiber } as unknown as Element;
  const extracted = extractTimestampFromReactFiber(fakeEl);
  assert.equal(extracted.durationMs, 69_196);
  assert.equal(extracted.completedAt?.toISOString(), "2026-11-23T15:25:18.661Z");
});

test("Timeline History Shield 11: sanitizes leaked Antigravity SYSTEM_MESSAGE blocks in live store and drops empty leaked bubbles", () => {
  const agentId = "9d130a84-a440-40d4-9fd6-315ecf4956d6";
  const leakedText =
    "预演校验通过，正在发送跟进邮件。\nuser\nThe following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-25T00:25:15Z sender=bb050c04/task-624 priority=MESSAGE_PRIORITY_HIGH content=raw\nLog: file:///tmp/task-624.log\n</SYSTEM_MESSAGE>";
  const wholeLeak =
    "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-25T00:25:15Z sender=bb050c04/task-625 priority=MESSAGE_PRIORITY_HIGH content=only\n</SYSTEM_MESSAGE>";

  const direct = sanitizeTimelineItemsSystemMessageLeaks([
    { id: "a1", kind: "assistant_message", text: leakedText },
    { id: "a2", kind: "assistant_message", text: wholeLeak },
    { id: "a3", kind: "assistant_message", text: "正常回复，提到 `<SYSTEM_MESSAGE>` 标签。" },
  ]);
  assert.equal(direct.changed, true);
  assert.equal(direct.sanitizedCount, 2);
  assert.equal(direct.droppedEmptyCount, 1);
  assert.equal(direct.items.length, 2);
  assert.equal(direct.items[0]?.text, "预演校验通过，正在发送跟进邮件。");
  assert.equal(direct.items[1]?.text, "正常回复，提到 `<SYSTEM_MESSAGE>` 标签。");

  const storage = new Map<string, string>();
  const { win, useSessionStore } = createFakeMetroWindow({
    srv_local: {
      agents: new Map([[agentId, { id: agentId, provider: "antigravity", workspaceId: "wks_kol" }]]),
      agentStreamTail: new Map([
        [
          agentId,
          [
            { id: "u1", kind: "user_message", text: "跟进达人", timestamp: new Date("2026-11-25T00:20:00Z") },
            { id: "a1", kind: "assistant_message", text: leakedText, timestamp: new Date("2026-11-25T00:23:40Z") },
            { id: "a2", kind: "assistant_message", text: wholeLeak, timestamp: new Date("2026-11-25T00:24:00Z") },
          ],
        ],
      ]),
      agentStreamHead: new Map(),
      agentTimelineCursor: new Map(),
      agentAuthoritativeHistoryApplied: new Map([[agentId, true]]),
    },
  });
  (win as Record<string, unknown>).localStorage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => {
      storage.set(k, v);
    },
    removeItem: (k: string) => {
      storage.delete(k);
    },
  };

  const shield = installAgentTimelineHistoryShield({
    win,
    fetchReplayTimeline: async () => ({ ok: true, replayTimeline: null }),
  });
  try {
    const cleaned = useSessionStore.getState().sessions.srv_local.agentStreamTail.get(agentId);
    assert.equal(cleaned.length, 2);
    assert.equal(cleaned[1].text, "预演校验通过，正在发送跟进邮件。");
    assert.equal(shield.getStats().sanitizedSystemMessageLeaks, 2);
    assert.equal(shield.getStats().droppedEmptyLeakedMessages, 1);
    assert.equal(shield.getStats().lastSanitizedLeakAgentId, agentId);

    // Turning the setting off stops sanitizing new updates; turning it back on cleans them on demand.
    setSanitizeLeakedSystemMessagesEnabled(false, win);
    useSessionStore.getState().applyAgentTimelineResponseState("srv_local", agentId, {
      items: [{ id: "a3", kind: "assistant_message", text: leakedText, timestamp: new Date() }],
      head: [],
      range: null,
      older: "none",
      newer: false,
      synchronized: true,
      acknowledgedClientMessageIds: [],
    });
    assert.equal(
      useSessionStore.getState().sessions.srv_local.agentStreamTail.get(agentId)[0].text,
      leakedText,
    );
    setSanitizeLeakedSystemMessagesEnabled(true, win);
    assert.equal(
      useSessionStore.getState().sessions.srv_local.agentStreamTail.get(agentId)[0].text,
      "预演校验通过，正在发送跟进邮件。",
    );
  } finally {
    shield.dispose();
  }
});
