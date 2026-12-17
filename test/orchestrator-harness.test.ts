import { test } from "node:test";
import assert from "node:assert/strict";
import { handleManageOrchestratorHarness } from "../server/orchestrator-harness-handlers";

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
});
