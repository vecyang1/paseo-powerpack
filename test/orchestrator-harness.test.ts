import { test } from "node:test";
import assert from "node:assert/strict";
import { handleManageOrchestratorHarness } from "../server/orchestrator-harness-handlers";
import {
  OrchestratorAcpCapabilitiesSchema,
  OrchestratorHarnessOutputSchema,
  OrchestratorSettingsDriftSchema,
} from "../shared/orchestrator-harness-contracts";
import {
  collectUpstreamIssueLinks,
  formatAcpCapabilitiesLines,
  formatAcpExtraControl,
  formatSettingsDriftLine,
  parseUpstreamIssueRef,
} from "../shared/orchestrator-harness-format";

const SAMPLE_STATUS = {
  ok: true,
  action: "status",
  checkedAt: "2026-11-21T00:25:00Z",
  route: "native",
  routeSource: "default",
  configPath: "/tmp/paseo-patches.json",
  launcher: {
    path: "/Users/test/.local/bin/agy",
    exists: true,
    nativePassthrough: true,
    stripsEffort: true,
    normalizesG1Pro: true,
    respectsRouteConfig: true,
    hasNativeLauncherMarker: true,
    issues: [],
  },
  nativeAuth: {
    tokenFileExists: true,
    email: "primary@example.com",
    authMethod: "consumer",
    tokenExpired: false,
    tokenExpiry: "2026-11-21 09:10:35 +0800 CST",
    tier: "ULTRA",
    geminiPct: 87,
    neonPct: 87,
    carbonPct: 87,
    argonPct: 87,
    backupUltraAccounts: [{ email: "backup@example.com", geminiPct: 98 }],
  },
  models: [
    {
      id: "gemini-pro-orchestrator-neon",
      label: "Orchestrator (Neon)",
      plannerFamily: "Gemini 4 Neon",
      plannerEnum: "MODEL_PLACEHOLDER_M537",
      thinkingLevel: "XHigh (100)",
      executorModel: "gemini-flash-worker-agy",
      executorLabel: "Gemini 4 Hydrogen (Orchestrator)",
      executorEnum: "MODEL_PLACEHOLDER_M669",
      nativeUltra: true,
      backingFamily: "gemini-4-neon",
    },
  ],
  recentSessions: {
    total: 2,
    nativePlanExecute: 1,
    nativeSinglePhase: 0,
    degradedByom: 1,
    sessions: [],
  },
  proxyThinkingBug: {
    dbExists: true,
    lookbackHours: 24,
    affectedCount: 27,
    affectedModels: ["gemini-pro-orchestrator-neon"],
    bugPresent: true,
    detail: "27 zeroed",
  },
  issues: [],
  warnings: [],
  message: "Native Orchestrator ready (primary@example.com, route=native)",
};

test("handleManageOrchestratorHarness maps status, probe, set_route, and reset cleanly", async () => {
  const seenArgs: string[][] = [];
  const exec = async (args: string[]) => {
    seenArgs.push(args);
    if (args[0] === "config") {
      return { stdout: JSON.stringify({ ...SAMPLE_STATUS, route: "proxy", routeSource: "paseo-patches.json" }) };
    }
    if (args[0] === "probe") {
      return {
        stdout: JSON.stringify({
          ...SAMPLE_STATUS,
          probe: {
            ok: true,
            model: "gemini-pro-orchestrator-neon",
            liveTurn: args.includes("--live-turn"),
            durationMs: 1200,
            checks: [{ name: "launcher_native_effort_probe", ok: true, model: "gemini-pro-orchestrator-neon", rc: 0, detail: "ok" }],
            liveReceipt: null,
          },
        }),
      };
    }
    return { stdout: JSON.stringify(SAMPLE_STATUS) };
  };

  const st = await handleManageOrchestratorHarness({ action: "status" }, { exec, homeDir: "/tmp" });
  assert.equal(st.ok, true);
  assert.equal(st.route, "native");
  assert.equal(st.nativeAuth.email, "primary@example.com");
  assert.equal(st.proxyThinkingBug.affectedCount, 27);

  const pr = await handleManageOrchestratorHarness({ action: "probe" }, { exec, homeDir: "/tmp" });
  assert.equal(pr.probe?.ok, true);
  assert.equal(pr.probe?.liveTurn, false);

  const lpr = await handleManageOrchestratorHarness({ action: "live_probe" }, { exec, homeDir: "/tmp" });
  assert.equal(lpr.probe?.liveTurn, true);

  const sr = await handleManageOrchestratorHarness({ action: "set_route", route: "proxy" }, { exec, homeDir: "/tmp" });
  assert.equal(sr.route, "proxy");

  const rs = await handleManageOrchestratorHarness({ action: "reset" }, { exec, homeDir: "/tmp" });
  assert.equal(rs.action, "reset");
  assert.deepEqual(seenArgs, [
    ["status", "--json"],
    ["probe", "--model", "gemini-pro-orchestrator-neon", "--json"],
    ["probe", "--model", "gemini-pro-orchestrator-neon", "--live-turn", "--json"],
    ["config", "--route", "proxy", "--json"],
    ["reset", "--json"],
  ]);
});

test("handleManageOrchestratorHarness fails gracefully on CLI error", async () => {
  const res = await handleManageOrchestratorHarness(
    { action: "status" },
    {
      exec: async () => {
        throw new Error("cli unavailable");
      },
      homeDir: "/tmp",
    },
  );
  assert.equal(res.ok, false);
  assert.match(res.message, /cli unavailable/);
  assert.doesNotThrow(() => OrchestratorHarnessOutputSchema.parse(res));
});

test("handleManageOrchestratorHarness preserves acpCapabilities, settingsDrift, upstreamRefs, and sufficient probe timeouts", async () => {
  const seenTimeouts: Record<string, number> = {};
  const UPSTREAM_REFS = [
    "google-antigravity/antigravity-cli#2063",
    "google-antigravity/antigravity-cli#2286",
  ];

  const exec = async (args: string[], timeoutMs: number) => {
    const key = args.includes("--live-turn") ? "live_probe" : args[0];
    seenTimeouts[key] = timeoutMs;
    if (args[0] === "status") {
      return {
        stdout: JSON.stringify({
          ...SAMPLE_STATUS,
          settingsDrift: {
            configured: true,
            planner: "gemini-4-neon (xhigh)",
            executor: "gemini-4-hydrogen (medium)",
            ignoredByAcp: true,
            settingsPath: "$HOME/.gemini/antigravity-cli/settings.json",
            message:
              "本机 $HOME/.gemini/antigravity-cli/settings.json 已配置 orchestrator，当前 agy acp 会忽略此配置，仅原生终端 agy 生效",
          },
          upstreamRefs: UPSTREAM_REFS,
          warnings: [
            "本机 $HOME/.gemini/antigravity-cli/settings.json 已配置 orchestrator，当前 agy acp 会忽略此配置，仅原生终端 agy 生效",
          ],
        }),
      };
    }
    if (args[0] === "probe" && !args.includes("--live-turn")) {
      return {
        stdout: JSON.stringify({
          ...SAMPLE_STATUS,
          settingsDrift: {
            configured: false,
            planner: "",
            executor: "",
            ignoredByAcp: true,
            settingsPath: "$HOME/.gemini/antigravity-cli/settings.json",
            message: "",
          },
          upstreamRefs: UPSTREAM_REFS,
          acpCapabilities: {
            ok: true,
            agyVersion: "1.5.32",
            modelId: "gemini-pro-orchestrator-neon",
            exposedConfigIds: ["model", "mode"],
            hasThoughtLevel: false,
            thoughtLevels: [],
            extraControls: [],
            supportsPlannerEffort: false,
            supportsExecutorConfig: false,
            upstreamRefs: UPSTREAM_REFS,
            error: null,
          },
          probe: {
            ok: true,
            model: "gemini-pro-orchestrator-neon",
            liveTurn: false,
            durationMs: 36192,
            checks: [
              {
                name: "launcher_native_effort_probe",
                ok: true,
                model: "gemini-pro-orchestrator-neon",
                rc: 0,
                detail: "rc=0, adjustable=false",
              },
              {
                name: "acp_config_options_probe",
                ok: true,
                model: "gemini-pro-orchestrator-neon",
                rc: 0,
                detail: "agy=1.5.32 exposed=['model', 'mode']",
              },
            ],
            liveReceipt: null,
          },
        }),
      };
    }
    return {
      stdout: JSON.stringify({
        ...SAMPLE_STATUS,
        upstreamRefs: UPSTREAM_REFS,
        acpCapabilities: {
          ok: true,
          agyVersion: "1.6.0",
          modelId: "gemini-pro-orchestrator-neon",
          exposedConfigIds: [
            "model",
            "thought_level",
            "executor_model",
            "executor_thought_level",
            "auto_verify",
            "mode",
          ],
          hasThoughtLevel: true,
          thoughtLevels: ["low", "medium", "high", "xhigh"],
          extraControls: [
            {
              id: "executor_model",
              name: "Executor Model",
              category: "model",
              type: "select",
              currentValue: "gemini-flash-worker-agy",
              choiceCount: 2,
            },
            {
              id: "executor_thought_level",
              name: "Executor Effort",
              category: "thought_level",
              type: "select",
              currentValue: "medium",
              choiceCount: 3,
            },
            {
              id: "auto_verify",
              name: "Auto Verify",
              category: "other",
              type: "boolean",
              currentValue: true,
              choiceCount: 0,
            },
          ],
          supportsPlannerEffort: true,
          supportsExecutorConfig: true,
          upstreamRefs: UPSTREAM_REFS,
          error: null,
        },
        probe: {
          ok: true,
          model: "gemini-pro-orchestrator-neon",
          liveTurn: true,
          durationMs: 42000,
          checks: [],
          liveReceipt: null,
        },
      }),
    };
  };

  const st = await handleManageOrchestratorHarness({ action: "status" }, { exec, homeDir: "/tmp" });
  assert.doesNotThrow(() => OrchestratorHarnessOutputSchema.parse(st));
  assert.doesNotThrow(() => OrchestratorSettingsDriftSchema.parse(st.settingsDrift));
  assert.equal(st.ok, true);
  assert.equal(st.settingsDrift?.configured, true);
  assert.equal(st.settingsDrift?.planner, "gemini-4-neon (xhigh)");
  assert.equal(st.settingsDrift?.executor, "gemini-4-hydrogen (medium)");
  assert.equal(st.settingsDrift?.ignoredByAcp, true);
  assert.deepEqual(st.upstreamRefs, UPSTREAM_REFS);

  const pr = await handleManageOrchestratorHarness({ action: "probe" }, { exec, homeDir: "/tmp" });
  assert.doesNotThrow(() => OrchestratorHarnessOutputSchema.parse(pr));
  assert.doesNotThrow(() => OrchestratorAcpCapabilitiesSchema.parse(pr.acpCapabilities));
  assert.equal(pr.acpCapabilities?.ok, true);
  assert.equal(pr.acpCapabilities?.agyVersion, "1.5.32");
  assert.deepEqual(pr.acpCapabilities?.exposedConfigIds, ["model", "mode"]);
  assert.equal(pr.acpCapabilities?.hasThoughtLevel, false);
  assert.deepEqual(pr.acpCapabilities?.thoughtLevels, []);
  assert.deepEqual(pr.acpCapabilities?.extraControls, []);
  assert.equal(pr.acpCapabilities?.supportsPlannerEffort, false);
  assert.equal(pr.acpCapabilities?.supportsExecutorConfig, false);
  assert.equal(pr.acpCapabilities?.error, null);
  assert.ok(seenTimeouts.probe >= 75_000, `probe timeout too short: ${seenTimeouts.probe}`);

  const lpr = await handleManageOrchestratorHarness({ action: "live_probe" }, { exec, homeDir: "/tmp" });
  assert.doesNotThrow(() => OrchestratorHarnessOutputSchema.parse(lpr));
  assert.equal(lpr.acpCapabilities?.agyVersion, "1.6.0");
  assert.equal(lpr.acpCapabilities?.hasThoughtLevel, true);
  assert.deepEqual(lpr.acpCapabilities?.thoughtLevels, ["low", "medium", "high", "xhigh"]);
  assert.equal(lpr.acpCapabilities?.supportsPlannerEffort, true);
  assert.equal(lpr.acpCapabilities?.supportsExecutorConfig, true);
  assert.equal(lpr.acpCapabilities?.extraControls.length, 3);
  assert.deepEqual(lpr.acpCapabilities?.extraControls[1], {
    id: "executor_thought_level",
    name: "Executor Effort",
    category: "thought_level",
    type: "select",
    currentValue: "medium",
    choiceCount: 3,
  });
  assert.equal(lpr.acpCapabilities?.extraControls[2]?.currentValue, "true");
  assert.ok(seenTimeouts.live_probe >= 135_000, `live_probe timeout too short: ${seenTimeouts.live_probe}`);
});

test("handleManageOrchestratorHarness stays backward compatible when legacy CLI omits new fields and preserves ACP probe errors", async () => {
  const legacyRes = await handleManageOrchestratorHarness(
    { action: "status" },
    {
      exec: async () => ({ stdout: JSON.stringify(SAMPLE_STATUS) }),
      homeDir: "/tmp",
    },
  );
  assert.doesNotThrow(() => OrchestratorHarnessOutputSchema.parse(legacyRes));
  assert.equal(legacyRes.acpCapabilities, undefined);
  assert.equal(legacyRes.settingsDrift, undefined);
  assert.equal(legacyRes.upstreamRefs, undefined);

  const errProbe = await handleManageOrchestratorHarness(
    { action: "probe" },
    {
      exec: async () => ({
        stdout: JSON.stringify({
          ...SAMPLE_STATUS,
          ok: false,
          acpCapabilities: {
            ok: false,
            agyVersion: "1.5.32",
            modelId: "gemini-pro-orchestrator-neon",
            exposedConfigIds: [],
            hasThoughtLevel: false,
            thoughtLevels: [],
            extraControls: [],
            supportsPlannerEffort: false,
            supportsExecutorConfig: false,
            upstreamRefs: ["google-antigravity/antigravity-cli#2063"],
            error: "ACP configOptions probe timed out after 12.0s",
          },
        }),
      }),
      homeDir: "/tmp",
    },
  );
  assert.doesNotThrow(() => OrchestratorHarnessOutputSchema.parse(errProbe));
  assert.equal(errProbe.ok, false);
  assert.equal(errProbe.acpCapabilities?.ok, false);
  assert.equal(errProbe.acpCapabilities?.error, "ACP configOptions probe timed out after 12.0s");
});

test("parseUpstreamIssueRef and collectUpstreamIssueLinks validate refs strictly and deduplicate", () => {
  assert.deepEqual(parseUpstreamIssueRef("google-antigravity/antigravity-cli#2063"), {
    ref: "google-antigravity/antigravity-cli#2063",
    url: "https://github.com/google-antigravity/antigravity-cli/issues/2063",
  });
  assert.deepEqual(parseUpstreamIssueRef("  a/repo.js#1  "), {
    ref: "a/repo.js#1",
    url: "https://github.com/a/repo.js/issues/1",
  });

  // Malicious, traversal, dot-edge, and zero/leading-zero issue refs must be rejected
  assert.equal(parseUpstreamIssueRef("javascript:alert(1)#1"), null);
  assert.equal(parseUpstreamIssueRef("../evil#1"), null);
  assert.equal(parseUpstreamIssueRef("./evil#1"), null);
  assert.equal(parseUpstreamIssueRef("owner/..#1"), null);
  assert.equal(parseUpstreamIssueRef("owner/.#1"), null);
  assert.equal(parseUpstreamIssueRef("owner/.hidden#1"), null);
  assert.equal(parseUpstreamIssueRef("owner/repo.#1"), null);
  assert.equal(parseUpstreamIssueRef("-bad/repo#1"), null);
  assert.equal(parseUpstreamIssueRef("a/b#0"), null);
  assert.equal(parseUpstreamIssueRef("a/b#01"), null);
  assert.equal(parseUpstreamIssueRef("not-a-ref"), null);

  assert.deepEqual(collectUpstreamIssueLinks(null), []);
  assert.deepEqual(collectUpstreamIssueLinks(undefined), []);
  assert.deepEqual(collectUpstreamIssueLinks({}), []);
  assert.deepEqual(
    collectUpstreamIssueLinks({
      acpCapabilities: {
        ok: true,
        agyVersion: "1.5.32",
        modelId: "gemini-pro-orchestrator-neon",
        exposedConfigIds: ["model", "mode"],
        hasThoughtLevel: false,
        thoughtLevels: [],
        extraControls: [],
        supportsPlannerEffort: false,
        supportsExecutorConfig: false,
        upstreamRefs: ["google-antigravity/antigravity-cli#2063", "../evil#1"],
        error: null,
      },
      upstreamRefs: [
        "google-antigravity/antigravity-cli#2063",
        "google-antigravity/antigravity-cli#2286",
        "a/b#0",
      ],
    }),
    [
      {
        ref: "google-antigravity/antigravity-cli#2063",
        url: "https://github.com/google-antigravity/antigravity-cli/issues/2063",
      },
      {
        ref: "google-antigravity/antigravity-cli#2286",
        url: "https://github.com/google-antigravity/antigravity-cli/issues/2286",
      },
    ],
  );
});

test("formatAcpExtraControl handles boolean toggle, multi-choice select, and zero-choice controls", () => {
  assert.equal(
    formatAcpExtraControl(
      {
        id: "auto_verify",
        name: "Auto Verify",
        category: "other",
        type: "boolean",
        currentValue: "true",
        choiceCount: 0,
      },
      true,
    ),
    "Auto Verify [auto_verify] = true，开关",
  );
  assert.equal(
    formatAcpExtraControl(
      {
        id: "auto_verify",
        name: "Auto Verify",
        category: "other",
        type: "boolean",
        currentValue: "true",
        choiceCount: 0,
      },
      false,
    ),
    "Auto Verify [auto_verify] = true, toggle",
  );
  assert.equal(
    formatAcpExtraControl(
      {
        id: "executor_model",
        name: "Executor Model",
        category: "model",
        type: "select",
        currentValue: "gemini-flash-worker-agy",
        choiceCount: 2,
      },
      true,
    ),
    "Executor Model [executor_model] = gemini-flash-worker-agy，2 个选项",
  );
  assert.equal(
    formatAcpExtraControl(
      {
        id: "custom_note",
        name: "custom_note",
        category: "other",
        type: "text",
        currentValue: null,
        choiceCount: 0,
      },
      false,
    ),
    "custom_note = unset",
  );
});

test("formatAcpCapabilitiesLines respects supportsPlannerEffort and supportsExecutorConfig as sole truth sources", () => {
  // hasThoughtLevel=true with empty thoughtLevels & supportsPlannerEffort=false must NOT misreport exposed;
  // supportsExecutorConfig=false with non-executor extraControls must NOT misreport executor exposed and must route to otherControlsLine.
  const nonExecutorOnlyCap = {
    ok: true,
    agyVersion: "1.5.32",
    modelId: "gemini-pro-orchestrator-neon",
    exposedConfigIds: ["model", "mode", "auto_verify"],
    hasThoughtLevel: true,
    thoughtLevels: [],
    extraControls: [
      {
        id: "auto_verify",
        name: "Auto Verify",
        category: "other",
        type: "boolean",
        currentValue: "true",
        choiceCount: 0,
      },
    ],
    supportsPlannerEffort: false,
    supportsExecutorConfig: false,
    upstreamRefs: [],
    error: null,
  };

  const zhUnexposed = formatAcpCapabilitiesLines(nonExecutorOnlyCap, true);
  assert.equal(zhUnexposed.plannerEffortLine, "规划推理强度：ACP 未暴露");
  assert.equal(zhUnexposed.executorConfigLine, "执行器配置：ACP 未暴露");
  assert.equal(zhUnexposed.otherControlsLine, "其他 ACP 控件：Auto Verify [auto_verify] = true，开关");

  const enUnexposed = formatAcpCapabilitiesLines(nonExecutorOnlyCap, false);
  assert.equal(enUnexposed.plannerEffortLine, "Planner effort: not exposed by ACP");
  assert.equal(enUnexposed.executorConfigLine, "Executor config: not exposed by ACP");
  assert.equal(enUnexposed.otherControlsLine, "Other ACP controls: Auto Verify [auto_verify] = true, toggle");

  // Positive branch: exposed planner thoughtLevels + executor controls separated from other controls (zh & en)
  const exposedCap = {
    ok: true,
    agyVersion: "1.6.0",
    modelId: "gemini-pro-orchestrator-neon",
    exposedConfigIds: ["model", "thought_level", "executor_model", "executor_thought_level", "auto_verify", "mode"],
    hasThoughtLevel: true,
    thoughtLevels: ["low", "medium", "high", "xhigh"],
    extraControls: [
      {
        id: "executor_model",
        name: "Executor Model",
        category: "model",
        type: "select",
        currentValue: "gemini-flash-worker-agy",
        choiceCount: 2,
      },
      {
        id: "executor_thought_level",
        name: "Executor Effort",
        category: "thought_level",
        type: "select",
        currentValue: "medium",
        choiceCount: 3,
      },
      {
        id: "auto_verify",
        name: "Auto Verify",
        category: "other",
        type: "boolean",
        currentValue: "true",
        choiceCount: 0,
      },
    ],
    supportsPlannerEffort: true,
    supportsExecutorConfig: true,
    upstreamRefs: [],
    error: null,
  };

  const zhExposed = formatAcpCapabilitiesLines(exposedCap, true);
  assert.match(zhExposed.overviewLine, /^agy 1\.6\.0 · gemini-pro-orchestrator-neon · 已暴露 configOptions：/);
  assert.equal(zhExposed.plannerEffortLine, "规划推理强度：已暴露 · low, medium, high, xhigh");
  assert.equal(
    zhExposed.executorConfigLine,
    "执行器配置：已暴露 · Executor Model [executor_model] = gemini-flash-worker-agy，2 个选项；Executor Effort [executor_thought_level] = medium，3 个选项",
  );
  assert.equal(zhExposed.otherControlsLine, "其他 ACP 控件：Auto Verify [auto_verify] = true，开关");

  const enExposed = formatAcpCapabilitiesLines(exposedCap, false);
  assert.equal(enExposed.plannerEffortLine, "Planner effort: exposed · low, medium, high, xhigh");
  assert.equal(
    enExposed.executorConfigLine,
    "Executor config: exposed · Executor Model [executor_model] = gemini-flash-worker-agy, 2 choices; Executor Effort [executor_thought_level] = medium, 3 choices",
  );
  assert.equal(enExposed.otherControlsLine, "Other ACP controls: Auto Verify [auto_verify] = true, toggle");

  // Error branch (ok=false)
  const errCap = {
    ok: false,
    agyVersion: "1.5.32",
    modelId: "gemini-pro-orchestrator-neon",
    exposedConfigIds: [],
    hasThoughtLevel: false,
    thoughtLevels: [],
    extraControls: [],
    supportsPlannerEffort: false,
    supportsExecutorConfig: false,
    upstreamRefs: [],
    error: "ACP configOptions probe timed out after 12.0s",
  };
  const zhErr = formatAcpCapabilitiesLines(errCap, true);
  assert.equal(
    zhErr.overviewLine,
    "探测失败（agy 1.5.32 · gemini-pro-orchestrator-neon）：ACP configOptions probe timed out after 12.0s",
  );
  assert.equal(zhErr.plannerEffortLine, null);
  assert.equal(zhErr.executorConfigLine, null);
  assert.equal(zhErr.otherControlsLine, null);

  const enErr = formatAcpCapabilitiesLines({ ...errCap, error: null }, false);
  assert.equal(enErr.overviewLine, "Probe failed (agy 1.5.32 · gemini-pro-orchestrator-neon): unknown error");
  assert.equal(enErr.otherControlsLine, null);
});

test("formatSettingsDriftLine covers null, undefined, unconfigured, ignoredByAcp=true, and ignoredByAcp=false", () => {
  assert.equal(formatSettingsDriftLine(null, true), null);
  assert.equal(formatSettingsDriftLine(undefined, false), null);
  assert.equal(
    formatSettingsDriftLine(
      {
        configured: false,
        planner: "",
        executor: "",
        ignoredByAcp: true,
        settingsPath: "$HOME/.gemini/antigravity-cli/settings.json",
        message: "",
      },
      true,
    ),
    null,
  );

  const drift = {
    configured: true,
    planner: "gemini-4-neon (xhigh)",
    executor: "gemini-4-hydrogen (medium)",
    ignoredByAcp: true,
    settingsPath: "$HOME/.gemini/antigravity-cli/settings.json",
    message: "",
  };
  assert.equal(
    formatSettingsDriftLine(drift, true),
    "配置漂移：$HOME/.gemini/antigravity-cli/settings.json 已设 planner=gemini-4-neon (xhigh) · executor=gemini-4-hydrogen (medium)；当前 agy acp 忽略此配置，仅原生终端 agy 生效。",
  );
  assert.equal(
    formatSettingsDriftLine(drift, false),
    "Config drift: $HOME/.gemini/antigravity-cli/settings.json sets planner=gemini-4-neon (xhigh) · executor=gemini-4-hydrogen (medium); current agy acp ignores this and it only applies in native terminal agy.",
  );
  assert.equal(
    formatSettingsDriftLine({ ...drift, ignoredByAcp: false }, true),
    "本机配置：$HOME/.gemini/antigravity-cli/settings.json 已设 planner=gemini-4-neon (xhigh) · executor=gemini-4-hydrogen (medium)。",
  );
  assert.equal(
    formatSettingsDriftLine({ ...drift, ignoredByAcp: false }, false),
    "Local config: $HOME/.gemini/antigravity-cli/settings.json sets planner=gemini-4-neon (xhigh) · executor=gemini-4-hydrogen (medium).",
  );
});
