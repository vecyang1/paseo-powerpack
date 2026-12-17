import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import ts from "typescript";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

export interface TestManifestAuditResult {
  totalTestFiles: number;
  directFiles: string[];
  importedFiles: string[];
  uncovered: string[];
  missingOnDisk: string[];
}

function toPosixRelative(root: string, absPath: string): string {
  return path.relative(root, absPath).split(path.sep).join("/");
}

function collectTestFiles(dir: string, root: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectTestFiles(abs, root, out);
    } else if (entry.name.endsWith(".test.ts")) {
      out.push(toPosixRelative(root, abs));
    }
  }
  return out.sort();
}

function extractDirectTestEntries(testScript: string): string[] {
  const seen = new Set<string>();
  const matches = testScript.matchAll(/(?:^|\s)(?:\.\/)?(test\/[^\s"'`]+\.test\.ts)(?=\s|$)/g);
  for (const m of matches) {
    if (m[1]) seen.add(m[1]);
  }
  return Array.from(seen).sort();
}

function extractRelativeImportSpecifiers(filePath: string): string[] {
  const sourceText = fs.readFileSync(filePath, "utf8");
  const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true);
  const specifiers: string[] = [];

  const pushIfRelative = (spec: string | undefined) => {
    if (spec && (spec.startsWith("./") || spec.startsWith("../"))) {
      specifiers.push(spec);
    }
  };

  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      pushIfRelative(node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      pushIfRelative(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node) && node.arguments.length >= 1) {
      const firstArg = node.arguments[0]!;
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === "require";
      if ((isDynamicImport || isRequire) && ts.isStringLiteral(firstArg)) {
        pushIfRelative(firstArg.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return specifiers;
}

function resolveLocalModule(fromAbsFile: string, specifier: string): string | null {
  const cleanSpec = specifier.split(/[?#]/)[0] ?? specifier;
  const baseDir = path.dirname(fromAbsFile);
  const rawTarget = path.resolve(baseDir, cleanSpec);

  const candidates = path.extname(rawTarget)
    ? [rawTarget]
    : [
        rawTarget + ".ts",
        rawTarget + ".tsx",
        rawTarget + ".mts",
        rawTarget + ".mjs",
        rawTarget + ".js",
        path.join(rawTarget, "index.ts"),
        path.join(rawTarget, "index.tsx"),
      ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

export function auditTestManifest(repoRoot: string): TestManifestAuditResult {
  const testDir = path.join(repoRoot, "test");
  const allTestFiles = collectTestFiles(testDir, repoRoot);
  if (allTestFiles.length === 0) {
    throw new Error(`Empty sample: found 0 *.test.ts files under ${testDir}`);
  }

  const pkgPath = path.join(repoRoot, "package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
    scripts?: Record<string, string>;
  };
  const testScript = String(pkg.scripts?.test ?? "");
  const directFiles = extractDirectTestEntries(testScript);
  if (directFiles.length === 0) {
    throw new Error("Empty sample: package.json scripts.test lists 0 *.test.ts files");
  }

  const missingOnDisk: string[] = [];
  const visitedAbs = new Set<string>();
  const queue: string[] = [];

  for (const rel of directFiles) {
    const abs = path.resolve(repoRoot, rel);
    if (!fs.existsSync(abs)) {
      missingOnDisk.push(rel);
      continue;
    }
    if (!visitedAbs.has(abs)) {
      visitedAbs.add(abs);
      queue.push(abs);
    }
  }

  // Follow direct and transitive imports from listed test files so indirectly imported tests count.
  const testDirPrefix = path.resolve(testDir) + path.sep;
  while (queue.length > 0) {
    const curAbs = queue.shift()!;
    for (const spec of extractRelativeImportSpecifiers(curAbs)) {
      const resolved = resolveLocalModule(curAbs, spec);
      if (!resolved || visitedAbs.has(resolved)) continue;
      if (!resolved.startsWith(testDirPrefix)) continue;
      visitedAbs.add(resolved);
      queue.push(resolved);
    }
  }

  const reachableRel = new Set<string>(Array.from(visitedAbs).map((abs) => toPosixRelative(repoRoot, abs)));
  const directSet = new Set(directFiles);
  const importedFiles = allTestFiles.filter((f) => !directSet.has(f) && reachableRel.has(f));
  const uncovered = allTestFiles.filter((f) => !reachableRel.has(f));

  return {
    totalTestFiles: allTestFiles.length,
    directFiles,
    importedFiles,
    uncovered,
    missingOnDisk,
  };
}

test("Test manifest gate: every test/**/*.test.ts is listed in package.json scripts.test or imported by one", () => {
  const result = auditTestManifest(REPO_ROOT);
  console.log(
    `[test-manifest] checked ${result.totalTestFiles} test files (direct=${result.directFiles.length}, imported=${result.importedFiles.length}, uncovered=${result.uncovered.length})`,
  );

  assert.ok(result.totalTestFiles > 0, "expected at least 1 test file under test/");
  assert.deepEqual(
    result.missingOnDisk,
    [],
    `package.json scripts.test references non-existent files: ${result.missingOnDisk.join(", ")}`,
  );
  assert.deepEqual(
    result.uncovered,
    [],
    `Unlisted and unimported test files will be skipped by npm test:\n${result.uncovered.map((f) => `  - ${f}`).join("\n")}`,
  );
});

test("Test manifest gate self-check: detects missing file, transitive imports, and empty sample", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-test-manifest-"));
  try {
    // 1. Empty test/ directory must fail loudly
    fs.mkdirSync(path.join(tmpRoot, "test"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpRoot, "package.json"),
      JSON.stringify({ scripts: { test: "node --test test/a.test.ts" } }),
      "utf8",
    );
    assert.throws(() => auditTestManifest(tmpRoot), /Empty sample/, "0 test files must fail");

    // 2. Direct + transitive import passes; stray unlisted file fails and reports its filename
    fs.writeFileSync(path.join(tmpRoot, "test", "a.test.ts"), 'import "./helper";\n', "utf8");
    fs.writeFileSync(path.join(tmpRoot, "test", "helper.ts"), 'import "./b.test.ts";\n', "utf8");
    fs.writeFileSync(path.join(tmpRoot, "test", "b.test.ts"), "export const ok = true;\n", "utf8");

    const clean = auditTestManifest(tmpRoot);
    assert.equal(clean.totalTestFiles, 2);
    assert.deepEqual(clean.importedFiles, ["test/b.test.ts"]);
    assert.deepEqual(clean.uncovered, []);

    fs.writeFileSync(path.join(tmpRoot, "test", "orphan.test.ts"), "export const orphan = true;\n", "utf8");
    const dirty = auditTestManifest(tmpRoot);
    assert.equal(dirty.totalTestFiles, 3);
    assert.deepEqual(dirty.uncovered, ["test/orphan.test.ts"]);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
