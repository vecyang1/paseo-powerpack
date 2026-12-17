import assert from "node:assert/strict";
import { test } from "node:test";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { handleManageHarnessCatalogs } from "../server/agent-history-handlers";

const DUMMY_CTX = {} as PluginHandlerContext;

test("handleManageHarnessCatalogs maps native agy source, agy version, label drift, and order drift", async () => {
  const sample = {
    ok: false,
    catalog_signature: "a1b2c3d4e5f6",
    synced_at: "2026-11-21T16:50:00+0800",
    antigravity: {
      catalog_source: "agy_cli_native_codeassist",
      agy_cli_version: "1.5.14",
      models: [
        { id: "gemini-4-hydrogen-high", label: "Gemini 4 Hydrogen (High)" },
        { id: "gemini-pro-orchestrator", label: "Orchestrator (Carbon)" },
      ],
      ready_models_count: 2,
      exhausted_models_count: 0,
      native_ids: ["gemini-4-hydrogen-high"],
      non_native_ids: ["gemini-pro-orchestrator"],
    },
    harnesses: {
      antigravity: {
        paseo_model_count: 2,
        upstream_count: 2,
        in_sync: false,
        paseo_top_models: ["gemini-4-hydrogen-high", "gemini-pro-orchestrator"],
        missing_in_paseo: [],
        label_drift_in_paseo: [
          {
            id: "gemini-pro-orchestrator",
            paseo: "Orchestrator (Carbon) · 暂无可用账号",
            desired: "Orchestrator (Carbon)",
          },
        ],
        order_drift_in_paseo: true,
      },
    },
    paid_proxy_disabled_accounts: [],
    actions: [],
    issues: [
      "Paseo in-memory `antigravity` snapshot has 1 stale model name(s): gemini-pro-orchestrator",
    ],
  };

  const res = await handleManageHarnessCatalogs({ action: "status" }, DUMMY_CTX, {
    exec: async () => ({ stdout: JSON.stringify(sample) }),
  });
  assert.equal(res.ok, false);
  assert.equal(res.catalogSource, "agy_cli_native_codeassist");
  assert.equal(res.agyCliVersion, "1.5.14");
  assert.equal(res.harnesses.length, 1);
  assert.equal(res.harnesses[0]?.inSync, false);
  assert.equal(res.harnesses[0]?.orderDrift, true);
  assert.deepEqual(res.harnesses[0]?.labelDrift, [
    {
      id: "gemini-pro-orchestrator",
      paseo: "Orchestrator (Carbon) · 暂无可用账号",
      desired: "Orchestrator (Carbon)",
    },
  ]);
});
