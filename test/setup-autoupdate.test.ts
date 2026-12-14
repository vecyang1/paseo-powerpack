import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const SETUP_SCRIPT = path.join(REPO_ROOT, "scripts", "setup-autoupdate.sh");

test("paseo-plugin.json declares build step and runtime dependencies are production-locked", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "paseo-plugin.json"), "utf8"));
  assert.ok(Array.isArray(manifest.build) && manifest.build.length > 0, "paseo-plugin.json must declare a build array");
  assert.deepEqual(manifest.build[0].slice(0, 4), ["npm", "ci", "--omit=dev", "--ignore-scripts"]);

  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
  assert.ok(pkg.dependencies?.katex, "katex must be a runtime dependency");
  assert.ok(pkg.dependencies?.["@getpaseo/protocol"], "@getpaseo/protocol must be a runtime dependency");

  const lock = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package-lock.json"), "utf8"));
  assert.notEqual(lock.packages?.["node_modules/katex"]?.dev, true, "katex must not be marked dev-only in package-lock.json");
  assert.notEqual(
    lock.packages?.["node_modules/@getpaseo/protocol"]?.dev,
    true,
    "@getpaseo/protocol must not be marked dev-only in package-lock.json",
  );
});

test("setup-autoupdate.sh passes bash syntax check and renders help", () => {
  execFileSync("bash", ["-n", SETUP_SCRIPT], { stdio: "pipe" });
  const help = execFileSync("bash", [SETUP_SCRIPT, "--help"], { encoding: "utf8" });
  assert.match(help, /--manifest-url/);
  assert.match(help, /--interval/);
  assert.match(help, /--uninstall/);
});

test("setup-autoupdate.sh --once handles offline daemon, missing plugin install, and deduped update", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-autoupdate-test-"));
  try {
    const fakeBinDir = path.join(tmpHome, "fake-bin");
    const paseoHome = path.join(tmpHome, ".paseo");
    const stateFile = path.join(tmpHome, "mock-state.json");
    const callsFile = path.join(tmpHome, "mock-calls.log");
    fs.mkdirSync(fakeBinDir, { recursive: true });
    fs.mkdirSync(paseoHome, { recursive: true });
    fs.writeFileSync(path.join(paseoHome, "config.json"), JSON.stringify({ pluginsEnabled: true }, null, 2));

    const fakePaseo = path.join(fakeBinDir, "paseo");
    fs.writeFileSync(
      fakePaseo,
      `#!/usr/bin/env node
const fs = require("fs");
const args = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, "utf8"));
fs.appendFileSync(${JSON.stringify(callsFile)}, args.join(" ") + "\\n");
if (args[0] === "daemon" && args[1] === "status") {
  console.log(JSON.stringify({
    home: ${JSON.stringify(paseoHome)},
    localDaemon: state.running ? "running" : "stopped",
    connectedDaemon: state.running ? "reachable" : "unreachable",
  }));
  process.exit(0);
}
if (args[0] === "plugin" && args[1] === "ls") {
  console.log(JSON.stringify(state.plugins || []));
  process.exit(0);
}
if (args[0] === "plugin" && args[1] === "install") {
  const src = args[2];
  state.plugins = state.plugins || [];
  state.plugins.push({
    id: "file-inspector-finder",
    source: "git",
    remote: "https://github.com/vecyang1/paseo-powerpack.git",
    installation: { identity: { kind: "git", remote: "https://github.com/vecyang1/paseo-powerpack.git", pluginPath: "." } },
  });
  fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(state));
  console.log("installed " + src);
  process.exit(0);
}
if (args[0] === "plugin" && args[1] === "update") {
  console.log("all plugins up to date");
  process.exit(0);
}
process.exit(0);
`,
      { mode: 0o755 },
    );

    const env = {
      ...process.env,
      HOME: tmpHome,
      PASEO_BIN: fakePaseo,
      TMPDIR: tmpHome,
    };

    // 1. Daemon offline -> skips cleanly without installing or updating
    fs.writeFileSync(stateFile, JSON.stringify({ running: false, plugins: [] }));
    const offlineOut = execFileSync("bash", [SETUP_SCRIPT, "--once"], { env, encoding: "utf8" });
    assert.match(offlineOut, /skip: Paseo daemon is not running/);
    const calls1 = fs.readFileSync(callsFile, "utf8").trim().split("\n");
    assert.deepEqual(calls1, ["daemon status --json"]);

    // 2. Daemon online, plugin missing -> installs git:vecyang1/paseo-powerpack then runs update --all --yes
    fs.writeFileSync(callsFile, "");
    fs.writeFileSync(stateFile, JSON.stringify({ running: true, plugins: [] }));
    const onlineOut1 = execFileSync("bash", [SETUP_SCRIPT, "--once"], { env, encoding: "utf8" });
    assert.match(onlineOut1, /install ok: git:vecyang1\/paseo-powerpack/);
    assert.match(onlineOut1, /update ok: all plugins up to date/);
    const calls2 = fs.readFileSync(callsFile, "utf8").trim().split("\n");
    assert.ok(calls2.includes("plugin install git:vecyang1/paseo-powerpack"));
    assert.ok(calls2.includes("plugin update --all --yes"));

    // 3. Daemon online, plugin already installed via https://github.com/...git -> skips duplicate install, runs update
    fs.writeFileSync(callsFile, "");
    const onlineOut2 = execFileSync("bash", [SETUP_SCRIPT, "--once"], { env, encoding: "utf8" });
    assert.doesNotMatch(onlineOut2, /install ok:/);
    assert.match(onlineOut2, /update ok: all plugins up to date/);
    const calls3 = fs.readFileSync(callsFile, "utf8").trim().split("\n");
    assert.ok(!calls3.some((c) => c.startsWith("plugin install")));
    assert.ok(calls3.includes("plugin update --all --yes"));

    // 4. Official registry plugins (installation.identity.registry.id) dedupe cleanly for both owner/slug and host/owner/slug
    fs.writeFileSync(callsFile, "");
    const curState = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    curState.plugins.push({
      id: "fresh-worktrees",
      installation: {
        identity: {
          kind: "npm",
          registry: { url: "https://plugins.paseo.sh", id: "omercnet/fresh-worktrees" },
          packageName: "@omercnet/paseo-fresh-worktrees",
          pluginPath: ".",
        },
      },
    });
    fs.writeFileSync(stateFile, JSON.stringify(curState));
    const onlineOut3 = execFileSync(
      "bash",
      [
        SETUP_SCRIPT,
        "--once",
        "--plugin",
        "omercnet/fresh-worktrees",
        "--plugin",
        "plugins.paseo.sh/omercnet/fresh-worktrees",
      ],
      { env, encoding: "utf8" },
    );
    assert.doesNotMatch(onlineOut3, /install ok:/);
    const calls4 = fs.readFileSync(callsFile, "utf8").trim().split("\n");
    assert.ok(!calls4.some((c) => c.startsWith("plugin install")), `Unexpected duplicate install: ${calls4.join(", ")}`);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
