import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import ts from "typescript";
import { resolveExplicitWebWindow } from "../client/metro-registry";

const PLUGIN_ROOT = path.resolve(import.meta.dirname, "..");

/**
 * Mobile-reachable & store-mutating client modules evaluated inside Paseo's plugin runtime.
 *
 * Paseo compiles plugin client bundles with `esbuild({ target: "es2020", supported: { "async-await": false } })`
 * and evaluates them on mobile via `globalThis.eval(code)` (bypassing Metro's Babel block-scoping pass).
 * Hermes does NOT create per-iteration lexical bindings for `for (const/let ...)` inside `eval()` — every
 * closure created inside a `for` loop shares ONE slot holding the last iteration's values.
 *
 * This gate statically enforces:
 *   1. ZERO `for (const/let ...)` loop closures in critical & mobile-reachable client modules.
 *   2. ZERO silent `options.win ?? (typeof window ...)` fallbacks inside exported `install*` functions
 *      that bypass an explicit `win: null` from `getWebWindow()` on iOS/Android.
 */
const HERMES_CRITICAL_FILES = [
  "index.client.tsx",
  "client/pin-prefix-web.ts",
  "client/quota-queue-guard-web.ts",
  "client/send-ack-guard-web.ts",
  "client/timeline-history-shield-web.ts",
  "client/compaction-context-web.ts",
  "client/metro-registry.ts",
  "client/move-thread-web.ts",
  "client/workspace-labels-popover.tsx",
  "client/workspace-labels-bridge.ts",
  "client/workspace-move-popover.tsx",
  "client/workspace-move-bridge.ts",
  "client/workspace-finder.tsx",
  "client/autofix-screen.tsx",
  "shared/workspace-labels.ts",
  "shared/move-thread-contracts.ts",
];

function collectBindingNames(nameNode: ts.BindingName, out: Set<string>): void {
  if (ts.isIdentifier(nameNode)) {
    out.add(nameNode.text);
  } else if (ts.isObjectBindingPattern(nameNode) || ts.isArrayBindingPattern(nameNode)) {
    for (const el of nameNode.elements) {
      if (ts.isBindingElement(el)) collectBindingNames(el.name, out);
    }
  }
}

function collectLoopBlockVars(
  loopNode: ts.ForStatement | ts.ForOfStatement | ts.ForInStatement,
): Set<string> {
  const names = new Set<string>();
  const init = loopNode.initializer;
  if (init && ts.isVariableDeclarationList(init)) {
    if ((init.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const)) !== 0) {
      for (const decl of init.declarations) collectBindingNames(decl.name, names);
    }
  }
  function visitStmt(node: ts.Node): void {
    if (ts.isFunctionLike(node)) return;
    if (ts.isVariableStatement(node)) {
      const dl = node.declarationList;
      if ((dl.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const)) !== 0) {
        for (const decl of dl.declarations) collectBindingNames(decl.name, names);
      }
    }
    ts.forEachChild(node, visitStmt);
  }
  visitStmt(loopNode.statement);
  return names;
}

export function findForLoopClosureCapturesInSource(src: string, label: string): string[] {
  const sf = ts.createSourceFile(
    label,
    src,
    ts.ScriptTarget.Latest,
    true,
    label.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const hits: string[] = [];

  function visit(node: ts.Node): void {
    if (ts.isForStatement(node) || ts.isForOfStatement(node) || ts.isForInStatement(node)) {
      const loopVars = collectLoopBlockVars(node);
      if (loopVars.size > 0) {
        const captured = new Set<string>();
        function scanClosures(n: ts.Node, inFn: boolean, shadowed: Set<string>): void {
          if (ts.isFunctionLike(n)) {
            const nextShadowed = new Set(shadowed);
            for (const p of n.parameters) collectBindingNames(p.name, nextShadowed);
            ts.forEachChild(n, (c) => scanClosures(c, true, nextShadowed));
            return;
          }
          if (inFn && ts.isVariableDeclarationList(n)) {
            for (const d of n.declarations) collectBindingNames(d.name, shadowed);
          }
          if (inFn && ts.isIdentifier(n)) {
            const parent = n.parent;
            const isPropOrType =
              (ts.isPropertyAccessExpression(parent) && parent.name === n) ||
              (ts.isPropertyAssignment(parent) && parent.name === n) ||
              (ts.isBindingElement(parent) && parent.propertyName === n) ||
              (ts.isMethodDeclaration(parent) && parent.name === n) ||
              ts.isTypeReferenceNode(parent);
            if (!isPropOrType && loopVars.has(n.text) && !shadowed.has(n.text)) {
              captured.add(n.text);
            }
          }
          ts.forEachChild(n, (c) => scanClosures(c, inFn, shadowed));
        }
        scanClosures(node.statement, false, new Set());
        if (captured.size > 0) {
          const lc = sf.getLineAndCharacterOfPosition(node.getStart(sf));
          hits.push(`${label}:${lc.line + 1} captures [${[...captured].join(", ")}]`);
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return hits;
}

export function findWinNullishFallbacksInInstallExports(src: string, label: string): string[] {
  const sf = ts.createSourceFile(
    label,
    src,
    ts.ScriptTarget.Latest,
    true,
    label.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const violations: string[] = [];

  for (const stmt of sf.statements) {
    if (!ts.isFunctionDeclaration(stmt) || !stmt.name || !stmt.body) continue;
    const isExported = Boolean(
      stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword),
    );
    if (!isExported || !stmt.name.text.startsWith("install")) continue;

    const bodyText = stmt.body.getText(sf);
    if (/\b(?:options\??\.)?win\s*\?\?\s*\(?\s*typeof\s+window\b/.test(bodyText)) {
      const lc = sf.getLineAndCharacterOfPosition(stmt.getStart(sf));
      violations.push(
        `${label}:${lc.line + 1} (${stmt.name.text}): uses win ?? typeof window instead of resolveExplicitWebWindow(...)`,
      );
    }
  }
  return violations;
}

test("Hermes Safety 1: resolveExplicitWebWindow respects explicit null and blocks non-DOM Hermes window", () => {
  const prevWin = (globalThis as Record<string, unknown>).window;
  try {
    (globalThis as Record<string, unknown>).window = { __r: () => {} };
    assert.equal(resolveExplicitWebWindow(null), null);
    assert.equal(resolveExplicitWebWindow(undefined), null);

    const fakeWin = { __r: () => {} };
    assert.equal(resolveExplicitWebWindow(fakeWin), fakeWin);

    const domWin = { document: {} };
    (globalThis as Record<string, unknown>).window = domWin;
    assert.equal(resolveExplicitWebWindow(undefined), domWin);
    assert.equal(resolveExplicitWebWindow(null), null);
  } finally {
    if (prevWin === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = prevWin;
  }
});

test("Hermes Safety 2: zero for-(const/let) loop closure captures in mobile-reachable and store-mutating client modules", () => {
  assert.ok(HERMES_CRITICAL_FILES.length >= 7, "non-empty critical file set");
  const violations: string[] = [];
  for (const rel of HERMES_CRITICAL_FILES) {
    const src = fs.readFileSync(path.join(PLUGIN_ROOT, rel), "utf8");
    violations.push(...findForLoopClosureCapturesInSource(src, rel));
  }
  assert.deepEqual(
    violations,
    [],
    `Hermes eval() shares for-(const/let) slots across iterations; refactor to .forEach() or immutable data queue:\n${violations.join("\n")}`,
  );
});

test("Hermes Safety 3: exported install* web entrypoints never bypass explicit win: null via ?? typeof window", () => {
  const clientDir = path.join(PLUGIN_ROOT, "client");
  const files = fs
    .readdirSync(clientDir)
    .filter((f) => /\.(ts|tsx)$/.test(f))
    .map((f) => `client/${f}`);
  assert.ok(files.length >= 20, "scanned client modules");

  const violations: string[] = [];
  for (const rel of files) {
    const src = fs.readFileSync(path.join(PLUGIN_ROOT, rel), "utf8");
    violations.push(...findWinNullishFallbacksInInstallExports(src, rel));
  }

  assert.deepEqual(
    violations,
    [],
    `Exported install* hooks must respect explicit win: null from getWebWindow() on iOS/Android:\n${violations.join("\n")}`,
  );
});

test("Hermes Safety 4: static AST scanners prove RED on real Hermes-unsafe mutants and GREEN on fixed forms", () => {
  const badLoopMutant = `
    function reconcile(workspaces: Array<{ id: string }>) {
      const ops: Array<() => Promise<void>> = [];
      for (const ws of workspaces) {
        const wsId = ws.id;
        ops.push(async () => { await apply(wsId); });
      }
    }
  `;
  const loopHits = findForLoopClosureCapturesInSource(badLoopMutant, "mutant-loop.ts");
  assert.equal(loopHits.length, 1);
  assert.match(loopHits[0]!, /captures \[wsId\]/);

  const fixedLoop = `
    function reconcile(workspaces: Array<{ id: string }>) {
      const ops: Array<{ wsId: string }> = [];
      for (const ws of workspaces) {
        ops.push({ wsId: ws.id });
      }
      workspaces.forEach((ws) => { void Promise.resolve(ws.id); });
    }
  `;
  assert.deepEqual(findForLoopClosureCapturesInSource(fixedLoop, "fixed-loop.ts"), []);

  const badInstallMutant = `
    export function installSample(options: { win?: Window | null }) {
      const win = options.win ?? (typeof window !== "undefined" ? window : null);
      if (!win) return () => {};
      return () => {};
    }
  `;
  const winHits = findWinNullishFallbacksInInstallExports(badInstallMutant, "mutant-install.ts");
  assert.equal(winHits.length, 1);
  assert.match(winHits[0]!, /installSample/);

  const fixedInstall = `
    export function installSample(options: { win?: Window | null }) {
      const win = resolveExplicitWebWindow(options.win);
      if (!win) return () => {};
      return () => {};
    }
  `;
  assert.deepEqual(findWinNullishFallbacksInInstallExports(fixedInstall, "fixed-install.ts"), []);
});
