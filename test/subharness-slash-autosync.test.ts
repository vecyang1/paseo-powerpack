import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  buildSlashAutocompleteCatalog,
  parseSkillFrontmatterMetaNode,
} from "../server/agent-history-handlers";
import {
  applySubharnessSlashCatalogSnapshot,
  configureSubharnessSlashCatalogSync,
  ensureAntigravityInlineSkillAutocompleteBridge,
  mergeSubharnessSlashCatalogIntoCommands,
  normalizeListCommandsResponsePayload,
  refreshSubharnessSlashCatalogNow,
  resetSubharnessSlashCatalogForTest,
} from "../client/web";

test("parseSkillFrontmatterMetaNode parses folded YAML descriptions, name overrides, and disable flags", () => {
  const runWorkflowMd = [
    "---",
    "name: run-workflow",
    "description: >-",
    "  How to write and run a dynamic workflow script with the `run_workflow` tool:",
    "  a Python script that orchestrates many agents with `agent` and `parallel`.",
    "---",
    "",
    "# Dynamic workflows",
  ].join("\n");

  const parsed = parseSkillFrontmatterMetaNode(runWorkflowMd, "run-workflow", "Invoke");
  assert.equal(parsed.disabled, false);
  assert.equal(parsed.slug, "run-workflow");
  assert.notEqual(parsed.description, ">-");
  assert.ok(parsed.description.startsWith("How to write and run a dynamic workflow script"));

  const guideMd = [
    "---",
    "name: antigravity-guide",
    "description: Comprehensive guide for AGY.",
    "---",
  ].join("\n");
  const parsedGuide = parseSkillFrontmatterMetaNode(guideMd, "antigravity_guide", "Invoke");
  assert.equal(parsedGuide.slug, "antigravity-guide");

  const disabledMd = [
    "---",
    "name: swarm_monitor",
    "disable-slash-command: true",
    "---",
  ].join("\n");
  assert.equal(parseSkillFrontmatterMetaNode(disabledMd, "swarm_monitor", "Invoke").disabled, true);
});

test("buildSlashAutocompleteCatalog discovers sub-harness builtins, plugins, and dynamic native commands with O(1) unchanged check", async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-slash-cat-"));
  try {
    const cliBuiltin = path.join(tmpHome, ".gemini", "antigravity-cli", "builtin");
    fs.mkdirSync(path.join(cliBuiltin, "skills", "run-workflow"), { recursive: true });
    fs.mkdirSync(path.join(cliBuiltin, "skills", "swarm_narrator"), { recursive: true });
    fs.writeFileSync(path.join(cliBuiltin, ".checksum"), "builtin:abc123\n");
    fs.writeFileSync(
      path.join(cliBuiltin, "skills", "run-workflow", "SKILL.md"),
      "---\nname: run-workflow\ndescription: >-\n  Orchestrate Python agent workflows.\n---\n",
    );
    fs.writeFileSync(
      path.join(cliBuiltin, "skills", "swarm_narrator", "SKILL.md"),
      "---\nname: swarm_narrator\ndisable-slash-command: true\n---\n",
    );

    const cacheDir = path.join(tmpHome, ".paseo", "vec-patches");
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(
      path.join(cacheDir, "subharness-slash-cache.json"),
      JSON.stringify({
        agy_native_commands: [
          { name: "hyperplan", description: "Future native workflow command" },
        ],
        stamp: { agy_cli_builtin_checksum: "builtin:abc123" },
      }),
    );

    const first = await buildSlashAutocompleteCatalog({ homeDir: tmpHome });
    assert.equal(first.unchanged, false);
    assert.equal(first.needsBackgroundSync, false);
    const names = first.commands.map((c) => c.name);
    assert.ok(names.includes("run-workflow"));
    assert.ok(names.includes("hyperplan"));
    assert.ok(!names.includes("swarm_narrator"));
    const rw = first.commands.find((c) => c.name === "run-workflow");
    assert.equal(rw?.description, "Orchestrate Python agent workflows.");
    assert.equal(rw?.kind, "skill");

    // Subsequent call with matching signature short-circuits with unchanged=true
    const second = await buildSlashAutocompleteCatalog({
      homeDir: tmpHome,
      knownSignature: first.signature,
    });
    assert.equal(second.unchanged, true);
    assert.equal(second.commands.length, 0);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("Client SWR bridge merges new sub-harness slash commands into already-cached QueryClient agentCommands and WS responses without reload", async () => {
  resetSubharnessSlashCatalogForTest();
  try {
    let cachedData: unknown = [
      { name: "plan", description: "Plan implementation", kind: "command", argumentHint: "[task]" },
      { name: "wheel-check", description: ">-", kind: "command", argumentHint: "[skill]" },
      { name: "noisy-disabled-skill", description: "Should hide", kind: "skill", argumentHint: "" },
    ];
    let setQueryDataCalls = 0;
    const mockQuery = {
      queryKey: ["agentCommands", "local", "draft", "antigravity"],
      state: {
        get data() {
          return cachedData;
        },
      },
    };
    const mockQueryClient = {
      getQueryCache: () => ({
        getAll: () => [mockQuery],
        subscribe: () => () => {},
      }),
      setQueryData: (_key: unknown, nextData: unknown) => {
        setQueryDataCalls += 1;
        cachedData = nextData;
      },
    };

    const fakeWin = {
      JSON: {
        parse: JSON.parse.bind(JSON),
        stringify: JSON.stringify.bind(JSON),
      },
      __c: () =>
        new Map([
          [1, { publicModule: { exports: { queryClient: mockQueryClient } } }],
        ]),
    };

    ensureAntigravityInlineSkillAutocompleteBridge(fakeWin as never);

    let sigCounter = 1;
    configureSubharnessSlashCatalogSync({
      isEnabled: () => true,
      win: fakeWin as never,
      onFetchCatalog: async () => ({
        unchanged: false,
        signature: `sig-${sigCounter++}`,
        pinnedSlashCommands: ["run-workflow", "plan"],
        disabledSlashCommands: ["noisy-disabled-skill"],
        commands: [
          {
            name: "run-workflow",
            description: "How to write and run a dynamic workflow script with the run_workflow tool.",
            argumentHint: "",
            kind: "skill",
            pinned: true,
          },
          {
            name: "wheel-check",
            description: "Search existing wheels before writing custom code.",
            argumentHint: "",
            kind: "skill",
            pinned: false,
          },
        ],
      }),
    });

    await refreshSubharnessSlashCatalogNow({ force: true, win: fakeWin as never });

    const upgraded = cachedData as Array<{
      name: string;
      description: string;
      kind: string;
      argumentHint: string;
    }>;
    assert.ok(setQueryDataCalls >= 1);
    // Pinned `run-workflow` appears at index 0, `noisy-disabled-skill` is filtered out,
    // and `wheel-check` `">-"` description is repaired!
    assert.equal(upgraded[0].name, "run-workflow");
    assert.equal(upgraded[0].kind, "skill");
    assert.equal(upgraded[0].argumentHint, "");
    assert.ok(!upgraded.some((c) => c.name === "noisy-disabled-skill"));
    const wc = upgraded.find((c) => c.name === "wheel-check");
    assert.equal(wc?.description, "Search existing wheels before writing custom code.");

    // Also verify WS frames without `"[skill]"` (e.g. unpatched provider or cross-harness session) still merge `run-workflow`!
    const rawWs = JSON.stringify({
      type: "session",
      message: {
        type: "list_commands_response",
        payload: {
          agentId: "sess-1",
          requestId: "r-1",
          error: null,
          commands: [
            { name: "compact", description: "Compact context", kind: "command", argumentHint: "" },
          ],
        },
      },
    });
    const parsedWs = fakeWin.JSON.parse(rawWs) as {
      message: { payload: { commands: Array<{ name: string; kind: string; argumentHint: string }> } };
    };
    assert.ok(parsedWs.message.payload.commands.some((c) => c.name === "run-workflow" && c.kind === "skill"));
    assert.ok(parsedWs.message.payload.commands.every((c) => typeof c.argumentHint === "string"));

    // Verify idempotency: a second sweep with same signature does NOT re-invoke setQueryData
    const callsBefore = setQueryDataCalls;
    applySubharnessSlashCatalogSnapshot({
      signature: "sig-1",
      commands: [
        {
          name: "run-workflow",
          description: "How to write and run a dynamic workflow script with the run_workflow tool.",
          argumentHint: "",
          kind: "skill",
          pinned: true,
        },
      ],
      pinnedSlashCommands: ["run-workflow", "plan"],
      disabledSlashCommands: ["noisy-disabled-skill"],
    });
    const secondMerge = mergeSubharnessSlashCatalogIntoCommands(upgraded);
    assert.equal(secondMerge.changed, false);
    assert.equal(setQueryDataCalls, callsBefore);
  } finally {
    resetSubharnessSlashCatalogForTest();
  }
});
