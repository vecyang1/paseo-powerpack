import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { resolveForkTargetAgentId } from "../client/fork-session-target";
import { inspectAntigravityRewindStatus } from "../server/agent-history-handlers";
import { buildForkArgs, parseForkOutput } from "../server/fork-session-handlers";

// Invented ids at the real shape; nothing here names a real agent.
const AGENT = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";

test("fork target: host agent context wins over the route", () => {
  assert.equal(resolveForkTargetAgentId({ context: "agent", agentId: AGENT }, "/ag/11111111-x", null), AGENT);
});

test("fork target: falls back to the /ag/<id> route, then the selected agent tab", () => {
  assert.equal(resolveForkTargetAgentId({ context: "workspace" }, `/h/x/ag/${AGENT}`, null), AGENT);
  assert.equal(resolveForkTargetAgentId({ context: "workspace" }, "/h/x/w/y", `workspace-tab-agent_${AGENT}`), AGENT);
});

test("fork target: no agent anywhere is null, not a guess", () => {
  assert.equal(resolveForkTargetAgentId({ context: "workspace" }, "/h/x/w/y", "workspace-tab-file_abc"), null);
  assert.equal(resolveForkTargetAgentId({}, null, "workspace-tab-agent_short"), null);
});

test("fork args: open by default, dry-run never opens, title is passed through", () => {
  assert.deepEqual(buildForkArgs({ agentId: ` ${AGENT} `, open: true, dryRun: false }), [
    "conversation", "fork-agent", AGENT, "--json", "--open",
  ]);
  assert.deepEqual(buildForkArgs({ agentId: AGENT, open: true, dryRun: true, title: "x" }), [
    "conversation", "fork-agent", AGENT, "--json", "--title", "x", "--dry-run",
  ]);
  assert.deepEqual(buildForkArgs({ agentId: AGENT, open: false, dryRun: false }), [
    "conversation", "fork-agent", AGENT, "--json",
  ]);
});

test("fork output: reads the last JSON line and turns garbage into an error", () => {
  assert.equal(parseForkOutput('noise\n{"agent_id":"5e6f7a8b"}').agent_id, "5e6f7a8b");
  assert.equal(parseForkOutput('{"error":"Fork this session clones Antigravity conversations only"}').error,
    "Fork this session clones Antigravity conversations only");
  assert.match(String(parseForkOutput("Traceback ...").error), /Unreadable fork output/);
});

test("rewind observability: detects patched, missing, off, and native ACP overlay states plus branch ledger", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-rewind-obs-"));
  const prevCfg = process.env.VEC_PASEO_PATCH_CONFIG;
  try {
    const cfgPath = path.join(tmp, "paseo-patches.json");
    const overlayDir = path.join(tmp, "overlay");
    const cliBase = path.join(tmp, "antigravity-cli");
    const providerPath = path.join(overlayDir, "antigravity-provider", "server", "provider.ts");
    await fs.mkdir(path.dirname(providerPath), { recursive: true });
    await fs.mkdir(cliBase, { recursive: true });
    process.env.VEC_PASEO_PATCH_CONFIG = cfgPath;

    await fs.writeFile(cfgPath, JSON.stringify({ rewind: "on" }), "utf8");
    await fs.writeFile(
      path.join(cliBase, "conversation_branches.jsonl"),
      `${JSON.stringify({
        at: "2026-11-24T11:00:00Z",
        kind: "rewind",
        source_conversation_id: "aaaaaaaa-1111-2222-3333-444444444444",
        conversation_id: "bbbbbbbb-1111-2222-3333-444444444444",
        steps_kept: 4,
      })}\n`,
      "utf8",
    );

    // 1. ACP provider without rewind patch -> mode="missing", ok=false
    await fs.writeFile(providerPath, 'const p = runAcpProvider({ command: ["agy", "acp"] });\n', "utf8");
    const missing = await inspectAntigravityRewindStatus({
      homeDir: tmp,
      cliBase,
      overlayDir,
      targetConversationId: null,
    });
    assert.equal(missing.ok, false);
    assert.equal(missing.mode, "missing");
    assert.equal(missing.ledgerCount, 1);
    assert.equal(missing.lastBranch?.stepsKept, 4);

    // 2. Patched ACP provider -> mode="patched", ok=true
    await fs.writeFile(
      providerPath,
      'const p = runAcpProvider({ command: ["agy", "acp"] });\n// vec-acp-rewind-v1:helper BEGIN\n// vec-acp-rewind-v1:helper END\n',
      "utf8",
    );
    const patched = await inspectAntigravityRewindStatus({
      homeDir: tmp,
      cliBase,
      overlayDir,
      targetConversationId: null,
    });
    assert.equal(patched.ok, true);
    assert.equal(patched.mode, "patched");
    assert.equal(patched.overlayPatched, true);

    // 3. Config rewind=off -> mode="off", ok=true
    await fs.writeFile(cfgPath, JSON.stringify({ rewind: "off" }), "utf8");
    const off = await inspectAntigravityRewindStatus({
      homeDir: tmp,
      cliBase,
      overlayDir,
      targetConversationId: null,
    });
    assert.equal(off.ok, true);
    assert.equal(off.enabled, false);
    assert.equal(off.mode, "off");

    // 4. Upstream native support -> mode="native", ok=true
    await fs.writeFile(cfgPath, JSON.stringify({ rewind: "on" }), "utf8");
    await fs.writeFile(
      providerPath,
      'const p = runAcpProvider({ command: ["agy", "acp"] });\nconst cap = "session.revert.conversation";\n',
      "utf8",
    );
    const native = await inspectAntigravityRewindStatus({
      homeDir: tmp,
      cliBase,
      overlayDir,
      targetConversationId: null,
    });
    assert.equal(native.ok, true);
    assert.equal(native.mode, "native");
  } finally {
    if (prevCfg === undefined) delete process.env.VEC_PASEO_PATCH_CONFIG;
    else process.env.VEC_PASEO_PATCH_CONFIG = prevCfg;
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
