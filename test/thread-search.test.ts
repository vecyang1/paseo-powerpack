import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createRequire } from "node:module";
import {
  buildTrigramFtsQuery,
  cleanUserRequestText,
  extractCleanMatchSnippet,
  isScatteredUrlSubsequenceRow,
  tokenizeThreadQuery,
} from "../shared/thread-search-contracts";
import {
  disposeThreadSearchIndexes,
  handleOpenPastThread,
  handleSearchPastThreads,
  type ThreadSearchEnvOptions,
} from "../server/thread-search-handlers";
import {
  enhanceCommandCenterSectionsWithDeepSearch,
  patchUseArchivedWorkspaceSearch,
} from "../client/thread-search-web";

const req = createRequire(import.meta.url);
const { DatabaseSync } = req("node:sqlite") as {
  DatabaseSync: new (p: string) => {
    exec(sql: string): void;
    prepare(sql: string): { run(...args: unknown[]): void };
    close(): void;
  };
};

function setupMockThreadEnv(): { dir: string; opts: ThreadSearchEnvOptions } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-thread-search-test-"));
  const paseoDir = path.join(dir, ".paseo");
  const agCliDir = path.join(dir, ".gemini", "antigravity-cli");
  const agIdeDir = path.join(dir, ".gemini", "antigravity");
  const claudeDir = path.join(dir, ".claude", "projects");
  const codexDir = path.join(dir, ".codex", "sessions");
  const semanticDbPath = path.join(dir, "semantic.db");

  fs.mkdirSync(path.join(paseoDir, "projects"), { recursive: true });
  fs.mkdirSync(path.join(paseoDir, "agents", "cowork"), { recursive: true });
  fs.mkdirSync(path.join(paseoDir, "vec-patches", "archive-backups"), { recursive: true });
  fs.mkdirSync(path.join(agCliDir, "brain", "dc366f3a-b8ff-4d0c-8744-5769a08afae9", ".system_generated", "logs"), {
    recursive: true,
  });
  fs.mkdirSync(path.join(agCliDir, "brain", "ce349ec4-4910-441e-a436-4b7c52ef3a54", ".system_generated", "logs"), {
    recursive: true,
  });
  fs.mkdirSync(path.join(agCliDir, "conversation_vault"), { recursive: true });
  fs.mkdirSync(path.join(agIdeDir, "conversation_vault"), { recursive: true });
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.mkdirSync(codexDir, { recursive: true });

  // Projects & workspaces (1 active with body-only "140W", 1 archived with body-only "140W")
  fs.writeFileSync(
    path.join(paseoDir, "projects", "projects.json"),
    JSON.stringify([{ projectId: "prj_1", name: "Workspace Hub", repoRoot: "/tmp/cowork" }]),
  );
  fs.writeFileSync(
    path.join(paseoDir, "projects", "workspaces.json"),
    JSON.stringify([
      {
        workspaceId: "wks_active_charger",
        projectId: "prj_1",
        cwd: "/tmp/cowork",
        title: "d 看一下咸鱼实惠的 这个颜色 cli",
        updatedAt: "2026-11-24T07:26:09.000Z",
        archivedAt: null,
      },
      {
        workspaceId: "wks_archived_warranty",
        projectId: "prj_1",
        cwd: "/tmp/cowork",
        title: "今天摔了一下，摔坏了，还能保修吗？",
        updatedAt: "2026-11-23T17:49:24.000Z",
        archivedAt: "2026-11-24T03:00:00.000Z",
      },
    ]),
  );

  // Agents linking Paseo workspaces -> Antigravity conversation IDs
  fs.writeFileSync(
    path.join(paseoDir, "agents", "cowork", "a8f291a3-ed2d-44bc-9bcc-59b979e764b6.json"),
    JSON.stringify({
      id: "a8f291a3-ed2d-44bc-9bcc-59b979e764b6",
      workspaceId: "wks_active_charger",
      provider: "antigravity",
      title: "看一下咸鱼实惠的 这个颜色 cli",
      cwd: "/tmp/cowork",
      updatedAt: "2026-11-24T06:55:33.000Z",
      persistence: {
        metadata: {
          pluginProviderPersistence: {
            data: { sessionId: "dc366f3a-b8ff-4d0c-8744-5769a08afae9" },
          },
        },
      },
    }),
  );
  fs.writeFileSync(
    path.join(paseoDir, "agents", "cowork", "e11ffde4-2517-4d61-bae5-b6543e3c2609.json"),
    JSON.stringify({
      id: "e11ffde4-2517-4d61-bae5-b6543e3c2609",
      workspaceId: "wks_archived_warranty",
      provider: "antigravity",
      title: "今天摔了一下，摔坏了，还能保修吗？",
      cwd: "/tmp/cowork",
      updatedAt: "2026-11-23T17:57:35.000Z",
      archivedAt: "2026-11-24T03:00:00.000Z",
      persistence: {
        metadata: {
          pluginProviderPersistence: {
            data: { sessionId: "ce349ec4-4910-441e-a436-4b7c52ef3a54" },
          },
        },
      },
    }),
  );

  // Antigravity CLI transcripts (multi-turn for ce349ec4: Turn 1 mentions 140W, Turn 2 is OCR only)
  fs.writeFileSync(
    path.join(
      agCliDir,
      "brain",
      "dc366f3a-b8ff-4d0c-8744-5769a08afae9",
      ".system_generated",
      "logs",
      "transcript.jsonl",
    ),
    [
      JSON.stringify({
        type: "USER_INPUT",
        content: "<USER_REQUEST> 看一下咸鱼实惠的 这个颜色 cli </USER_REQUEST>",
        created_at: "2026-11-24T06:28:25Z",
      }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        content: "已检索闲鱼银色安克 140W 屏显充电器 A2697，全新 ¥169–¥188 包邮。",
        created_at: "2026-11-24T06:50:00Z",
      }),
    ].join("\n") + "\n",
  );
  fs.writeFileSync(
    path.join(
      agCliDir,
      "brain",
      "ce349ec4-4910-441e-a436-4b7c52ef3a54",
      ".system_generated",
      "logs",
      "transcript.jsonl",
    ),
    [
      JSON.stringify({
        type: "USER_INPUT",
        content: "<USER_REQUEST> 今天摔了一下，摔坏了，还能保修吗？ </USER_REQUEST>",
        created_at: "2026-11-23T17:49:36Z",
      }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        content: "第三方修这款 140W 氮化镓连维修费带运费大概 70–145 元，建议优先找 Anker 官方试走质保。",
        created_at: "2026-11-23T17:51:00Z",
      }),
      JSON.stringify({
        type: "USER_INPUT",
        content: "<USER_REQUEST> 你看得到序列号OCR给我 </USER_REQUEST>",
        created_at: "2026-11-23T17:55:00Z",
      }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        content: "序列号为 AOF0HV1F07200514",
        created_at: "2026-11-23T17:56:00Z",
      }),
    ].join("\n") + "\n",
  );

  // CLI summaries DB
  const cliDb = new DatabaseSync(path.join(agCliDir, "conversation_summaries.db"));
  cliDb.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT,
      preview TEXT,
      last_modified_time TEXT,
      workspace_uris TEXT,
      source TEXT
    );
  `);
  cliDb
    .prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)")
    .run(
      "dc366f3a-b8ff-4d0c-8744-5769a08afae9",
      "Anker Charger Xianyu Listing",
      "看一下咸鱼实惠的",
      "2026-11-24T06:53:33Z",
      '["file:///tmp/cowork"]',
      "CORTEX_TRAJECTORY_SOURCE_CLI",
    );
  cliDb
    .prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)")
    .run(
      "ce349ec4-4910-441e-a436-4b7c52ef3a54",
      "Anker Charger Repair Warranty",
      "今天摔了一下",
      "2026-11-23T17:51:35Z",
      '["file:///tmp/cowork"]',
      "CORTEX_TRAJECTORY_SOURCE_CLI",
    );
  cliDb
    .prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)")
    .run(
      "99999999-8888-7777-6666-555555555555",
      "Cloud Archived 140W USB-C Cable Research",
      "comparing 140w cables",
      "2026-11-10T10:00:00Z",
      '["file:///tmp/cowork"]',
      "CORTEX_TRAJECTORY_SOURCE_CLI",
    );
  cliDb.close();

  // CLI vault manifest (cloud-only entry)
  fs.writeFileSync(
    path.join(agCliDir, "conversation_vault", "vault_manifest.json"),
    JSON.stringify({
      "99999999-8888-7777-6666-555555555555": {
        conversation_id: "99999999-8888-7777-6666-555555555555",
        stored_in_remote: "antigravity_vault_20261110_100000_p000.tar.zst",
      },
    }),
  );

  // IDE summaries DB (external Antigravity IDE thread)
  const ideDb = new DatabaseSync(path.join(agIdeDir, "conversation_summaries.db"));
  ideDb.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT,
      preview TEXT,
      last_modified_time TEXT,
      workspace_uris TEXT,
      source TEXT
    );
  `);
  ideDb
    .prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)")
    .run(
      "463bc927-21b1-41b4-9fea-be5519f352d2",
      "闲鱼cli'找一下100w 或者140w最低价",
      "找一下100w或者140w最低价",
      "2026-09-29T13:05:22Z",
      '["file:///tmp/cowork"]',
      null,
    );
  ideDb.close();

  // Semantic DB with an indexed Claude session
  const semDb = new DatabaseSync(semanticDbPath);
  semDb.exec(
    "CREATE TABLE docs (home TEXT, cid TEXT, src_sig TEXT, title TEXT, model TEXT, dims INTEGER, vec BLOB, embedded_at TEXT, text TEXT, path TEXT, PRIMARY KEY (home, cid))",
  );
  semDb
    .prepare("INSERT INTO docs VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)")
    .run(
      "claude",
      "claude-140w-session-1",
      "sig",
      "Compare 140W GaN Charger Specs",
      "m",
      768,
      "2026-11-15T12:00:00Z",
      "Reviewed Anker 140W vs Apple 140W USB-C charger PD 3.1 output curves.",
      "/tmp/nonexistent-claude.jsonl",
    );
  semDb.close();

  // Backup snapshot workspace absent from live workspaces.json
  fs.writeFileSync(
    path.join(paseoDir, "vec-patches", "archive-backups", "workspaces-20261124-111226.json"),
    JSON.stringify([
      {
        workspaceId: "wks_backup_only_140w",
        projectId: "prj_1",
        cwd: "/tmp/cowork",
        title: "Old Backup 140W Travel Kit Checklist",
        updatedAt: "2026-10-15T09:00:00Z",
        archivedAt: "2026-10-22T09:00:00Z",
      },
    ]),
  );

  return {
    dir,
    opts: {
      homeDir: dir,
      paseoDir,
      agCliDir,
      agIdeDir,
      claudeDir,
      claudeArchiveDir: path.join(dir, ".config", "superpowers", "conversation-archive"),
      codexDir,
      semanticDbPath,
      indexDbPath: path.join(paseoDir, "file-inspector-finder", "thread-search-index.db"),
      prefsPath: path.join(paseoDir, "file-inspector-finder", "thread-search.json"),
      hygieneReceiptPath: path.join(dir, "hygiene-receipt.json"),
      disableBackgroundBackfill: true,
    },
  };
}

test("query helpers: tokenization, URL subsequence noise detection, snippet cleaning, trigram query", () => {
  assert.deepEqual(tokenizeThreadQuery("  #140W  Charger  "), ["140w", "charger"]);
  assert.equal(buildTrigramFtsQuery(["140w", "charger"]), '"140w" AND "charger"');
  assert.equal(buildTrigramFtsQuery(["安克"]), null);

  assert.equal(
    isScatteredUrlSubsequenceRow(
      {
        title: "https://x.com/mingzi206/status/2124437302068011026?a=uVarZWF",
        subtitle: "knowledge-vault · main",
      },
      "140w",
    ),
    true,
  );
  assert.equal(
    isScatteredUrlSubsequenceRow(
      {
        title: "Anker 140W Charger Notes",
        subtitle: "Workspace Hub",
      },
      "140w",
    ),
    false,
  );
  assert.equal(
    cleanUserRequestText("<system starter prompt in paseo>abc<user prompt>:<USER_REQUEST> 找一下 140W </USER_REQUEST><ADDITIONAL_METADATA>meta"),
    "找一下 140W",
  );
  const snip = extractCleanMatchSnippet(
    "前缀说明很多很多内容 第三方修这款 Anker 140W 氮化镓充电器大概 70-145 元 后续说明",
    ["140w"],
    40,
  );
  assert.ok(snip.includes("140W"));
});

test("handleSearchPastThreads finds active body, archived body, IDE summary, Claude archive, cloud vault, and backup snapshot", async () => {
  const { dir, opts } = setupMockThreadEnv();
  try {
    const res = await handleSearchPastThreads({ query: "140w", limit: 20, includeSnippets: true }, opts);
    assert.equal(res.ok, true);
    assert.ok(res.stats.indexReady);

    const byId = new Map(res.hits.map((h) => [h.id, h]));
    const activeHit = byId.get("paseo:wks_active_charger");
    assert.ok(activeHit, "expected active Paseo workspace matched via transcript body");
    assert.equal(activeHit.kind, "paseo_active");
    assert.equal(activeHit.harnessTitle, "Anker Charger Xianyu Listing");
    assert.ok(activeHit.matchSnippet.includes("140W"));

    const archivedHit = byId.get("paseo:wks_archived_warranty");
    assert.ok(archivedHit, "expected archived Paseo workspace matched via Turn 1 transcript body");
    assert.equal(archivedHit.kind, "paseo_archived");
    assert.equal(archivedHit.archived, true);
    assert.ok(archivedHit.matchSnippet.includes("140W"));

    const ideHit = byId.get("ide:463bc927-21b1-41b4-9fea-be5519f352d2");
    assert.ok(ideHit, "expected Antigravity IDE summary hit");
    assert.equal(ideHit.kind, "external_ide");

    const cloudHit = byId.get("cli:99999999-8888-7777-6666-555555555555");
    assert.ok(cloudHit, "expected Google Drive cloud vault hit");
    assert.equal(cloudHit.storageState, "cloud_gdrive");
    assert.ok(cloudHit.restoreCommand?.includes("webhook-hub antigravity restore"));

    const claudeHit = byId.get("claude:claude-140w-session-1");
    assert.ok(claudeHit, "expected Claude archive hit from semantic.db");
    assert.equal(claudeHit.kind, "claude");

    const backupHit = byId.get("backup:wks_backup_only_140w");
    assert.ok(backupHit, "expected backup snapshot workspace hit");
    assert.equal(backupHit.storageState, "backup_snapshot");

    // Also test 2-char CJK query ("安克") via fallback LIKE path
    const zhRes = await handleSearchPastThreads({ query: "安克", limit: 10, includeSnippets: true }, opts);
    assert.ok(zhRes.hits.some((h) => h.workspaceId === "wks_active_charger"));
  } finally {
    disposeThreadSearchIndexes();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("handleOpenPastThread auto-unarchives archived workspace, previews transcript, and persists config/reset", async () => {
  const { dir, opts } = setupMockThreadEnv();
  const restoredIds: string[] = [];
  const optsWithBridge: ThreadSearchEnvOptions = {
    ...opts,
    daemonBridge: {
      async inspectWorkspaceRecovery(workspaceId) {
        return { kind: "recoverable", action: "unarchive", workspaceName: workspaceId };
      },
      async restoreWorkspace(workspaceId) {
        restoredIds.push(workspaceId);
      },
    },
  };
  try {
    const openRes = await handleOpenPastThread(
      { action: "open", workspaceId: "wks_archived_warranty", agentId: "e11ffde4-2517-4d61-bae5-b6543e3c2609" },
      optsWithBridge,
    );
    assert.equal(openRes.ok, true);
    assert.equal(openRes.unarchived, true);
    assert.deepEqual(restoredIds, ["wks_archived_warranty"]);

    const preview = await handleOpenPastThread(
      {
        action: "preview_transcript",
        conversationId: "ce349ec4-4910-441e-a436-4b7c52ef3a54",
        sourceHome: "cli",
      },
      optsWithBridge,
    );
    assert.equal(preview.ok, true);
    assert.equal(preview.turns?.length, 4);
    assert.ok(preview.turns?.[1]?.text.includes("140W"));

    const cfgRes = await handleOpenPastThread(
      { action: "config", prefs: { demoteUrlSubsequenceNoise: false } },
      optsWithBridge,
    );
    assert.equal(cfgRes.configSource, "override");
    assert.equal(cfgRes.prefs?.demoteUrlSubsequenceNoise, false);

    const resetRes = await handleOpenPastThread({ action: "reset" }, optsWithBridge);
    assert.equal(resetRes.configSource, "default");
    assert.equal(resetRes.prefs?.demoteUrlSubsequenceNoise, true);
  } finally {
    disposeThreadSearchIndexes();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("enhanceCommandCenterSectionsWithDeepSearch promotes real body/archived hits above URL subsequence noise and adds Past & Cloud section", () => {
  const noisyRow = {
    kind: "workspace",
    id: "workspace:local:wks_noise",
    workspaceId: "wks_noise",
    title: "https://x.com/mingzi206/status/2124437302068011026?a=uVarZWF",
    subtitle: "knowledge-vault · main",
    serverId: "local",
    archived: false,
  };
  const sections = [
    {
      id: "workspaces",
      band: 2,
      rank: 2,
      title: "Workspaces",
      results: [noisyRow],
    },
  ];
  const enhanced = enhanceCommandCenterSectionsWithDeepSearch(
    { tab: "all", query: "140w", workspaces: [] },
    sections,
    {
      win: null,
      isZh: true,
      cachedResult: {
        query: "140w",
        elapsedMs: 12,
        atMs: Date.now(),
        stats: null,
        hits: [
          {
            id: "paseo:wks_active_charger",
            kind: "paseo_active",
            title: "d 看一下咸鱼实惠的 这个颜色 cli",
            harnessTitle: "Anker Charger Xianyu Listing",
            subtitle: "Workspace Hub · Anker Charger Xianyu Listing",
            matchSnippet: "…银色安克 140W 屏显充电器 A2697…",
            matchField: "assistant_reply",
            score: 98,
            updatedAt: "2026-11-24T07:26:09Z",
            workspaceId: "wks_active_charger",
            agentId: "a8f291a3",
            provider: "antigravity",
            conversationId: "dc366f3a",
            archived: false,
            storageState: "live",
            remoteArchive: null,
            transcriptPath: null,
            restoreCommand: null,
            cwd: "/tmp/cowork",
            projectName: "Workspace Hub",
            sourceHome: "paseo",
          },
          {
            id: "ide:463bc927",
            kind: "external_ide",
            title: "闲鱼cli'找一下100w 或者140w最低价",
            harnessTitle: null,
            subtitle: "Antigravity IDE",
            matchSnippet: "找一下100w或者140w最低价",
            matchField: "title",
            score: 90,
            updatedAt: "2026-09-29T13:05:22Z",
            workspaceId: null,
            agentId: null,
            provider: "antigravity",
            conversationId: "463bc927",
            archived: true,
            storageState: "summary_only",
            remoteArchive: null,
            transcriptPath: null,
            restoreCommand: null,
            cwd: "/tmp/cowork",
            projectName: "Antigravity IDE",
            sourceHome: "ide",
          },
        ],
      },
    },
  );

  const wsSection = enhanced.find((s) => s.id === "workspaces");
  assert.ok(wsSection);
  assert.equal(wsSection.results[0]?.workspaceId, "wks_active_charger");
  assert.equal(wsSection.results[wsSection.results.length - 1]?.workspaceId, "wks_noise");

  const extSection = enhanced.find((s) => s.id === "finder-past-cloud-threads");
  assert.ok(extSection);
  assert.equal(extSection.title, "历史与云端会话");
  assert.equal(extSection.results.length, 1);
  assert.equal(extSection.results[0]?.title, "闲鱼cli'找一下100w 或者140w最低价");
});

test("queryConversationSummariesDirect uses native conversations_fts fast path and cold status hydrates persisted counts", async () => {
  const { dir, opts } = setupMockThreadEnv();
  try {
    // Add native Antigravity conversations_fts table containing a multi-turn body hit absent from title/preview
    const cliDb = new DatabaseSync(path.join(opts.agCliDir!, "conversation_summaries.db"));
    cliDb.exec(`
      CREATE VIRTUAL TABLE conversations_fts USING fts5(
        conversation_id UNINDEXED,
        chunk_index UNINDEXED,
        chunk_first_step UNINDEXED,
        chunk_last_step UNINDEXED,
        last_modified_time UNINDEXED,
        step_count UNINDEXED,
        last_step_created_at UNINDEXED,
        archived UNINDEXED,
        user_step_byte_offsets UNINDEXED,
        agent_step_byte_offsets UNINDEXED,
        title,
        workspace,
        project,
        user_body,
        agent_body,
        tokenize = 'unicode61 remove_diacritics 2',
        prefix = '1 2 3'
      );
    `);
    cliDb
      .prepare(
        "INSERT INTO conversations_fts(conversation_id, chunk_index, chunk_first_step, chunk_last_step, last_modified_time, step_count, last_step_created_at, archived, user_step_byte_offsets, agent_step_byte_offsets, title, workspace, project, user_body, agent_body) VALUES (?, 0, 0, 4, ?, 4, ?, 1, '', '', ?, ?, ?, ?, ?)",
      )
      .run(
        "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
        "2026-11-20T08:00:00Z",
        "2026-11-20T08:00:00Z",
        "Charger Receipt Check",
        "/tmp/cowork",
        "cowork",
        "where is my receipt",
        "Found order for Anker A2697 140W GaN charger with serial AOF0HV1F07200514.",
      );
    cliDb.close();

    const firstRes = await handleSearchPastThreads({ query: "A2697", limit: 10, includeSnippets: true }, opts);
    assert.equal(firstRes.ok, true);
    assert.ok(
      firstRes.hits.some((h) => h.conversationId === "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"),
      "expected conversations_fts multi-turn body hit",
    );

    // Simulate a cold plugin worker restart (dispose in-memory state while keeping index DB on disk)
    disposeThreadSearchIndexes();
    const coldStatus = await handleOpenPastThread({ action: "status" }, opts);
    assert.equal(coldStatus.ok, true);
    assert.ok(coldStatus.stats, "expected stats on cold status");
    assert.equal(coldStatus.stats.indexReady, true);
    assert.ok(coldStatus.stats.paseoActiveWorkspaces >= 1, "expected hydrated active workspace count from meta");
    assert.ok(coldStatus.stats.paseoArchivedWorkspaces >= 1, "expected hydrated archived workspace count from meta");
  } finally {
    disposeThreadSearchIndexes();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("patchUseArchivedWorkspaceSearch invokes ZERO extra React hooks (prevents Minified React error #311)", () => {
  let hookCalls = 0;
  let origCalls = 0;
  const origResult = { workspaces: [{ id: "ws1" }], matchedByHost: true, pending: false };
  const targetExports: Record<string, unknown> = {
    useArchivedWorkspaceSearch: (query: string, opts: { enabled?: boolean }) => {
      origCalls += 1;
      assert.equal(query, "140w");
      assert.equal(opts.enabled, true);
      return origResult;
    },
  };
  const reactExports = {
    useState: () => {
      hookCalls += 1;
      throw new Error("React error #311 guard: patchedUseArchivedWorkspaceSearch must NOT call useState");
    },
    useEffect: () => {
      hookCalls += 1;
      throw new Error("React error #311 guard: patchedUseArchivedWorkspaceSearch must NOT call useEffect");
    },
    useMemo: () => {
      hookCalls += 1;
      throw new Error("React error #311 guard: patchedUseArchivedWorkspaceSearch must NOT call useMemo");
    },
  };
  const modules = new Map<number, unknown>([
    [1, { isInitialized: true, publicModule: { exports: targetExports } }],
    [2, { isInitialized: true, publicModule: { exports: reactExports } }],
  ]);
  const fakeWin = {
    __c: modules,
    localStorage: {
      getItem: () => null,
      setItem: () => {},
    },
  } as unknown as Window;

  const ok = patchUseArchivedWorkspaceSearch(fakeWin);
  assert.equal(ok, true, "expected patchUseArchivedWorkspaceSearch to patch Metro export");
  assert.equal(targetExports.__paseoFinderThreadSearchStamp, "vec-thread-search-v2");

  const fn = targetExports.useArchivedWorkspaceSearch as (
    q: string,
    o: { enabled?: boolean },
  ) => { workspaces: unknown[]; matchedByHost: boolean; pending: boolean };
  const out1 = fn("140w", { enabled: true });
  const out2 = fn("140w", { enabled: true });
  assert.equal(origCalls, 2);
  assert.equal(hookCalls, 0, "patchedUseArchivedWorkspaceSearch must add ZERO React hooks");
  assert.equal(out1, origResult, "must preserve reference stability when no deep hits changed");
  assert.equal(out2, origResult);
});

test("patchUseArchivedWorkspaceSearch rebinds across plugin hot-reload even when stamp matches v2", () => {
  let origCalls = 0;
  let staleWrapperCalls = 0;
  const origFn = () => {
    origCalls += 1;
    return { workspaces: [], matchedByHost: true, pending: false };
  };
  const stalePrevBundleWrapper = () => {
    staleWrapperCalls += 1;
    return { workspaces: [], matchedByHost: true, pending: false };
  };
  const targetExports: Record<string, unknown> = {
    useArchivedWorkspaceSearch: stalePrevBundleWrapper,
    __paseoFinderThreadSearchOrig: origFn,
    __paseoFinderThreadSearchStamp: "vec-thread-search-v2",
    __paseoFinderThreadSearchInstance: Symbol("previous-plugin-load"),
  };
  const modules = new Map<number, unknown>([
    [1, { isInitialized: true, publicModule: { exports: targetExports } }],
  ]);
  const fakeWin = {
    __c: modules,
    localStorage: { getItem: () => null, setItem: () => {} },
  } as unknown as Window;

  const ok = patchUseArchivedWorkspaceSearch(fakeWin);
  assert.equal(ok, true);
  assert.notEqual(
    targetExports.useArchivedWorkspaceSearch,
    stalePrevBundleWrapper,
    "hot-reloaded plugin must rebind exp.useArchivedWorkspaceSearch instead of leaving stale previous bundle closure",
  );
  (targetExports.useArchivedWorkspaceSearch as (q: string, o: { enabled?: boolean }) => unknown)(
    "140w",
    { enabled: true },
  );
  assert.equal(staleWrapperCalls, 0);
  assert.equal(origCalls, 1);
});
