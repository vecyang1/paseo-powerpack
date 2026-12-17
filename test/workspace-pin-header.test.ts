import assert from "node:assert/strict";
import { test } from "node:test";
import {
  WorkspacePinHeaderButtonModeSchema,
  pluginSettings,
} from "../shared/contracts";
import {
  PASEO_COMPACT_VIEWPORT_MAX_WIDTH,
  createWorkspacePinInFlightGuard,
  isWorkspacePinHeaderButtonMode,
  isWorkspacePinnedValue,
  parsePinSlashArgument,
  resolveWorkspacePinButtonPresentation,
  shouldShowWorkspacePinHeaderButton,
} from "../shared/workspace-pin";
import {
  getWorkspacePinHeaderButtonMode,
  getWorkspacePinHeaderButtonStatus,
  resetWorkspacePinBridgeForTests,
  setWorkspacePinHeaderButtonMode,
  subscribeWorkspacePinMode,
  subscribeWorkspacePinStatus,
  updateWorkspacePinHeaderButtonStatus,
} from "../client/workspace-pin-bridge";
import { handleToggleWorkspacePin } from "../server/handlers";

test("shouldShowWorkspacePinHeaderButton gates mobile, narrow web, wide desktop, and off", () => {
  assert.equal(
    shouldShowWorkspacePinHeaderButton({
      mode: "mobile_compact",
      platformOS: "ios",
      viewportWidth: 390,
    }),
    true,
  );
  assert.equal(
    shouldShowWorkspacePinHeaderButton({
      mode: "mobile_compact",
      platformOS: "android",
      viewportWidth: 1024,
    }),
    true,
  );
  assert.equal(
    shouldShowWorkspacePinHeaderButton({
      mode: "mobile_compact",
      platformOS: "web",
      viewportWidth: PASEO_COMPACT_VIEWPORT_MAX_WIDTH - 1,
    }),
    true,
  );
  assert.equal(
    shouldShowWorkspacePinHeaderButton({
      mode: "mobile_compact",
      platformOS: "web",
      viewportWidth: PASEO_COMPACT_VIEWPORT_MAX_WIDTH,
    }),
    false,
  );
  assert.equal(
    shouldShowWorkspacePinHeaderButton({
      mode: "mobile_compact",
      platformOS: "web",
      viewportWidth: 1440,
    }),
    false,
  );
  assert.equal(
    shouldShowWorkspacePinHeaderButton({
      mode: "all_platforms",
      platformOS: "web",
      viewportWidth: 1440,
    }),
    true,
  );
  assert.equal(
    shouldShowWorkspacePinHeaderButton({
      mode: "off",
      platformOS: "ios",
      viewportWidth: 390,
    }),
    false,
  );
});

test("resolveWorkspacePinButtonPresentation maps Pin/PinOff icons, title keys, and pending state", () => {
  assert.deepEqual(resolveWorkspacePinButtonPresentation({ pinned: false }), {
    icon: "Pin",
    titleKey: "plugin.pinWorkspaceTitle",
    disabled: false,
  });
  assert.deepEqual(resolveWorkspacePinButtonPresentation({ pinned: true }), {
    icon: "PinOff",
    titleKey: "plugin.unpinWorkspaceTitle",
    disabled: false,
  });
  assert.deepEqual(resolveWorkspacePinButtonPresentation({ pinned: true, pending: true }), {
    icon: "PinOff",
    titleKey: "plugin.unpinWorkspaceTitle",
    disabled: true,
  });
});

test("isWorkspacePinnedValue and parsePinSlashArgument handle all edge inputs", () => {
  assert.equal(isWorkspacePinnedValue("2026-12-17T10:00:00.000Z"), true);
  assert.equal(isWorkspacePinnedValue(1734400000000), true);
  assert.equal(isWorkspacePinnedValue(""), false);
  assert.equal(isWorkspacePinnedValue("   "), false);
  assert.equal(isWorkspacePinnedValue(0), false);
  assert.equal(isWorkspacePinnedValue(null), false);
  assert.equal(isWorkspacePinnedValue(undefined), false);

  assert.equal(parsePinSlashArgument(""), undefined);
  assert.equal(parsePinSlashArgument("toggle"), undefined);
  assert.equal(parsePinSlashArgument("on"), true);
  assert.equal(parsePinSlashArgument("PIN"), true);
  assert.equal(parsePinSlashArgument("置顶"), true);
  assert.equal(parsePinSlashArgument("off"), false);
  assert.equal(parsePinSlashArgument("unpin"), false);
  assert.equal(parsePinSlashArgument("取消置顶"), false);
});

test("createWorkspacePinInFlightGuard prevents concurrent toggles per workspace", () => {
  const guard = createWorkspacePinInFlightGuard();
  assert.equal(guard.tryAcquire("wks_1"), true);
  assert.equal(guard.isInFlight("wks_1"), true);
  assert.equal(guard.tryAcquire("wks_1"), false);
  assert.equal(guard.tryAcquire("wks_2"), true);
  guard.release("wks_1");
  assert.equal(guard.isInFlight("wks_1"), false);
  assert.equal(guard.tryAcquire("wks_1"), true);
  guard.clear();
  assert.equal(guard.isInFlight("wks_1"), false);
  assert.equal(guard.isInFlight("wks_2"), false);
});

test("pluginSettings schema exposes workspacePinHeaderButtonMode with mobile_compact default", () => {
  assert.equal(WorkspacePinHeaderButtonModeSchema.parse("mobile_compact"), "mobile_compact");
  assert.equal(WorkspacePinHeaderButtonModeSchema.parse("all_platforms"), "all_platforms");
  assert.equal(WorkspacePinHeaderButtonModeSchema.parse("off"), "off");
  assert.throws(() => WorkspacePinHeaderButtonModeSchema.parse("invalid"));
  assert.equal(isWorkspacePinHeaderButtonMode("mobile_compact"), true);
  assert.equal(isWorkspacePinHeaderButtonMode("bogus"), false);

  const parsed = pluginSettings.schema.parse({});
  assert.equal(parsed.workspacePinHeaderButtonMode, "mobile_compact");
});

test("workspace-pin-bridge enforces onlyIfDefault source precedence and broadcasts without DOM", () => {
  resetWorkspacePinBridgeForTests();
  try {
    assert.equal(getWorkspacePinHeaderButtonMode(), "mobile_compact");
    assert.equal(getWorkspacePinHeaderButtonStatus().source, "default");

    const modeEvents: Array<{ mode: string; source: string }> = [];
    const statusEvents: Array<{ visible: boolean; registeredCount: number; pinnedCount: number }> = [];

    const unsubMode = subscribeWorkspacePinMode((mode, source) => {
      modeEvents.push({ mode, source });
    });
    const unsubThrow = subscribeWorkspacePinMode(() => {
      throw new Error("isolated listener failure");
    });
    const unsubStatus = subscribeWorkspacePinStatus((st) => {
      statusEvents.push({
        visible: st.visible,
        registeredCount: st.registeredCount,
        pinnedCount: st.pinnedCount,
      });
    });

    assert.equal(
      setWorkspacePinHeaderButtonMode("all_platforms", "host_settings", {
        onlyIfDefault: true,
      }),
      true,
    );
    assert.equal(getWorkspacePinHeaderButtonMode(), "all_platforms");
    assert.equal(getWorkspacePinHeaderButtonStatus().source, "host_settings");

    assert.equal(
      setWorkspacePinHeaderButtonMode("off", "host_settings", { onlyIfDefault: true }),
      false,
    );
    assert.equal(getWorkspacePinHeaderButtonMode(), "all_platforms");

    updateWorkspacePinHeaderButtonStatus({
      platformOS: "ios",
      viewportWidth: 390,
      compactViewport: true,
      visible: true,
      registeredCount: 4,
      pinnedCount: 2,
      lastActionSummary: "Pinned wks_demo",
    });

    const st = getWorkspacePinHeaderButtonStatus();
    assert.equal(st.platformOS, "ios");
    assert.equal(st.registeredCount, 4);
    assert.equal(st.pinnedCount, 2);
    assert.equal(st.lastActionSummary, "Pinned wks_demo");
    assert.equal(modeEvents.length, 1);
    assert.ok(statusEvents.length >= 2);

    unsubMode();
    unsubThrow();
    unsubStatus();
  } finally {
    resetWorkspacePinBridgeForTests();
  }
});

test("handleToggleWorkspacePin prefers SDK ref.setPinned, reports dryRun truth, and never fakes ok on transport error", async () => {
  const sdkCalls: Array<{ id: string; pinned: boolean }> = [];
  const ctxWithSdk = {
    paseo: {
      workspaces: {
        list: async () => ({
          entries: [{ id: "wks_alpha", title: "Alpha", pinnedAt: null }],
        }),
        ref: (id: string) => ({
          setPinned: async (pinned: boolean) => {
            sdkCalls.push({ id, pinned });
            return { pinnedAt: pinned ? "2026-12-17T10:05:00.000Z" : null };
          },
        }),
      },
    },
  } as unknown as Parameters<typeof handleToggleWorkspacePin>[1];

  const dryRes = await handleToggleWorkspacePin(
    { workspaceId: "wks_alpha", dryRun: true },
    ctxWithSdk,
  );
  assert.equal(dryRes.ok, true);
  assert.equal(dryRes.pinned, false);
  assert.equal(sdkCalls.length, 0);

  const pinRes = await handleToggleWorkspacePin(
    { workspaceId: "wks_alpha" },
    ctxWithSdk,
  );
  assert.equal(pinRes.ok, true);
  assert.equal(pinRes.pinned, true);
  assert.equal(pinRes.pinnedAt, "2026-12-17T10:05:00.000Z");
  assert.deepEqual(sdkCalls, [{ id: "wks_alpha", pinned: true }]);

  const ctxBroken = {
    paseo: {
      workspaces: {
        list: async () => ({
          entries: [{ id: "wks_alpha", title: "Alpha", pinnedAt: null }],
        }),
      },
    },
  } as unknown as Parameters<typeof handleToggleWorkspacePin>[1];

  const failRes = await handleToggleWorkspacePin(
    { workspaceId: "wks_alpha", pinned: true },
    ctxBroken,
    {
      bridge: {
        setWorkspacePinned: async () => {
          throw new Error("daemon rejected pin");
        },
      },
    },
  );
  assert.equal(failRes.ok, false);
  assert.equal(failRes.pinned, false);
  assert.match(failRes.message, /daemon rejected pin/);
});
