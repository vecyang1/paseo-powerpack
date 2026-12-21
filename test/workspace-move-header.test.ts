import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  WorkspaceMoveHeaderButtonModeSchema,
  pluginSettings,
} from "../shared/contracts";
import {
  PASEO_COMPACT_VIEWPORT_MAX_WIDTH,
  isWorkspaceMoveHeaderButtonMode,
  shouldShowWorkspaceMoveHeaderButton,
} from "../shared/move-thread-contracts";
import {
  getWorkspaceMoveHeaderButtonMode,
  getWorkspaceMoveHeaderButtonStatus,
  resetWorkspaceMoveBridgeForTests,
  setWorkspaceMoveHeaderButtonMode,
  subscribeWorkspaceMoveMode,
  subscribeWorkspaceMoveStatus,
  updateWorkspaceMoveHeaderButtonStatus,
} from "../client/workspace-move-bridge";
import {
  handleManageMoveThread,
  resolveOwnerSocketPath,
} from "../server/move-thread-handlers";

test("shouldShowWorkspaceMoveHeaderButton gates mobile, narrow web, wide desktop, and off", () => {
  assert.equal(
    shouldShowWorkspaceMoveHeaderButton({
      mode: "mobile_compact",
      platformOS: "ios",
      viewportWidth: 390,
    }),
    true,
  );
  assert.equal(
    shouldShowWorkspaceMoveHeaderButton({
      mode: "mobile_compact",
      platformOS: "android",
      viewportWidth: 1024,
    }),
    true,
  );
  assert.equal(
    shouldShowWorkspaceMoveHeaderButton({
      mode: "mobile_compact",
      platformOS: "web",
      viewportWidth: PASEO_COMPACT_VIEWPORT_MAX_WIDTH - 1,
    }),
    true,
  );
  assert.equal(
    shouldShowWorkspaceMoveHeaderButton({
      mode: "mobile_compact",
      platformOS: "web",
      viewportWidth: PASEO_COMPACT_VIEWPORT_MAX_WIDTH,
    }),
    false,
  );
  assert.equal(
    shouldShowWorkspaceMoveHeaderButton({
      mode: "mobile_compact",
      platformOS: "web",
      viewportWidth: 1440,
    }),
    false,
  );
  assert.equal(
    shouldShowWorkspaceMoveHeaderButton({
      mode: "all_platforms",
      platformOS: "web",
      viewportWidth: 1440,
    }),
    true,
  );
  assert.equal(
    shouldShowWorkspaceMoveHeaderButton({
      mode: "off",
      platformOS: "ios",
      viewportWidth: 390,
    }),
    false,
  );
});

test("workspaceMoveHeaderButtonMode schema and guard default to mobile_compact", () => {
  assert.equal(WorkspaceMoveHeaderButtonModeSchema.parse("mobile_compact"), "mobile_compact");
  assert.equal(WorkspaceMoveHeaderButtonModeSchema.parse("all_platforms"), "all_platforms");
  assert.equal(WorkspaceMoveHeaderButtonModeSchema.parse("off"), "off");
  assert.equal(isWorkspaceMoveHeaderButtonMode("mobile_compact"), true);
  assert.equal(isWorkspaceMoveHeaderButtonMode("all_platforms"), true);
  assert.equal(isWorkspaceMoveHeaderButtonMode("off"), true);
  assert.equal(isWorkspaceMoveHeaderButtonMode("desktop_only"), false);
  const parsed = pluginSettings.schema.parse({});
  assert.equal(parsed.workspaceMoveHeaderButtonMode, "mobile_compact");
});

test("workspace-move-bridge tracks mode transitions, onlyIfDefault, status updates, and subscribers", () => {
  resetWorkspaceMoveBridgeForTests();
  const modeEvents: string[] = [];
  const statusEvents: number[] = [];
  const unsubMode = subscribeWorkspaceMoveMode((mode, source) => {
    modeEvents.push(`${mode}:${source}`);
  });
  const unsubStatus = subscribeWorkspaceMoveStatus((status) => {
    statusEvents.push(status.registeredCount);
  });

  try {
    assert.equal(getWorkspaceMoveHeaderButtonMode(), "mobile_compact");
    updateWorkspaceMoveHeaderButtonStatus({
      platformOS: "ios",
      viewportWidth: 393,
      compactViewport: true,
      visible: true,
      registeredCount: 3,
    });
    assert.equal(getWorkspaceMoveHeaderButtonStatus().registeredCount, 3);
    assert.equal(getWorkspaceMoveHeaderButtonStatus().visible, true);

    assert.equal(setWorkspaceMoveHeaderButtonMode("all_platforms", "user_update"), true);
    assert.equal(
      setWorkspaceMoveHeaderButtonMode("off", "host_settings", { onlyIfDefault: true }),
      false,
    );
    assert.equal(getWorkspaceMoveHeaderButtonMode(), "all_platforms");
    assert.equal(setWorkspaceMoveHeaderButtonMode("off", "host_settings"), true);
    assert.equal(getWorkspaceMoveHeaderButtonStatus().visible, false);
    assert.deepEqual(modeEvents, ["all_platforms:user_update", "off:host_settings"]);
    assert.ok(statusEvents.length >= 3);
  } finally {
    unsubMode();
    unsubStatus();
    resetWorkspaceMoveBridgeForTests();
  }
});

test("resolveOwnerSocketPath and handleManageMoveThread communicate over Paseo 0.22+ Unix owner IPC socket", async (t) => {
  if (process.platform === "win32" || typeof process.getuid !== "function") {
    t.skip("Unix domain sockets not applicable on Windows");
    return;
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pmv-"));
  const paseoHome = path.join(tmpRoot, "home");
  fs.mkdirSync(paseoHome, { recursive: true });
  const realHome = fs.realpathSync(paseoHome);
  const hash = crypto.createHash("sha256").update(realHome).digest("hex").slice(0, 16);
  const sockDir = path.join(os.tmpdir(), `paseo-${process.getuid()}`);
  fs.mkdirSync(sockDir, { recursive: true, mode: 0o700 });
  const sockPath = path.join(sockDir, `owner-${hash}.sock`);
  if (Buffer.byteLength(sockPath) > 103) {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    t.skip(`Socket path exceeds macOS sun_path limit: ${sockPath}`);
    return;
  }

  const seenRequests: Array<{ method?: string; url?: string; auth?: string; host?: string }> = [];
  const server = http.createServer((req, res) => {
    seenRequests.push({
      method: req.method,
      url: req.url,
      auth: req.headers.authorization,
      host: req.headers.host,
    });
    if (req.method === "GET" && req.url === "/api/vec/workspace-move/status") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          version: "1.1.0",
          active: true,
          paseoVersion: "0.22.1",
          supportedModes: ["project_only", "move_cwd"],
          supportsUndo: true,
        }),
      );
      return;
    }
    if (req.method === "POST" && req.url === "/api/vec/workspace-move") {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        res.writeHead(200, { "Content-Type": "application/json" });
        if (body.action === "dry_run") {
          res.end(
            JSON.stringify({
              ok: true,
              action: "dry_run",
              canMove: true,
              requestedMode: body.mode ?? "project_only",
              recommendedMode: "project_only",
              workspace: {
                workspaceId: body.workspaceId,
                title: "Test Thread",
                displayName: "Test Thread",
                kind: "directory",
                projectId: "proj-a",
                projectName: "Project A",
                cwd: "/tmp/a",
                isWorktree: false,
              },
              targetProject: {
                projectId: body.targetProjectId,
                displayName: "Project B",
                rootPath: "/tmp/b",
                kind: "directory",
              },
              agents: [],
              childWorkspaces: [],
              activeTerminalsCount: 0,
              activeScriptsCount: 0,
              blockers: [],
              warnings: [],
              plannedChanges: {
                workspaceProjectId: { from: "proj-a", to: body.targetProjectId },
                workspaceCwd: { from: "/tmp/a", to: "/tmp/a" },
                agentIdsToUpdateCwd: [],
                childWorkspaceIdsToMove: [],
              },
            }),
          );
          return;
        }
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, code: "unexpected", error: "unexpected" }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(sockPath, resolve));
  try {
    assert.equal(resolveOwnerSocketPath(paseoHome), sockPath);

    const out = await handleManageMoveThread(
      {
        action: "dry_run",
        workspaceId: "ws-1",
        targetProjectId: "proj-b",
        mode: "project_only",
      },
      undefined,
      {
        paseoHome,
        dataDir: path.join(tmpRoot, "data"),
      },
    );

    assert.equal(out.ok, true);
    assert.equal(out.bridgeActive, true);
    assert.equal(out.bridgeStatus?.version, "1.1.0");
    assert.equal(out.dryRun?.canMove, true);
    assert.equal(out.dryRun?.targetProject.projectId, "proj-b");
    assert.ok(seenRequests.length >= 2);
    assert.equal(seenRequests[0]?.auth, undefined);
    assert.equal(seenRequests[0]?.host, "localhost");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      fs.unlinkSync(sockPath);
    } catch {
      // ignore
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
