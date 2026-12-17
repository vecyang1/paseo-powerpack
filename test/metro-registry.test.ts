import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

// In Paseo's production bundle `window.__c` is Metro's clear() (`function o(){return t=new Map}`).
// Calling it wipes the module registry, so lazy routes and settings screens fail later with
// "Requiring unknown module". It shipped twice (T-045 web.ts, then markdown-table-web.ts:493).
// Use client/metro-registry.ts instead. This scans client source for a direct call.
const DIRECT_CALL = [/\b__c\s*\(/, /\b__c\s+as\s+\(\)\s*=>\s*[^)]*\)\s*\(/];

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

const callsMetroClear = (source: string) => DIRECT_CALL.some((re) => re.test(stripComments(source)));

test("Metro registry 1: the scan flags both shipped forms and ignores types and comments", () => {
  assert.equal(callsMetroClear("const res = (targetWin.__c as () => unknown)();"), true);
  assert.equal(callsMetroClear("const m = window.__c();"), true);
  assert.equal(callsMetroClear("type W = { __c?: () => Map<number, unknown> };"), false);
  assert.equal(callsMetroClear("// never invoke real Metro's `window.__c()`"), false);
  assert.equal(callsMetroClear("if (target.__c instanceof Map) return target.__c;"), false);
});

test("Metro registry 2: no client module calls window.__c directly", () => {
  const root = path.join(import.meta.dirname, "..");
  const files = [
    "index.client.tsx",
    ...fs
      .readdirSync(path.join(root, "client"))
      .filter((f) => /\.tsx?$/.test(f) && fs.statSync(path.join(root, "client", f)).isFile())
      .map((f) => `client/${f}`),
  ];
  const offenders = files.filter((f) => callsMetroClear(fs.readFileSync(path.join(root, f), "utf8")));
  console.log(`graded ${files.length} client files for direct window.__c calls`);
  assert.ok(files.length >= 20, "the scan found the client sources");
  assert.deepEqual(offenders, []);
});

test("Metro registry 3: ast-grep rule flags aliased & direct React hooks in Metro hook wrappers (RED) and passes repo (GREEN)", () => {
  const root = path.join(import.meta.dirname, "..");
  const rulePath = path.join(root, "rules", "ast-grep", "ts-no-react-hooks-in-metro-hook-wrapper.yml");
  assert.ok(fs.existsSync(rulePath), `missing ast-grep rule: ${rulePath}`);

  // Resolve ast-grep binary explicitly (never treat missing binary as a pass).
  const astGrepBin =
    ["/opt/homebrew/bin/ast-grep", "/usr/local/bin/ast-grep"].find((p) => fs.existsSync(p)) ?? "ast-grep";

  const scanRule = (targetRelPath: string, cwd: string) => {
    const res = spawnSync(astGrepBin, ["scan", "--rule", rulePath, "--json", targetRelPath], {
      cwd,
      encoding: "utf8",
    });
    assert.ok(
      res.error == null && (res.status === 0 || res.status === 1),
      `INCONCLUSIVE: ast-grep failed to run (status=${res.status}, err=${res.error?.message ?? res.stderr})`,
    );
    const hits = JSON.parse(res.stdout || "[]") as Array<{ ruleId?: string }>;
    return { status: res.status, hits };
  };

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-metro-hook-rule-"));
  const tmpClientDir = path.join(tmpDir, "client");
  fs.mkdirSync(tmpClientDir, { recursive: true });
  try {
    // RED proof 1: real shipped crash class (aliased metroUseState / metroUseMemo)
    fs.writeFileSync(
      path.join(tmpClientDir, "bad-aliased.ts"),
      [
        "export function patch(exp: any, orig: any, metroUseState: any, metroUseMemo: any) {",
        "  exp.useArchivedWorkspaceSearch = function patched(q: string, opts: any) {",
        "    const base = orig.call(this, q, opts);",
        "    const [rev] = metroUseState(0);",
        "    return metroUseMemo(() => ({ ...base, rev }), [base, rev]);",
        "  };",
        "}",
      ].join("\n"),
    );
    const badAliased = scanRule("client/bad-aliased.ts", tmpDir);
    assert.equal(badAliased.status, 1, "RED proof 1 must exit 1 on aliased metroUseState/metroUseMemo");
    assert.ok(
      badAliased.hits.some((h) => h.ruleId === "ts-no-react-hooks-in-metro-hook-wrapper"),
      "RED proof 1 must emit ts-no-react-hooks-in-metro-hook-wrapper finding",
    );

    // RED proof 2: direct useState inside arrow wrapper
    fs.writeFileSync(
      path.join(tmpClientDir, "bad-direct.ts"),
      "export const p = (exp: any, orig: any, useState: any) => { exp.useFoo = (x: any) => { useState(0); return orig(x); }; };\n",
    );
    const badDirect = scanRule("client/bad-direct.ts", tmpDir);
    assert.equal(badDirect.status, 1, "RED proof 2 must exit 1 on direct useState");
    assert.ok(
      badDirect.hits.some((h) => h.ruleId === "ts-no-react-hooks-in-metro-hook-wrapper"),
      "RED proof 2 must emit ts-no-react-hooks-in-metro-hook-wrapper finding",
    );

    // GREEN proof: real fixed client/thread-search-web.ts produces 0 findings
    const good = scanRule("client/thread-search-web.ts", root);
    assert.equal(good.status, 0, "GREEN proof must exit 0 on fixed client/thread-search-web.ts");
    assert.deepEqual(good.hits, []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
