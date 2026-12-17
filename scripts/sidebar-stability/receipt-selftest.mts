/**
 * Self-test of receipt.mts, no browser:
 *   node --experimental-strip-types scripts/sidebar-stability/receipt-selftest.mts <treeA> <treeB>
 * With the real antigravity-ops the fingerprints must equal a separate hand call of `digest`; with a
 * fake that fails, prints garbage or is absent, the fields must be left out and a warning written.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildIdOf, identityOf, repeatedArg, treePrint } from "./receipt.mts";

const [a, b] = process.argv.slice(2);
if (!a || !b) {
  console.error("usage: receipt-selftest.mts <treeA> <treeB>");
  process.exit(3);
}
const excludes = ["scripts"];
const results = [{ x: { evaluatedSha: "sa", instance: { buildId: "aaa" } }, y: { evaluatedSha: "sb", instance: { buildId: "bbb" } } }];
const run = () => identityOf({ dirs: { from: a, to: b }, shas: { from: "sa", to: "sb" }, before: { from: treePrint(a, excludes), to: treePrint(b, excludes) }, excludes, results });
let checks = 0;
const check = (name: string, fn: () => void) => {
  fn();
  checks += 1;
  console.log(`ok  ${name}`);
};

const byHand = (dir: string) => execFileSync("antigravity-ops", ["plugin-land", "digest", dir, "--exclude", "scripts"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
check("real command: fingerprints equal a hand call, excludes recorded per side, build ids written", () => {
  const got = run();
  assert.equal(got.from.treeSha256, byHand(a));
  assert.equal(got.to.treeSha256, byHand(b));
  assert.deepEqual([got.from.treeExcludes, got.to.treeExcludes], [excludes, excludes]);
  assert.deepEqual([got.from.buildId, got.to.buildId, got.warnings], ["aaa", "bbb", []]);
});

const realPath = process.env.PATH;
const fake = (name: string, body: string | null, expected: RegExp) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t196-fake-ops-"));
  if (body !== null) fs.writeFileSync(path.join(dir, "antigravity-ops"), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  process.env.PATH = dir;
  try {
    check(name, () => {
      const got = run();
      assert.ok(!("treeSha256" in got.from) && !("treeSha256" in got.to) && !("treeExcludes" in got.from), "fields must be absent");
      assert.equal(got.warnings.filter((w) => expected.test(w)).length, 2, got.warnings.join(" | "));
      assert.deepEqual([got.from.buildId, got.to.buildId], ["aaa", "bbb"]);
    });
  } finally {
    process.env.PATH = realPath;
    fs.rmSync(dir, { recursive: true, force: true });
  }
};
fake("fake exits 2: fields left out, warned", "exit 2", /exited 2/);
fake("fake prints garbage: fields left out, warned", "echo not-json", /no readable treeSha256/);
fake("fake prints JSON without a 64-hex value: fields left out, warned", `echo '{"treeSha256": 0}'`, /no readable treeSha256/);
fake("no antigravity-ops on PATH: fields left out, warned", null, /not on PATH/);

check("one side unreadable: neither side is fingerprinted", () => {
  const before = { from: treePrint(a, excludes), to: treePrint(path.join(b, "no-such-dir"), excludes) };
  const got = identityOf({ dirs: { from: a, to: path.join(b, "no-such-dir") }, shas: { from: "sa", to: "sb" }, before, excludes, results });
  assert.ok(!got.from.treeSha256 && !got.to.treeSha256);
  assert.match(got.warnings.join(" | "), /to: .*exited 2/);
});
check("a tree that changed during the run: neither side is fingerprinted", () => {
  const got = identityOf({ dirs: { from: a, to: b }, shas: { from: "sa", to: "sb" }, before: { from: treePrint(a, excludes), to: { sha: "0".repeat(64) } }, excludes, results });
  assert.ok(!got.from.treeSha256 && !got.to.treeSha256);
  assert.match(got.warnings.join(" | "), /to tree changed during the run/);
});
check("build id: none, absent and mixed are left out with a reason, never '' or 0", () => {
  const side = (buildId: unknown) => ({ x: { evaluatedSha: "s", instance: { buildId } } });
  for (const [rows, reason] of [[[], /no instance/], [[side(null)], /reports no build id/], [[side("")], /reports no build id/], [[side("a"), side("b")], /different build ids/], [[side("a"), side(null)], /different build ids/]] as const) {
    const got = buildIdOf(rows as any, "s");
    assert.ok(!("buildId" in got));
    assert.match(got.reason!, reason);
  }
  assert.equal(buildIdOf([side("a"), side("a")], "s").buildId, "a");
});
check("repeatable flag", () => {
  assert.deepEqual(repeatedArg(["--x", "1", "--y", "--x", "2"], "--x"), ["1", "2"]);
  assert.deepEqual(repeatedArg([], "--x"), []);
  assert.equal(repeatedArg(["--x", "--y"], "--x"), null);
});
console.log(`receipt self-test: ${checks} checks passed`);
