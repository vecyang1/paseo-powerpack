import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import {
  type NotionCodeSource,
  buildGitHubRepoUrl,
  buildNotionUrls,
  extractCadenceId,
  extractGitHubRepoSlug,
  extractNotionCompactId,
  extractNotionShortCode,
  findEntityCandidatesInText,
  githubRepoCacheKey,
  hasNotionSurroundingContext,
  resolveNotionWebFallbackUrl,
  selectNotionTargetUrl,
  summarizeEntityOpenError,
} from "../shared/entity-link-contracts";
import {
  type EntityLinkEnv,
  clearEntityLinkCache,
  extractGitHubRemotesFromGitConfig,
  getLocalEstateIndexBuildCount,
  handleManageEntityLinks,
  handleOpenEntityLink,
  handleResolveEntityRefs,
  resetGitHubResolverState,
  resetLocalEstateIndexStats,
} from "../server/entity-link-handlers";
import {
  CADENCE_PILL_ATTR,
  ENTITY_LINK_STORAGE_KEY,
  GITHUB_REPO_PILL_ATTR,
  NOTION_PILL_ATTR,
  applyEntityLinkManageResult,
  clearInlineEntityPill,
  describeEntityTooltip,
  getEntityLinkStatus,
  isVerifiedGitHubRepoResolution,
  openExternalBrowserUrl,
  readEntityLinkPreferences,
  resetEntityLinkPreferences,
  runEntityLinkSelfTest,
  shouldHighlightPlainTextNotionId,
  syncEntityLinkPreferences,
} from "../client/entity-link-web";

test("entity-link 1: extracts all Notion UUIDs and CJK-adjacent filenames from user's exact message", () => {
  const sample = [
    "• Alice Lin：11111111-2222-4333-8444-555555555555。已完成 2026-11-14 22:00 至 23:01 通话核实，并更新 team_notes.md（含待核实备注标记）。",
    "• Bob Chen：22222222-3333-4444-8555-666666666666。已补齐项目背景并链接至历史文档，在 Notion 备注和 team_notes.md 中与同名条目隔离。",
    "• Carol Wu：新建 Notion 人物卡 33333333-4444-4555-8666-777777777777，合并跨区合作背景，并登记到 team_notes.md。",
    "• 示例档案：新建 Notion 人物卡 44444444-5555-4666-8777-888888888888 并回写摘要至 会议纪要.md，与旧版记录区分。",
  ].join("\n");

  const hits = findEntityCandidatesInText(sample);
  const notionIds = hits.filter((h) => h.kind === "notion-id").map((h) => h.token);
  const fileHits = hits.filter((h) => h.kind === "file-path").map((h) => h.token);

  assert.deepEqual(notionIds, [
    "11111111-2222-4333-8444-555555555555",
    "22222222-3333-4444-8555-666666666666",
    "33333333-4444-4555-8666-777777777777",
    "44444444-5555-4666-8777-888888888888",
  ]);
  assert.deepEqual(fileHits, [
    "team_notes.md",
    "team_notes.md",
    "team_notes.md",
    "会议纪要.md",
  ]);
});

test("entity-link 2: handles 32-hex IDs, notion://, notion:<id>, bare URLs, app URIs, and negative guards", () => {
  const text = [
    "Compact 33333333444445558666777777777777,",
    "prefixed notion:11111111222243338444555555555555,",
    "bare app.notion.com/p/22222222333344448555666666666666。",
    "protocol notion://www.notion.so/44444444555546668777888888888888",
    "and conversation://63fe72d3-8d3e-4549-b85d-452bee816e9f",
    "and github.com/acme-org/paseo-fork-powerpack/pull/1!",
    "Ignore sha1 0123456789abcdef0123456789abcdef01234567 and session 5e55a0d1-0000-4000-8000-000000000001.",
  ].join(" ");

  const hits = findEntityCandidatesInText(text, {
    isSessionClaimed: (tok) => tok === "5e55a0d1-0000-4000-8000-000000000001",
  });
  assert.deepEqual(
    hits.map((h) => [h.kind, h.token]),
    [
      ["notion-id", "33333333444445558666777777777777"],
      ["notion-url", "notion:11111111222243338444555555555555"],
      ["notion-url", "app.notion.com/p/22222222333344448555666666666666"],
      ["notion-url", "notion://www.notion.so/44444444555546668777888888888888"],
      ["app-uri", "conversation://63fe72d3-8d3e-4549-b85d-452bee816e9f"],
      ["bare-web-url", "github.com/acme-org/paseo-fork-powerpack/pull/1"],
    ],
  );
  assert.equal(
    extractNotionCompactId("https://www.notion.so/acme/DB-aaaa1111222233334444555566667777?p=11111111222243338444555555555555&pm=s"),
    "11111111222243338444555555555555",
  );
  assert.equal(hasNotionSurroundingContext("新建 Notion 人物卡 33333333-4444-4555-8666-777777777777"), true);
  assert.equal(hasNotionSurroundingContext("request trace id 11111111-2222-4333-8444-555555555555 failed"), false);
});

test("entity-link 3: selectNotionTargetUrl chooses desktop or web cleanly", () => {
  const id = "11111111222243338444555555555555";
  const urls = buildNotionUrls(id);
  assert.equal(urls.desktopUrl, `notion://www.notion.so/${id}`);
  assert.equal(urls.appWebUrl, `https://app.notion.com/p/${id}`);
  assert.equal(
    selectNotionTargetUrl({ compactId: id, preferredTarget: "auto", notionAppInstalled: true }),
    `notion://www.notion.so/${id}`,
  );
  assert.equal(
    selectNotionTargetUrl({ compactId: id, preferredTarget: "auto", notionAppInstalled: false }),
    `https://app.notion.com/p/${id}`,
  );
  assert.equal(
    selectNotionTargetUrl({ compactId: id, preferredTarget: "notion-web-so", notionAppInstalled: true }),
    `https://www.notion.so/${id}`,
  );
});

test("entity-link 4: server resolver checks intake state, Notion API, persists disk cache, and opens safely", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-entity-link-test-"));
  try {
    const envFile = path.join(tmpDir, ".env");
    await fs.writeFile(envFile, "NOTION_TOKEN=secret_test_token\n", "utf8");
    const intakeFile = path.join(tmpDir, "intake.json");
    await fs.writeFile(
      intakeFile,
      JSON.stringify({
        items: {
          "413e1b43-2393-815a-ae85-f013049cb5fb": {
            task_id: "413e1b43-2393-815a-ae85-f013049cb5fb",
            task: {
              id: "413e1b43-2393-815a-ae85-f013049cb5fb",
              title: "Sample Task",
              url: "https://app.notion.com/p/413e1b432393815aae85f013049cb5fb",
            },
          },
        },
      }),
      "utf8",
    );

    let apiCalls = 0;
    const openedUrls: string[] = [];
    const env: EntityLinkEnv = {
      cacheFilePath: path.join(tmpDir, "entity-cache.json"),
      notionEnvPaths: [envFile],
      intakeStatePath: intakeFile,
      notionSkillCacheDir: path.join(tmpDir, "missing-cache"),
      isNotionAppInstalled: () => true,
      fetchNotionObject: async (uuid) => {
        apiCalls += 1;
        if (uuid === "11111111-2222-4333-8444-555555555555") {
          return {
            kind: "notion_page",
            title: "Alice Lin",
            icon: null,
            url: "https://www.notion.so/11111111222243338444555555555555",
            parentLabel: "Database",
          };
        }
        return null;
      },
      openUrlCommand: async (url) => {
        openedUrls.push(url);
      },
      now: () => 1_700_000_000_000,
    };

    const res1 = await handleResolveEntityRefs(
      {
        tokens: [
          "11111111-2222-4333-8444-555555555555",
          "413e1b43-2393-815a-ae85-f013049cb5fb",
          "99999999-8888-4777-8666-555555555555",
        ],
      },
      env,
    );
    assert.equal(res1.ok, true);
    assert.equal(res1.notionTokenConfigured, true);
    assert.equal(res1.results[0]?.kind, "notion_page");
    assert.equal(res1.results[0]?.title, "Alice Lin");
    assert.equal(res1.results[1]?.source, "intake_state");
    assert.equal(res1.results[1]?.title, "Sample Task");
    assert.equal(res1.results[2]?.kind, "not_found");
    assert.equal(apiCalls, 2);

    // Second call hits memory/disk cache with 0 API calls
    const res2 = await handleResolveEntityRefs(
      { tokens: ["11111111-2222-4333-8444-555555555555"] },
      env,
    );
    assert.equal(res2.results[0]?.source, "memory_cache");
    assert.equal(apiCalls, 2);

    // Dry-run and real mocked open + protocol guard
    const openDry = await handleOpenEntityLink(
      {
        url: "https://app.notion.com/p/11111111222243338444555555555555",
        target: "auto",
        dryRun: true,
      },
      env,
    );
    assert.equal(openDry.ok, true);
    assert.equal(openDry.openUrl, "notion://www.notion.so/11111111222243338444555555555555");
    assert.equal(openedUrls.length, 0);

    const openLive = await handleOpenEntityLink(
      {
        url: "https://app.notion.com/p/11111111222243338444555555555555",
        target: "notion-web-app",
      },
      env,
    );
    assert.equal(openLive.ok, true);
    assert.deepEqual(openedUrls, ["https://app.notion.com/p/11111111222243338444555555555555"]);

    const blocked = await handleOpenEntityLink({ url: "javascript:alert(1)" }, env);
    assert.equal(blocked.ok, false);

    // Manage probe + clear_cache
    const probe = await handleManageEntityLinks(
      { action: "probe", sampleText: "Alice Lin：11111111-2222-4333-8444-555555555555" },
      env,
    );
    assert.equal(probe.ok, true);
    assert.equal(probe.results[0]?.title, "Alice Lin");

    await clearEntityLinkCache(env);
    const cleared = await handleManageEntityLinks({ action: "status" }, env);
    assert.equal(cleared.cacheCount, 0);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("entity-link 5: preferences storage roundtrip and localized tooltip descriptions", () => {
  const store = new Map<string, string>();
  const mockStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
  };

  assert.equal(readEntityLinkPreferences(mockStorage).notionOpenTarget, "auto");
  syncEntityLinkPreferences({ notionOpenTarget: "notion-web-app", enablePlainTextCjkFiles: false }, mockStorage);
  assert.ok(store.has(ENTITY_LINK_STORAGE_KEY));
  const updated = readEntityLinkPreferences(mockStorage);
  assert.equal(updated.notionOpenTarget, "notion-web-app");
  assert.equal(updated.enablePlainTextCjkFiles, false);

  resetEntityLinkPreferences(mockStorage);
  assert.equal(readEntityLinkPreferences(mockStorage).notionOpenTarget, "auto");

  const sampleNotionUuid = "11111111-2222-4333-8444-555555555555";
  const sampleNotionCompact = "11111111222243338444555555555555";
  const tip = describeEntityTooltip(
    {
      start: 0,
      end: 36,
      token: sampleNotionUuid,
      kind: "notion-id",
      compactNotionId: sampleNotionCompact,
      surroundingText: "",
    },
    {
      token: sampleNotionUuid,
      canonicalId: sampleNotionUuid,
      compactId: sampleNotionCompact,
      kind: "notion_page",
      title: "Alice Lin",
      parentLabel: null,
      icon: null,
      webUrl: `https://app.notion.com/p/${sampleNotionCompact}`,
      notionSoUrl: `https://www.notion.so/${sampleNotionCompact}`,
      desktopUrl: `notion://www.notion.so/${sampleNotionCompact}`,
      source: "notion_api",
      checkedAt: new Date().toISOString(),
    },
    null,
    true,
  );
  assert.match(tip, /Notion 页面：Alice Lin/);
});

test("entity-link 6: extracts CAD-* cadence IDs and skips negative cache on transient errors or missing token", async () => {
  const sample =
    "调整 CAD-20261015-2nd-brain-daily-sync 与 CAD-20260424-letterlynotion-pipeline 调度";
  const hits = findEntityCandidatesInText(sample);
  assert.deepEqual(
    hits.filter((h) => h.kind === "cadence-id").map((h) => h.token),
    ["CAD-20261015-2nd-brain-daily-sync", "CAD-20260424-letterlynotion-pipeline"],
  );
  assert.equal(extractCadenceId("`CAD-20261019-voice-and-ideas-intake`"), "CAD-20261019-voice-and-ideas-intake");
  assert.equal(extractCadenceId("CAD-123"), null);

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-entity-transient-test-"));
  try {
    let calls = 0;
    const env: EntityLinkEnv = {
      cacheFilePath: path.join(tmpDir, "entity-cache.json"),
      notionEnvPaths: [path.join(tmpDir, "missing.env")],
      intakeStatePath: path.join(tmpDir, "missing-intake.json"),
      notionSkillCacheDir: path.join(tmpDir, "missing-cache"),
      isNotionAppInstalled: () => false,
      fetchNotionObject: async () => {
        calls += 1;
        return calls === 1
          ? {
              kind: "notion_page",
              title: null,
              icon: null,
              url: null,
              parentLabel: null,
              transientError: true,
            }
          : {
              kind: "notion_page",
              title: "Recovered Page",
              icon: null,
              url: "https://www.notion.so/33333333444445558666777777777777",
              parentLabel: "Database",
            };
      },
      openUrlCommand: async () => {},
      now: () => 1_700_000_000_000,
    };

    // No token configured -> should not poison cache
    const noTokenRes = await handleResolveEntityRefs(
      { tokens: ["33333333-4444-4555-8666-777777777777"] },
      env,
    );
    assert.equal(noTokenRes.results[0]?.kind, "not_found");
    assert.equal(noTokenRes.cacheCount, 0);

    // Token added, first API call hits transient 429/5xx -> not negative cached; next call recovers
    const envFile = path.join(tmpDir, ".env");
    await fs.writeFile(envFile, "NOTION_TOKEN=secret_test\n", "utf8");
    env.notionEnvPaths = [envFile];

    const transientRes = await handleResolveEntityRefs(
      { tokens: ["33333333-4444-4555-8666-777777777777"] },
      env,
    );
    assert.equal(transientRes.results[0]?.kind, "not_found");
    assert.equal(transientRes.cacheCount, 0);

    const recoveredRes = await handleResolveEntityRefs(
      { tokens: ["33333333-4444-4555-8666-777777777777"] },
      env,
    );
    assert.equal(recoveredRes.results[0]?.kind, "notion_page");
    assert.equal(recoveredRes.results[0]?.title, "Recovered Page");
    assert.equal(recoveredRes.cacheCount, 1);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("entity-link 7: reads intake state.tasks and builds local estate index once per batch", async () => {
  resetLocalEstateIndexStats();
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-entity-tasks-test-"));
  try {
    const intakeFile = path.join(tmpDir, "intake-state.json");
    const notionCacheDir = path.join(tmpDir, "notion-cache");
    await fs.mkdir(notionCacheDir, { recursive: true });

    await fs.writeFile(
      intakeFile,
      JSON.stringify({
        tasks: {
          "41ae1b43-2393-8100-806c-d59c1ba5e8f2": {
            state: "claimed",
            agent_id: "6b7540c5",
            task: {
              id: "41ae1b43-2393-8100-806c-d59c1ba5e8f2",
              title: "apply VN visa",
              url: "https://www.notion.so/apply-VN-visa-41ae1b4323938100806cd59c1ba5e8f2",
            },
          },
          "51ae1b43-2393-8100-806c-d59c1ba5e8f3": {
            title: "Direct Key Task",
          },
        },
      }),
      "utf8",
    );
    await fs.writeFile(
      path.join(notionCacheDir, "task_triage_cache.json"),
      JSON.stringify({
        "61ae1b43-2393-8100-806c-d59c1ba5e8f4": {
          title: "Triaged Cache Item",
          url: "https://app.notion.com/p/61ae1b4323938100806cd59c1ba5e8f4",
        },
      }),
      "utf8",
    );

    const env: EntityLinkEnv = {
      cacheFilePath: path.join(tmpDir, "entity-cache.json"),
      notionEnvPaths: [path.join(tmpDir, "missing.env")],
      intakeStatePath: intakeFile,
      notionSkillCacheDir: notionCacheDir,
      isNotionAppInstalled: () => false,
      fetchNotionObject: async () => null,
      openUrlCommand: async () => {},
      now: () => 1_700_000_000_000,
    };

    const res = await handleResolveEntityRefs(
      {
        tokens: [
          "41ae1b43-2393-8100-806c-d59c1ba5e8f2",
          "51ae1b43-2393-8100-806c-d59c1ba5e8f3",
          "61ae1b43-2393-8100-806c-d59c1ba5e8f4",
          "71ae1b43-2393-8100-806c-d59c1ba5e8f5",
        ],
      },
      env,
    );
    assert.equal(res.results[0]?.source, "intake_state");
    assert.equal(res.results[0]?.title, "apply VN visa");
    assert.equal(res.results[1]?.source, "intake_state");
    assert.equal(res.results[1]?.title, "Direct Key Task");
    assert.equal(res.results[2]?.source, "notion_cache");
    assert.equal(res.results[2]?.title, "Triaged Cache Item");
    assert.equal(res.results[3]?.kind, "not_found");
    assert.equal(getLocalEstateIndexBuildCount(), 1, "local estate index built once for entire 4-token batch");

    // Another batch within TTL reuses index without re-parsing files
    await handleResolveEntityRefs({ tokens: ["81ae1b43-2393-8100-806c-d59c1ba5e8f6"] }, env);
    assert.equal(getLocalEstateIndexBuildCount(), 1);
  } finally {
    resetLocalEstateIndexStats();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("entity-link 8: extracts Notion structured short-codes (PAIN-007, PAIN-008, Q-016, SKU-001, OFFER-*) with strict negative guards", () => {
  const userMessage =
    "底层需求：① 高净值香港投资移民的前置合规跳板；② 内地投资者与数字游民的海外券商、银行、加密实名准入受阻（已落库 PAIN-007）；③ 面对 2–4 倍中介黑箱报价，急需官方底价核验、自助评估与防假卡指南（已落库 PAIN-008）";

  const hits = findEntityCandidatesInText(userMessage);
  assert.deepEqual(
    hits.map((h) => [h.kind, h.token]),
    [
      ["notion-code", "PAIN-007"],
      ["notion-code", "PAIN-008"],
    ],
  );

  const mixed = [
    "见 PAIN-007.",
    "无空格已落库Q-016与SKU-001以及OFFER-B2B-STOPBLEED和ACT-12。",
    "保留文件 PAIN-007.md 与调度 CAD-20261015-2nd-brain-daily-sync。",
    "忽略技术词 UTF-8 SHA-256 HTTP-404 TLS-13 USD-4500 T-132 D-086 2026-11-24 real-time end-to-end。",
  ].join(" ");
  const mixedHits = findEntityCandidatesInText(mixed);
  assert.deepEqual(
    mixedHits.filter((h) => h.kind === "notion-code").map((h) => h.token),
    ["PAIN-007", "Q-016", "SKU-001", "OFFER-B2B-STOPBLEED", "ACT-12"],
  );
  assert.deepEqual(
    mixedHits.filter((h) => h.kind === "file-path").map((h) => h.token),
    ["PAIN-007.md"],
  );
  assert.deepEqual(
    mixedHits.filter((h) => h.kind === "cadence-id").map((h) => h.token),
    ["CAD-20261015-2nd-brain-daily-sync"],
  );

  // Disabled switch turns off short-code matching cleanly
  assert.deepEqual(
    findEntityCandidatesInText(userMessage, { enableNotionShortCodes: false }),
    [],
  );

  // Direct extractor handles CJK wrapping and custom workspace prefixes
  assert.equal(extractNotionShortCode("（PAIN-007）"), "PAIN-007");
  assert.equal(extractNotionShortCode("UTF-8"), null);
  assert.equal(extractNotionShortCode("CAD-20261015-foo"), null);
  assert.equal(extractNotionShortCode("DEAL-99", ["DEAL"]), "DEAL-99");
});

test("entity-link 9: discovers Notion code sources, warms cache, queries on demand, and resists transient errors", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-entity-shortcode-test-"));
  try {
    const envFile = path.join(tmpDir, ".env");
    await fs.writeFile(envFile, "NOTION_TOKEN=secret_test_token\n", "utf8");
    const codeSourcesPath = path.join(tmpDir, "notion-code-sources.json");

    const discoveredSources: NotionCodeSource[] = [
      {
        dataSourceId: "246e1b43-2393-8084-a5f9-000b8ecd7b41",
        name: "Context[Database]",
        codeProperty: "Context ID",
        codePropertyType: "rich_text",
        uniqueIdPrefix: null,
        prefixes: ["PAIN", "Q", "AUD"],
        rowCount: 2,
      },
      {
        dataSourceId: "65083639-377b-4adf-af40-8828379f7b50",
        name: "Growth Issues",
        codeProperty: "Item Code",
        codePropertyType: "title",
        uniqueIdPrefix: null,
        prefixes: ["CRC"],
        rowCount: 1,
      },
    ];

    let discoverCalls = 0;
    let queryCalls = 0;
    let failFirstPain009 = true;

    const env: EntityLinkEnv = {
      cacheFilePath: path.join(tmpDir, "entity-cache.json"),
      codeSourcesFilePath: codeSourcesPath,
      notionEnvPaths: [envFile],
      intakeStatePath: path.join(tmpDir, "missing-intake.json"),
      notionSkillCacheDir: path.join(tmpDir, "missing-cache"),
      isNotionAppInstalled: () => true,
      fetchNotionObject: async () => null,
      discoverNotionCodeSources: async () => {
        discoverCalls += 1;
        return {
          sources: discoveredSources,
          seededHits: [
            {
              compactId: "421e1b43239381159950cf48ec2d8aca",
              canonicalId: "421e1b43-2393-8115-9950-cf48ec2d8aca",
              matchedCode: "PAIN-007",
              kind: "notion_page",
              title: "跨境金融开户与低成本海外身份规划存在信息黑箱",
              icon: null,
              url: "https://www.notion.so/421e1b43239381159950cf48ec2d8aca",
              parentLabel: "Context[Database]",
            },
          ],
        };
      },
      queryNotionDataSourceByCode: async (source, code) => {
        queryCalls += 1;
        if (source.name === "Context[Database]" && code === "PAIN-007") {
          return {
            compactId: "421e1b43239381159950cf48ec2d8aca",
            canonicalId: "421e1b43-2393-8115-9950-cf48ec2d8aca",
            matchedCode: "PAIN-007",
            kind: "notion_page",
            title: "跨境金融开户与低成本海外身份规划存在信息黑箱",
            icon: null,
            url: "https://www.notion.so/421e1b43239381159950cf48ec2d8aca",
            parentLabel: "Context[Database]",
          };
        }
        if (source.name === "Context[Database]" && code === "PAIN-008") {
          return {
            compactId: "421e1b43239381de8674ccd2f63744df",
            canonicalId: "421e1b43-2393-81de-8674-ccd2f63744df",
            matchedCode: "PAIN-008",
            kind: "notion_page",
            title: "第三国永居跳板报价不透明",
            icon: null,
            url: "https://www.notion.so/421e1b43239381de8674ccd2f63744df",
            parentLabel: "Context[Database]",
          };
        }
        if (source.name === "Context[Database]" && code === "PAIN-009") {
          if (failFirstPain009) {
            failFirstPain009 = false;
            return {
              compactId: "",
              canonicalId: "",
              matchedCode: "PAIN-009",
              kind: "notion_page",
              title: null,
              icon: null,
              url: null,
              parentLabel: source.name,
              transientError: true,
            };
          }
          return {
            compactId: "421e1b43239381aa1111222233334444",
            canonicalId: "421e1b43-2393-81aa-1111-222233334444",
            matchedCode: "PAIN-009",
            kind: "notion_page",
            title: "Recovered Pain 009",
            icon: null,
            url: "https://www.notion.so/421e1b43239381aa1111222233334444",
            parentLabel: "Context[Database]",
          };
        }
        return null;
      },
      openUrlCommand: async () => {},
      now: () => 1_700_000_000_000,
    };

    // First resolve auto-discovers code sources, warms PAIN-007, and queries PAIN-008
    const res1 = await handleResolveEntityRefs({ tokens: ["PAIN-007", "PAIN-008"] }, env);
    assert.equal(discoverCalls, 1);
    assert.equal(res1.codeSourceCount, 2);
    assert.ok(res1.knownCodePrefixes?.includes("PAIN"));
    assert.ok(res1.knownCodePrefixes?.includes("CRC"));
    assert.equal(res1.results[0]?.kind, "notion_page");
    assert.equal(res1.results[0]?.matchedCode, "PAIN-007");
    assert.equal(res1.results[0]?.compactId, "421e1b43239381159950cf48ec2d8aca");
    assert.equal(res1.results[0]?.parentLabel, "Context[Database]");
    assert.equal(res1.results[1]?.kind, "notion_page");
    assert.equal(res1.results[1]?.matchedCode, "PAIN-008");
    assert.equal(res1.results[1]?.compactId, "421e1b43239381de8674ccd2f63744df");
    assert.equal(res1.results[1]?.source, "notion_code_query");

    // Disk file persisted with zero hardcoded defaults
    const persisted = JSON.parse(await fs.readFile(codeSourcesPath, "utf8"));
    assert.equal(persisted.version, 1);
    assert.equal(persisted.sources.length, 2);

    // Cached repeat call hits memory_cache with 0 extra queries
    const queryBefore = queryCalls;
    const res2 = await handleResolveEntityRefs({ tokens: ["PAIN-007", "PAIN-008"] }, env);
    assert.equal(queryCalls, queryBefore);
    assert.equal(res2.results[0]?.source, "memory_cache");
    assert.equal(res2.results[1]?.source, "memory_cache");

    // Transient error on PAIN-009 is NOT negative-cached; immediate retry recovers
    const transientRes = await handleResolveEntityRefs({ tokens: ["PAIN-009"] }, env);
    assert.equal(transientRes.results[0]?.kind, "not_found");
    const recoveredRes = await handleResolveEntityRefs({ tokens: ["PAIN-009"] }, env);
    assert.equal(recoveredRes.results[0]?.kind, "notion_page");
    assert.equal(recoveredRes.results[0]?.title, "Recovered Pain 009");

    // Management probe & discover_code_sources RPC actions
    const discoverRes = await handleManageEntityLinks({ action: "discover_code_sources" }, env);
    assert.equal(discoverRes.ok, true);
    assert.equal(discoverRes.codeSources?.length, 2);

    const probeRes = await handleManageEntityLinks(
      { action: "probe", sampleText: "已落库 PAIN-007 与 PAIN-008" },
      env,
    );
    assert.equal(probeRes.ok, true);
    assert.equal(probeRes.results.length, 2);
    assert.equal(probeRes.results[0]?.matchedCode, "PAIN-007");
    assert.equal(probeRes.results[1]?.matchedCode, "PAIN-008");
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("entity-link 10: client short-code preferences, tooltip with DB label, and manage-result hydration", () => {
  const store = new Map<string, string>();
  const mockStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
  };

  assert.equal(readEntityLinkPreferences(mockStorage).enableNotionShortCodes, true);
  syncEntityLinkPreferences(
    { enableNotionShortCodes: false, customCodePrefixes: [" deal ", "proj!", "DEAL"] },
    mockStorage,
  );
  const updated = readEntityLinkPreferences(mockStorage);
  assert.equal(updated.enableNotionShortCodes, false);
  assert.deepEqual(updated.customCodePrefixes, ["DEAL", "PROJ"]);

  applyEntityLinkManageResult({
    ok: true,
    action: "discover_code_sources",
    cacheCount: 12,
    notionTokenConfigured: true,
    notionAppInstalled: true,
    cacheFilePath: "/tmp/cache.json",
    codeSourcesFilePath: "/tmp/sources.json",
    codeSources: [
      {
        dataSourceId: "246e1b43-2393-8084-a5f9-000b8ecd7b41",
        name: "Context[Database]",
        codeProperty: "Context ID",
        codePropertyType: "rich_text",
        uniqueIdPrefix: null,
        prefixes: ["PAIN", "Q"],
      },
    ],
    knownCodePrefixes: ["PAIN", "Q", "CUSTOMX"],
    results: [],
    message: "ok",
  });
  const status = getEntityLinkStatus();
  assert.equal(status.serverCodeSources.length, 1);
  assert.ok(status.knownCodePrefixes.includes("CUSTOMX"));
  assert.ok(status.knownCodePrefixes.includes("DEAL"));

  const tip = describeEntityTooltip(
    {
      start: 0,
      end: 8,
      token: "PAIN-007",
      kind: "notion-code",
      compactNotionId: null,
      notionCode: "PAIN-007",
      surroundingText: "（已落库 PAIN-007）",
    },
    {
      token: "PAIN-007",
      canonicalId: "421e1b43-2393-8115-9950-cf48ec2d8aca",
      compactId: "421e1b43239381159950cf48ec2d8aca",
      matchedCode: "PAIN-007",
      kind: "notion_page",
      title: "跨境金融开户与低成本海外身份规划存在信息黑箱",
      parentLabel: "Context[Database]",
      icon: null,
      webUrl: "https://app.notion.com/p/421e1b43239381159950cf48ec2d8aca",
      notionSoUrl: "https://www.notion.so/421e1b43239381159950cf48ec2d8aca",
      desktopUrl: "notion://www.notion.so/421e1b43239381159950cf48ec2d8aca",
      source: "notion_code_query",
      checkedAt: new Date().toISOString(),
    },
    null,
    true,
  );
  assert.match(tip, /Notion 页面（Context\[Database\]）：PAIN-007 · 跨境金融开户/);

  resetEntityLinkPreferences(mockStorage);
  assert.equal(readEntityLinkPreferences(mockStorage).enableNotionShortCodes, true);
  assert.deepEqual(readEntityLinkPreferences(mockStorage).customCodePrefixes, []);
});

test("entity-link 11: recovers from macOS kLSExecutableIncorrectFormat (-10661) via direct app open, lsregister repair, or HTTPS web fallback", async () => {
  const id = "422e1b4323938172a7f4d1f21347b88e";
  const lsErr = new Error(
    `Command failed: /usr/bin/open notion://www.notion.so/${id} No application knows how to open URL notion://www.notion.so/${id} (Error Domain=NSOSStatusErrorDomain Code=-10661 "kLSExecutableIncorrectFormat: No compatible executable was found" UserInfo={_LSLine=1935, _LSFunction=runEvaluator, _LSFile=LSBindingEvaluator.mm, _LSErrorMessage=kLSExecutableIncorrectFormat}).`,
  );

  // Pure helpers
  assert.equal(
    resolveNotionWebFallbackUrl({ rawUrl: `https://www.notion.so/${id}`, compactId: id }),
    `https://www.notion.so/${id}`,
  );
  assert.equal(
    resolveNotionWebFallbackUrl({ rawUrl: `notion://www.notion.so/${id}`, compactId: id }),
    `https://app.notion.com/p/${id}`,
  );
  assert.match(summarizeEntityOpenError(lsErr.message), /kLSExecutableIncorrectFormat -10661/);

  const baseEnv = (overrides: Partial<EntityLinkEnv>): EntityLinkEnv => ({
    cacheFilePath: "/tmp/unused-cache.json",
    notionEnvPaths: [],
    intakeStatePath: "/tmp/unused-intake.json",
    notionSkillCacheDir: "/tmp/unused-dir",
    isNotionAppInstalled: () => true,
    notionAppPath: () => "/Applications/Notion.app",
    fetchNotionObject: async () => null,
    openUrlCommand: async () => {},
    now: () => 1_700_000_000_000,
    ...overrides,
  });

  // Case A: bare `open notion://...` fails with -10661 -> `open -a /Applications/Notion.app` succeeds & schedules lsregister heal
  const directCalls: Array<[string, string]> = [];
  let repairCalls = 0;
  const resDirect = await handleOpenEntityLink(
    { url: `https://www.notion.so/${id}`, target: "auto", entityId: id },
    baseEnv({
      openUrlCommand: async (url) => {
        if (url.startsWith("notion://")) throw lsErr;
      },
      openUrlWithAppCommand: async (appPath, url) => {
        directCalls.push([appPath, url]);
      },
      repairLaunchServicesApp: async () => {
        repairCalls += 1;
        return true;
      },
    }),
  );
  assert.equal(resDirect.ok, true);
  assert.equal(resDirect.openedVia, "server-open-app-direct");
  assert.equal(resDirect.openUrl, `notion://www.notion.so/${id}`);
  assert.deepEqual(directCalls, [["/Applications/Notion.app", `notion://www.notion.so/${id}`]]);
  assert.equal(repairCalls, 1);

  // Case B: bare open & direct open both fail -> `lsregister -f` repairs registration -> retry succeeds
  let repaired = false;
  const resAfterRepair = await handleOpenEntityLink(
    { url: `https://www.notion.so/${id}`, target: "auto", entityId: id },
    baseEnv({
      openUrlCommand: async (url) => {
        if (url.startsWith("notion://") && !repaired) throw lsErr;
      },
      openUrlWithAppCommand: async () => {
        throw new Error("kLSNoExecutableErr -10827");
      },
      repairLaunchServicesApp: async () => {
        repaired = true;
        return true;
      },
    }),
  );
  assert.equal(resAfterRepair.ok, true);
  assert.equal(resAfterRepair.openedVia, "server-open-after-lsregister");
  assert.equal(resAfterRepair.openUrl, `notion://www.notion.so/${id}`);

  // Case C: all desktop attempts fail -> automatic server-side HTTPS web fallback preserving canonical URL
  const openedUrls: string[] = [];
  const resWebFallback = await handleOpenEntityLink(
    { url: `https://www.notion.so/${id}`, target: "auto", entityId: id },
    baseEnv({
      openUrlCommand: async (url) => {
        openedUrls.push(url);
        if (url.startsWith("notion://")) throw lsErr;
      },
      openUrlWithAppCommand: async () => {
        throw lsErr;
      },
      repairLaunchServicesApp: async () => false,
    }),
  );
  assert.equal(resWebFallback.ok, true);
  assert.equal(resWebFallback.openedVia, "server-web-fallback");
  assert.equal(resWebFallback.openUrl, `https://www.notion.so/${id}`);
  assert.equal(resWebFallback.fallbackFrom, `notion://www.notion.so/${id}`);
  assert.match(resWebFallback.fallbackReason ?? "", /kLSExecutableIncorrectFormat -10661/);
  assert.deepEqual(openedUrls, [`notion://www.notion.so/${id}`, `https://www.notion.so/${id}`]);

  // Case D: explicit `notion-app` target + headless daemon where server open also fails -> returns HTTPS URL for client `win.open`
  const resClientFallback = await handleOpenEntityLink(
    { url: `notion://www.notion.so/${id}`, target: "notion-app", entityId: id },
    baseEnv({
      openUrlCommand: async () => {
        throw lsErr;
      },
      openUrlWithAppCommand: async () => {
        throw lsErr;
      },
      repairLaunchServicesApp: async () => false,
    }),
  );
  assert.equal(resClientFallback.ok, false);
  assert.equal(resClientFallback.openedVia, "client-fallback");
  assert.equal(resClientFallback.openUrl, `https://app.notion.com/p/${id}`);
  assert.equal(resClientFallback.fallbackFrom, `notion://www.notion.so/${id}`);

  // Case E: client opener prefers Paseo Electron Aqua IPC (`paseoDesktop.opener.openUrl`) and falls back to `window.open`
  const desktopOpened: string[] = [];
  const winOpened: string[] = [];
  const okDesktop = await openExternalBrowserUrl(
    {
      paseoDesktop: {
        opener: {
          openUrl: async (u: string) => {
            desktopOpened.push(u);
          },
        },
      },
      open: (u: string) => {
        winOpened.push(u);
      },
    },
    `https://www.notion.so/${id}`,
  );
  assert.equal(okDesktop, true);
  assert.deepEqual(desktopOpened, [`https://www.notion.so/${id}`]);
  assert.equal(winOpened.length, 0);

  const okFallbackWin = await openExternalBrowserUrl(
    {
      paseoDesktop: {
        opener: {
          openUrl: async () => {
            throw new Error("IPC unavailable");
          },
        },
      },
      open: (u: string) => {
        winOpened.push(u);
      },
    },
    `https://www.notion.so/${id}`,
  );
  assert.equal(okFallbackWin, true);
  assert.deepEqual(winOpened, [`https://www.notion.so/${id}`]);
  assert.equal(await openExternalBrowserUrl({}, `notion://www.notion.so/${id}`), false);
});

test("entity-link 12: extracts GitHub owner/repo slugs in plain text and inline code with strict negative guards", () => {
  const sample = [
    "1. devdotfast/whiteboard（YC W26，MIT，3,567 星）",
    "2. microsoft/TokenEconomizer（MIT，8,069 星）",
    "3. crazzybot/folio（MIT，Reddit r/SpecDrivenDevelopment）与 Trunks820/grow-loop（MIT）",
    "5. 2025Emma/vibe-coding-cn（MIT，23,228 星）",
    "Also see getpaseo/paseo#10248, facebook/react, and github.com/anthropics/claude-code.",
    "Non-repos: client/entity-link-web.ts, src/index, application/json, text/html, HTTP/1.1, CI/CD, UI/UX, 2026/11, 24/7, @getpaseo/plugin, a/b/c, /tmp/demo.",
  ].join("\n");

  const candidates = findEntityCandidatesInText(sample);
  const ghTokens = candidates.filter((c) => c.kind === "github-repo").map((c) => c.token);
  assert.deepEqual(ghTokens, [
    "devdotfast/whiteboard",
    "microsoft/TokenEconomizer",
    "crazzybot/folio",
    "Trunks820/grow-loop",
    "2025Emma/vibe-coding-cn",
    "getpaseo/paseo#10248",
    "facebook/react",
  ]);

  // Bare github.com URL is captured as bare-web-url, not double-captured as github-repo
  assert.ok(
    candidates.some((c) => c.kind === "bare-web-url" && c.token === "github.com/anthropics/claude-code"),
  );

  // Direct inline code extraction & URL generation (including dotted repo names like next.js)
  assert.deepEqual(extractGitHubRepoSlug("microsoft/TokenEconomizer"), {
    slug: "microsoft/TokenEconomizer",
    owner: "microsoft",
    repo: "TokenEconomizer",
    issueNumber: null,
    url: "https://github.com/microsoft/TokenEconomizer",
  });
  assert.equal(extractGitHubRepoSlug("vercel/next.js")?.url, "https://github.com/vercel/next.js");
  assert.equal(buildGitHubRepoUrl("getpaseo/paseo#10248"), "https://github.com/getpaseo/paseo/issues/10248");

  // Strict negative guards
  for (const nonRepo of [
    "r/SpecDrivenDevelopment",
    "client/entity-link-web.ts",
    "src/index",
    "application/json",
    "text/html",
    "HTTP/1.1",
    "CI/CD",
    "UI/UX",
    "2026/11",
    "24/7",
    "@getpaseo/plugin",
    "a/b/c",
    "/tmp/demo",
    "docs/architecture.md",
  ]) {
    assert.equal(extractGitHubRepoSlug(nonRepo), null, `should reject ${nonRepo}`);
  }

  // Preference toggle disables GitHub repo detection cleanly
  const disabled = findEntityCandidatesInText("microsoft/TokenEconomizer", {
    enableGitHubRepoLinks: false,
  });
  assert.equal(disabled.filter((c) => c.kind === "github-repo").length, 0);

  // Localized tooltip
  const zhTip = describeEntityTooltip(
    {
      start: 0,
      end: 25,
      token: "microsoft/TokenEconomizer",
      kind: "github-repo",
      compactNotionId: null,
      surroundingText: "microsoft/TokenEconomizer",
    },
    null,
    null,
    true,
  );
  assert.match(zhTip, /GitHub 仓库：https:\/\/github\.com\/microsoft\/TokenEconomizer/);
});

test("entity-link 13: rejects real-world GitHub false positives and bare framework product names", () => {
  // Asset directories and AI gateway model IDs
  const assetAndModelFalsePositives = [
    "01-characters/mascot-alpha",
    "a6api/nano-banana-pro",
    "a6api/nano-banana-2.1",
    "00-style-bibles/pastel-cartoon-two-panel",
    "05-templates/virtual-ip-two-panel-carousel",
  ];
  // 33-thread corpus false positives (git refs, local .js files, Notion code pairs, prose/unit/medical pairs)
  const corpusFalsePositives = [
    "origin/main",
    "upstream/main",
    "feat/notion-connector",
    "feat/i18n-foundation",
    "fix/9487-workspace-realpath-and-project-icon-cache",
    "fix/10755-antigravity-system-message-leak",
    "functions/_middleware.js",
    "ops/status",
    "mailboxes/warmup",
    "Q-024/Q-025",
    "PAIN-007/PAIN-008",
    "RED/GREEN",
    "file/API",
    "Behavior/contract",
    "workaround/suppression",
    "code/lint",
    "rung/level",
    "EN/ZH",
    "GSC/IndexNow",
    "TBT/CLS",
    "FB/IG",
    "CLI/API",
    "verify/fix",
    "command/check",
    "XLR/TRS",
    "PDF/PPTX",
    "HTML/TSX",
    "SVG/HTML",
    "Auth/D1",
    "SQLite/D1",
    "D1/R2",
    "OG/Twitter",
    "BYOK/API",
    "CPL/CPA",
    "CPA/ROAS",
    "ROAS/CPA",
    "Shopping/PMax",
    "GTM/gtag",
    "TVC/Ads",
    "Role/Group",
    "Creator/Podcast",
    "Wave-0/Recipe",
    "Recurring/Spintax",
    "skill/repo",
    "external/fork",
    "access/credentials",
    "30M/yr",
    "4xx/5xx",
    "12-01/12-02",
    "5ml/6ml",
    "L5/S1",
    "antigravity/gemini-4-pro",
    "openrouter/auto",
    "siliconflow/SenseVoiceSmall",
  ];
  for (const fp of [...assetAndModelFalsePositives, ...corpusFalsePositives]) {
    assert.equal(extractGitHubRepoSlug(fp), null, `expected pre-filter rejection for ${fp}`);
  }

  // Required true positives MUST still pass Stage 1 into Stage 2 server verification
  const requiredTruePositives = [
    "getpaseo/paseo",
    "getpaseo/paseo#10248",
    "getpaseo/paseo#11455",
    "getpaseo/paseo#11610",
    "microsoft/TokenEconomizer",
    "example-org/studio-app",
    "example-org/studio-app#434",
    "example-org/workflow-kit#124",
    "vecyang1/paseo-powerpack",
    "acme-org/workflow-kit",
    "acme-org/paseo-fork",
    "acme-org/private-hub",
    "acme-org/private-pipeline",
    "acme-org/private-studio",
    "acme-org/private-vault",
    "acme-org/private-crm",
    "vercel/next.js",
    "devdotfast/whiteboard",
    "crazzybot/folio",
    "Trunks820/grow-loop",
    "2025Emma/vibe-coding-cn",
    "facebook/react",
  ];
  for (const tp of requiredTruePositives) {
    assert.ok(extractGitHubRepoSlug(tp), `expected true positive candidate ${tp}`);
  }

  // Bare framework/runtime product names must NOT trigger plain-text file lookups,
  // while explicit paths or line-suffixed references still resolve as files.
  const proseWithFrameworks =
    "Prioritize Next.js and Node.js with Vue.js or Bun.sh, then edit ./next.js, src/node.js, and team_notes.md.";
  const fileCandidates = findEntityCandidatesInText(proseWithFrameworks)
    .filter((c) => c.kind === "file-path")
    .map((c) => c.token);
  assert.deepEqual(fileCandidates, ["./next.js", "src/node.js", "team_notes.md"]);
});

test("entity-link 14: server GitHub verification enforces local-path precedence, git remotes, private repo auth, negative cache, and transient retry", async () => {
  resetGitHubResolverState();
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-entity-gh-verify-"));
  try {
    // 1. Create a workspace with a local directory `wi-web-kit/url-state` AND a `.git/config` pointing to a private repo
    const wsDir = path.join(tmpDir, "workspace-a");
    await fs.mkdir(path.join(wsDir, "wi-web-kit", "url-state"), { recursive: true });
    await fs.mkdir(path.join(wsDir, ".git"), { recursive: true });
    await fs.writeFile(
      path.join(wsDir, ".git", "config"),
      [
        '[remote "origin"]',
        `\turl = ${["git", "github.com:acme-org/private-vault.git"].join("@")}`,
        '[remote "upstream"]',
        "\turl = https://github.com/getpaseo/paseo.git",
      ].join("\n"),
      "utf8",
    );

    // Pure git-config parser test
    assert.deepEqual(
      extractGitHubRemotesFromGitConfig(
        `url = ${["git", "github.com:vecyang1/paseo-powerpack.git"].join("@")}\nurl = https://github.com/example-org/studio-app`,
      ),
      ["vecyang1/paseo-powerpack", "example-org/studio-app"],
    );

    let apiCalls = 0;
    let ghTokenValue: string | null = null;
    let transientOnce = true;

    const env: EntityLinkEnv = {
      cacheFilePath: path.join(tmpDir, "entity-cache.json"),
      notionEnvPaths: [],
      intakeStatePath: path.join(tmpDir, "missing-intake.json"),
      notionSkillCacheDir: path.join(tmpDir, "missing-cache"),
      isNotionAppInstalled: () => false,
      fetchNotionObject: async () => null,
      resolveGitHubToken: async () => ghTokenValue,
      listWorkspaceDirs: async () => [wsDir],
      fetchGitHubRepo: async (owner, repo, tok) => {
        apiCalls += 1;
        const key = `${owner.toLowerCase()}/${repo.toLowerCase()}`;
        if (key === "microsoft/tokeneconomizer") {
          return {
            fullName: "microsoft/TokenEconomizer",
            htmlUrl: "https://github.com/microsoft/TokenEconomizer",
            description: "Token cost optimizer",
            isPrivate: false,
            stars: 8069,
            language: "TypeScript",
          };
        }
        if (key === "acme-org/private-pipeline") {
          // Simulates real GitHub behavior: 404 when unauthenticated, 200 when authenticated
          if (!tok) return null;
          return {
            fullName: "acme-org/private-pipeline",
            htmlUrl: "https://github.com/acme-org/private-pipeline",
            description: "Private content pipeline",
            isPrivate: true,
            stars: 0,
            language: "Python",
          };
        }
        if (key === "example-org/studio-app") {
          if (transientOnce) {
            transientOnce = false;
            return {
              fullName: "",
              htmlUrl: "",
              description: null,
              isPrivate: false,
              stars: null,
              language: null,
              transientError: true,
            };
          }
          return {
            fullName: "example-org/studio-app",
            htmlUrl: "https://github.com/example-org/studio-app",
            description: "AI video studio",
            isPrivate: false,
            stars: 1200,
            language: "TypeScript",
          };
        }
        // Non-existent model IDs under real orgs (`openai/gpt-5`, `google/gemini-2.5-pro`, `anthropic/claude-sonnet-4`) -> 404
        return null;
      },
      openUrlCommand: async () => {},
      now: () => 1_700_000_000_000,
    };

    const res1 = await handleResolveEntityRefs(
      {
        tokens: [
          "wi-web-kit/url-state",
          "acme-org/private-vault",
          "getpaseo/paseo#10248",
          "microsoft/TokenEconomizer",
          "openai/gpt-5",
          "google/gemini-2.5-pro",
          "acme-org/private-pipeline",
          "example-org/studio-app#434",
        ],
        workspaceRoot: wsDir,
      },
      env,
    );
    assert.equal(res1.ok, true);
    assert.equal(res1.githubTokenConfigured, false);
    const byTok = new Map(res1.results.map((r) => [r.token, r]));

    // Local workspace directory takes precedence over GitHub
    assert.equal(byTok.get("wi-web-kit/url-state")?.kind, "not_found");
    assert.equal(byTok.get("wi-web-kit/url-state")?.source, "local_path_excluded");

    // Local git remotes resolve with 0 network (including private repos and #issue links!)
    assert.equal(byTok.get("acme-org/private-vault")?.kind, "github_repo");
    assert.equal(byTok.get("acme-org/private-vault")?.source, "local_git_remote");
    assert.equal(byTok.get("getpaseo/paseo#10248")?.kind, "github_repo");
    assert.equal(byTok.get("getpaseo/paseo#10248")?.source, "local_git_remote");
    assert.equal(byTok.get("getpaseo/paseo#10248")?.webUrl, "https://github.com/getpaseo/paseo/issues/10248");

    // Public repo verified via API
    assert.equal(byTok.get("microsoft/TokenEconomizer")?.kind, "github_repo");
    assert.equal(byTok.get("microsoft/TokenEconomizer")?.source, "github_api");
    assert.equal(byTok.get("microsoft/TokenEconomizer")?.githubStars, 8069);

    // Non-existent model IDs under real GitHub orgs rejected via 404
    assert.equal(byTok.get("openai/gpt-5")?.kind, "not_found");
    assert.equal(byTok.get("google/gemini-2.5-pro")?.kind, "not_found");

    // Private repo unauthed -> 404 temporarily, transient rate-limit on Toonflow -> not poisoned
    assert.equal(byTok.get("acme-org/private-pipeline")?.kind, "not_found");
    assert.equal(byTok.get("example-org/studio-app#434")?.kind, "not_found");

    const callsAfterFirst = apiCalls;

    // Second call with another issue on cached repo + cached 404 hits memory cache (0 new API calls)
    const resCached = await handleResolveEntityRefs(
      {
        tokens: ["getpaseo/paseo#11610", "microsoft/TokenEconomizer"],
        workspaceRoot: wsDir,
      },
      env,
    );
    assert.equal(apiCalls, callsAfterFirst);
    assert.equal(resCached.results[0]?.kind, "github_repo");
    assert.equal(resCached.results[0]?.source, "memory_cache");
    assert.equal(resCached.results[0]?.webUrl, "https://github.com/getpaseo/paseo/issues/11610");

    // Now simulate authenticated `gh` token: unauthed negative cache entry upgrades immediately,
    // AND transient error on example-org/studio-app recovers immediately!
    ghTokenValue = "test-authenticated-token";
    const resAuthed = await handleResolveEntityRefs(
      {
        tokens: ["acme-org/private-pipeline", "example-org/studio-app#434"],
        workspaceRoot: wsDir,
      },
      env,
    );
    assert.equal(resAuthed.githubTokenConfigured, true);
    assert.equal(resAuthed.results[0]?.kind, "github_repo");
    assert.equal(resAuthed.results[0]?.githubPrivate, true);
    assert.equal(resAuthed.results[1]?.kind, "github_repo");
    assert.equal(
      resAuthed.results[1]?.webUrl,
      "https://github.com/example-org/studio-app/issues/434",
    );

    // GitHub-only batches must NOT emit default-only `knownCodePrefixes` / `codeSourceCount: 0`
    // that would wipe discovered custom Notion code prefixes on the client.
    assert.equal(resCached.knownCodePrefixes, undefined);
    assert.equal(resCached.codeSourceCount, undefined);

    // Manage probe includes verified GitHub repos and rejects pre-filtered false positives
    const probe = await handleManageEntityLinks(
      {
        action: "probe",
        sampleText: "检查 01-characters/mascot-alpha 与 a6api/nano-banana-pro 和 microsoft/TokenEconomizer",
        workspaceRoot: wsDir,
      },
      env,
    );
    assert.equal(probe.ok, true);
    assert.equal(probe.githubTokenConfigured, true);
    assert.equal(probe.results.length, 1);
    assert.equal(probe.results[0]?.canonicalId, "microsoft/TokenEconomizer");
    assert.equal(githubRepoCacheKey("Microsoft", "TokenEconomizer"), "gh:microsoft/tokeneconomizer");
  } finally {
    resetGitHubResolverState();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("entity-link 15: Notion not_found never overridden by prose, verified GitHub tooltips, and conversation:// never invokes OS open", async () => {
  const md5Token = "90448e8f5d2a4eeaf483192b56549444";
  const genericProseCandidate = {
    start: 0,
    end: 32,
    token: md5Token,
    kind: "notion-id" as const,
    compactNotionId: md5Token,
    surroundingText: `页面笔记数据库复盘 ${md5Token}`,
  };
  const explicitNotionCandidate = {
    ...genericProseCandidate,
    surroundingText: `新建 Notion 人物卡 ${md5Token}`,
  };
  const notFoundRes = {
    token: md5Token,
    canonicalId: null,
    compactId: md5Token,
    kind: "not_found" as const,
    title: null,
    parentLabel: null,
    icon: null,
    webUrl: null,
    notionSoUrl: null,
    desktopUrl: null,
    source: "not_found" as const,
    checkedAt: new Date().toISOString(),
  };

  // Generic words (页面/笔记/数据库/复盘) NEVER trigger Notion fallback context
  assert.equal(hasNotionSurroundingContext(genericProseCandidate.surroundingText), false);
  assert.equal(hasNotionSurroundingContext(explicitNotionCandidate.surroundingText), true);

  // Authoritative Notion API `not_found` (notionTokenConfigured=true) is NEVER overridden even next to "Notion 人物卡"
  assert.equal(shouldHighlightPlainTextNotionId(explicitNotionCandidate, notFoundRes, true), false);
  assert.equal(shouldHighlightPlainTextNotionId(explicitNotionCandidate, null, true), false);
  // Offline fallback (notionTokenConfigured=false) allows explicit Notion phrasing, still rejects generic prose
  assert.equal(shouldHighlightPlainTextNotionId(explicitNotionCandidate, null, false), true);
  assert.equal(shouldHighlightPlainTextNotionId(genericProseCandidate, null, false), false);

  // Verified GitHub tooltip includes canonical name, stats, and description with zero emojis
  const verifiedGh = {
    token: "microsoft/TokenEconomizer",
    canonicalId: "microsoft/TokenEconomizer",
    compactId: null,
    kind: "github_repo" as const,
    title: "Token cost optimizer",
    parentLabel: "TypeScript · 8,069 stars",
    icon: null,
    webUrl: "https://github.com/microsoft/TokenEconomizer",
    notionSoUrl: null,
    desktopUrl: null,
    githubPrivate: false,
    githubStars: 8069,
    githubLanguage: "TypeScript",
    source: "github_api" as const,
    checkedAt: new Date().toISOString(),
  };
  assert.equal(isVerifiedGitHubRepoResolution(verifiedGh), true);
  assert.equal(isVerifiedGitHubRepoResolution(notFoundRes), false);
  const tip = describeEntityTooltip(
    {
      start: 0,
      end: 25,
      token: "microsoft/TokenEconomizer",
      kind: "github-repo",
      compactNotionId: null,
      surroundingText: "microsoft/TokenEconomizer",
    },
    verifiedGh,
    null,
    true,
  );
  assert.match(tip, /GitHub 仓库：microsoft\/TokenEconomizer（TypeScript · 8,069 stars）/);
  assert.match(tip, /Token cost optimizer/);

  // Unresolved `conversation://` URI must NOT invoke macOS `/usr/bin/open`
  const osOpened: string[] = [];
  const convRes = await handleOpenEntityLink(
    { url: "conversation://63fe72d3-8d3e-4549-b85d-452bee816e9f" },
    {
      cacheFilePath: "/tmp/unused-cache.json",
      notionEnvPaths: [],
      intakeStatePath: "/tmp/unused-intake.json",
      notionSkillCacheDir: "/tmp/unused-dir",
      isNotionAppInstalled: () => false,
      fetchNotionObject: async () => null,
      openUrlCommand: async (url) => {
        osOpened.push(url);
      },
      now: () => 1_700_000_000_000,
    },
  );
  assert.equal(convRes.ok, false);
  assert.equal(convRes.openedVia, "error");
  assert.equal(osOpened.length, 0);

  // Self-test routes GitHub slugs through server verification and separates githubResults
  const selfTest = await runEntityLinkSelfTest(
    "检查 01-characters/mascot-alpha 与 microsoft/TokenEconomizer 与 openai/gpt-5",
    {
      client: {
        resolveEntities: async ({ tokens }) => ({
          ok: true,
          results: tokens.map((tok) =>
            tok === "microsoft/TokenEconomizer"
              ? verifiedGh
              : {
                  ...notFoundRes,
                  token: tok,
                  compactId: null,
                },
          ),
          cacheCount: 2,
          notionTokenConfigured: true,
          notionAppInstalled: true,
          githubTokenConfigured: true,
          githubCacheCount: 2,
          durationMs: 5,
        }),
        openEntityLink: async () => ({
          ok: true,
          openUrl: "",
          openedVia: "dry-run",
          notionAppInstalled: true,
          message: "ok",
        }),
      },
    },
  );
  assert.equal(selfTest.ok, true);
  assert.equal(selfTest.candidatesDetected, 2);
  assert.equal(selfTest.githubResults.length, 2);
  assert.equal(selfTest.githubResults.filter((g) => g.kind === "github_repo").length, 1);
});

test("entity-link 16: ast-grep rules flag unverified GitHub pill assign & Notion not_found override (RED) and pass repo (GREEN)", () => {
  const root = path.join(import.meta.dirname, "..");
  const rulePath = path.join(root, "rules", "ast-grep", "ts-no-unverified-entity-links.yml");
  assert.ok(fsSync.existsSync(rulePath), `missing ast-grep rule: ${rulePath}`);
  const ruleText = fsSync.readFileSync(rulePath, "utf8");
  assert.match(ruleText, /id:\s*ts-no-unverified-github-pill/);
  assert.match(ruleText, /id:\s*ts-no-notion-not-found-context-override/);

  const astGrepBin =
    ["/opt/homebrew/bin/ast-grep", "/usr/local/bin/ast-grep"].find((p) => fsSync.existsSync(p)) ??
    "ast-grep";
  const versionProbe = spawnSync(astGrepBin, ["--version"], { encoding: "utf8" });
  const hasAstGrep =
    versionProbe.error == null && versionProbe.status === 0;

  if (!hasAstGrep) {
    // Portable fallback when global ast-grep CLI is absent (e.g. minimal Linux CI runners):
    // still enforce both forbidden patterns across client/*.ts{,x} (RED/GREEN verified).
    const unverifiedPillRe = /setAttribute\s*\(\s*GITHUB_REPO_PILL_ATTR\s*,\s*(?:ghRepo\.slug|ghRepo\.canonicalSlug)\s*\)/;
    const notionNotFoundOverrideRe =
      /\(\s*![A-Za-z_$][\w$]*\s*\|\|\s*[A-Za-z_$][\w$]*\.kind\s*===\s*["']not_found["']\s*\)\s*&&\s*hasNotionSurroundingContext\s*\(/;
    const badSnippet = [
      "code.setAttribute(GITHUB_REPO_PILL_ATTR, ghRepo.slug);",
      "const contextMatch = (!notionRes || notionRes.kind === 'not_found') && hasNotionSurroundingContext(surrounding);",
    ].join("\n");
    assert.match(badSnippet, unverifiedPillRe);
    assert.match(badSnippet, notionNotFoundOverrideRe);

    const clientDir = path.join(root, "client");
    for (const entry of fsSync.readdirSync(clientDir)) {
      if (!/\.(?:ts|tsx)$/.test(entry)) continue;
      const src = fsSync.readFileSync(path.join(clientDir, entry), "utf8");
      assert.doesNotMatch(src, unverifiedPillRe, `unverified GitHub pill assignment in client/${entry}`);
      assert.doesNotMatch(src, notionNotFoundOverrideRe, `Notion not_found override in client/${entry}`);
    }
    return;
  }

  const scanRule = (targetRelPaths: string[], cwd: string) => {
    const res = spawnSync(astGrepBin, ["scan", "--rule", rulePath, "--json", ...targetRelPaths], {
      cwd,
      encoding: "utf8",
    });
    assert.ok(
      res.error == null && (res.status === 0 || res.status === 1),
      `INCONCLUSIVE: ast-grep failed (status=${res.status}, err=${res.error?.message ?? res.stderr})`,
    );
    const hits = JSON.parse(res.stdout || "[]") as Array<{ ruleId?: string }>;
    return { status: res.status, hits };
  };

  const tmpDir = fsSync.mkdtempSync(path.join(os.tmpdir(), "paseo-entity-rules-"));
  const tmpClientDir = path.join(tmpDir, "client");
  fsSync.mkdirSync(tmpClientDir, { recursive: true });
  try {
    // RED: unverified GitHub pill + Notion not_found prose override
    fsSync.writeFileSync(
      path.join(tmpClientDir, "bad-entity-link.ts"),
      [
        "export function bad(code: HTMLElement, ghRepo: { slug: string }, notionRes: { kind: string } | null, surrounding: string) {",
        "  code.setAttribute(GITHUB_REPO_PILL_ATTR, ghRepo.slug);",
        "  const contextMatch = (!notionRes || notionRes.kind === 'not_found') && hasNotionSurroundingContext(surrounding);",
        "  return contextMatch;",
        "}",
      ].join("\n"),
    );
    const red = scanRule(["client/bad-entity-link.ts"], tmpDir);
    const redIds = new Set(red.hits.map((h) => h.ruleId));
    assert.ok(redIds.has("ts-no-unverified-github-pill"), "must flag unverified GITHUB_REPO_PILL_ATTR");
    assert.ok(redIds.has("ts-no-notion-not-found-context-override"), "must flag not_found context override");

    // GREEN: real repo client directory passes cleanly
    const green = scanRule(["client"], root);
    assert.equal(green.hits.length, 0, `expected 0 violations in repo client/, got ${JSON.stringify(green.hits)}`);
  } finally {
    fsSync.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("entity-link 17: pill removers clear CHECKED_ATTR & title for toggle OFF->ON and GitHub-only probes preserve custom Notion prefixes", async () => {
  // 1. Pill removal clears CHECKED_ATTR & title across all 3 pill kinds so toggling OFF->ON re-stamps cleanly
  const makeFakeCode = (attrs: Record<string, string>) => {
    const map = new Map<string, string>(Object.entries(attrs));
    const removedProps: string[] = [];
    return {
      map,
      removedProps,
      hasAttribute: (k: string) => map.has(k),
      getAttribute: (k: string) => map.get(k) ?? null,
      removeAttribute: (k: string) => {
        map.delete(k);
      },
      style: {
        removeProperty: (k: string) => {
          removedProps.push(k);
        },
      },
    };
  };

  for (const [kind, pillAttr, metaAttr, testId] of [
    ["github", GITHUB_REPO_PILL_ATTR, "data-vec-github-repo-meta", "paseo-finder-inline-github-pill-getpaseo/paseo"],
    ["notion", NOTION_PILL_ATTR, "data-vec-notion-meta", "paseo-finder-inline-notion-pill-PAIN-007"],
    ["cadence", CADENCE_PILL_ATTR, "data-vec-cadence-meta", "paseo-finder-inline-cadence-pill-CAD-20261015-test"],
  ] as const) {
    const el = makeFakeCode({
      [pillAttr]: "val",
      [metaAttr]: "· meta",
      "data-vec-notion-checked": "sig-1",
      role: "link",
      tabindex: "0",
      title: "stale tooltip",
      "data-testid": testId,
    });
    assert.equal(clearInlineEntityPill(el, kind), true);
    assert.equal(el.hasAttribute(pillAttr), false);
    assert.equal(el.hasAttribute(metaAttr), false);
    assert.equal(el.hasAttribute("data-vec-notion-checked"), false, `${kind} must clear CHECKED_ATTR`);
    assert.equal(el.hasAttribute("title"), false, `${kind} must clear stale title`);
    assert.equal(el.hasAttribute("role"), false);
    assert.equal(el.hasAttribute("tabindex"), false);
    assert.equal(el.hasAttribute("data-testid"), false);
    assert.deepEqual(el.removedProps, ["--vec-notion-dot"]);
  }

  // 2. GitHub-only probe response (omitting knownCodePrefixes) must preserve previously hydrated custom prefixes
  applyEntityLinkManageResult({
    ok: true,
    action: "discover_code_sources",
    cacheCount: 1,
    notionTokenConfigured: true,
    notionAppInstalled: true,
    cacheFilePath: "/tmp/cache.json",
    codeSources: [],
    knownCodePrefixes: ["PAIN", "CUSTX"],
    results: [],
    message: "ok",
  });
  assert.ok(getEntityLinkStatus().knownCodePrefixes.includes("CUSTX"));

  await runEntityLinkSelfTest("microsoft/TokenEconomizer", {
    client: {
      resolveEntities: async () => ({
        ok: true,
        results: [
          {
            token: "microsoft/TokenEconomizer",
            canonicalId: "microsoft/TokenEconomizer",
            compactId: null,
            kind: "github_repo",
            title: "Token optimizer",
            parentLabel: "Python · 8,311 stars",
            icon: null,
            webUrl: "https://github.com/microsoft/TokenEconomizer",
            notionSoUrl: null,
            desktopUrl: null,
            source: "github_api",
            checkedAt: new Date().toISOString(),
          },
        ],
        cacheCount: 2,
        notionTokenConfigured: true,
        notionAppInstalled: true,
        githubTokenConfigured: true,
        githubCacheCount: 1,
        durationMs: 4,
      }),
      openEntityLink: async () => ({
        ok: true,
        openUrl: "",
        openedVia: "dry-run",
        notionAppInstalled: true,
        message: "ok",
      }),
    },
  });
  assert.ok(
    getEntityLinkStatus().knownCodePrefixes.includes("CUSTX"),
    "GitHub-only self-test must preserve discovered custom Notion prefixes",
  );
});
