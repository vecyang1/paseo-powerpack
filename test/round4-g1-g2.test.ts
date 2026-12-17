import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import {
  installCommitOriginPills,
  type CommitOriginWebClient,
} from "../client/commit-origin-web";
import {
  installEntityLinkEnhancer,
  type EntityLinkWebClient,
} from "../client/entity-link-web";
import {
  decorateSchedulesDomOnDocument,
  type MinimalScheduleDomDocument,
} from "../client/schedule-runs-web";
import type { ScheduleRunsSummary } from "../shared/schedule-runs-contracts";

type ScheduleRunsSummaryItem = ScheduleRunsSummary;
import {
  installDesktopSubagentsTreeEnhancer,
  type SubagentsTreeWebClient,
} from "../client/subagents-tree-web";
import {
  CADENCE_PILL_V2_ATTR,
  CADENCE_PILL_V2_TESTID_PREFIX,
  COMMIT_PILL_V2_ATTR,
  COMMIT_PILL_V2_TESTID_PREFIX,
  GITHUB_REPO_PILL_V2_ATTR,
  GITHUB_REPO_PILL_V2_TESTID_PREFIX,
  LEGACY_WORKSPACE_HEADER_CADENCE_BADGE_PREFIX,
  NOTION_PILL_V2_ATTR,
  NOTION_PILL_V2_TESTID_PREFIX,
  WORKSPACE_HEADER_CADENCE_BADGE_PREFIX,
} from "../shared/legacy-coexistence-dom";
import {
  LEGACY_CALLOUT_OPEN_ROOT_TESTID,
  LEGACY_INLINE_CHIP_TESTID,
  LEGACY_LEFT_SIDEBAR_BLOCK_TESTID,
  LEGACY_NATIVE_PILL_DONE_DOT_TESTID,
} from "../shared/subagents-tree-dom";
import {
  isElementVisiblyShown,
  makeR3Env,
  makeSampleTree,
  R3Event,
  resolveLegacy900Dir,
  sleep,
  waitUntil,
  withR3Globals,
} from "./round3-review-fixes.test.ts";

// ===========================================================================
// R4-G1-1: Orphaned 51dd19be inline chip stays hidden locally, but remote
// session's legacy inline chip stays visible; React element reuse clears mark.
// ===========================================================================

test("R4-G1-inline-chip: upgrade orphan chip hides locally while remote session legacy chip stays visible and reused element clears mark", async () => {
  const env = makeR3Env("/workspaces/ws-alpha/agents/agent-alpha");

  const list = env.doc.createElement("div");
  const rowA = env.doc.createElement("div");
  rowA.setAttribute("data-testid", "sidebar-workspace-row-local:ws-alpha");
  rowA.setAttribute("aria-selected", "true");
  const rowR = env.doc.createElement("div");
  rowR.setAttribute("data-testid", "sidebar-workspace-row-srv_r:ws-remote");
  const orphan51Block = env.doc.createElement("div");
  orphan51Block.className = "pff-tree-block";
  orphan51Block.setAttribute("data-testid", LEGACY_LEFT_SIDEBAR_BLOCK_TESTID);
  orphan51Block.setAttribute("data-paseo-finder-injected", "true");
  list.appendChild(rowA);
  list.appendChild(orphan51Block);
  list.appendChild(rowR);

  const view = env.doc.createElement("div");
  const badgeLocal = env.doc.createElement("div");
  badgeLocal.setAttribute("data-testid", "tool-call-badge");
  const orphanChipLocal = env.doc.createElement("span");
  orphanChipLocal.setAttribute("data-testid", LEGACY_INLINE_CHIP_TESTID);
  orphanChipLocal.setAttribute("data-paseo-finder-subagent-cid", "sub-local-1");
  orphanChipLocal.textContent = "Timer (60s) · Running";
  badgeLocal.appendChild(orphanChipLocal);
  view.appendChild(badgeLocal);

  env.doc.body.appendChild(list);
  env.doc.body.appendChild(view);

  const tree = makeSampleTree();
  const client: SubagentsTreeWebClient = {
    getLocale: () => "en",
    call: (async () => ({ ok: true, action: "tree", trees: [tree] })) as unknown as SubagentsTreeWebClient["call"],
  };

  await withR3Globals(env, async () => {
    const dispose = installDesktopSubagentsTreeEnhancer(client);
    try {
      // 1. Local session after 51dd19be upgrade: orphaned chip is hidden
      assert.equal(orphan51Block.isConnected, false, "51dd19be block swept");
      assert.equal(
        isElementVisiblyShown(env.doc, orphanChipLocal),
        false,
        "local orphaned 51dd19be inline chip must stay hidden",
      );

      // 2. Switch to a remote session where new copy has NO tree data and remote legacy copy mounts its own chip
      env.win.location.pathname = "/workspaces/ws-remote/agents/agent-remote";
      rowA.setAttribute("aria-selected", "false");
      rowR.setAttribute("aria-selected", "true");
      const badgeRemote = env.doc.createElement("div");
      badgeRemote.setAttribute("data-testid", "tool-call-badge");
      const remoteLegacyChip = env.doc.createElement("span");
      remoteLegacyChip.setAttribute("data-testid", LEGACY_INLINE_CHIP_TESTID);
      remoteLegacyChip.setAttribute("data-paseo-finder-subagent-cid", "sub-remote-1");
      remoteLegacyChip.textContent = "Timer (30s) · Running";
      badgeRemote.appendChild(remoteLegacyChip);
      view.appendChild(badgeRemote);

      env.win.dispatchEvent(new R3Event("popstate") as unknown as Event);
      await sleep(120);

      assert.equal(
        isElementVisiblyShown(env.doc, orphanChipLocal),
        false,
        "original marked local orphan chip must remain hidden",
      );
      assert.equal(
        isElementVisiblyShown(env.doc, remoteLegacyChip),
        true,
        "G1: remote session's legacy inline chip (unmarked) MUST remain visible",
      );

      // 3. React reuses the previously marked element for a different session/content -> mark clears and element becomes visible
      orphanChipLocal.setAttribute("data-paseo-finder-subagent-cid", "sub-remote-reused");
      orphanChipLocal.textContent = "Task (reused) · Done";
      env.win.dispatchEvent(new R3Event("popstate") as unknown as Event);
      await waitUntil(() => isElementVisiblyShown(env.doc, orphanChipLocal), 2_000);
      assert.equal(
        isElementVisiblyShown(env.doc, orphanChipLocal),
        true,
        "G1: when an element is reused with different content, orphan mark must clear",
      );
    } finally {
      dispose();
    }
  });
});

// ===========================================================================
// R4-G1-2: Orphaned 51dd19be callout "main session" button hides locally,
// while remote sub-session's legacy button stays visible; reuse clears mark.
// ===========================================================================

test("R4-G1-callout-open-root: upgrade orphan button hides locally while remote sub-session legacy button stays visible and reused element clears mark", async () => {
  const env = makeR3Env("/workspaces/ws-alpha/agents/agent-alpha");

  const list = env.doc.createElement("div");
  const rowA = env.doc.createElement("div");
  rowA.setAttribute("data-testid", "sidebar-workspace-row-local:ws-alpha");
  rowA.setAttribute("aria-selected", "true");
  const orphan51Block = env.doc.createElement("div");
  orphan51Block.className = "pff-tree-block";
  orphan51Block.setAttribute("data-testid", LEGACY_LEFT_SIDEBAR_BLOCK_TESTID);
  orphan51Block.setAttribute("data-paseo-finder-injected", "true");
  list.appendChild(rowA);
  list.appendChild(orphan51Block);

  const localCallout = env.doc.createElement("div");
  localCallout.setAttribute("data-testid", "parent-agent-callout");
  const orphanLocalBtn = env.doc.createElement("button");
  orphanLocalBtn.setAttribute("data-testid", LEGACY_CALLOUT_OPEN_ROOT_TESTID);
  orphanLocalBtn.textContent = "Open main session";
  localCallout.appendChild(orphanLocalBtn);

  env.doc.body.appendChild(list);
  env.doc.body.appendChild(localCallout);

  const tree = makeSampleTree();
  const client: SubagentsTreeWebClient = {
    getLocale: () => "en",
    call: (async () => ({ ok: true, action: "tree", trees: [tree] })) as unknown as SubagentsTreeWebClient["call"],
  };

  await withR3Globals(env, async () => {
    const dispose = installDesktopSubagentsTreeEnhancer(client);
    try {
      assert.equal(
        isElementVisiblyShown(env.doc, orphanLocalBtn),
        false,
        "local orphaned 51dd19be callout open-root button must stay hidden",
      );

      // Navigate to a remote sub-session where new copy has no tree data
      env.win.location.pathname = "/workspaces/ws-remote/agents/agent-remote";
      const remoteCallout = env.doc.createElement("div");
      remoteCallout.setAttribute("data-testid", "parent-agent-callout");
      const remoteLegacyBtn = env.doc.createElement("button");
      remoteLegacyBtn.setAttribute("data-testid", LEGACY_CALLOUT_OPEN_ROOT_TESTID);
      remoteLegacyBtn.textContent = "Open main session";
      remoteCallout.appendChild(remoteLegacyBtn);
      env.doc.body.appendChild(remoteCallout);

      env.win.dispatchEvent(new R3Event("popstate") as unknown as Event);
      await sleep(120);

      assert.equal(
        isElementVisiblyShown(env.doc, orphanLocalBtn),
        false,
        "local marked orphan callout button remains hidden",
      );
      assert.equal(
        isElementVisiblyShown(env.doc, remoteLegacyBtn),
        true,
        "G1: remote sub-session's legacy callout open-root button MUST remain visible",
      );

      // Simulate reuse of orphanLocalBtn for new content
      orphanLocalBtn.textContent = "Open remote root";
      env.win.dispatchEvent(new R3Event("popstate") as unknown as Event);
      await waitUntil(() => isElementVisiblyShown(env.doc, orphanLocalBtn), 2_000);
      assert.equal(
        isElementVisiblyShown(env.doc, orphanLocalBtn),
        true,
        "G1: reused callout button clears orphan mark and becomes visible",
      );
    } finally {
      dispose();
    }
  });
});

// ===========================================================================
// R4-G1-3: Orphaned 51dd19be native pill done dot hides locally, while remote
// session's legacy done dot stays visible; reuse clears mark.
// ===========================================================================

test("R4-G1-native-done-dot: upgrade orphan green dot hides locally while remote session legacy green dot stays visible and reused element clears mark", async () => {
  const env = makeR3Env("/workspaces/ws-alpha/agents/agent-alpha");

  const list = env.doc.createElement("div");
  const rowA = env.doc.createElement("div");
  rowA.setAttribute("data-testid", "sidebar-workspace-row-local:ws-alpha");
  rowA.setAttribute("aria-selected", "true");
  const orphan51Block = env.doc.createElement("div");
  orphan51Block.className = "pff-tree-block";
  orphan51Block.setAttribute("data-testid", LEGACY_LEFT_SIDEBAR_BLOCK_TESTID);
  orphan51Block.setAttribute("data-paseo-finder-injected", "true");
  list.appendChild(rowA);
  list.appendChild(orphan51Block);

  const localHeader = env.doc.createElement("div");
  localHeader.setAttribute("data-testid", "subagents-track-header");
  const orphanLocalDot = env.doc.createElement("span");
  orphanLocalDot.setAttribute("data-testid", LEGACY_NATIVE_PILL_DONE_DOT_TESTID);
  orphanLocalDot.title = "All done (local)";
  localHeader.appendChild(orphanLocalDot);

  env.doc.body.appendChild(list);
  env.doc.body.appendChild(localHeader);

  const client: SubagentsTreeWebClient = {
    getLocale: () => "en",
    call: (async () => ({ ok: true, action: "tree", trees: [] })) as unknown as SubagentsTreeWebClient["call"],
  };

  await withR3Globals(env, async () => {
    const dispose = installDesktopSubagentsTreeEnhancer(client);
    try {
      assert.equal(
        isElementVisiblyShown(env.doc, orphanLocalDot),
        false,
        "local orphaned 51dd19be done dot must stay hidden",
      );

      // Remote session creates a fresh legacy done dot (unmarked)
      env.win.location.pathname = "/workspaces/ws-remote/agents/agent-remote";
      const remoteHeader = env.doc.createElement("div");
      remoteHeader.setAttribute("data-testid", "subagents-track-header");
      const remoteLegacyDot = env.doc.createElement("span");
      remoteLegacyDot.setAttribute("data-testid", LEGACY_NATIVE_PILL_DONE_DOT_TESTID);
      remoteLegacyDot.title = "All done (remote)";
      remoteHeader.appendChild(remoteLegacyDot);
      env.doc.body.appendChild(remoteHeader);

      env.win.dispatchEvent(new R3Event("popstate") as unknown as Event);
      await sleep(120);

      assert.equal(
        isElementVisiblyShown(env.doc, orphanLocalDot),
        false,
        "local marked orphan done dot remains hidden",
      );
      assert.equal(
        isElementVisiblyShown(env.doc, remoteLegacyDot),
        true,
        "G1: remote session's legacy done dot MUST remain visible",
      );

      // Reused element clears mark
      orphanLocalDot.title = "All done (reused remote)";
      env.win.dispatchEvent(new R3Event("popstate") as unknown as Event);
      await waitUntil(() => isElementVisiblyShown(env.doc, orphanLocalDot), 2_000);
      assert.equal(
        isElementVisiblyShown(env.doc, orphanLocalDot),
        true,
        "G1: reused done dot clears orphan mark and becomes visible",
      );
    } finally {
      dispose();
    }
  });
});

// ===========================================================================
// R4-G1-4: Orphaned 51dd19be header cadence badge stays hidden when local
// schedule disappears, while switching to remote scheduled session keeps
// remote legacy header cadence badge visible (mirrors review r3-exp-header.mts).
// ===========================================================================

test("R4-G1-header-cadence-badge: local orphan header badge stays hidden while remote scheduled session legacy header badge stays visible", async (t) => {
  const legacyDir = resolveLegacy900Dir();
  if (!legacyDir) {
    console.log("已跳过: R4-G1-header-cadence-badge (legacy-900c50c 目录不存在)");
    t.skip("已跳过: legacy-900c50c 目录不存在");
    return;
  }
  const legacySchedMod = (await import(
    pathToFileURL(path.join(legacyDir, "client", "schedule-runs-web.ts")).href
  )) as {
    decorateSchedulesDomOnDocument: typeof decorateSchedulesDomOnDocument;
  };

  const env = makeR3Env("/workspace/ws-c1");
  const sidebar = env.doc.createElement("div");
  const rowLocal = env.doc.createElement("div");
  rowLocal.setAttribute("data-testid", "sidebar-workspace-row-local:ws-c1");
  rowLocal.setAttribute("aria-selected", "true");
  const rowLocalSpan = env.doc.createElement("span");
  rowLocalSpan.textContent = "Job A";
  rowLocal.appendChild(rowLocalSpan);

  const rowRemote = env.doc.createElement("div");
  rowRemote.setAttribute("data-testid", "sidebar-workspace-row-srv_r:ws-r1");
  const rowRemoteSpan = env.doc.createElement("span");
  rowRemoteSpan.textContent = "Remote Job";
  rowRemote.appendChild(rowRemoteSpan);

  sidebar.appendChild(rowLocal);
  sidebar.appendChild(rowRemote);

  const headerWrap = env.doc.createElement("div");
  const headerTitle = env.doc.createElement("span");
  headerTitle.setAttribute("data-testid", "workspace-header-title");
  headerTitle.textContent = "Job A";
  // Pre-Wave-5 (51dd19be) orphaned header cadence badge on ws-c1
  const orphanLocalHeaderBadge = env.doc.createElement("span");
  orphanLocalHeaderBadge.setAttribute("data-testid", `${LEGACY_WORKSPACE_HEADER_CADENCE_BADGE_PREFIX}s1`);
  orphanLocalHeaderBadge.setAttribute("data-finder-runs-injected", "true");
  headerWrap.appendChild(orphanLocalHeaderBadge);
  headerWrap.appendChild(headerTitle);

  env.doc.body.appendChild(sidebar);
  env.doc.body.appendChild(headerWrap);

  const mkSched = (id: string, name: string, wsId: string): ScheduleRunsSummaryItem => ({
    id,
    name,
    source: "paseo",
    status: "active",
    cron: "0 * * * *",
    nextRunAt: new Date(Date.now() + 600_000).toISOString(),
    lastRunAt: new Date().toISOString(),
    lastRunStatus: "completed",
    runCount: 1,
    runs: [
      {
        id: `run-${id}`,
        status: "succeeded",
        startedAt: new Date().toISOString(),
        workspaceId: wsId,
        workspaceName: name,
      },
    ],
  } as unknown as ScheduleRunsSummaryItem);

  const localSched = mkSched("s1", "Job A", "ws-c1");
  const remoteSched = mkSched("s2", "Remote Job", "ws-r1");

  const mkOpts = (scheds: ScheduleRunsSummaryItem[]) => ({
    schedulesById: new Map(scheds.map((s) => [s.id, s])),
    totals: { totalSchedules: scheds.length, schedulesWithRuns: scheds.length, totalRuns: scheds.length },
    isZh: false,
    onOpenDrawer: () => {},
  });

  await withR3Globals(env, () => {
    // 1. Local scheduled session open after upgrade: new header badge mounts, orphan s1 hidden
    decorateSchedulesDomOnDocument(env.doc as unknown as MinimalScheduleDomDocument, mkOpts([localSched]));
    const newBadge = headerWrap.querySelector(`[data-testid="${WORKSPACE_HEADER_CADENCE_BADGE_PREFIX}s1"]`);
    assert.ok(newBadge, "new header badge must mount for local scheduled session");
    assert.equal(isElementVisiblyShown(env.doc, newBadge), true, "new header badge visible");
    assert.equal(
      isElementVisiblyShown(env.doc, orphanLocalHeaderBadge),
      false,
      "orphaned 51dd19be header badge must be hidden while local badge is mounted",
    );

    // 2. Local schedule deleted (F6 regression check): orphan s1 stays hidden
    decorateSchedulesDomOnDocument(env.doc as unknown as MinimalScheduleDomDocument, mkOpts([]));
    assert.equal(
      isElementVisiblyShown(env.doc, orphanLocalHeaderBadge),
      false,
      "F6: orphaned 51dd19be header badge must remain hidden after local schedule disappears",
    );

    // 3. Switch to remote scheduled session ws-r1 where new copy has no schedule; real legacy-900c50c renders s2
    env.win.location.pathname = "/workspace/ws-r1";
    headerTitle.textContent = "Remote Job";
    rowLocal.setAttribute("aria-selected", "false");
    rowRemote.setAttribute("aria-selected", "true");

    legacySchedMod.decorateSchedulesDomOnDocument(
      env.doc as unknown as MinimalScheduleDomDocument,
      mkOpts([remoteSched]),
    );
    decorateSchedulesDomOnDocument(env.doc as unknown as MinimalScheduleDomDocument, mkOpts([localSched]));

    const remoteLegacyHeaderBadge = headerWrap.querySelector(
      `[data-testid="${LEGACY_WORKSPACE_HEADER_CADENCE_BADGE_PREFIX}s2"]`,
    );
    assert.ok(remoteLegacyHeaderBadge, "legacy-900c50c must mount header badge s2 on remote session");
    assert.equal(
      isElementVisiblyShown(env.doc, remoteLegacyHeaderBadge),
      true,
      "G1: remote session's legacy header cadence badge MUST remain visible",
    );

    // 4. React/host reuse check: if a previously marked orphan element has its data-testid changed to another schedule, mark clears
    const reusedEl = env.doc.createElement("span");
    reusedEl.setAttribute("data-testid", `${LEGACY_WORKSPACE_HEADER_CADENCE_BADGE_PREFIX}s1`);
    headerWrap.insertBefore(reusedEl, headerTitle);
    // Switch back to local ws-c1 so reusedEl gets marked as orphan s1
    env.win.location.pathname = "/workspace/ws-c1";
    headerTitle.textContent = "Job A";
    rowLocal.setAttribute("aria-selected", "true");
    rowRemote.setAttribute("aria-selected", "false");
    decorateSchedulesDomOnDocument(env.doc as unknown as MinimalScheduleDomDocument, mkOpts([localSched]));
    assert.equal(isElementVisiblyShown(env.doc, reusedEl), false, "reusedEl marked hidden as s1 orphan");

    // Now reuse the exact same element for remote schedule s3 and switch to ws-r1
    reusedEl.setAttribute("data-testid", `${LEGACY_WORKSPACE_HEADER_CADENCE_BADGE_PREFIX}s3`);
    env.win.location.pathname = "/workspace/ws-r1";
    headerTitle.textContent = "Remote Job";
    rowLocal.setAttribute("aria-selected", "false");
    rowRemote.setAttribute("aria-selected", "true");
    decorateSchedulesDomOnDocument(env.doc as unknown as MinimalScheduleDomDocument, mkOpts([localSched]));
    assert.equal(
      isElementVisiblyShown(env.doc, reusedEl),
      true,
      "G1: reused header badge element with changed data-testid must clear orphan mark and stay visible",
    );
  });
});

// ===========================================================================
// R4-G2: Commit + 3 entity pill families restore role/tabindex/title/testid
// after legacy copy stops, correct legacy-overwritten title, and keep 0 idle
// attribute rewrites while both copies run.
// ===========================================================================

test("R4-G2: doubly-decorated commit & entity pills keep 0 idle attr rewrites, restore role/tabindex/title/testid after legacy dispose, and heal overwritten title", async (t) => {
  const legacyDir = resolveLegacy900Dir();
  if (!legacyDir) {
    console.log("已跳过: R4-G2 (legacy-900c50c 目录不存在)");
    t.skip("已跳过: legacy-900c50c 目录不存在");
    return;
  }
  const legacyCommitMod = (await import(
    pathToFileURL(path.join(legacyDir, "client", "commit-origin-web.ts")).href
  )) as {
    installCommitOriginPills: typeof installCommitOriginPills;
  };
  const legacyEntityMod = (await import(
    pathToFileURL(path.join(legacyDir, "client", "entity-link-web.ts")).href
  )) as {
    installEntityLinkEnhancer: typeof installEntityLinkEnhancer;
  };

  const baseCommitResult = {
    sha: "fed9876",
    fullSha: "fed9876543210",
    repoPath: null,
    repoName: "sample-repo",
    subject: "Fix G2 restore",
    committedAt: new Date().toISOString(),
    candidatesChecked: 1,
    unreadableSessions: 0,
    firstMentionAt: null,
    lagSeconds: 5,
    mentioningSessions: 1,
    evidenceStrength: "strong" as const,
    evidence: "matched",
    origin: null,
  };
  const originSession = {
    agentId: "33333333-3333-4333-8333-333333333333",
    shortId: "3333333",
    agentTitle: "Origin Build Session",
    workspaceTitle: "Origin Build Session",
    workspaceId: "wks_origin_g2",
    projectId: null,
    projectName: null,
    provider: "claude",
    model: "claude-opus-5-5",
    status: "idle",
  };
  const mkCommitClient = (status: "attributed" | "unattributed"): CommitOriginWebClient => ({
    getLocale: () => "en",
    call: (async () => ({
      ok: true,
      results: [
        {
          ...baseCommitResult,
          status,
          origin: status === "attributed" ? originSession : null,
        },
      ],
    })) as unknown as CommitOriginWebClient["call"],
  });

  const notionPageId = "11112222333344445555666677778888";
  const mkEntityClient = (): EntityLinkWebClient => ({
    getLocale: () => "en",
    openEntityLink: async (input) => ({
      ok: true,
      openUrl: input.url,
      openedVia: "dry-run",
      notionAppInstalled: false,
      message: "ok",
    }),
    resolveEntities: async (input) => {
      const toks = (input as { tokens?: Array<string | { token?: string; raw?: string }> }).tokens ?? [];
      return {
        ok: true,
        results: toks.map((item) => {
          const token = typeof item === "string" ? item : (item.token ?? item.raw ?? "");
          if (token.includes("/")) {
            return {
              token,
              kind: "github_repo" as const,
              canonicalId: token,
              title: token,
              compactId: null,
              parentLabel: null,
              icon: null,
              webUrl: `https://github.com/${token}`,
              notionSoUrl: null,
              desktopUrl: null,
              source: "github_api" as const,
              checkedAt: new Date().toISOString(),
            };
          }
          return {
            token,
            kind: "notion_page" as const,
            canonicalId: notionPageId,
            title: "Design Doc",
            compactId: notionPageId,
            parentLabel: null,
            icon: null,
            webUrl: `https://www.notion.so/${notionPageId}`,
            notionSoUrl: `https://www.notion.so/${notionPageId}`,
            desktopUrl: null,
            source: "notion_api" as const,
            checkedAt: new Date().toISOString(),
          };
        }),
        notionTokenConfigured: true,
        notionAppInstalled: false,
        githubTokenConfigured: true,
        cacheCount: 1,
        githubCacheCount: 1,
        durationMs: 1,
      };
    },
  });

  // Part A: Both copies decorate commit + GitHub + Cadence + Notion; 0 steady-state rewrites;
  // then legacy stops (strips role/tabindex/title/data-testid); next pass restores all 4.
  {
    const env = makeR3Env("/workspaces/ws-alpha/agents/agent-alpha");
    const msg = env.doc.createElement("div");
    msg.setAttribute("data-testid", "assistant-message");
    const commitCode = env.doc.createElement("code");
    commitCode.textContent = "fed9876";
    const ghCode = env.doc.createElement("code");
    ghCode.textContent = "acme/g2-repo";
    const cadCode = env.doc.createElement("code");
    cadCode.textContent = "CAD-20261215-demo";
    const notionCode = env.doc.createElement("code");
    notionCode.textContent = notionPageId;
    msg.appendChild(commitCode);
    msg.appendChild(ghCode);
    msg.appendChild(cadCode);
    msg.appendChild(notionCode);
    const noise = env.doc.createElement("div");
    env.doc.body.appendChild(msg);
    env.doc.body.appendChild(noise);

    await withR3Globals(env, async () => {
      const disposeLegacyCommit = legacyCommitMod.installCommitOriginPills(mkCommitClient("attributed"));
      const disposeLegacyEntity = legacyEntityMod.installEntityLinkEnhancer(mkEntityClient());
      const disposeNewCommit = installCommitOriginPills(mkCommitClient("attributed"));
      const disposeNewEntity = installEntityLinkEnhancer(mkEntityClient());

      try {
        await waitUntil(
          () =>
            commitCode.hasAttribute(COMMIT_PILL_V2_ATTR) &&
            commitCode.hasAttribute("data-vec-commit-pill") &&
            ghCode.hasAttribute(GITHUB_REPO_PILL_V2_ATTR) &&
            ghCode.hasAttribute("data-vec-github-repo-pill") &&
            cadCode.hasAttribute(CADENCE_PILL_V2_ATTR) &&
            cadCode.hasAttribute("data-vec-cadence-pill") &&
            notionCode.hasAttribute(NOTION_PILL_V2_ATTR) &&
            notionCode.hasAttribute("data-vec-notion-pill"),
          4_000,
        );
        await sleep(300);

        // Steady-state check while BOTH copies are running: strictly 0 attr rewrites
        let steadyRewrites = 0;
        const obs = new env.MutationObserverCtor((recs) => {
          steadyRewrites += recs.length;
        });
        for (const el of [commitCode, ghCode, cadCode, notionCode]) {
          obs.observe(el, { attributes: true });
        }
        for (let i = 0; i < 6; i += 1) {
          noise.textContent = `steady-${i}`;
          await sleep(140);
        }
        obs.disconnect();
        assert.equal(
          steadyRewrites,
          0,
          `G2: both copies running must produce 0 steady-state attribute rewrites (got ${steadyRewrites})`,
        );

        // Now older copy stops (strips role, tabindex, title, data-testid from all 4 pills!)
        disposeLegacyCommit();
        disposeLegacyEntity();

        // Confirm legacy dispose actually stripped role/tabindex/title
        assert.equal(commitCode.getAttribute("role"), null, "sanity: legacy dispose stripped commit role");
        assert.equal(ghCode.getAttribute("role"), null, "sanity: legacy dispose stripped github role");
        assert.equal(cadCode.getAttribute("role"), null, "sanity: legacy dispose stripped cadence role");
        assert.equal(notionCode.getAttribute("role"), null, "sanity: legacy dispose stripped notion role");

        // Trigger next scan pass via DOM noise
        noise.textContent = "after-legacy-stop";
        await waitUntil(
          () =>
            commitCode.getAttribute("role") === "link" &&
            commitCode.getAttribute("tabindex") === "0" &&
            Boolean(commitCode.title) &&
            ghCode.getAttribute("role") === "link" &&
            ghCode.getAttribute("tabindex") === "0" &&
            Boolean(ghCode.title) &&
            cadCode.getAttribute("role") === "link" &&
            cadCode.getAttribute("tabindex") === "0" &&
            Boolean(cadCode.title) &&
            notionCode.getAttribute("role") === "link" &&
            notionCode.getAttribute("tabindex") === "0" &&
            Boolean(notionCode.title),
          3_000,
        );

        // Verify all 4 pills recovered role, tabindex, title, and v2 data-testid
        assert.equal(commitCode.getAttribute("data-testid"), `${COMMIT_PILL_V2_TESTID_PREFIX}fed9876`);
        assert.equal(ghCode.getAttribute("data-testid"), `${GITHUB_REPO_PILL_V2_TESTID_PREFIX}acme/g2-repo`);
        assert.equal(cadCode.getAttribute("data-testid"), `${CADENCE_PILL_V2_TESTID_PREFIX}CAD-20261215-demo`);
        assert.equal(notionCode.getAttribute("data-testid"), `${NOTION_PILL_V2_TESTID_PREFIX}${notionPageId.slice(0, 8)}`);

        // Verify post-restore stability: 0 further rewrites on subsequent scans
        let postRestoreRewrites = 0;
        const obsAfter = new env.MutationObserverCtor((recs) => {
          postRestoreRewrites += recs.length;
        });
        for (const el of [commitCode, ghCode, cadCode, notionCode]) {
          obsAfter.observe(el, { attributes: true });
        }
        for (let i = 0; i < 3; i += 1) {
          noise.textContent = `post-restore-${i}`;
          await sleep(140);
        }
        obsAfter.disconnect();
        assert.equal(postRestoreRewrites, 0, `post-restore scans must write 0 attributes (got ${postRestoreRewrites})`);
      } finally {
        disposeNewCommit();
        disposeNewEntity();
      }
    });
  }

  // Part B: New copy installs first (attributed commit), legacy remote installs second
  // with status="unattributed" and overwrites `code.title` with "No session..." hover text.
  // Next scan must heal `code.title` back to the attributed title and stay at 0 rewrites.
  {
    const env = makeR3Env("/workspaces/ws-alpha/agents/agent-alpha");
    const msg = env.doc.createElement("div");
    msg.setAttribute("data-testid", "assistant-message");
    const commitCode = env.doc.createElement("code");
    commitCode.textContent = "fed9876";
    msg.appendChild(commitCode);
    const noise = env.doc.createElement("div");
    env.doc.body.appendChild(msg);
    env.doc.body.appendChild(noise);

    await withR3Globals(env, async () => {
      const disposeNew = installCommitOriginPills(mkCommitClient("attributed"));
      let disposeLegacy: (() => void) | null = null;
      try {
        await waitUntil(() => commitCode.hasAttribute(COMMIT_PILL_V2_ATTR) && Boolean(commitCode.title), 3_000);
        const expectedTitle = commitCode.title;
        assert.ok(expectedTitle.includes("Origin Build Session"), `expected attributed title, got "${expectedTitle}"`);

        // Older copy arrives with unattributed result and overwrites code.title
        disposeLegacy = legacyCommitMod.installCommitOriginPills(mkCommitClient("unattributed"));
        await waitUntil(() => commitCode.hasAttribute("data-vec-commit-checked"), 3_000);

        // Trigger a rescan so new copy sees and heals the overwritten title
        noise.textContent = "heal-title";
        await waitUntil(() => commitCode.title === expectedTitle, 3_000);
        assert.equal(commitCode.title, expectedTitle, "G2: overwritten commit pill title must be corrected back");

        // Verify 0 ping-pong rewrites after healing
        let pingPong = 0;
        const obs = new env.MutationObserverCtor((recs) => {
          pingPong += recs.length;
        });
        obs.observe(commitCode, { attributes: true });
        for (let i = 0; i < 4; i += 1) {
          noise.textContent = `post-heal-${i}`;
          await sleep(140);
        }
        obs.disconnect();
        assert.equal(pingPong, 0, `G2: healed title must not ping-pong with legacy copy (got ${pingPong} rewrites)`);
      } finally {
        disposeLegacy?.();
        disposeNew();
      }
    });
  }
});
