import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { recordSidebarLightsReport } from "../server/sidebar-lights-report";
import { SIDEBAR_LIGHT_RULES, sidebarLightsSignature, type SidebarLightsReport } from "../shared/sidebar-lights-report";

const report = (instanceId: string, state = "running"): SidebarLightsReport => ({
  instanceId,
  loadedAt: "2026-11-28T09:00:00.000Z",
  rules: SIDEBAR_LIGHT_RULES,
  userAgent: "test",
  rows: [{ agentId: "b117b9c8", title: "Birthday", state, pip: state === "running" ? "running" : "finished" }],
  parents: [{ workspaceId: "wks_P", title: "Mother", nativeBadge: "Ready to review", ring: state === "running" }],
  agents: [{ agentId: "b117b9c8", status: "running", turn: "open", attention: null, workspaceStatus: "running" }],
});

test("the latest report per window is kept, older windows expire, and every change is ledgered", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pff-lights-"));
  try {
    const t = (min: number) => new Date(Date.UTC(2026, 10, 28, 9, min));
    await recordSidebarLightsReport(report("win-a", "attention"), t(0), dir);
    await recordSidebarLightsReport(report("win-b"), t(1), dir);
    await recordSidebarLightsReport(report("win-a"), t(2), dir);
    const latest = JSON.parse(fs.readFileSync(path.join(dir, "sidebar-lights.json"), "utf8"));
    assert.deepEqual(
      latest.windows.map((w: any) => `${w.instanceId}:${w.rows[0].state}`),
      ["win-a:running", "win-b:running"],
      "newest first, one entry per window",
    );
    const ledger = fs.readFileSync(path.join(dir, "sidebar-lights.jsonl"), "utf8").trim().split("\n");
    assert.equal(ledger.length, 3);
    await recordSidebarLightsReport(report("win-c"), new Date(t(2).getTime() + 25 * 3600 * 1000), dir);
    const later = JSON.parse(fs.readFileSync(path.join(dir, "sidebar-lights.json"), "utf8"));
    assert.deepEqual(later.windows.map((w: any) => w.instanceId), ["win-c"], "windows silent for 24 h drop out");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the client signature changes with what is drawn and ignores who drew it", () => {
  const { instanceId: _a, loadedAt: _b, userAgent: _c, ...drawn } = report("x");
  const { instanceId: _d, loadedAt: _e, userAgent: _f, ...same } = report("y");
  const { instanceId: _g, loadedAt: _h, userAgent: _i, ...green } = report("x", "attention");
  assert.equal(sidebarLightsSignature(drawn), sidebarLightsSignature(same));
  assert.notEqual(sidebarLightsSignature(drawn), sidebarLightsSignature(green));
});
