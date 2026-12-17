import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  WORKSPACE_LABEL_COLORS,
  WorkspaceLabelsHeaderButtonModeSchema,
  pluginSettings,
  type WorkspaceLabelEntry,
} from "../shared/contracts";
import {
  PASEO_IDENTITY_FG_DARK_HEX,
  PASEO_IDENTITY_FG_LIGHT_HEX,
  PASEO_THEMES,
  derivePaseoIdentityColorName,
} from "../shared/paseo-theme";
import {
  PASEO_COMPACT_VIEWPORT_MAX_WIDTH,
  WORKSPACE_LABELS_HEADER_BUTTON_MODES,
  applyOptimisticLabelMutation,
  canCreateWorkspaceLabel,
  createWorkspaceLabelSerialQueue,
  filterAndSortWorkspaceLabels,
  formatWorkspaceLabelsButtonTitle,
  inferThemeColorScheme,
  resolveWorkspaceLabelDotColor,
  shouldShowWorkspaceLabelsHeaderButton,
  type WorkspaceLabelsState,
} from "../shared/workspace-labels";
import {
  getWorkspaceLabelsHeaderButtonMode,
  getWorkspaceLabelsHeaderButtonStatus,
  publishWorkspaceAssignedLabels,
  resetWorkspaceLabelsBridgeForTests,
  setWorkspaceLabelsHeaderButtonMode,
  subscribeWorkspaceAssignedLabels,
  subscribeWorkspaceLabelsMode,
  subscribeWorkspaceLabelsStatus,
  updateWorkspaceLabelsHeaderButtonStatus,
} from "../client/workspace-labels-bridge";
import { enMessages, pluginTranslations, zhMessages } from "../client/i18n";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

test("shouldShowWorkspaceLabelsHeaderButton covers 3 modes x 3 platforms x viewport widths", () => {
  assert.deepEqual([...WORKSPACE_LABELS_HEADER_BUTTON_MODES], [
    "mobile_compact",
    "all_platforms",
    "off",
  ]);
  assert.equal(PASEO_COMPACT_VIEWPORT_MAX_WIDTH, 600);

  for (const platformOS of ["ios", "android", "web"]) {
    for (const viewportWidth of [375, 599, 600, 1280, null, undefined]) {
      assert.equal(
        shouldShowWorkspaceLabelsHeaderButton({
          mode: "off",
          platformOS,
          viewportWidth,
        }),
        false,
        `off/${platformOS}/${String(viewportWidth)}`,
      );
    }
  }

  for (const platformOS of ["ios", "android", "web"]) {
    for (const viewportWidth of [375, 599, 600, 1280, null, undefined]) {
      assert.equal(
        shouldShowWorkspaceLabelsHeaderButton({
          mode: "all_platforms",
          platformOS,
          viewportWidth,
        }),
        true,
        `all_platforms/${platformOS}/${String(viewportWidth)}`,
      );
    }
  }

  for (const platformOS of ["ios", "android"]) {
    assert.equal(
      shouldShowWorkspaceLabelsHeaderButton({
        mode: "mobile_compact",
        platformOS,
        viewportWidth: 1024,
      }),
      true,
    );
    assert.equal(
      shouldShowWorkspaceLabelsHeaderButton({
        mode: "mobile_compact",
        platformOS,
        viewportWidth: null,
      }),
      true,
    );
  }

  assert.equal(
    shouldShowWorkspaceLabelsHeaderButton({
      mode: "mobile_compact",
      platformOS: "web",
      viewportWidth: 390,
    }),
    true,
  );
  assert.equal(
    shouldShowWorkspaceLabelsHeaderButton({
      mode: "mobile_compact",
      platformOS: "web",
      viewportWidth: 599,
    }),
    true,
  );
  assert.equal(
    shouldShowWorkspaceLabelsHeaderButton({
      mode: "mobile_compact",
      platformOS: "web",
      viewportWidth: 600,
    }),
    false,
  );
  assert.equal(
    shouldShowWorkspaceLabelsHeaderButton({
      mode: "mobile_compact",
      platformOS: "web",
      viewportWidth: 1440,
    }),
    false,
  );
  assert.equal(
    shouldShowWorkspaceLabelsHeaderButton({
      mode: "mobile_compact",
      platformOS: "web",
      viewportWidth: Number.NaN,
    }),
    false,
  );
  assert.equal(
    shouldShowWorkspaceLabelsHeaderButton({
      mode: "mobile_compact",
      platformOS: "web",
      viewportWidth: undefined,
    }),
    false,
  );
});

test("formatWorkspaceLabelsButtonTitle formats positive integer counts only", () => {
  assert.equal(formatWorkspaceLabelsButtonTitle({ baseTitle: "Labels", assignedCount: 3 }), "Labels (3)");
  assert.equal(formatWorkspaceLabelsButtonTitle({ baseTitle: "Labels", assignedCount: 1 }), "Labels (1)");
  assert.equal(formatWorkspaceLabelsButtonTitle({ baseTitle: "Labels", assignedCount: 0 }), "Labels");
  assert.equal(formatWorkspaceLabelsButtonTitle({ baseTitle: "Labels", assignedCount: -2 }), "Labels");
  assert.equal(formatWorkspaceLabelsButtonTitle({ baseTitle: "Labels", assignedCount: 1.5 }), "Labels");
  assert.equal(formatWorkspaceLabelsButtonTitle({ baseTitle: "Labels", assignedCount: Number.NaN }), "Labels");
  assert.equal(formatWorkspaceLabelsButtonTitle({ baseTitle: "Labels", assignedCount: null }), "Labels");
  assert.equal(formatWorkspaceLabelsButtonTitle({ baseTitle: "Labels" }), "Labels");
});

test("inferThemeColorScheme and resolveWorkspaceLabelDotColor match all Paseo themes and 10 colors", () => {
  for (const theme of Object.values(PASEO_THEMES)) {
    assert.equal(
      inferThemeColorScheme(theme.surface0),
      theme.colorScheme,
      `theme ${theme.name} (${theme.surface0})`,
    );
  }
  assert.equal(inferThemeColorScheme("#fff"), "light");
  assert.equal(inferThemeColorScheme("#000"), "dark");
  assert.equal(inferThemeColorScheme("rgb(248, 248, 250)"), "light");
  assert.equal(inferThemeColorScheme("rgba(20, 22, 24, 0.9)"), "dark");
  assert.equal(inferThemeColorScheme(""), "dark");
  assert.equal(inferThemeColorScheme(undefined), "dark");
  assert.equal(inferThemeColorScheme("not-a-color"), "dark");

  for (const color of WORKSPACE_LABEL_COLORS) {
    assert.equal(resolveWorkspaceLabelDotColor(color, "light"), PASEO_IDENTITY_FG_LIGHT_HEX[color]);
    assert.equal(resolveWorkspaceLabelDotColor(color, "dark"), PASEO_IDENTITY_FG_DARK_HEX[color]);
  }
});

test("filterAndSortWorkspaceLabels pins assigned items, preserves order, and backfills orphan labels via derivePaseoIdentityColorName", () => {
  const catalog: WorkspaceLabelEntry[] = [
    { name: "Backend", color: "sky" },
    { name: "Urgent", color: "red" },
    { name: "Mobile", color: "emerald" },
    { name: "Docs", color: "amber" },
  ];
  const orphanColor = derivePaseoIdentityColorName("OrphanTag");
  const assigned = ["Mobile", "OrphanTag", "Backend"];

  const all = filterAndSortWorkspaceLabels(catalog, assigned, "");
  assert.deepEqual(
    all.map((e) => ({ name: e.name, color: e.color, assigned: e.assigned })),
    [
      { name: "Backend", color: "sky", assigned: true },
      { name: "Mobile", color: "emerald", assigned: true },
      { name: "OrphanTag", color: orphanColor, assigned: true },
      { name: "Urgent", color: "red", assigned: false },
      { name: "Docs", color: "amber", assigned: false },
    ],
  );

  const filtered = filterAndSortWorkspaceLabels(catalog, assigned, "orPH");
  assert.deepEqual(
    filtered.map((e) => e.name),
    ["OrphanTag"],
  );
  assert.equal(filtered[0]?.color, orphanColor);
  assert.equal(filtered[0]?.assigned, true);
});

test("canCreateWorkspaceLabel rejects blank or case-insensitive duplicates", () => {
  const catalog: WorkspaceLabelEntry[] = [
    { name: "Bug", color: "red" },
    { name: "Feature", color: "emerald" },
  ];

  assert.deepEqual(canCreateWorkspaceLabel(catalog, ""), { canCreate: false, trimmed: "" });
  assert.deepEqual(canCreateWorkspaceLabel(catalog, "   "), { canCreate: false, trimmed: "" });
  assert.deepEqual(canCreateWorkspaceLabel(catalog, "  bug "), { canCreate: false, trimmed: "bug" });
  assert.deepEqual(canCreateWorkspaceLabel(catalog, "FEATURE"), {
    canCreate: false,
    trimmed: "FEATURE",
  });
  assert.deepEqual(canCreateWorkspaceLabel(catalog, "  release-v2  "), {
    canCreate: true,
    trimmed: "release-v2",
  });
});

test("applyOptimisticLabelMutation handles assign, unassign, and delete purely", () => {
  const initial: WorkspaceLabelsState = {
    catalog: [
      { name: "Alpha", color: "sky" },
      { name: "Beta", color: "amber" },
    ],
    assignedLabels: ["Alpha"],
  };

  const afterAssignExisting = applyOptimisticLabelMutation(initial, {
    action: "assign",
    labelName: "beta",
    color: "red",
  });
  assert.deepEqual(afterAssignExisting.assignedLabels, ["Alpha", "Beta"]);
  assert.equal(afterAssignExisting.catalog.length, 2);
  assert.deepEqual(initial.assignedLabels, ["Alpha"]);

  const afterCreate = applyOptimisticLabelMutation(afterAssignExisting, {
    action: "assign",
    labelName: "Gamma",
    color: "teal",
  });
  assert.deepEqual(afterCreate.assignedLabels, ["Alpha", "Beta", "Gamma"]);
  assert.deepEqual(afterCreate.catalog[2], { name: "Gamma", color: "teal" });

  const afterUnassign = applyOptimisticLabelMutation(afterCreate, {
    action: "unassign",
    labelName: "ALPHA",
  });
  assert.deepEqual(afterUnassign.assignedLabels, ["Beta", "Gamma"]);
  assert.equal(afterUnassign.catalog.length, 3);

  const afterDelete = applyOptimisticLabelMutation(afterUnassign, {
    action: "delete",
    labelName: "beta",
  });
  assert.deepEqual(afterDelete.assignedLabels, ["Gamma"]);
  assert.deepEqual(
    afterDelete.catalog.map((e) => e.name),
    ["Alpha", "Gamma"],
  );
});

test("createWorkspaceLabelSerialQueue serializes per workspace without swallowing errors", async () => {
  const queue = createWorkspaceLabelSerialQueue();
  const order: string[] = [];

  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });

  const p1 = queue.enqueue("ws-1", async () => {
    order.push("ws-1:start-1");
    await firstGate;
    order.push("ws-1:end-1");
    return "ok-1";
  });

  const p2 = queue.enqueue("ws-1", async () => {
    order.push("ws-1:start-2");
    throw new Error("boom-2");
  });

  const p3 = queue.enqueue("ws-1", async () => {
    order.push("ws-1:start-3");
    return "ok-3";
  });

  const pOther = queue.enqueue("ws-2", async () => {
    order.push("ws-2:run");
    return "ok-other";
  });

  assert.equal(queue.getInFlightCount("ws-1"), 3);
  assert.equal(await pOther, "ok-other");
  assert.equal(queue.getInFlightCount("ws-2"), 0);

  releaseFirst();
  assert.equal(await p1, "ok-1");
  await assert.rejects(p2, /boom-2/);
  assert.equal(await p3, "ok-3");
  assert.equal(queue.getInFlightCount("ws-1"), 0);

  assert.deepEqual(order, [
    "ws-1:start-1",
    "ws-2:run",
    "ws-1:end-1",
    "ws-1:start-2",
    "ws-1:start-3",
  ]);
});

test("pluginSettings schema exposes workspaceLabelsHeaderButtonMode with mobile_compact default", () => {
  assert.equal(WorkspaceLabelsHeaderButtonModeSchema.parse("mobile_compact"), "mobile_compact");
  assert.equal(WorkspaceLabelsHeaderButtonModeSchema.parse("all_platforms"), "all_platforms");
  assert.equal(WorkspaceLabelsHeaderButtonModeSchema.parse("off"), "off");
  assert.throws(() => WorkspaceLabelsHeaderButtonModeSchema.parse("invalid"));

  const parsed = pluginSettings.schema.parse({});
  assert.equal(parsed.workspaceLabelsHeaderButtonMode, "mobile_compact");
});

test("workspace-labels-bridge enforces onlyIfDefault source precedence and broadcasts without DOM", () => {
  resetWorkspaceLabelsBridgeForTests();
  try {
    assert.equal(getWorkspaceLabelsHeaderButtonMode(), "mobile_compact");
    assert.equal(getWorkspaceLabelsHeaderButtonStatus().source, "default");

    const modeEvents: Array<{ mode: string; source: string }> = [];
    const statusEvents: Array<{ visible: boolean; registeredCount: number }> = [];
    const labelEvents: Array<{ workspaceId: string; assignedLabels: string[] }> = [];

    const unsubMode = subscribeWorkspaceLabelsMode((mode, source) => {
      modeEvents.push({ mode, source });
    });
    const unsubThrow = subscribeWorkspaceLabelsMode(() => {
      throw new Error("isolated listener failure");
    });
    const unsubStatus = subscribeWorkspaceLabelsStatus((st) => {
      statusEvents.push({ visible: st.visible, registeredCount: st.registeredCount });
    });
    const unsubAssigned = subscribeWorkspaceAssignedLabels((payload) => {
      labelEvents.push({
        workspaceId: payload.workspaceId,
        assignedLabels: payload.assignedLabels,
      });
    });

    // Bootstrap succeeds when source is still default
    assert.equal(
      setWorkspaceLabelsHeaderButtonMode("all_platforms", "host_settings", {
        onlyIfDefault: true,
      }),
      true,
    );
    assert.equal(getWorkspaceLabelsHeaderButtonMode(), "all_platforms");
    assert.equal(getWorkspaceLabelsHeaderButtonStatus().source, "host_settings");

    // Subsequent onlyIfDefault bootstrap is ignored
    assert.equal(
      setWorkspaceLabelsHeaderButtonMode("off", "host_settings", { onlyIfDefault: true }),
      false,
    );
    assert.equal(getWorkspaceLabelsHeaderButtonMode(), "all_platforms");

    // Explicit user_update overrides host_settings
    assert.equal(setWorkspaceLabelsHeaderButtonMode("off", "user_update"), true);
    assert.equal(getWorkspaceLabelsHeaderButtonMode(), "off");
    assert.equal(getWorkspaceLabelsHeaderButtonStatus().source, "user_update");

    // Late host_settings with onlyIfDefault must NOT clobber user_update
    assert.equal(
      setWorkspaceLabelsHeaderButtonMode("mobile_compact", "host_settings", {
        onlyIfDefault: true,
      }),
      false,
    );
    assert.equal(getWorkspaceLabelsHeaderButtonMode(), "off");
    assert.equal(getWorkspaceLabelsHeaderButtonStatus().source, "user_update");
    assert.deepEqual(modeEvents, [
      { mode: "all_platforms", source: "host_settings" },
      { mode: "off", source: "user_update" },
    ]);

    updateWorkspaceLabelsHeaderButtonStatus({
      platformOS: "ios",
      viewportWidth: 393,
      compactViewport: true,
      visible: true,
      registeredCount: 4,
      lastSyncedAt: "2026-01-01T00:00:00.000Z",
    });
    const st = getWorkspaceLabelsHeaderButtonStatus();
    assert.equal(st.platformOS, "ios");
    assert.equal(st.registeredCount, 4);
    assert.equal(st.visible, true);
    assert.ok(statusEvents.length >= 2);

    const payload = {
      workspaceId: "ws-mobile",
      assignedLabels: ["Urgent", "Mobile"],
      catalog: [{ name: "Urgent", color: "red" as const }],
    };
    publishWorkspaceAssignedLabels(payload);
    payload.assignedLabels.push("MutatedAfterPublish");
    assert.deepEqual(labelEvents, [
      { workspaceId: "ws-mobile", assignedLabels: ["Urgent", "Mobile"] },
    ]);

    unsubMode();
    unsubThrow();
    unsubStatus();
    unsubAssigned();

    setWorkspaceLabelsHeaderButtonMode("mobile_compact", "host_settings");
    assert.equal(modeEvents.length, 2);
  } finally {
    resetWorkspaceLabelsBridgeForTests();
  }
});

test("i18n label messages validate placeholders across en and zh-CN with pure single-language catalogs", () => {
  const countMsg = pluginTranslations.message("plugin.labelsButtonTitleWithCount", { count: 3 });
  assert.ok(countMsg);
  const plainMsg = pluginTranslations.message("plugin.labelsButtonTitle");
  assert.ok(plainMsg);

  // Missing required placeholder must throw via defineTranslations runtime validation
  assert.throws(() => {
    (pluginTranslations.message as (key: string, opts?: Record<string, unknown>) => unknown)(
      "plugin.labelsButtonTitleWithCount",
      {},
    );
  }, /Missing translation value: count/);

  const interpolate = (template: string, vars: Record<string, string | number>): string =>
    template.replace(/\{\{(\w+)\}\}/g, (_, k: string) => String(vars[k] ?? ""));

  assert.equal(interpolate(enMessages.plugin.labelsButtonTitleWithCount, { count: 3 }), "Labels (3)");
  assert.equal(
    interpolate(zhMessages.plugin.labelsButtonTitleWithCount, { count: 3 }),
    ["标签", "(3)"].join(" "),
  );
  assert.equal(interpolate(enMessages.labels.selectedCount, { count: 2 }), "2 selected");
  assert.equal(interpolate(zhMessages.labels.selectedCount, { count: 2 }), "已选 2 项");
  assert.equal(
    interpolate(enMessages.labels.colorChoice, { color: enMessages.labels.colorViolet }),
    "Color: Violet",
  );
  assert.equal(
    interpolate(zhMessages.labels.colorChoice, { color: zhMessages.labels.colorViolet }),
    "颜色：紫罗兰",
  );
  assert.equal(interpolate(zhMessages.labels.createAction, { name: "发布" }), "新建「发布」");
  assert.equal(zhMessages.labels.loading, "正在加载标签...");
  assert.equal(
    interpolate(enMessages.settings.labelsHeaderButtonInspectError, { message: "daemon offline" }),
    "Inspect failed: daemon offline",
  );
  assert.equal(
    interpolate(zhMessages.settings.labelsHeaderButtonInspectError, { message: "守护进程未连接" }),
    "检查失败：守护进程未连接",
  );

  // Every label color must have a localized Chinese label (zero raw English color names)
  const zhColorLabels = [
    zhMessages.labels.colorViolet,
    zhMessages.labels.colorSky,
    zhMessages.labels.colorEmerald,
    zhMessages.labels.colorOrange,
    zhMessages.labels.colorPink,
    zhMessages.labels.colorIndigo,
    zhMessages.labels.colorTeal,
    zhMessages.labels.colorRed,
    zhMessages.labels.colorAmber,
    zhMessages.labels.colorBlue,
  ];
  assert.equal(zhColorLabels.length, WORKSPACE_LABEL_COLORS.length);
  for (const label of zhColorLabels) {
    assert.doesNotMatch(label, /[a-zA-Z]/, `Chinese color name must be pure Chinese: ${label}`);
  }
});

test("static boundary audit: RN popover, bridge, client entry, and settings enforce safety & visual invariants", () => {
  const popoverSrc = fs.readFileSync(
    path.join(REPO_ROOT, "client/workspace-labels-popover.tsx"),
    "utf8",
  );
  const bridgeSrc = fs.readFileSync(
    path.join(REPO_ROOT, "client/workspace-labels-bridge.ts"),
    "utf8",
  );
  const finderSrc = fs.readFileSync(
    path.join(REPO_ROOT, "client/workspace-finder.tsx"),
    "utf8",
  );
  const clientEntrySrc = fs.readFileSync(
    path.join(REPO_ROOT, "index.client.tsx"),
    "utf8",
  );
  const settingsSrc = fs.readFileSync(
    path.join(REPO_ROOT, "client/settings-screen.tsx"),
    "utf8",
  );

  for (const [label, src] of [
    ["client/workspace-labels-popover.tsx", popoverSrc],
    ["client/workspace-labels-bridge.ts", bridgeSrc],
  ] as const) {
    assert.doesNotMatch(src, /from\s+["']\.\/web["']/, `${label} must not import ./web`);
    assert.doesNotMatch(src, /from\s+["'][^"']*-web["']/, `${label} must not import *-web`);
    assert.doesNotMatch(src, /\bdocument\b/, `${label} must not reference document`);
    assert.doesNotMatch(src, /\blocalStorage\b/, `${label} must not reference localStorage`);
    assert.doesNotMatch(src, /\bwindow\b/, `${label} must not reference window`);
  }

  // Popover visual & concurrency invariants
  assert.doesNotMatch(popoverSrc, /minWidth\s*:\s*420/, "popover must never hardcode minWidth: 420");
  assert.doesNotMatch(popoverSrc, /<Loading\b/, "popover must use dedicated labels loading text, not host <Loading>");
  assert.match(popoverSrc, /activeWorkspaceIdRef/, "popover must isolate async responses per workspace");
  assert.match(popoverSrc, /serverStateRef/, "popover must keep serverStateRef for failure rollback");
  assert.match(popoverSrc, /deletingKeysRef/, "popover must guard rapid delete double-taps");
  assert.match(popoverSrc, /creatingKeysRef/, "popover must guard rapid create double-taps");
  assert.match(popoverSrc, /!manageMode\s*&&\s*visibleLabels\.length === 1/, "Enter quick-toggle must respect manageMode");
  assert.match(popoverSrc, /if\s*\(!res\.ok\)/, "labelsQuery must reject ok:false responses");
  assert.match(popoverSrc, /!data\.ok/, "broadcast effect must guard against ok:false data");
  assert.match(popoverSrc, /invalidateQueries/, "global catalog mutations must invalidate other workspaces");
  assert.match(popoverSrc, /borderWidth:\s*0/, "search TextInput must remove inner border");
  assert.match(popoverSrc, /paddingBottom:\s*16/, "sheet container and loading box must leave bottom padding");
  assert.match(popoverSrc, /:\s*120\b/, "embedded label list must clamp maxHeight to 120");

  // Finder & client entry invariants
  assert.match(
    finderSrc,
    /minWidth:\s*onClosePopover\s*&&\s*!compact\s*\?\s*420\s*:\s*undefined/,
    "workspace-finder must drop minWidth: 420 on compact layouts",
  );
  assert.match(
    finderSrc,
    /<WorkspaceLabelsSection\b/,
    "workspace-finder must embed shared WorkspaceLabelsSection",
  );
  assert.match(
    clientEntrySrc,
    /id:\s*"workspace-labels-btn"/,
    "index.client.tsx must register workspace-labels-btn header button",
  );
  assert.match(
    clientEntrySrc,
    /labelsButtonTitleWithCount/,
    "index.client.tsx must use dynamic PluginMessage interpolation for label count",
  );
  assert.match(
    clientEntrySrc,
    /labelButtonLastState/,
    "index.client.tsx must deduplicate redundant header button updates",
  );
  assert.match(
    clientEntrySrc,
    /onlyIfDefault:\s*true/,
    "index.client.tsx bootstrap reads must pass onlyIfDefault: true",
  );
  assert.match(
    settingsSrc,
    /lastSyncedLabelsModeRevisionRef/,
    "settings-screen.tsx must guard settings sync by revision & !saving",
  );
});
