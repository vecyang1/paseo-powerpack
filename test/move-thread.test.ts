import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import type { ProjectJumpCandidate } from "../shared/contracts";
import {
  BRIDGE_INACTIVE_GUIDANCE,
  DEFAULT_MOVE_THREAD_CONFIG,
  type MoveThreadRpcOutput,
  normalizeMoveThreadConfig,
  normalizeMoveThreadWorkspaceId,
  resolveMoveThreadShortcutSpec,
  scrubCredentialFromMessage,
} from "../shared/move-thread-contracts";
import { handleManageMoveThread } from "../server/move-thread-handlers";
import {
  MOVE_THREAD_INPUT_TESTID,
  MOVE_THREAD_LIST_TESTID,
  MOVE_THREAD_MENU_ITEM_PREFIX,
  MOVE_THREAD_MENU_SHORTCUT_HINT_TESTID,
  MOVE_THREAD_MODAL_TESTID,
  MOVE_THREAD_TOAST_TESTID,
  closeMoveThreadModal,
  dismissMoveThreadToast,
  formatMoveThreadShortcutBadge,
  injectMoveThreadContextMenuItem,
  installMoveThreadEnhancer,
  isMoveThreadKeyboardEvent,
  openMoveThreadModal,
  resolveMoveThreadTargetWorkspaceId,
  syncMoveThreadPrefs,
} from "../client/move-thread-web";
import {
  type MinimalDocument,
  type MinimalElement,
  type MinimalWindow,
  annotateNativeWorkspaceMenusWithShortcuts,
  readInlineRenamePreferences,
} from "../client/web";

// ---------------------------------------------------------------------------
// Minimal DOM Harness for fast Node unit tests
// ---------------------------------------------------------------------------

class FakeNode implements MinimalElement {
  tagName: string;
  className = "";
  textContent: string | null = "";
  innerHTML = "";
  type = "";
  value = "";
  placeholder = "";
  checked = false;
  style: Record<string, string> = {};
  attrs = new Map<string, string>();
  children: FakeNode[] = [];
  parentElement: FakeNode | null = null;
  listeners = new Map<string, Array<(ev: unknown) => void>>();
  popoverOpen = false;
  focused = false;

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }

  appendChild(child: MinimalElement): MinimalElement {
    const node = child as unknown as FakeNode;
    if (node.parentElement) {
      node.remove();
    }
    node.parentElement = this;
    this.children.push(node);
    return child;
  }

  insertBefore(newChild: MinimalElement, refChild: MinimalElement | null): MinimalElement {
    const node = newChild as unknown as FakeNode;
    if (node.parentElement) node.remove();
    node.parentElement = this;
    if (!refChild) {
      this.children.push(node);
      return newChild;
    }
    const idx = this.children.indexOf(refChild as unknown as FakeNode);
    if (idx === -1) this.children.push(node);
    else this.children.splice(idx, 0, node);
    return newChild;
  }

  replaceChildren(...nodes: MinimalElement[]): void {
    this.children.forEach((c) => {
      c.parentElement = null;
    });
    this.children = [];
    nodes.forEach((n) => this.appendChild(n));
  }

  remove(): void {
    if (!this.parentElement) return;
    const idx = this.parentElement.children.indexOf(this);
    if (idx >= 0) this.parentElement.children.splice(idx, 1);
    this.parentElement = null;
  }

  contains(other: MinimalElement | null): boolean {
    let cur = other as unknown as FakeNode | null;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  get previousElementSibling(): FakeNode | null {
    if (!this.parentElement) return null;
    const idx = this.parentElement.children.indexOf(this);
    return idx > 0 ? this.parentElement.children[idx - 1] ?? null : null;
  }

  get nextElementSibling(): FakeNode | null {
    if (!this.parentElement) return null;
    const idx = this.parentElement.children.indexOf(this);
    return idx >= 0 && idx + 1 < this.parentElement.children.length
      ? this.parentElement.children[idx + 1] ?? null
      : null;
  }

  matchesSingle(sel: string): boolean {
    const trimmed = sel.trim();
    if (!trimmed) return false;
    if (trimmed.startsWith(".")) {
      return this.className.split(/\s+/).includes(trimmed.slice(1));
    }
    const attrRegex = /\[([^\]=^$*]+)(?:(\^=|\$=|\*=|=)"([^"]*)")?\]/g;
    let remaining = trimmed;
    let m: RegExpExecArray | null;
    let hadAttr = false;
    while ((m = attrRegex.exec(trimmed)) !== null) {
      hadAttr = true;
      remaining = remaining.replace(m[0], "");
      const name = m[1]!;
      const op = m[2];
      const expected = m[3];
      const actual = this.attrs.get(name);
      if (actual === undefined) return false;
      if (op === "=" && actual !== expected) return false;
      if (op === "^=" && !actual.startsWith(expected ?? "")) return false;
      if (op === "$=" && !actual.endsWith(expected ?? "")) return false;
      if (op === "*=" && !actual.includes(expected ?? "")) return false;
    }
    remaining = remaining.trim();
    if (remaining && this.tagName.toLowerCase() !== remaining.toLowerCase()) {
      return false;
    }
    return hadAttr || Boolean(remaining);
  }

  matches(selector: string): boolean {
    return selector.split(",").some((part) => this.matchesSingle(part));
  }

  closest(selector: string): MinimalElement | null {
    let cur: FakeNode | null = this;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  querySelectorAll(selector: string): MinimalElement[] {
    const out: FakeNode[] = [];
    const walk = (node: FakeNode) => {
      node.children.forEach((child) => {
        if (child.matches(selector)) out.push(child);
        walk(child);
      });
    };
    walk(this);
    return out;
  }

  querySelector(selector: string): MinimalElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  addEventListener(type: string, listener: (ev: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, listener: (ev: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    const idx = list.indexOf(listener);
    if (idx >= 0) list.splice(idx, 1);
  }

  dispatch(type: string, event: Record<string, unknown> = {}): void {
    const ev = {
      target: this,
      preventDefault() {
        (this as Record<string, unknown>).defaultPrevented = true;
      },
      stopPropagation() {
        (this as Record<string, unknown>).propagationStopped = true;
      },
      stopImmediatePropagation() {
        (this as Record<string, unknown>).immediatePropagationStopped = true;
      },
      ...event,
    };
    const list = [...(this.listeners.get(type) ?? [])];
    list.forEach((fn) => fn(ev));
  }

  click(): void {
    this.dispatch("click");
  }

  focus(): void {
    this.focused = true;
  }

  showPopover(): void {
    this.popoverOpen = true;
  }

  hidePopover(): void {
    this.popoverOpen = false;
  }
}

function createFakeDom(locale = "en-US"): { doc: MinimalDocument & { root: FakeNode; body: FakeNode; documentElement: FakeNode }; win: MinimalWindow & { dispatchKey(ev: Record<string, unknown>): Record<string, unknown>; storageMap: Map<string, string> } } {
  const storageMap = new Map<string, string>();
  const root = new FakeNode("html");
  root.setAttribute("lang", locale);
  const body = new FakeNode("body");
  root.appendChild(body);
  const docListeners = new Map<string, Array<(ev: unknown) => void>>();
  const winListeners = new Map<string, Array<(ev: unknown) => void>>();

  const doc = {
    root,
    documentElement: root,
    body,
    activeElement: null as MinimalElement | null,
    createElement: (tag: string) => new FakeNode(tag),
    querySelector: (sel: string) => root.querySelector(sel),
    querySelectorAll: (sel: string) => root.querySelectorAll(sel),
    addEventListener: (type: string, fn: (ev: unknown) => void) => {
      const list = docListeners.get(type) ?? [];
      list.push(fn);
      docListeners.set(type, list);
    },
    removeEventListener: (type: string, fn: (ev: unknown) => void) => {
      const list = docListeners.get(type) ?? [];
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
  };

  const win = {
    document: doc,
    storageMap,
    navigator: { platform: "MacIntel", language: locale, userAgent: "Mozilla/5.0 Macintosh" },
    location: { pathname: "/workspace/wks_active", search: "", hash: "" },
    localStorage: {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => void storageMap.set(k, v),
      removeItem: (k: string) => void storageMap.delete(k),
    },
    addEventListener: (type: string, fn: (ev: unknown) => void) => {
      const list = winListeners.get(type) ?? [];
      list.push(fn);
      winListeners.set(type, list);
    },
    removeEventListener: (type: string, fn: (ev: unknown) => void) => {
      const list = winListeners.get(type) ?? [];
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchKey: (ev: Record<string, unknown>) => {
      const fullEv: Record<string, unknown> = {
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
        stopPropagation() {},
        stopImmediatePropagation() {},
        ...ev,
      };
      [...(winListeners.get("keydown") ?? [])].forEach((fn) => fn(fullEv));
      return fullEv;
    },
  };

  return { doc: doc as never, win: win as never };
}

// ---------------------------------------------------------------------------
// 1. Contracts & Secret Scrubbing
// ---------------------------------------------------------------------------

test("move-thread 1: contracts normalize config, resolve shortcut specs, strip prefixes & scrub credentials", () => {
  assert.deepEqual(normalizeMoveThreadConfig(null), DEFAULT_MOVE_THREAD_CONFIG);
  assert.deepEqual(
    normalizeMoveThreadConfig({
      enabled: false,
      shortcutPreset: "cmd_ctrl_m",
      defaultMode: "move_cwd",
      includeChildWorkspacesByDefault: false,
    }),
    {
      enabled: false,
      shortcutPreset: "cmd_ctrl_m",
      customShortcut: "Alt+M",
      defaultMode: "move_cwd",
      includeChildWorkspacesByDefault: false,
    },
  );

  assert.equal(resolveMoveThreadShortcutSpec({ shortcutPreset: "alt_m", customShortcut: "" }), "Alt+M");
  assert.equal(resolveMoveThreadShortcutSpec({ shortcutPreset: "cmd_ctrl_m", customShortcut: "" }), "Cmd+Ctrl+M");
  assert.equal(resolveMoveThreadShortcutSpec({ shortcutPreset: "ctrl_shift_m", customShortcut: "" }), "Ctrl+Shift+M");
  assert.equal(resolveMoveThreadShortcutSpec({ shortcutPreset: "custom", customShortcut: "Alt+Shift+M" }), "Alt+Shift+M");
  assert.equal(resolveMoveThreadShortcutSpec({ shortcutPreset: "custom", customShortcut: "none" }), "");

  assert.equal(normalizeMoveThreadWorkspaceId("sidebar-workspace-row-srv_1:wks_abc123"), "wks_abc123");
  assert.equal(normalizeMoveThreadWorkspaceId("sidebar-workspace-menu-move-project-local:wks_xyz"), "wks_xyz");

  const secret = "super_secret_local_cred_token_99999";
  const scrubbed = scrubCredentialFromMessage(`Failed with Bearer ${secret} and raw ${secret}`, secret);
  assert.ok(!scrubbed.includes(secret));
  assert.ok(scrubbed.includes("[REDACTED]"));
});

// ---------------------------------------------------------------------------
// 2. Server Handler vs Real Loopback Mock Daemon Bridge
// ---------------------------------------------------------------------------

test("move-thread 2: server handler executes status, dry_run, move, blocked 409, undo, config/reset & durable secret-free ledger", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-move-thread-srv-"));
  const paseoHome = path.join(tmpDir, "paseo-home");
  const dataDir = path.join(tmpDir, "plugin-data");
  await fs.mkdir(paseoHome, { recursive: true });
  const secretToken = "tok_test_loopback_secret_1234567890";
  await fs.writeFile(path.join(paseoHome, "local-credential"), `${secretToken}\n`, "utf8");

  const authHeadersSeen: string[] = [];
  const bridgeRequests: Array<{ method: string; url: string; body?: Record<string, unknown> }> = [];

  const server = http.createServer((req, res) => {
    const auth = req.headers.authorization ?? "";
    authHeadersSeen.push(auth);
    if (auth !== `Bearer ${secretToken}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "Unauthorized" }));
      return;
    }

    if (req.method === "GET" && req.url === "/api/vec/workspace-move/status") {
      bridgeRequests.push({ method: "GET", url: req.url });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          version: "1.0.0",
          active: true,
          paseoVersion: "0.21.1",
          supportedModes: ["project_only", "move_cwd"],
          supportsUndo: true,
          capabilities: {
            projectOnly: true,
            moveCwd: true,
            childWorkspacesCascade: true,
            nativeUpstreamApi: false,
          },
        }),
      );
      return;
    }

    if (req.method === "POST" && req.url === "/api/vec/workspace-move") {
      let raw = "";
      req.on("data", (chunk) => {
        raw += String(chunk);
      });
      req.on("end", () => {
        const body = JSON.parse(raw || "{}") as Record<string, unknown>;
        bridgeRequests.push({ method: "POST", url: req.url ?? "", body });

        if (body.action === "dry_run") {
          const isMoveCwd = body.mode === "move_cwd";
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              action: "dry_run",
              canMove: !isMoveCwd,
              requestedMode: body.mode ?? "project_only",
              recommendedMode: "project_only",
              workspace: {
                workspaceId: body.workspaceId,
                title: "Refactor auth pipeline",
                displayName: "Refactor auth pipeline",
                kind: isMoveCwd ? "worktree" : "directory",
                projectId: "prj_alpha",
                projectName: "Alpha",
                cwd: "/tmp/alpha",
                isWorktree: isMoveCwd,
              },
              targetProject: {
                projectId: body.targetProjectId,
                displayName: "Beta",
                rootPath: "/tmp/beta",
                kind: "git",
              },
              agents: [
                {
                  agentId: "ag_cursor_1",
                  provider: "cursor",
                  status: "idle",
                  running: false,
                  cwd: "/tmp/alpha",
                  moveCwdCompatibility: "warn",
                  note: "Cursor ACP session may start a fresh handle after cwd move.",
                },
              ],
              childWorkspaces: [
                {
                  workspaceId: "wks_child_1",
                  title: "Child scout",
                  projectId: "prj_alpha",
                  runningAgents: 0,
                },
              ],
              activeTerminalsCount: 0,
              activeScriptsCount: 0,
              blockers: isMoveCwd
                ? [{ code: "WORKTREE_MOVE_CWD_BLOCKED", message: "Cannot move cwd on a Git worktree." }]
                : [],
              warnings: [
                { code: "CURSOR_CWD_WARN", message: "Cursor session cwd change may require fresh session." },
              ],
              plannedChanges: {
                workspaceProjectId: { from: "prj_alpha", to: body.targetProjectId },
                workspaceCwd: { from: "/tmp/alpha", to: isMoveCwd ? "/tmp/beta" : "/tmp/alpha" },
                agentIdsToUpdateCwd: isMoveCwd ? ["ag_cursor_1"] : [],
                childWorkspaceIdsToMove: body.includeChildWorkspaces ? ["wks_child_1"] : [],
              },
            }),
          );
          return;
        }

        if (body.action === "move") {
          if (body.mode === "move_cwd") {
            res.writeHead(409, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                ok: false,
                code: "WORKTREE_MOVE_CWD_BLOCKED",
                error: "Cannot move cwd on a Git worktree.",
                blockers: [{ code: "WORKTREE_MOVE_CWD_BLOCKED", message: "Cannot move cwd on a Git worktree." }],
              }),
            );
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              action: "move",
              mode: "project_only",
              workspaceId: body.workspaceId,
              fromProjectId: "prj_alpha",
              toProjectId: body.targetProjectId,
              fromCwd: "/tmp/alpha",
              toCwd: "/tmp/alpha",
              movedChildWorkspaceIds: ["wks_child_1"],
              updatedAgentIds: [],
              warnings: [],
              rollbackSnapshot: {
                mode: "project_only",
                beforeWorkspace: {
                  workspaceId: body.workspaceId,
                  title: "Refactor auth pipeline",
                  projectId: "prj_alpha",
                  cwd: "/tmp/alpha",
                },
                beforeAgents: [],
                beforeChildWorkspaces: [{ workspaceId: "wks_child_1", projectId: "prj_alpha" }],
              },
            }),
          );
          return;
        }

        if (body.action === "undo") {
          const snap = body.rollbackSnapshot as { beforeWorkspace?: { workspaceId?: string; projectId?: string; cwd?: string } };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              action: "undo",
              workspaceId: snap?.beforeWorkspace?.workspaceId ?? "wks_1",
              restoredProjectId: snap?.beforeWorkspace?.projectId ?? "prj_alpha",
              restoredCwd: snap?.beforeWorkspace?.cwd ?? "/tmp/alpha",
              restoredChildWorkspaceIds: ["wks_child_1"],
              restoredAgentIds: [],
            }),
          );
          return;
        }

        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Unknown action" }));
      });
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  // Paseo 0.21.1 writes `$PASEO_HOME/paseo.pid` with `{ listen: "127.0.0.1:<port>" }`
  await fs.writeFile(
    path.join(paseoHome, "paseo.pid"),
    JSON.stringify({ pid: process.pid, listen: `127.0.0.1:${port}` }),
    "utf8",
  );

  try {
    // 1. status
    const st = await handleManageMoveThread({ action: "status" }, undefined, { paseoHome, dataDir });
    assert.equal(st.ok, true);
    assert.equal(st.bridgeActive, true);
    assert.equal(st.bridgeStatus?.paseoVersion, "0.21.1");
    assert.equal(st.totalMoves, 0);
    assert.ok(!JSON.stringify(st).includes(secretToken), "secret token must never leak in status response");

    // 2. dry_run (project_only allowed, move_cwd blocked on worktree)
    const dryOk = await handleManageMoveThread(
      { action: "dry_run", workspaceId: "wks_1", targetProjectId: "prj_beta", mode: "project_only" },
      undefined,
      { paseoHome, dataDir },
    );
    assert.equal(dryOk.ok, true);
    assert.equal(dryOk.dryRun?.canMove, true);
    assert.equal(dryOk.dryRun?.childWorkspaces.length, 1);
    assert.equal(dryOk.warnings.length, 1);

    const dryBlocked = await handleManageMoveThread(
      { action: "dry_run", workspaceId: "wks_1", targetProjectId: "prj_beta", mode: "move_cwd" },
      undefined,
      { paseoHome, dataDir },
    );
    assert.equal(dryBlocked.ok, true);
    assert.equal(dryBlocked.dryRun?.canMove, false);
    assert.equal(dryBlocked.blockers[0]?.code, "WORKTREE_MOVE_CWD_BLOCKED");

    // 3. move_cwd HTTP 409 blocked
    const moveBlocked = await handleManageMoveThread(
      { action: "move", workspaceId: "wks_1", targetProjectId: "prj_beta", mode: "move_cwd" },
      undefined,
      { paseoHome, dataDir },
    );
    assert.equal(moveBlocked.ok, false);
    assert.equal(moveBlocked.code, "WORKTREE_MOVE_CWD_BLOCKED");
    assert.equal(moveBlocked.blockers.length, 1);

    // 4. move project_only succeeds & writes durable ledger
    const moved = await handleManageMoveThread(
      {
        action: "move",
        workspaceId: "wks_1",
        targetProjectId: "prj_beta",
        mode: "project_only",
        includeChildWorkspaces: true,
        source: "shortcut",
      },
      undefined,
      { paseoHome, dataDir },
    );
    assert.equal(moved.ok, true);
    assert.equal(moved.totalMoves, 1);
    assert.equal(moved.moveResult?.toProjectId, "prj_beta");
    assert.ok(moved.latestUndoableEntryId);
    assert.deepEqual(moved.moveResult?.movedChildWorkspaceIds, ["wks_child_1"]);

    const ledgerRaw = await fs.readFile(path.join(dataDir, "move-thread-ledger.jsonl"), "utf8");
    assert.ok(ledgerRaw.includes('"workspaceId":"wks_1"'));
    assert.ok(!ledgerRaw.includes(secretToken), "secret token must never enter ledger");
    assert.equal(fsSync.existsSync(path.join(paseoHome, "projects", "workspaces.json")), false);

    // 5. undo latest succeeds & prevents double undo
    const undone = await handleManageMoveThread({ action: "undo" }, undefined, { paseoHome, dataDir });
    assert.equal(undone.ok, true);
    assert.equal(undone.undoResult?.restoredProjectId, "prj_alpha");
    assert.equal(undone.latestUndoableEntryId, null);

    const doubleUndo = await handleManageMoveThread(
      { action: "undo", entryId: moved.moveResult?.entryId },
      undefined,
      { paseoHome, dataDir },
    );
    assert.equal(doubleUndo.ok, false);
    assert.equal(doubleUndo.code, "ALREADY_UNDONE");

    // 6. config & reset persistence
    const configured = await handleManageMoveThread(
      { action: "config", shortcutPreset: "cmd_ctrl_m", defaultMode: "move_cwd" },
      undefined,
      { paseoHome, dataDir },
    );
    assert.equal(configured.ok, true);
    assert.equal(configured.config.shortcutPreset, "cmd_ctrl_m");
    assert.equal(configured.config.defaultMode, "move_cwd");

    const reset = await handleManageMoveThread({ action: "reset" }, undefined, { paseoHome, dataDir });
    assert.equal(reset.ok, true);
    assert.deepEqual(reset.config, DEFAULT_MOVE_THREAD_CONFIG);
    assert.ok(authHeadersSeen.every((h) => h === `Bearer ${secretToken}`));
  } finally {
    server.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("move-thread 3: bridge inactive (404) returns clean guidance without ever touching workspaces.json", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-move-thread-404-"));
  const paseoHome = path.join(tmpDir, "paseo-home");
  const dataDir = path.join(tmpDir, "plugin-data");
  await fs.mkdir(paseoHome, { recursive: true });

  const server = http.createServer((_req, res) => {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;

  try {
    const st = await handleManageMoveThread({ action: "status" }, undefined, {
      paseoHome,
      dataDir,
      daemonBaseUrl: `http://127.0.0.1:${port}`,
    });
    assert.equal(st.ok, true);
    assert.equal(st.bridgeActive, false);
    assert.equal(st.code, "BRIDGE_INACTIVE");
    assert.equal(st.message, BRIDGE_INACTIVE_GUIDANCE);

    const mv = await handleManageMoveThread(
      { action: "move", workspaceId: "wks_1", targetProjectId: "prj_2" },
      undefined,
      { paseoHome, dataDir, daemonBaseUrl: `http://127.0.0.1:${port}` },
    );
    assert.equal(mv.ok, false);
    assert.equal(mv.bridgeActive, false);
    assert.equal(mv.code, "BRIDGE_INACTIVE");
    assert.equal(fsSync.existsSync(path.join(paseoHome, "projects", "workspaces.json")), false);
  } finally {
    server.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("move-thread 3b: untitled workspace (title: null) dry_run & HTTP 404 domain error preserve bridgeActive=true", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-move-thread-nullish-"));
  const paseoHome = path.join(tmpDir, "paseo-home");
  const dataDir = path.join(tmpDir, "plugin-data");
  await fs.mkdir(paseoHome, { recursive: true });
  await fs.writeFile(path.join(paseoHome, "local-credential"), "tok_nullish_test_123456\n", "utf8");

  const server = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/api/vec/workspace-move/status") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, version: "1.0.0", active: true, paseoVersion: "0.21.1" }));
      return;
    }
    if (req.method === "POST" && req.url === "/api/vec/workspace-move") {
      let raw = "";
      req.on("data", (c) => {
        raw += String(c);
      });
      req.on("end", () => {
        const body = JSON.parse(raw || "{}") as Record<string, unknown>;
        if (body.workspaceId === "wks_missing") {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: false,
              code: "workspace_not_found",
              error: "Workspace wks_missing not found",
              blockers: [],
            }),
          );
          return;
        }
        // Real Paseo 0.21.1 daemon emits `title: null` on untitled workspaces
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            action: "dry_run",
            canMove: true,
            requestedMode: "project_only",
            recommendedMode: "project_only",
            workspace: {
              workspaceId: "wks_untitled",
              title: null,
              displayName: null,
              kind: "directory",
              projectId: "prj_alpha",
              projectName: null,
              cwd: null,
              isWorktree: false,
            },
            targetProject: {
              projectId: "prj_beta",
              displayName: "Beta",
              rootPath: "/tmp/beta",
              kind: "non_git",
            },
            agents: [
              {
                agentId: "ag_1",
                provider: "antigravity",
                status: null,
                running: false,
                cwd: null,
                moveCwdCompatibility: "compatible",
                note: null,
              },
            ],
            childWorkspaces: [
              {
                workspaceId: "wks_child",
                title: null,
                projectId: null,
                runningAgents: 0,
              },
            ],
            activeTerminalsCount: 0,
            activeScriptsCount: 0,
            blockers: [],
            warnings: [],
            plannedChanges: {
              workspaceProjectId: { from: "prj_alpha", to: "prj_beta" },
              workspaceCwd: { from: null, to: null },
              agentIdsToUpdateCwd: [],
              childWorkspaceIdsToMove: [],
            },
          }),
        );
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  await fs.writeFile(
    path.join(paseoHome, "paseo.pid"),
    JSON.stringify({ listen: `127.0.0.1:${port}` }),
    "utf8",
  );

  try {
    const untitledRes = await handleManageMoveThread(
      { action: "dry_run", workspaceId: "wks_untitled", targetProjectId: "prj_beta" },
      undefined,
      { paseoHome, dataDir },
    );
    assert.equal(untitledRes.ok, true, untitledRes.error ?? untitledRes.message);
    assert.equal(untitledRes.bridgeActive, true);
    assert.equal(untitledRes.dryRun?.canMove, true);
    assert.equal(untitledRes.dryRun?.workspace.title, "");
    assert.equal(untitledRes.dryRun?.childWorkspaces[0]?.title, "");

    // Structured HTTP 404 domain error MUST keep bridgeActive: true and expose domain code
    const missingRes = await handleManageMoveThread(
      { action: "dry_run", workspaceId: "wks_missing", targetProjectId: "prj_beta" },
      undefined,
      { paseoHome, dataDir },
    );
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.bridgeActive, true);
    assert.equal(missingRes.code, "workspace_not_found");
    assert.match(missingRes.error ?? "", /wks_missing/);
  } finally {
    server.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. Shortcut Matching & Foreign Input Guards
// ---------------------------------------------------------------------------

test("move-thread 4: Option+M (incl. macOS µ), presets, custom chords & foreign editor guards", () => {
  const { doc, win } = createFakeDom("en-US");
  const defaultPrefs = {
    enabled: true,
    shortcutPreset: "alt_m" as const,
    customShortcut: "Alt+M",
  };

  // macOS Option+M sends key 'µ' with code 'KeyM' and altKey: true
  assert.equal(
    isMoveThreadKeyboardEvent({ key: "µ", code: "KeyM", altKey: true }, defaultPrefs, doc, win),
    true,
  );
  // Shift+Cmd+M belongs to Multi-Model Race — MUST NOT match Alt+M
  assert.equal(
    isMoveThreadKeyboardEvent(
      { key: "m", code: "KeyM", metaKey: true, shiftKey: true },
      defaultPrefs,
      doc,
      win,
    ),
    false,
  );
  // Chat composer textarea IS allowed
  const composer = new FakeNode("textarea");
  composer.setAttribute("data-composer-input", "true");
  assert.equal(
    isMoveThreadKeyboardEvent(
      { key: "µ", code: "KeyM", altKey: true, target: composer },
      defaultPrefs,
      doc,
      win,
    ),
    true,
  );
  // Single-line input & CodeMirror editor MUST be blocked
  const textInput = new FakeNode("input");
  assert.equal(
    isMoveThreadKeyboardEvent(
      { key: "µ", code: "KeyM", altKey: true, target: textInput },
      defaultPrefs,
      doc,
      win,
    ),
    false,
  );
  const cmWrap = new FakeNode("div");
  cmWrap.className = "cm-editor";
  const cmLine = new FakeNode("div");
  cmWrap.appendChild(cmLine);
  assert.equal(
    isMoveThreadKeyboardEvent(
      { key: "µ", code: "KeyM", altKey: true, target: cmLine },
      defaultPrefs,
      doc,
      win,
    ),
    false,
  );
  // Recording shortcut attribute blocks trigger
  doc.documentElement.setAttribute("data-paseo-recording-shortcut", "true");
  assert.equal(
    isMoveThreadKeyboardEvent({ key: "µ", code: "KeyM", altKey: true }, defaultPrefs, doc, win),
    false,
  );
  doc.documentElement.removeAttribute("data-paseo-recording-shortcut");

  // 3-key preset Ctrl+Cmd+M
  const ctrlCmdPrefs = {
    enabled: true,
    shortcutPreset: "cmd_ctrl_m" as const,
    customShortcut: "Alt+M",
  };
  assert.equal(
    isMoveThreadKeyboardEvent(
      { key: "m", code: "KeyM", metaKey: true, ctrlKey: true },
      ctrlCmdPrefs,
      doc,
      win,
    ),
    true,
  );
  assert.equal(formatMoveThreadShortcutBadge(defaultPrefs, win), "⌥M");
  assert.equal(formatMoveThreadShortcutBadge(ctrlCmdPrefs, win), "⌃⌘M");
});

// ---------------------------------------------------------------------------
// 4. Target Resolution Priority & Right-Click Context Menu Injection
// ---------------------------------------------------------------------------

test("move-thread 5: target resolution priority (open menu -> hovered/clicked row -> active workspace)", () => {
  const { doc, win } = createFakeDom("en-US");
  win.location = { pathname: "/", search: "" };

  const activeRow = new FakeNode("div");
  activeRow.setAttribute("data-testid", "sidebar-workspace-row-srv_1:wks_active_0");
  activeRow.setAttribute("aria-selected", "true");
  doc.body.appendChild(activeRow);

  // Fallback to active workspace
  assert.equal(
    resolveMoveThreadTargetWorkspaceId({ doc, win, fallbackWorkspaceId: "wks_fallback" }),
    "wks_active_0",
  );

  // Hovered row overrides active
  assert.equal(
    resolveMoveThreadTargetWorkspaceId({
      doc,
      win,
      hoveredWorkspaceId: "wks_hovered_1",
      fallbackWorkspaceId: "wks_fallback",
    }),
    "wks_hovered_1",
  );

  // Open sidebar context menu on Row 2 overrides BOTH hovered & active
  const openMenu = new FakeNode("div");
  openMenu.setAttribute("data-menu-surface", "true");
  const renameItem = new FakeNode("div");
  renameItem.setAttribute("data-testid", "sidebar-workspace-menu-rename-srv_1:wks_menu_2");
  openMenu.appendChild(renameItem);
  doc.body.appendChild(openMenu);

  assert.equal(
    resolveMoveThreadTargetWorkspaceId({
      doc,
      win,
      hoveredWorkspaceId: "wks_hovered_1",
      fallbackWorkspaceId: "wks_fallback",
    }),
    "wks_menu_2",
  );
});

test("move-thread 6: context menu injects above Archive with cloned classes, single-language label & ⌥M badge", () => {
  const { doc, win } = createFakeDom("en-US");
  const menu = new FakeNode("div");
  menu.setAttribute("data-menu-surface", "true");

  const renameRow = new FakeNode("div");
  renameRow.className = "paseo-native-menu-row";
  renameRow.setAttribute("data-testid", "sidebar-workspace-menu-rename-srv_1:wks_row1");
  const labelsRow = new FakeNode("div");
  labelsRow.className = "paseo-native-menu-row";
  labelsRow.setAttribute("data-testid", "sidebar-workspace-menu-labels-srv_1:wks_row1");
  const sep = new FakeNode("div");
  sep.setAttribute("role", "separator");
  const archiveRow = new FakeNode("div");
  archiveRow.className = "paseo-native-menu-row";
  archiveRow.setAttribute("data-testid", "sidebar-workspace-menu-archive-srv_1:wks_row1");

  menu.appendChild(renameRow);
  menu.appendChild(labelsRow);
  menu.appendChild(sep);
  menu.appendChild(archiveRow);
  doc.body.appendChild(menu);

  let triggeredWsId = "";
  const added = injectMoveThreadContextMenuItem({
    doc,
    parentMenu: menu,
    sampleMenuRow: renameRow,
    workspaceKey: "srv_1:wks_row1",
    win,
    onTrigger: (wsId) => {
      triggeredWsId = wsId;
    },
  });
  assert.equal(added, 1);

  const injected = menu.querySelector(
    `[data-testid="${MOVE_THREAD_MENU_ITEM_PREFIX}srv_1:wks_row1"]`,
  ) as FakeNode | null;
  assert.ok(injected, "injected move item must exist");
  assert.equal(injected.className, "paseo-native-menu-row");
  assert.equal(injected.getAttribute("role"), "menuitem");

  // Placement: strictly after Labels and BEFORE the Archive separator
  const childOrder = menu.children;
  assert.ok(childOrder.indexOf(injected) > childOrder.indexOf(labelsRow));
  assert.ok(childOrder.indexOf(injected) < childOrder.indexOf(sep));

  const badge = injected.querySelector(
    `[data-testid="${MOVE_THREAD_MENU_SHORTCUT_HINT_TESTID}"]`,
  ) as FakeNode | null;
  assert.equal(badge?.textContent, "⌥M");
  assert.equal(badge?.getAttribute("data-paseo-finder-shortcut-hint"), "true");

  // Idempotent on re-run
  assert.equal(
    injectMoveThreadContextMenuItem({
      doc,
      parentMenu: menu,
      sampleMenuRow: renameRow,
      workspaceKey: "srv_1:wks_row1",
      win,
    }),
    0,
  );

  // Clicking fires callback with clean workspace ID
  injected.click();
  assert.equal(triggeredWsId, "wks_row1");

  // Disabling removes injected row cleanly
  syncMoveThreadPrefs({ enabled: false }, win);
  assert.equal(
    injectMoveThreadContextMenuItem({
      doc,
      parentMenu: menu,
      sampleMenuRow: renameRow,
      workspaceKey: "srv_1:wks_row1",
      win,
    }),
    1,
  );
  assert.equal(
    menu.querySelector(`[data-testid="${MOVE_THREAD_MENU_ITEM_PREFIX}srv_1:wks_row1"]`),
    null,
  );
});

test("move-thread 6b: Dark mode context menu uses explicit readable foreground/muted colors (never black currentColor)", () => {
  const { doc, win } = createFakeDom("en-US");
  win.localStorage?.setItem("@paseo:app-settings", JSON.stringify({ theme: "dark" }));
  (doc.documentElement as unknown as { className: string }).className = "dark";

  const menu = new FakeNode("div");
  menu.setAttribute("data-menu-surface", "true");
  menu.style.backgroundColor = "rgb(30, 33, 32)";

  const labelsRow = new FakeNode("div");
  labelsRow.setAttribute("data-testid", "sidebar-workspace-menu-labels-srv_1:wks_dark");
  const nativeIcon = new FakeNode("svg");
  const nativeLabel = new FakeNode("span");
  nativeLabel.textContent = "Labels";
  labelsRow.appendChild(nativeIcon);
  labelsRow.appendChild(nativeLabel);

  const archiveRow = new FakeNode("div");
  archiveRow.setAttribute("data-testid", "sidebar-workspace-menu-archive-srv_1:wks_dark");
  const archiveIcon = new FakeNode("svg");
  const archiveLabel = new FakeNode("span");
  archiveLabel.textContent = "Archive";
  const nativeShortcut = new FakeNode("span");
  nativeShortcut.textContent = "⇧⌘⌫";
  archiveRow.appendChild(archiveIcon);
  archiveRow.appendChild(archiveLabel);
  archiveRow.appendChild(nativeShortcut);

  menu.appendChild(labelsRow);
  menu.appendChild(archiveRow);
  doc.body.appendChild(menu);

  // Simulate React Native Web where outer <div role="menuitem"> has browser default black rgb(0, 0, 0)
  // while inner native <Text>/<svg>/native shortcut pill carry explicit dark-theme colors.
  (win as unknown as { getComputedStyle: (el: FakeNode) => Record<string, string | undefined> }).getComputedStyle = (
    el: FakeNode,
  ): Record<string, string | undefined> => {
    if (el === menu) return { backgroundColor: "rgb(30, 33, 32)", color: "rgb(0, 0, 0)" };
    if (el === labelsRow || el === archiveRow) return { color: "rgb(0, 0, 0)", padding: "8px 12px", gap: "10px" };
    if (el === nativeLabel || el === archiveLabel) {
      return { color: "rgb(250, 250, 250)", fontSize: "14px", fontWeight: "400" };
    }
    if (el === nativeIcon || el === archiveIcon) return { color: "rgb(161, 165, 164)", stroke: "rgb(161, 165, 164)" };
    if (el === nativeShortcut) {
      return { color: "rgb(161, 165, 164)", backgroundColor: "rgba(255, 255, 255, 0.08)" };
    }
    return { color: "rgb(0, 0, 0)" };
  };

  annotateNativeWorkspaceMenusWithShortcuts(
    doc,
    {
      ...readInlineRenamePreferences(win.localStorage),
      enableQuickRenameAndLabelShortcuts: true,
      enableDesktopContextMenuHelper: true,
      enableSidebarDeleteKeyArchive: true,
      enablePinWorkspaceShortcut: true,
    },
    win,
  );

  injectMoveThreadContextMenuItem({
    doc,
    parentMenu: menu,
    sampleMenuRow: labelsRow,
    workspaceKey: "srv_1:wks_dark",
    win,
  });

  const injected = menu.querySelector(
    `[data-testid="${MOVE_THREAD_MENU_ITEM_PREFIX}srv_1:wks_dark"]`,
  ) as FakeNode | null;
  assert.ok(injected, "dark move item must exist");
  assert.equal(injected.style.color, "rgb(250, 250, 250)");
  assert.equal(injected.style.padding, "8px 12px");

  const injectedLabel = injected.querySelector('[data-paseo-move-thread-label="true"]') as FakeNode | null;
  assert.equal(injectedLabel?.style.color, "rgb(250, 250, 250)");

  const injectedIcon = injected.querySelector('[data-paseo-move-thread-icon="true"]') as FakeNode | null;
  assert.equal(injectedIcon?.style.color, "rgb(161, 165, 164)");
  assert.equal(injectedIcon?.style.opacity, "1");

  const moveBadge = injected.querySelector(
    `[data-testid="${MOVE_THREAD_MENU_SHORTCUT_HINT_TESTID}"]`,
  ) as FakeNode | null;
  assert.equal(moveBadge?.style.color, "rgb(161, 165, 164)");
  assert.notEqual(moveBadge?.style.color, "currentColor");
  assert.equal(moveBadge?.style.opacity, "1");

  const labelsBadge = labelsRow.querySelector(
    '[data-testid="sidebar-workspace-menu-label-shortcut-hint"]',
  ) as FakeNode | null;
  assert.equal(labelsBadge?.style.color, "rgb(161, 165, 164)");
  assert.notEqual(labelsBadge?.style.color, "currentColor");

  const archiveBadge = archiveRow.querySelector(
    '[data-testid="sidebar-workspace-menu-archive-shortcut-hint"]',
  ) as FakeNode | null;
  assert.equal(archiveBadge?.style.color, "rgb(161, 165, 164)");
  assert.notEqual(archiveBadge?.style.color, "currentColor");
});

// ---------------------------------------------------------------------------
// 5. Native Picker Modal DOM, Keyboard Nav, Move & 1-Click Undo Toast
// ---------------------------------------------------------------------------

test("move-thread 7: native 640px modal marks current project disabled, navigates ↑/↓/Tab/Enter, moves & undoes via toast", async () => {
  const { doc, win } = createFakeDom("en-US");
  const candidates: ProjectJumpCandidate[] = [
    {
      projectId: "prj_alpha",
      projectKey: "alpha",
      projectName: "Alpha Project",
      projectRootPath: "/Users/test/alpha",
      shortPath: "~/alpha",
      projectKind: "git",
      activeWorkspaceCount: 2,
      primaryWorkspaceId: "wks_target",
      primaryWorkspaceTitle: "Auth fix",
      workspaceIds: ["wks_target", "wks_other"],
      searchTokens: ["alpha"],
      hasRunningAgent: false,
      lastActivityIso: "2026-12-12T10:00:00.000Z",
      lastActivityRelative: "2m ago",
      score: 100,
    },
    {
      projectId: "prj_beta",
      projectKey: "beta",
      projectName: "Beta Platform",
      projectRootPath: "/Users/test/beta",
      shortPath: "~/beta",
      projectKind: "git",
      activeWorkspaceCount: 1,
      primaryWorkspaceId: "wks_b1",
      primaryWorkspaceTitle: "UI polish",
      workspaceIds: ["wks_b1"],
      searchTokens: ["beta"],
      hasRunningAgent: false,
      lastActivityIso: "2026-12-12T09:00:00.000Z",
      lastActivityRelative: "1h ago",
      score: 90,
    },
    {
      projectId: "prj_gamma",
      projectKey: "gamma",
      projectName: "Gamma Lab",
      projectRootPath: "/Users/test/gamma",
      shortPath: "~/gamma",
      projectKind: "directory",
      activeWorkspaceCount: 0,
      primaryWorkspaceId: null,
      primaryWorkspaceTitle: null,
      workspaceIds: [],
      searchTokens: ["gamma"],
      hasRunningAgent: false,
      lastActivityIso: null,
      lastActivityRelative: "",
      score: 80,
    },
  ];

  const rpcCalls: Array<Record<string, unknown>> = [];
  const mockCall = async (input: Record<string, unknown>): Promise<MoveThreadRpcOutput> => {
    rpcCalls.push(input);
    const action = (input.action as MoveThreadRpcOutput["action"]) ?? "status";
    if (action === "dry_run") {
      return {
        ok: true,
        action: "dry_run",
        bridgeActive: true,
        bridgeStatus: null,
        daemonBaseUrl: "http://127.0.0.1:6767",
        ledgerPath: "/tmp/ledger.jsonl",
        totalMoves: 0,
        config: DEFAULT_MOVE_THREAD_CONFIG,
        recentEntries: [],
        latestUndoableEntryId: null,
        dryRun: {
          ok: true,
          action: "dry_run",
          canMove: true,
          requestedMode: (input.mode as "project_only" | "move_cwd") ?? "project_only",
          recommendedMode: "project_only",
          workspace: {
            workspaceId: "wks_target",
            title: "Auth fix",
            displayName: "Auth fix",
            kind: "directory",
            projectId: "prj_alpha",
            projectName: "Alpha Project",
            cwd: "/Users/test/alpha",
            isWorktree: false,
          },
          targetProject: {
            projectId: String(input.targetProjectId),
            displayName: "Gamma Lab",
            rootPath: "/Users/test/gamma",
            kind: "directory",
          },
          agents: [],
          childWorkspaces: [],
          activeTerminalsCount: 0,
          activeScriptsCount: 0,
          blockers: [],
          warnings: [],
          plannedChanges: {
            workspaceProjectId: { from: "prj_alpha", to: String(input.targetProjectId) },
            workspaceCwd: { from: "/Users/test/alpha", to: "/Users/test/alpha" },
            agentIdsToUpdateCwd: [],
            childWorkspaceIdsToMove: [],
          },
        },
        moveResult: null,
        undoResult: null,
        blockers: [],
        warnings: [],
        code: null,
        message: "Ready",
        error: null,
      };
    }
    if (action === "move") {
      return {
        ok: true,
        action: "move",
        bridgeActive: true,
        bridgeStatus: null,
        daemonBaseUrl: "http://127.0.0.1:6767",
        ledgerPath: "/tmp/ledger.jsonl",
        totalMoves: 1,
        config: DEFAULT_MOVE_THREAD_CONFIG,
        recentEntries: [],
        latestUndoableEntryId: "mv_test_1",
        dryRun: null,
        moveResult: {
          ok: true,
          action: "move",
          entryId: "mv_test_1",
          mode: (input.mode as "project_only" | "move_cwd") ?? "project_only",
          workspaceId: "wks_target",
          workspaceTitle: "Auth fix",
          fromProjectId: "prj_alpha",
          fromProjectName: "Alpha Project",
          toProjectId: String(input.targetProjectId),
          toProjectName: "Gamma Lab",
          fromCwd: "/Users/test/alpha",
          toCwd: "/Users/test/alpha",
          movedChildWorkspaceIds: [],
          updatedAgentIds: [],
          warnings: [],
          canUndo: true,
        },
        undoResult: null,
        blockers: [],
        warnings: [],
        code: null,
        message: 'Moved "Auth fix" to Gamma Lab.',
        error: null,
      };
    }
    return {
      ok: true,
      action: "undo",
      bridgeActive: true,
      bridgeStatus: null,
      daemonBaseUrl: "http://127.0.0.1:6767",
      ledgerPath: "/tmp/ledger.jsonl",
      totalMoves: 1,
      config: DEFAULT_MOVE_THREAD_CONFIG,
      recentEntries: [],
      latestUndoableEntryId: null,
      dryRun: null,
      moveResult: null,
      undoResult: {
        ok: true,
        action: "undo",
        entryId: "un_test_1",
        workspaceId: "wks_target",
        restoredProjectId: "prj_alpha",
        restoredCwd: "/Users/test/alpha",
        restoredChildWorkspaceIds: [],
        restoredAgentIds: [],
      },
      blockers: [],
      warnings: [],
      code: null,
      message: "Restored",
      error: null,
    };
  };

  const modal = (await openMoveThreadModal(
    {
      workspaceId: "wks_target",
      initialCandidates: candidates,
      call: mockCall as never,
      listProjects: async () => candidates,
      getLocale: () => "en-US",
    },
    doc,
    win,
  )) as FakeNode | null;

  assert.ok(modal, "modal must mount");
  assert.equal(modal.getAttribute("data-testid"), MOVE_THREAD_MODAL_TESTID);
  assert.equal(modal.getAttribute("popover"), "manual");
  assert.equal(modal.getAttribute("data-paseo-finder-injected"), "true");
  assert.equal(modal.popoverOpen, true);

  // Current project prj_alpha is disabled; prj_beta is pre-selected
  const alphaRow = modal.querySelector('[data-testid="paseo-finder-move-thread-item-prj_alpha"]') as FakeNode;
  const betaRow = modal.querySelector('[data-testid="paseo-finder-move-thread-item-prj_beta"]') as FakeNode;
  const gammaRow = modal.querySelector('[data-testid="paseo-finder-move-thread-item-prj_gamma"]') as FakeNode;
  assert.equal(alphaRow.getAttribute("data-current-project"), "true");
  assert.equal(alphaRow.getAttribute("aria-disabled"), "true");
  assert.equal(betaRow.getAttribute("data-selected"), "true");

  // ArrowDown moves selection to prj_gamma; Tab toggles mode to move_cwd
  const input = modal.querySelector(`[data-testid="${MOVE_THREAD_INPUT_TESTID}"]`) as FakeNode;
  assert.ok(input.focused);
  input.dispatch("keydown", { key: "ArrowDown" });
  assert.equal(gammaRow.getAttribute("data-selected"), "true");
  input.dispatch("keydown", { key: "Tab" });

  // Enter executes move to prj_gamma with mode move_cwd
  input.dispatch("keydown", { key: "Enter" });
  await new Promise((r) => setTimeout(r, 20));

  const moveCall = rpcCalls.find((c) => c.action === "move");
  assert.ok(moveCall, "move RPC must be invoked on Enter");
  assert.equal(moveCall.workspaceId, "wks_target");
  assert.equal(moveCall.targetProjectId, "prj_gamma");
  assert.equal(moveCall.mode, "move_cwd");

  // Modal closed and Undo toast rendered
  assert.equal(doc.querySelector(`[data-testid="${MOVE_THREAD_MODAL_TESTID}"]`), null);
  const toast = doc.querySelector(`[data-testid="${MOVE_THREAD_TOAST_TESTID}"]`) as FakeNode | null;
  assert.ok(toast, "post-move toast must appear");
  const undoBtn = toast.querySelector('[data-testid="paseo-finder-move-thread-undo-btn"]') as FakeNode | null;
  assert.ok(undoBtn, "Undo button must appear on toast");
  undoBtn.click();
  await new Promise((r) => setTimeout(r, 20));

  const undoCall = rpcCalls.find((c) => c.action === "undo");
  assert.ok(undoCall, "clicking Undo button must invoke undo RPC");
  assert.equal(undoCall.entryId, "mv_test_1");

  dismissMoveThreadToast();
  closeMoveThreadModal();
});

test("move-thread 7b: toggling from blocked move_cwd to project_only clears stale blocker so immediate Enter succeeds", async () => {
  const { doc, win } = createFakeDom("en-US");
  syncMoveThreadPrefs({ defaultMode: "move_cwd" }, win);
  const candidates: ProjectJumpCandidate[] = [
    {
      projectId: "prj_alpha",
      projectKey: "alpha",
      projectName: "Alpha",
      projectRootPath: "/tmp/alpha",
      shortPath: "~/alpha",
      projectKind: "git",
      activeWorkspaceCount: 1,
      primaryWorkspaceId: "wks_wt",
      primaryWorkspaceTitle: "Worktree thread",
      workspaceIds: ["wks_wt"],
      searchTokens: ["alpha"],
      hasRunningAgent: false,
      lastActivityIso: null,
      lastActivityRelative: "",
      score: 100,
    },
    {
      projectId: "prj_beta",
      projectKey: "beta",
      projectName: "Beta",
      projectRootPath: "/tmp/beta",
      shortPath: "~/beta",
      projectKind: "git",
      activeWorkspaceCount: 0,
      primaryWorkspaceId: null,
      primaryWorkspaceTitle: null,
      workspaceIds: [],
      searchTokens: ["beta"],
      hasRunningAgent: false,
      lastActivityIso: null,
      lastActivityRelative: "",
      score: 90,
    },
  ];

  const movedModes: string[] = [];
  const mockCall = async (input: Record<string, unknown>): Promise<MoveThreadRpcOutput> => {
    const action = (input.action as MoveThreadRpcOutput["action"]) ?? "status";
    if (action === "dry_run") {
      const blocked = input.mode === "move_cwd";
      return {
        ok: true,
        action: "dry_run",
        bridgeActive: true,
        bridgeStatus: null,
        daemonBaseUrl: "http://127.0.0.1:6898",
        ledgerPath: "/tmp/ledger.jsonl",
        totalMoves: 0,
        config: DEFAULT_MOVE_THREAD_CONFIG,
        recentEntries: [],
        latestUndoableEntryId: null,
        dryRun: {
          ok: true,
          action: "dry_run",
          canMove: !blocked,
          requestedMode: blocked ? "move_cwd" : "project_only",
          recommendedMode: "project_only",
          workspace: {
            workspaceId: "wks_wt",
            title: "Worktree thread",
            displayName: "Worktree thread",
            kind: "worktree",
            projectId: "prj_alpha",
            projectName: "Alpha",
            cwd: "/tmp/alpha-wt",
            isWorktree: true,
          },
          targetProject: {
            projectId: "prj_beta",
            displayName: "Beta",
            rootPath: "/tmp/beta",
            kind: "git",
          },
          agents: [],
          childWorkspaces: [],
          activeTerminalsCount: 0,
          activeScriptsCount: 0,
          blockers: blocked ? [{ code: "worktree_blocked", message: "Worktree blocked" }] : [],
          warnings: [],
          plannedChanges: {
            workspaceProjectId: { from: "prj_alpha", to: "prj_beta" },
            workspaceCwd: { from: "/tmp/alpha-wt", to: "/tmp/alpha-wt" },
            agentIdsToUpdateCwd: [],
            childWorkspaceIdsToMove: [],
          },
        },
        moveResult: null,
        undoResult: null,
        blockers: blocked ? [{ code: "worktree_blocked", message: "Worktree blocked" }] : [],
        warnings: [],
        code: blocked ? "MOVE_BLOCKED" : null,
        message: blocked ? "Blocked" : "Ready",
        error: null,
      };
    }
    movedModes.push(String(input.mode));
    return {
      ok: true,
      action: "move",
      bridgeActive: true,
      bridgeStatus: null,
      daemonBaseUrl: "http://127.0.0.1:6898",
      ledgerPath: "/tmp/ledger.jsonl",
      totalMoves: 1,
      config: DEFAULT_MOVE_THREAD_CONFIG,
      recentEntries: [],
      latestUndoableEntryId: "mv_2",
      dryRun: null,
      moveResult: {
        ok: true,
        action: "move",
        entryId: "mv_2",
        mode: "project_only",
        workspaceId: "wks_wt",
        workspaceTitle: "Worktree thread",
        fromProjectId: "prj_alpha",
        fromProjectName: "Alpha",
        toProjectId: "prj_beta",
        toProjectName: "Beta",
        fromCwd: "/tmp/alpha-wt",
        toCwd: "/tmp/alpha-wt",
        movedChildWorkspaceIds: [],
        updatedAgentIds: [],
        warnings: [],
        canUndo: true,
      },
      undoResult: null,
      blockers: [],
      warnings: [],
      code: null,
      message: "Moved",
      error: null,
    };
  };

  const modal = (await openMoveThreadModal(
    {
      workspaceId: "wks_wt",
      initialCandidates: candidates,
      call: mockCall as never,
      listProjects: async () => candidates,
      getLocale: () => "en-US",
    },
    doc,
    win,
  )) as FakeNode | null;
  assert.ok(modal);
  // Let initial blocked move_cwd dry_run land
  await new Promise((r) => setTimeout(r, 140));
  const input = modal.querySelector(`[data-testid="${MOVE_THREAD_INPUT_TESTID}"]`) as FakeNode;
  // Press Tab to toggle to project_only, then IMMEDIATELY press Enter (inside 90ms debounce!)
  input.dispatch("keydown", { key: "Tab" });
  input.dispatch("keydown", { key: "Enter" });
  await new Promise((r) => setTimeout(r, 25));
  assert.deepEqual(movedModes, ["project_only"], "Enter immediately after mode toggle must not be blocked by stale dry_run");
  dismissMoveThreadToast();
  closeMoveThreadModal();
});

test("move-thread 8: installMoveThreadEnhancer wires menu decorator into annotateNativeWorkspaceMenusWithShortcuts & DevTools bridge", () => {
  const { doc, win } = createFakeDom("zh-CN");
  const cleanup = installMoveThreadEnhancer({
    call: async () => {
      throw new Error("unused");
    },
    listProjects: async () => [],
    getLocale: () => "zh-CN",
    win,
  });

  try {
    const bridge = (win as unknown as Record<string, { status?: () => { installed: boolean } }>)
      .__paseoFinderMoveThread;
    assert.equal(bridge?.status?.().installed, true);

    const menu = new FakeNode("div");
    const rename = new FakeNode("div");
    rename.setAttribute("data-testid", "sidebar-workspace-menu-rename-local:wks_zh");
    const archive = new FakeNode("div");
    archive.setAttribute("data-testid", "sidebar-workspace-menu-archive-local:wks_zh");
    menu.appendChild(rename);
    menu.appendChild(archive);
    doc.body.appendChild(menu);

    const count = annotateNativeWorkspaceMenusWithShortcuts(
      doc,
      readInlineRenamePreferences(win.localStorage),
      win,
    );
    assert.ok(count >= 1);
    const moveItem = menu.querySelector(
      `[data-testid="${MOVE_THREAD_MENU_ITEM_PREFIX}local:wks_zh"]`,
    ) as FakeNode | null;
    assert.ok(moveItem, "registered menu decorator must inject Move item");
    assert.ok(
      moveItem.children.some((c) => c.textContent === "移动到项目…"),
      "zh-CN locale must render pure Chinese label without bilingual gloss",
    );
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// 6. AST-Grep Guard RED -> GREEN Proof
// ---------------------------------------------------------------------------

test("move-thread 9: ast-grep rule ts-no-direct-workspaces-json-write catches direct writes (RED) and passes repo (GREEN)", () => {
  const root = path.join(import.meta.dirname, "..");
  const rulePath = path.join(root, "rules", "ast-grep", "ts-no-direct-workspaces-json-write.yml");
  assert.ok(fsSync.existsSync(rulePath), `missing ast-grep rule: ${rulePath}`);

  const astGrepBin =
    ["/opt/homebrew/bin/sg", "/opt/homebrew/bin/ast-grep", "/usr/local/bin/sg"].find((p) =>
      fsSync.existsSync(p),
    ) ?? "sg";

  const scanRule = (targetRelPaths: string[], cwd: string) => {
    const res = spawnSync(astGrepBin, ["scan", "--rule", rulePath, "--json", ...targetRelPaths], {
      cwd,
      encoding: "utf8",
    });
    assert.ok(
      res.error == null && (res.status === 0 || res.status === 1),
      `INCONCLUSIVE: ast-grep failed (status=${res.status}, err=${res.error?.message ?? res.stderr})`,
    );
    const hits = JSON.parse(res.stdout || "[]") as Array<{ ruleId?: string }>;
    return { status: res.status, hits };
  };

  const tmpDir = fsSync.mkdtempSync(path.join(os.tmpdir(), "paseo-move-thread-sg-"));
  const tmpServer = path.join(tmpDir, "server");
  fsSync.mkdirSync(tmpServer, { recursive: true });
  try {
    // RED: direct write and atomic rename to Paseo's workspaces.json
    fsSync.writeFileSync(
      path.join(tmpServer, "bad-move.ts"),
      [
        'import * as fs from "node:fs/promises";',
        'import * as path from "node:path";',
        "export async function badWrite(paseoHome: string, data: string) {",
        '  await fs.writeFile(path.join(paseoHome, "projects", "workspaces.json"), data, "utf8");',
        '  await fs.rename("/tmp/x.tmp", `${paseoHome}/projects/workspaces.json`);',
        "}",
      ].join("\n"),
    );
    const red = scanRule(["server/bad-move.ts"], tmpDir);
    assert.ok(
      red.hits.filter((h) => h.ruleId === "ts-no-direct-workspaces-json-write").length >= 2,
      `RED proof must catch both writeFile and rename to workspaces.json, got ${JSON.stringify(red.hits)}`,
    );

    // GREEN: entire plugin repo passes with 0 violations
    const green = scanRule(["server", "client", "shared", "index.server.ts", "index.client.tsx"], root);
    assert.equal(
      green.hits.length,
      0,
      `GREEN proof expected 0 violations across plugin repo, got ${JSON.stringify(green.hits)}`,
    );
  } finally {
    fsSync.rmSync(tmpDir, { recursive: true, force: true });
  }
});
