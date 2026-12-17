#!/usr/bin/env node
/**
 * Generates `rules/legacy-shared-identifiers.json` by statically scanning a legacy
 * client tree (e.g. `900c50c`) via the TypeScript AST for every plugin identifier
 * (`data-testid`, `data-testid^=`, element `id`, and `data-*` marker attributes)
 * that the older copy removes, clears (`removeAttribute`), or hides/unhides
 * (`style.display` / `hidden`), and intersecting them with identifiers written by
 * the current client tree.
 *
 * Usage:
 *   node --experimental-strip-types scripts/generate-legacy-shared-identifiers.mts --legacy <legacy-900c50c-dir> --write
 *   node --experimental-strip-types scripts/generate-legacy-shared-identifiers.mts --legacy <legacy-900c50c-dir> --check
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_CURRENT_ROOT = path.resolve(__dirname, "..");
const DEFAULT_OUT_FILE = path.join(DEFAULT_CURRENT_ROOT, "rules", "legacy-shared-identifiers.json");

export const REPRO_COMMAND =
  "node --experimental-strip-types scripts/generate-legacy-shared-identifiers.mts --legacy <legacy-900c50c-dir> --write";

export type LegacyIdentifierKind = "testid" | "testid-prefix" | "id" | "attr";

export interface WriterSite {
  file: string;
  line: number;
  op: string;
}

export interface UnresolvedWriterSite {
  file: string;
  line: number;
  op: string;
  expr: string;
}

export interface ClientWriterScanResult {
  writers: Map<string, WriterSite[]>;
  unresolved: UnresolvedWriterSite[];
}

export type RemoteIdleVerdict =
  | "renamed"
  | "cleanup-only"
  | "user-action-only"
  | "local-storage-agreed"
  | "dom-route-agreed"
  | "governed-e7"
  | "no-current-writer"
  | "cloned-node-only"
  | "one-shot-transient";

export interface LegacyDestructiveRecord {
  kind: LegacyIdentifierKind;
  name: string;
  ops: Set<string>;
  locations: Set<string>;
  runtimeHits: number;
  cleanupHits: number;
}

interface SelectorTarget {
  kind: LegacyIdentifierKind;
  name: string;
}

interface LegacyRuleEntry {
  kind: LegacyIdentifierKind;
  name: string;
  legacyOps: string[];
  legacyScope: "runtime" | "cleanup-only";
  legacyLocations: string[];
  canBlinkIdle: boolean;
  disposition?: "renamed" | "allowlisted";
  idleVerdict?: RemoteIdleVerdict;
  allowReason?: string;
}

const IGNORED_GENERIC_ATTRS = new Set([
  "data-testid",
  "data-workspace-id",
  "data-active",
  "data-selected",
  "data-state",
  "data-index",
  "data-key",
  "data-id",
  "data-value",
  "data-name",
  "data-type",
  "data-label",
  "data-mode",
  "data-theme",
  "data-open",
  "data-closed",
  "data-disabled",
  "data-loading",
  "data-depth",
  "data-dot-kind",
  "data-swarm-state",
  "data-clearable",
  "data-cleared-count",
  "data-sig",
  "data-signature",
  "data-session",
  "data-brand",
  "data-tree-kind",
  "data-swarm-phase",
  "data-sidebar-collapsed",
]);

const IGNORED_NATIVE_TESTIDS = new Set([
  "assistant-message",
  "user-message",
  "agent-composer",
  "message-input-root",
  "tool-call-badge",
  "parent-agent-callout",
  "parent-agent-callout-open",
  "provider-subagent-panel",
  "subagents-track",
  "subagents-track-header",
  "subagents-track-archive-finished",
  "agent-timeline",
  "agent-timeline-sync-error",
  "agent-timeline-sync-retry",
  "workspace-header-title",
  "voice-provider-sheet",
  "voice-provider-save",
  "voice-language-select",
  "sidebar-pinned-list",
]);

export function listClientSourceFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (/\.(ts|tsx)$/.test(ent.name) && !ent.name.endsWith(".d.ts")) {
        out.push(full);
      }
    }
  };
  walk(path.join(root, "client"));
  const entry = path.join(root, "index.client.tsx");
  if (fs.existsSync(entry)) out.push(entry);
  return out.sort();
}

function listSharedAndClientFiles(root: string): string[] {
  const out = [...listClientSourceFiles(root)];
  const sharedDir = path.join(root, "shared");
  if (fs.existsSync(sharedDir)) {
    for (const ent of fs.readdirSync(sharedDir, { withFileTypes: true })) {
      if (ent.isFile() && ent.name.endsWith(".ts") && !ent.name.endsWith(".d.ts")) {
        out.push(path.join(sharedDir, ent.name));
      }
    }
  }
  return out.sort();
}

function parseSourceFile(filePath: string): ts.SourceFile {
  const src = fs.readFileSync(filePath, "utf8");
  const kind = filePath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  return ts.createSourceFile(filePath, src, ts.ScriptTarget.Latest, true, kind);
}

function unwrapExpr(expr: ts.Expression | undefined): ts.Expression | undefined {
  let cur = expr;
  while (
    cur &&
    (ts.isAsExpression(cur) ||
      ts.isParenthesizedExpression(cur) ||
      ts.isNonNullExpression(cur) ||
      ts.isSatisfiesExpression(cur))
  ) {
    cur = cur.expression;
  }
  return cur;
}

type StringValuesMap = Map<string, string[]>;

function addStrings(map: StringValuesMap, key: string, vals: readonly string[]): boolean {
  if (!key || vals.length === 0) return false;
  const existing = map.get(key) ?? [];
  const set = new Set(existing);
  let changed = false;
  for (const v of vals) {
    if (!set.has(v)) {
      set.add(v);
      changed = true;
    }
  }
  if (changed) map.set(key, [...set]);
  return changed;
}

function camelToKebab(raw: string): string {
  return raw.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
}

function isExportedVariableDecl(node: ts.VariableDeclaration): boolean {
  const list = node.parent;
  const stmt = list?.parent;
  if (!stmt || !ts.isVariableStatement(stmt)) return false;
  return Boolean(stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
}

export function collectGlobalStringConsts(root: string): StringValuesMap {
  const consts: StringValuesMap = new Map();
  const deferredDecls: Array<{ name: string; init: ts.Expression }> = [];
  for (const filePath of listSharedAndClientFiles(root)) {
    const sf = parseSourceFile(filePath);
    const visit = (node: ts.Node) => {
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer &&
        isExportedVariableDecl(node)
      ) {
        const init = unwrapExpr(node.initializer);
        if (init && (ts.isStringLiteral(init) || ts.isNoSubstitutionTemplateLiteral(init))) {
          addStrings(consts, node.name.text, [init.text]);
        } else if (init) {
          deferredDecls.push({ name: node.name.text, init });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  for (let pass = 0; pass < 4; pass += 1) {
    let changed = false;
    for (const { name, init } of deferredDecls) {
      if (consts.has(name)) continue;
      const vals = resolveExprToStrings(init, consts);
      if (vals.length > 0 && addStrings(consts, name, vals)) {
        changed = true;
      }
    }
    if (!changed) break;
  }
  return consts;
}

function resolveExprToStrings(
  expr: ts.Expression | undefined,
  consts: ReadonlyMap<string, readonly string[]>,
  depth = 0,
): string[] {
  if (depth > 8) return [];
  const e = unwrapExpr(expr);
  if (!e) return [];
  if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) {
    return [e.text];
  }
  if (ts.isIdentifier(e)) {
    const vals = consts.get(e.text);
    return vals ? [...vals] : [];
  }
  if (ts.isConditionalExpression(e)) {
    const a = resolveExprToStrings(e.whenTrue, consts, depth + 1);
    const b = resolveExprToStrings(e.whenFalse, consts, depth + 1);
    return Array.from(new Set([...a, ...b]));
  }
  if (ts.isTemplateExpression(e)) {
    let acc = [e.head.text];
    for (const span of e.templateSpans) {
      const vals = resolveExprToStrings(span.expression, consts, depth + 1);
      const pieces = vals.length > 0 && vals.length <= 8 ? vals : ["${*}"];
      const next: string[] = [];
      for (const prefix of acc) {
        for (const piece of pieces) {
          next.push(`${prefix}${piece}${span.literal.text}`);
          if (next.length >= 16) break;
        }
        if (next.length >= 16) break;
      }
      acc = next;
    }
    return Array.from(new Set(acc));
  }
  if (ts.isBinaryExpression(e)) {
    if (e.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = resolveExprToStrings(e.left, consts, depth + 1);
      const right = resolveExprToStrings(e.right, consts, depth + 1);
      if (left.length > 0 && right.length > 0) {
        const out: string[] = [];
        for (const l of left) {
          for (const r of right) {
            out.push(`${l}${r}`);
            if (out.length >= 16) return Array.from(new Set(out));
          }
        }
        return Array.from(new Set(out));
      }
      return [];
    }
    if (
      e.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
      e.operatorToken.kind === ts.SyntaxKind.BarBarToken
    ) {
      const left = resolveExprToStrings(e.left, consts, depth + 1);
      const right = resolveExprToStrings(e.right, consts, depth + 1);
      return Array.from(new Set([...left, ...right]));
    }
  }
  // Support `["a", "b", "c"].join("-")`
  if (
    ts.isCallExpression(e) &&
    ts.isPropertyAccessExpression(e.expression) &&
    e.expression.name.text === "join"
  ) {
    const arr = unwrapExpr(e.expression.expression);
    if (arr && ts.isArrayLiteralExpression(arr)) {
      const sepVals = e.arguments.length >= 1 ? resolveExprToStrings(e.arguments[0], consts, depth + 1) : [","];
      if (sepVals.length === 1) {
        const parts: string[] = [];
        let ok = true;
        for (const elem of arr.elements) {
          if (ts.isSpreadElement(elem)) {
            ok = false;
            break;
          }
          const resolved = resolveExprToStrings(elem, consts, depth + 1);
          if (resolved.length !== 1) {
            ok = false;
            break;
          }
          parts.push(resolved[0]!);
        }
        if (ok && parts.length > 0) {
          return [parts.join(sepVals[0]!)];
        }
      }
    }
  }
  return [];
}

function collectLocalStringConsts(sf: ts.SourceFile, globalConsts: StringValuesMap): StringValuesMap {
  const localConsts: StringValuesMap = new Map();
  for (const [k, v] of globalConsts.entries()) {
    localConsts.set(k, [...v]);
  }
  const decls: Array<{ name: string; init: ts.Expression }> = [];
  const walk = (n: ts.Node) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
      const init = unwrapExpr(n.initializer);
      if (init) decls.push({ name: n.name.text, init });
    }
    ts.forEachChild(n, walk);
  };
  walk(sf);
  for (let pass = 0; pass < 4; pass += 1) {
    let changed = false;
    for (const { name, init } of decls) {
      const vals = resolveExprToStrings(init, localConsts);
      if (vals.length > 0 && addStrings(localConsts, name, vals)) {
        changed = true;
      }
    }
    if (!changed) break;
  }
  return localConsts;
}

function collectFunctionParamStringArgs(
  sf: ts.SourceFile,
  localConsts: StringValuesMap,
): Map<ts.Node, StringValuesMap> {
  const fnByName = new Map<string, ts.FunctionLikeDeclaration>();
  const registerFns = (n: ts.Node) => {
    if (ts.isFunctionDeclaration(n) && n.name) {
      fnByName.set(n.name.text, n);
    } else if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
      const init = unwrapExpr(n.initializer);
      if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) {
        fnByName.set(n.name.text, init);
      }
    }
    ts.forEachChild(n, registerFns);
  };
  registerFns(sf);

  const paramMaps = new Map<ts.FunctionLikeDeclaration, StringValuesMap>();
  const collectCalls = (n: ts.Node) => {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression)) {
      const fn = fnByName.get(n.expression.text);
      if (fn) {
        let pMap = paramMaps.get(fn);
        if (!pMap) {
          pMap = new Map();
          paramMaps.set(fn, pMap);
        }
        for (let i = 0; i < fn.parameters.length && i < n.arguments.length; i += 1) {
          const p = fn.parameters[i];
          if (p && ts.isIdentifier(p.name)) {
            const vals = resolveExprToStrings(n.arguments[i], localConsts);
            if (vals.length > 0) addStrings(pMap, p.name.text, vals);
          }
        }
      }
    }
    ts.forEachChild(n, collectCalls);
  };
  collectCalls(sf);
  return paramMaps;
}

function extractHtmlSnippetIdentifiers(html: string): Array<{ kind: LegacyIdentifierKind; name: string }> {
  const out: Array<{ kind: LegacyIdentifierKind; name: string }> = [];
  for (const m of html.matchAll(/\bdata-testid\s*=\s*["']([^"']+)["']/gi)) {
    if (m[1]) out.push({ kind: "testid", name: m[1] });
  }
  for (const m of html.matchAll(/\bid\s*=\s*["']([a-zA-Z][a-zA-Z0-9_-]{2,})["']/gi)) {
    if (m[1]) out.push({ kind: "id", name: m[1] });
  }
  for (const m of html.matchAll(/\b(data-[a-z0-9-]+)\s*=/gi)) {
    const attr = (m[1] ?? "").toLowerCase();
    if (attr && attr !== "data-testid" && !IGNORED_GENERIC_ATTRS.has(attr)) {
      out.push({ kind: "attr", name: attr });
    }
  }
  return out;
}

function extractObjectEntriesPairs(
  expr: ts.Expression,
  consts: ReadonlyMap<string, readonly string[]>,
): Array<{ key: string; vals: string[] }> | null {
  const e = unwrapExpr(expr);
  if (
    !e ||
    !ts.isCallExpression(e) ||
    !ts.isPropertyAccessExpression(e.expression) ||
    e.expression.name.text !== "entries" ||
    !ts.isIdentifier(e.expression.expression) ||
    e.expression.expression.text !== "Object" ||
    e.arguments.length < 1
  ) {
    return null;
  }
  const obj = unwrapExpr(e.arguments[0]);
  if (!obj || !ts.isObjectLiteralExpression(obj)) return null;
  const pairs: Array<{ key: string; vals: string[] }> = [];
  for (const prop of obj.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    let key: string | null = null;
    if (ts.isStringLiteral(prop.name) || ts.isNoSubstitutionTemplateLiteral(prop.name) || ts.isIdentifier(prop.name)) {
      key = prop.name.text;
    } else if (ts.isComputedPropertyName(prop.name)) {
      const ks = resolveExprToStrings(prop.name.expression, consts);
      if (ks.length === 1) key = ks[0]!;
    }
    if (!key) continue;
    const vals = resolveExprToStrings(prop.initializer, consts);
    pairs.push({ key, vals });
  }
  return pairs;
}

function parseCssSelectorTargets(selector: string): SelectorTarget[] {
  const targets: SelectorTarget[] = [];
  for (const m of selector.matchAll(/\[data-testid([\^\*\$\|]?)=["']([^"']+)["']\]/g)) {
    const op = m[1];
    const raw = m[2] ?? "";
    if (raw.includes("${*}")) {
      const prefix = raw.split("${*}")[0] ?? "";
      if (prefix.length >= 6) {
        targets.push({ kind: "testid-prefix", name: prefix });
      }
    } else if (op === "^") {
      targets.push({ kind: "testid-prefix", name: raw });
    } else {
      targets.push({ kind: "testid", name: raw });
    }
  }
  for (const m of selector.matchAll(/#([a-z][a-z0-9_-]{3,})/g)) {
    if (m[1]) targets.push({ kind: "id", name: m[1] });
  }
  for (const m of selector.matchAll(/\[(data-[a-z0-9-]+)(?:[\^\*\$\|]?=[^\]]*)?\]/g)) {
    const attr = m[1] ?? "";
    if (attr && !IGNORED_GENERIC_ATTRS.has(attr)) {
      targets.push({ kind: "attr", name: attr });
    }
  }
  return targets;
}

function isInsideCleanupFunction(node: ts.Node): boolean {
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (ts.isReturnStatement(cur)) {
      const p = cur.parent;
      if (
        p &&
        ts.isBlock(p) &&
        p.parent &&
        (ts.isFunctionDeclaration(p.parent) ||
          ts.isArrowFunction(p.parent) ||
          ts.isFunctionExpression(p.parent))
      ) {
        const fn = p.parent;
        const fnName = ts.isFunctionDeclaration(fn) ? (fn.name?.text ?? "") : "";
        if (!fnName || /^install/i.test(fnName)) {
          return true;
        }
      }
    }
    if (ts.isVariableDeclaration(cur) && ts.isIdentifier(cur.name)) {
      if (/(cleanup|dispose|teardown|removeInjected|destroy|unmount)/i.test(cur.name.text)) {
        return true;
      }
    }
    if (ts.isFunctionDeclaration(cur) && cur.name) {
      if (/(cleanup|dispose|teardown|removeInjected|destroy|unmount)/i.test(cur.name.text)) {
        return true;
      }
    }
    cur = cur.parent;
  }
  return false;
}

function mergedEnv(base: StringValuesMap, overrides: readonly StringValuesMap[]): StringValuesMap {
  if (overrides.length === 0) return base;
  const out: StringValuesMap = new Map(base);
  for (const ov of overrides) {
    for (const [k, v] of ov.entries()) {
      out.set(k, [...v]);
    }
  }
  return out;
}

const LIKELY_DOM_VAR_RE =
  /(?:el|elem|element|node|style|btn|button|div|span|bar|banner|modal|dialog|overlay|popover|panel|badge|chip|pill|dot|tooltip|menu|container|wrapper|root|input|header|card|row|block|iframe|frame|sheet|backdrop|toast|drawer)$/i;

/**
 * Extracts every DOM identifier (testid, testid-prefix, id, attr) that `root`
 * creates or writes onto DOM elements in client source files, plus every
 * unresolved dynamic write site (never silently skipped, E12).
 */
export function scanClientWritersDetailed(root: string): ClientWriterScanResult {
  const globalConsts = collectGlobalStringConsts(root);
  const writers = new Map<string, WriterSite[]>();
  const unresolvedMap = new Map<string, UnresolvedWriterSite>();

  const record = (kind: LegacyIdentifierKind, name: string, file: string, line: number, op: string) => {
    if (!name || name.length < 3) return;
    if (kind === "testid" && IGNORED_NATIVE_TESTIDS.has(name)) return;
    if (kind === "attr" && IGNORED_GENERIC_ATTRS.has(name)) return;
    let finalKind: LegacyIdentifierKind = kind;
    let finalName = name;
    if (finalName.includes("${*}")) {
      const prefix = finalName.split("${*}")[0] ?? "";
      if (prefix.length < 6) return;
      if (finalKind === "testid") {
        finalKind = "testid-prefix";
        finalName = prefix;
      } else {
        return;
      }
    }
    const key = `${finalKind}:${finalName}`;
    const list = writers.get(key) ?? [];
    list.push({ file, line, op });
    writers.set(key, list);
  };

  const recordUnresolved = (file: string, line: number, op: string, exprText: string) => {
    const cleanExpr = exprText.replace(/\s+/g, " ").trim().slice(0, 100);
    const key = `${file}:${line}:${op}:${cleanExpr}`;
    if (!unresolvedMap.has(key)) {
      unresolvedMap.set(key, { file, line, op, expr: cleanExpr });
    }
  };

  for (const filePath of listClientSourceFiles(root)) {
    const rel = path.relative(root, filePath).replaceAll("\\", "/");
    const sf = parseSourceFile(filePath);
    const localConsts = collectLocalStringConsts(sf, globalConsts);
    const fnParamArgs = collectFunctionParamStringArgs(sf, localConsts);
    const envOverrides: StringValuesMap[] = [];
    const entriesLoops: Array<{
      keyVar: string;
      valVar: string;
      pairs: Array<{ key: string; vals: string[] }>;
    }> = [];

    const currentConsts = () => mergedEnv(localConsts, envOverrides);

    const recordAttrWrite = (
      attr: string,
      vals: readonly string[],
      line: number,
      opPrefix: string,
      valExprText?: string,
    ) => {
      if (attr === "data-testid") {
        if (vals.length === 0 && valExprText) {
          recordUnresolved(rel, line, `${opPrefix}(data-testid)`, valExprText);
        }
        for (const v of vals) record("testid", v, rel, line, `${opPrefix}(data-testid)`);
      } else if (attr === "id") {
        if (vals.length === 0 && valExprText) {
          recordUnresolved(rel, line, `${opPrefix}(id)`, valExprText);
        }
        for (const v of vals) record("id", v, rel, line, `${opPrefix}(id)`);
      } else if (attr.startsWith("data-")) {
        record("attr", attr, rel, line, `${opPrefix}(${attr})`);
      }
    };

    const visit = (n: ts.Node) => {
      const pushedFn = ts.isFunctionLike(n) && fnParamArgs.has(n);
      if (pushedFn) envOverrides.push(fnParamArgs.get(n)!);

      let pushedEntriesLoop = false;
      if (
        ts.isForOfStatement(n) &&
        ts.isVariableDeclarationList(n.initializer) &&
        n.initializer.declarations.length === 1
      ) {
        const decl = n.initializer.declarations[0];
        if (decl && ts.isArrayBindingPattern(decl.name) && decl.name.elements.length >= 2) {
          const e0 = decl.name.elements[0];
          const e1 = decl.name.elements[1];
          if (
            e0 &&
            ts.isBindingElement(e0) &&
            ts.isIdentifier(e0.name) &&
            e1 &&
            ts.isBindingElement(e1) &&
            ts.isIdentifier(e1.name)
          ) {
            const pairs = extractObjectEntriesPairs(n.expression, currentConsts());
            if (pairs && pairs.length > 0) {
              entriesLoops.push({ keyVar: e0.name.text, valVar: e1.name.text, pairs });
              pushedEntriesLoop = true;
            }
          }
        }
      }

      try {
        const consts = currentConsts();
        const line = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;

        if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
          const fn = n.expression.name.text;
          if (fn === "setAttribute" && n.arguments.length >= 2) {
            const a0 = unwrapExpr(n.arguments[0]);
            const a1 = unwrapExpr(n.arguments[1]);
            // Check Object.entries destructuring loop first
            let handledByEntries = false;
            if (a0 && ts.isIdentifier(a0) && a1 && ts.isIdentifier(a1)) {
              for (let i = entriesLoops.length - 1; i >= 0; i -= 1) {
                const loop = entriesLoops[i]!;
                if (loop.keyVar === a0.text && loop.valVar === a1.text) {
                  for (const pair of loop.pairs) {
                    recordAttrWrite(pair.key, pair.vals, line, "setAttribute(entries)", n.arguments[1]!.getText(sf));
                  }
                  handledByEntries = true;
                  break;
                }
              }
            }
            if (!handledByEntries) {
              const attrs = resolveExprToStrings(n.arguments[0], consts);
              const vals = resolveExprToStrings(n.arguments[1], consts);
              if (attrs.length === 0) {
                recordUnresolved(rel, line, "setAttribute(dynamic-attr)", n.arguments[0]!.getText(sf));
              } else {
                for (const attr of attrs) {
                  recordAttrWrite(attr, vals, line, "setAttribute", n.arguments[1]!.getText(sf));
                }
              }
            }
          } else if (fn === "toggleAttribute" && n.arguments.length >= 1) {
            const attrs = resolveExprToStrings(n.arguments[0], consts);
            if (attrs.length === 0) {
              recordUnresolved(rel, line, "toggleAttribute", n.arguments[0]!.getText(sf));
            } else {
              for (const attr of attrs) {
                if (attr.startsWith("data-")) {
                  record("attr", attr, rel, line, `toggleAttribute(${attr})`);
                }
              }
            }
          } else if (
            fn === "assign" &&
            ts.isIdentifier(n.expression.expression) &&
            n.expression.expression.text === "Object" &&
            n.arguments.length >= 2
          ) {
            for (let ai = 1; ai < n.arguments.length; ai += 1) {
              const obj = unwrapExpr(n.arguments[ai]);
              if (!obj || !ts.isObjectLiteralExpression(obj)) continue;
              for (const prop of obj.properties) {
                if (!ts.isPropertyAssignment(prop)) continue;
                const propName =
                  ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : "";
                if (propName === "id") {
                  const vals = resolveExprToStrings(prop.initializer, consts);
                  if (vals.length === 0) {
                    const targetText = n.arguments[0]?.getText(sf) ?? "";
                    if (LIKELY_DOM_VAR_RE.test(targetText)) {
                      recordUnresolved(rel, line, "Object.assign(.id)", prop.initializer.getText(sf));
                    }
                  } else {
                    for (const v of vals) record("id", v, rel, line, "Object.assign(id)");
                  }
                }
              }
            }
          }
        }

        if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
          if (ts.isPropertyAccessExpression(n.left)) {
            const propName = n.left.name.text;
            if (propName === "id") {
              const vals = resolveExprToStrings(n.right, consts);
              if (vals.length === 0) {
                const recvText = n.left.expression.getText(sf);
                const rightText = n.right.getText(sf).trim();
                if (
                  LIKELY_DOM_VAR_RE.test(recvText) &&
                  rightText !== '""' &&
                  rightText !== "''"
                ) {
                  recordUnresolved(rel, line, ".id=", rightText);
                }
              } else {
                for (const v of vals) record("id", v, rel, line, ".id=");
              }
            } else if (
              ts.isPropertyAccessExpression(n.left.expression) &&
              n.left.expression.name.text === "dataset"
            ) {
              const dataProp = propName;
              const vals = resolveExprToStrings(n.right, consts);
              if (dataProp === "testid") {
                if (vals.length === 0) {
                  recordUnresolved(rel, line, "dataset.testid=", n.right.getText(sf));
                } else {
                  for (const v of vals) record("testid", v, rel, line, "dataset.testid=");
                }
              } else {
                const attrName = `data-${camelToKebab(dataProp)}`;
                record("attr", attrName, rel, line, `dataset.${dataProp}=`);
              }
            } else if (propName === "innerHTML") {
              const htmlVals = resolveExprToStrings(n.right, consts);
              for (const html of htmlVals) {
                for (const hit of extractHtmlSnippetIdentifiers(html)) {
                  record(hit.kind, hit.name, rel, line, "innerHTML");
                }
              }
            }
          }
        }

        if (ts.isJsxAttribute(n) && n.name.getText(sf) === "data-testid" && n.initializer) {
          if (ts.isStringLiteral(n.initializer)) {
            record("testid", n.initializer.text, rel, line, "jsx(data-testid)");
          } else if (ts.isJsxExpression(n.initializer) && n.initializer.expression) {
            const vals = resolveExprToStrings(n.initializer.expression, consts);
            if (vals.length === 0) {
              recordUnresolved(rel, line, "jsx(data-testid)", n.initializer.expression.getText(sf));
            } else {
              for (const v of vals) record("testid", v, rel, line, "jsx(data-testid)");
            }
          }
        }
        ts.forEachChild(n, visit);
      } finally {
        if (pushedEntriesLoop) entriesLoops.pop();
        if (pushedFn) envOverrides.pop();
      }
    };
    visit(sf);
  }

  const unresolved = [...unresolvedMap.values()].sort(
    (a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.op.localeCompare(b.op),
  );
  return { writers, unresolved };
}

/**
 * Backwards-compatible wrapper returning only the resolved writer map.
 */
export function scanClientWriters(root: string): Map<string, WriterSite[]> {
  return scanClientWritersDetailed(root).writers;
}

/**
 * Extracts every DOM identifier that `legacyRoot` removes, clears, or hides/unhides.
 */
export function scanLegacyDestructiveIdentifiers(
  legacyRoot: string,
): Map<string, LegacyDestructiveRecord> {
  const globalConsts = collectGlobalStringConsts(legacyRoot);
  const found = new Map<string, LegacyDestructiveRecord>();

  const record = (
    kind: LegacyIdentifierKind,
    name: string,
    rel: string,
    line: number,
    op: string,
    cleanupOnly: boolean,
  ) => {
    if (!name || name.length < 3) return;
    if (kind === "testid" && IGNORED_NATIVE_TESTIDS.has(name)) return;
    if (kind === "attr" && IGNORED_GENERIC_ATTRS.has(name)) return;
    const key = `${kind}:${name}`;
    let rec = found.get(key);
    if (!rec) {
      rec = {
        kind,
        name,
        ops: new Set(),
        locations: new Set(),
        runtimeHits: 0,
        cleanupHits: 0,
      };
      found.set(key, rec);
    }
    rec.ops.add(op);
    rec.locations.add(`${rel}:${line}`);
    if (cleanupOnly) rec.cleanupHits += 1;
    else rec.runtimeHits += 1;
  };

  for (const filePath of listClientSourceFiles(legacyRoot)) {
    const rel = path.relative(legacyRoot, filePath).replaceAll("\\", "/");
    const sf = parseSourceFile(filePath);
    const localConsts = collectLocalStringConsts(sf, globalConsts);
    const fnParamArgs = collectFunctionParamStringArgs(sf, localConsts);
    const envOverrides: StringValuesMap[] = [];
    const currentConsts = () => mergedEnv(localConsts, envOverrides);

    const extractFromQueryCall = (callExpr: ts.Expression | undefined): SelectorTarget[] => {
      const e = unwrapExpr(callExpr);
      if (!e || !ts.isCallExpression(e)) return [];
      const consts = currentConsts();
      const callee = e.expression;
      const fnName = ts.isPropertyAccessExpression(callee)
        ? callee.name.text
        : ts.isIdentifier(callee)
          ? callee.text
          : "";
      if (fnName === "getElementById" && e.arguments.length >= 1) {
        return resolveExprToStrings(e.arguments[0], consts).map((name) => ({
          kind: "id" as const,
          name,
        }));
      }
      if ((fnName === "querySelector" || fnName === "querySelectorAll") && e.arguments.length >= 1) {
        return resolveExprToStrings(e.arguments[0], consts).flatMap(parseCssSelectorTargets);
      }
      if (fnName === "queryFirstVisible" && e.arguments.length >= 2) {
        return resolveExprToStrings(e.arguments[1], consts).flatMap(parseCssSelectorTargets);
      }
      if (fnName === "from" && e.arguments.length >= 1) {
        return extractFromQueryCall(e.arguments[0]);
      }
      return [];
    };

    const scopes: Array<Map<string, SelectorTarget[]>> = [new Map()];
    const lookupVar = (name: string): SelectorTarget[] | null => {
      for (let i = scopes.length - 1; i >= 0; i -= 1) {
        const foundScope = scopes[i]?.get(name);
        if (foundScope) return foundScope;
      }
      return null;
    };
    const bindVar = (name: string, targets: SelectorTarget[]) => {
      if (targets.length > 0) {
        scopes[scopes.length - 1]?.set(name, targets);
      }
    };

    const resolveTarget = (expr: ts.Expression | undefined): SelectorTarget[] => {
      const e = unwrapExpr(expr);
      if (!e) return [];
      const direct = extractFromQueryCall(e);
      if (direct.length > 0) return direct;
      if (ts.isElementAccessExpression(e)) {
        return resolveTarget(e.expression);
      }
      if (ts.isIdentifier(e)) {
        return lookupVar(e.text) ?? [];
      }
      if (ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression)) {
        const fn = e.expression.name.text;
        if (fn === "from" && e.arguments.length >= 1) {
          return resolveTarget(e.arguments[0]);
        }
        if (fn === "find" || fn === "filter") {
          return resolveTarget(e.expression.expression);
        }
      }
      return [];
    };

    const visit = (n: ts.Node) => {
      const pushesScope =
        ts.isBlock(n) ||
        ts.isForOfStatement(n) ||
        ts.isForInStatement(n) ||
        ts.isForStatement(n) ||
        ts.isFunctionLike(n);
      if (pushesScope) scopes.push(new Map());
      const pushedFn = ts.isFunctionLike(n) && fnParamArgs.has(n);
      if (pushedFn) envOverrides.push(fnParamArgs.get(n)!);

      try {
        const consts = currentConsts();
        if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
          const init = unwrapExpr(n.initializer);
          let targets = resolveTarget(init);
          if (
            targets.length === 0 &&
            init &&
            ts.isBinaryExpression(init) &&
            init.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
          ) {
            targets = resolveTarget(init.left);
          }
          if (targets.length > 0) {
            bindVar(n.name.text, targets);
          }
        }
        if (
          ts.isForOfStatement(n) &&
          ts.isVariableDeclarationList(n.initializer) &&
          n.initializer.declarations.length === 1
        ) {
          const decl = n.initializer.declarations[0];
          if (decl && ts.isIdentifier(decl.name)) {
            bindVar(decl.name.text, resolveTarget(n.expression));
          }
        }

        const line = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
        const cleanupOnly = isInsideCleanupFunction(n);

        if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
          const fn = n.expression.name.text;
          const recv = n.expression.expression;
          if (fn === "remove" && n.arguments.length === 0) {
            for (const t of resolveTarget(recv)) {
              record(t.kind, t.name, rel, line, "remove", cleanupOnly);
            }
          } else if (fn === "forEach" && n.arguments.length >= 1) {
            const cbText = n.arguments[0]?.getText(sf) ?? "";
            if (/\.remove\??\.?\(\s*\)/.test(cbText)) {
              for (const t of resolveTarget(recv)) {
                record(t.kind, t.name, rel, line, "forEach.remove", cleanupOnly);
              }
            }
          } else if (fn === "removeAttribute" && n.arguments.length >= 1) {
            for (const attr of resolveExprToStrings(n.arguments[0], consts)) {
              if (attr.startsWith("data-")) {
                record("attr", attr, rel, line, "removeAttribute", cleanupOnly);
              }
            }
          } else if (fn === "toggleAttribute" && n.arguments.length >= 1) {
            const secondArg = n.arguments[1];
            const forcesTrue = secondArg && unwrapExpr(secondArg)?.kind === ts.SyntaxKind.TrueKeyword;
            if (!forcesTrue) {
              for (const attr of resolveExprToStrings(n.arguments[0], consts)) {
                if (attr.startsWith("data-")) {
                  record("attr", attr, rel, line, "toggleAttribute", cleanupOnly);
                }
              }
            }
          }
        }

        if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
          const left = n.left;
          if (
            ts.isPropertyAccessExpression(left) &&
            left.name.text === "display" &&
            ts.isPropertyAccessExpression(left.expression) &&
            left.expression.name.text === "style"
          ) {
            const vals = resolveExprToStrings(n.right, consts);
            if (vals.some((v) => v === "none" || v === "")) {
              for (const t of resolveTarget(left.expression.expression)) {
                record(
                  t.kind,
                  t.name,
                  rel,
                  line,
                  `style.display=${JSON.stringify(vals[0] ?? "")}`,
                  cleanupOnly,
                );
              }
            }
          } else if (ts.isPropertyAccessExpression(left) && left.name.text === "hidden") {
            if (
              n.right.kind === ts.SyntaxKind.TrueKeyword ||
              n.right.kind === ts.SyntaxKind.FalseKeyword
            ) {
              for (const t of resolveTarget(left.expression)) {
                record(t.kind, t.name, rel, line, `hidden=${n.right.getText(sf)}`, cleanupOnly);
              }
            }
          }
        }

        ts.forEachChild(n, visit);
      } finally {
        if (pushedFn) envOverrides.pop();
        if (pushesScope) scopes.pop();
      }
    };
    visit(sf);
  }
  return found;
}

export function writerMatchesEntry(
  writerKey: string,
  entry: { kind: LegacyIdentifierKind; name: string },
): boolean {
  const sep = writerKey.indexOf(":");
  if (sep <= 0) return false;
  const wKind = writerKey.slice(0, sep);
  const wName = writerKey.slice(sep + 1);
  if (entry.kind === "testid-prefix") {
    return (wKind === "testid" || wKind === "testid-prefix") && wName.startsWith(entry.name);
  }
  return wKind === entry.kind && wName === entry.name;
}

export function computeLegacyScanDigest(
  entries: ReadonlyArray<{
    kind: LegacyIdentifierKind;
    name: string;
    legacyOps: readonly string[];
    legacyScope: "runtime" | "cleanup-only";
    legacyLocations: readonly string[];
  }>,
): string {
  const canonical = [...entries]
    .sort((a, b) => `${a.kind}:${a.name}`.localeCompare(`${b.kind}:${b.name}`))
    .map((e) => ({
      kind: e.kind,
      name: e.name,
      legacyOps: [...e.legacyOps].sort(),
      legacyScope: e.legacyScope,
      legacyLocations: [...e.legacyLocations].sort(),
    }));
  return crypto.createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

function buildGeneratedPayload(opts: {
  legacyRoot: string;
  currentRoot: string;
  existingPath: string;
}) {
  const legacyMap = scanLegacyDestructiveIdentifiers(opts.legacyRoot);
  const { writers: currentWriters, unresolved: currentUnresolvedWriters } = scanClientWritersDetailed(
    opts.currentRoot,
  );

  const existingByKey = new Map<string, LegacyRuleEntry>();
  if (opts.existingPath && fs.existsSync(opts.existingPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(opts.existingPath, "utf8")) as {
        identifiers?: LegacyRuleEntry[];
      };
      for (const item of parsed.identifiers ?? []) {
        existingByKey.set(`${item.kind}:${item.name}`, item);
      }
    } catch {
      // ignore malformed existing rules file
    }
  }

  const identifiers: LegacyRuleEntry[] = [];
  for (const [key, rec] of [...legacyMap.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const matchedFiles = new Set<string>();
    for (const [wKey, locs] of currentWriters.entries()) {
      if (writerMatchesEntry(wKey, rec)) {
        for (const loc of locs) matchedFiles.add(loc.file);
      }
    }
    const prev = existingByKey.get(key);
    if (matchedFiles.size === 0 && !prev) {
      const isPluginOwned =
        rec.name.startsWith("paseo-finder-") ||
        rec.name.startsWith("data-vec-") ||
        rec.name.startsWith("data-paseo-") ||
        rec.name.startsWith("data-finder-") ||
        rec.name.startsWith("sidebar-workspace-cadence-") ||
        rec.name.startsWith("workspace-header-cadence-") ||
        rec.name.startsWith("sidebar-project-timestamp-") ||
        rec.name.startsWith("schedule-runs-pill-") ||
        rec.name.startsWith("schedule-time-cols-") ||
        rec.name.startsWith("schedule-menu-runs-");
      if (!isPluginOwned) continue;
    }

    identifiers.push({
      kind: rec.kind,
      name: rec.name,
      legacyOps: [...rec.ops].sort(),
      legacyScope: rec.runtimeHits > 0 ? "runtime" : "cleanup-only",
      legacyLocations: [...rec.locations].sort(),
      canBlinkIdle: prev?.canBlinkIdle ?? rec.runtimeHits > 0,
      ...(prev?.disposition ? { disposition: prev.disposition } : {}),
      ...(prev?.idleVerdict ? { idleVerdict: prev.idleVerdict } : {}),
      ...(prev?.allowReason ? { allowReason: prev.allowReason } : {}),
    });
  }

  const legacyScanDigest = computeLegacyScanDigest(identifiers);
  return {
    schemaVersion: 2,
    legacyCommit: "900c50c",
    generatedBy: REPRO_COMMAND,
    legacyScanDigest,
    totalLegacyIdentifiers: identifiers.length,
    currentUnresolvedWriterCount: currentUnresolvedWriters.length,
    currentUnresolvedWriters,
    identifiers,
  };
}

function main() {
  const args = process.argv.slice(2);
  let legacyRoot: string | null = null;
  let currentRoot = DEFAULT_CURRENT_ROOT;
  let outFile = DEFAULT_OUT_FILE;
  let write = false;
  let check = false;

  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === "--legacy" && args[i + 1]) {
      legacyRoot = path.resolve(args[++i]!);
    } else if (a === "--current" && args[i + 1]) {
      currentRoot = path.resolve(args[++i]!);
    } else if (a === "--out" && args[i + 1]) {
      outFile = path.resolve(args[++i]!);
    } else if (a === "--write") {
      write = true;
    } else if (a === "--check") {
      check = true;
    }
  }

  if (!legacyRoot || !fs.existsSync(legacyRoot)) {
    console.error("Error: --legacy <path-to-900c50c-tree> is required and must exist.");
    process.exit(2);
  }

  const payload = buildGeneratedPayload({
    legacyRoot,
    currentRoot,
    existingPath: outFile,
  });
  const json = `${JSON.stringify(payload, null, 2)}\n`;

  if (write) {
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, json, "utf8");
    console.log(
      `Wrote ${path.relative(currentRoot, outFile)}: ${payload.totalLegacyIdentifiers} legacy destructive identifiers graded.`,
    );
    return;
  }

  if (check) {
    if (!fs.existsSync(outFile)) {
      console.error(`Missing ${outFile}. Run: ${REPRO_COMMAND}`);
      process.exit(1);
    }
    const actual = fs.readFileSync(outFile, "utf8");
    if (actual !== json) {
      console.error(`Drift detected in ${path.relative(currentRoot, outFile)}. Re-run: ${REPRO_COMMAND}`);
      process.exit(1);
    }
    console.log(
      `OK: ${path.relative(currentRoot, outFile)} matches ${payload.totalLegacyIdentifiers} legacy destructive identifiers.`,
    );
    return;
  }

  process.stdout.write(json);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  main();
}
