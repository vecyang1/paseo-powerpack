import assert from "node:assert/strict";
import test from "node:test";
import { compactLineageForAgent, lineageToolTarget } from "../server/session-lineage-tool";

const caller = { id: "caller-id", workspaceId: "wks_caller" };

test("an explicit agentId is looked up on its own, not inside the caller's workspace (T-156)", () => {
  assert.deepEqual(lineageToolTarget({ agentId: " 5fb2c3e3 " }, caller), { agentId: "5fb2c3e3" });
  assert.deepEqual(lineageToolTarget({ agentId: "5fb2c3e3", workspaceId: "wks_x" }, caller), {
    agentId: "5fb2c3e3",
    workspaceId: "wks_x",
  });
});

test("with no agentId the caller and its workspace are the target", () => {
  assert.deepEqual(lineageToolTarget({}, caller), { agentId: "caller-id", workspaceId: "wks_caller" });
  assert.deepEqual(lineageToolTarget({ agentId: "  " }, caller), { agentId: "caller-id", workspaceId: "wks_caller" });
  assert.deepEqual(lineageToolTarget({ workspaceId: "wks_y" }, caller), { agentId: "caller-id", workspaceId: "wks_y" });
  assert.deepEqual(lineageToolTarget({}, { id: "solo" }), { agentId: "solo" });
});

test("the agent answer drops the mention-picker directory but keeps its count and the relations", () => {
  const out = compactLineageForAgent({
    ok: true,
    parent: { agentId: "p" },
    children: [{ agentId: "c" }],
    colleagues: [{ agentId: "k" }],
    directory: Array.from({ length: 260 }, (_, i) => ({ agentId: `d${i}` })),
  });
  assert.equal("directory" in out, false);
  assert.equal(out.directoryCount, 260);
  assert.deepEqual(out.children, [{ agentId: "c" }]);
  assert.deepEqual(out.colleagues, [{ agentId: "k" }]);
  assert.equal(compactLineageForAgent({ ok: false }).directoryCount, 0);
});
