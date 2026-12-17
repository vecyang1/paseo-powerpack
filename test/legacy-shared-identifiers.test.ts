import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  computeLegacyScanDigest,
  REPRO_COMMAND,
  scanClientWritersDetailed,
  scanLegacyDestructiveIdentifiers,
  type RemoteIdleVerdict,
  type UnresolvedWriterSite,
  type WriterSite,
  writerMatchesEntry,
} from "../scripts/generate-legacy-shared-identifiers.mts";

const PLUGIN_ROOT = path.resolve(import.meta.dirname, "..");
const RULES_PATH = path.join(PLUGIN_ROOT, "rules", "legacy-shared-identifiers.json");

/**
 * Expected SHA-256 digest of the `900c50c` legacy destructive AST scan.
 * Anchoring this digest in the test prevents silent hand-edits to `legacyOps`,
 * `legacyScope`, `legacyLocations`, or entry deletions in `rules/legacy-shared-identifiers.json`
 * even when the offline `legacy-900c50c` tree is absent in CI.
 */
const EXPECTED_LEGACY_900C50C_SCAN_DIGEST =
  "3c20f741c31c6ef5a2c9765d34ffff7f632eae5f750f523f9e46948b547ae00e";

const VALID_IDLE_VERDICTS = new Set<RemoteIdleVerdict>([
  "renamed",
  "cleanup-only",
  "user-action-only",
  "local-storage-agreed",
  "dom-route-agreed",
  "governed-e7",
  "no-current-writer",
  "cloned-node-only",
  "one-shot-transient",
]);

interface LegacySharedIdentifierEntry {
  kind: "testid" | "testid-prefix" | "id" | "attr";
  name: string;
  legacyOps: string[];
  legacyScope: "runtime" | "cleanup-only";
  legacyLocations: string[];
  canBlinkIdle: boolean;
  disposition?: "renamed" | "allowlisted" | string;
  idleVerdict?: RemoteIdleVerdict | string;
  allowReason?: string;
}

interface LegacySharedIdentifiersFile {
  schemaVersion: number;
  legacyCommit: string;
  generatedBy: string;
  legacyScanDigest: string;
  totalLegacyIdentifiers: number;
  currentUnresolvedWriterCount: number;
  currentUnresolvedWriters: UnresolvedWriterSite[];
  identifiers: LegacySharedIdentifierEntry[];
}

export interface LegacyGateGradeResult {
  legacyNamesGraded: number;
  currentWriterKeysGraded: number;
  unresolvedWritersGraded: number;
  renamedCount: number;
  allowlistedCount: number;
  deferredCount: number;
  matchedWriterSites: number;
  violations: string[];
}

function unresolvedKey(site: { file: string; op: string; expr: string }): string {
  return `${site.file}|${site.op}|${site.expr}`;
}

export function gradeLegacySharedIdentifiers(
  rules: LegacySharedIdentifiersFile,
  writers: Map<string, WriterSite[]>,
  unresolved: UnresolvedWriterSite[] = [],
): LegacyGateGradeResult {
  if (!rules || !Array.isArray(rules.identifiers) || rules.identifiers.length === 0) {
    throw new Error("Empty sample: rules/legacy-shared-identifiers.json must list at least 1 legacy identifier");
  }
  if (!writers || writers.size === 0) {
    throw new Error("Empty sample: scanClientWritersDetailed returned 0 client writers");
  }

  let renamedCount = 0;
  let allowlistedCount = 0;
  let deferredCount = 0;
  let matchedWriterSites = 0;
  const violations: string[] = [];

  // Digest integrity guard (E12): reject hand-edits to legacy scan records.
  const actualDigest = computeLegacyScanDigest(rules.identifiers);
  if (rules.legacyScanDigest !== actualDigest) {
    violations.push(
      `[digest-mismatch] rules.legacyScanDigest (${String(rules.legacyScanDigest)}) != computed (${actualDigest}); rules file was edited outside the generator`,
    );
  }

  // Unresolved writer site guard (E12): new dynamic write sites cannot silently bypass the gate.
  const allowedUnresolvedKeys = new Set(
    (rules.currentUnresolvedWriters ?? []).map((u) => unresolvedKey(u)),
  );
  if (unresolved.length > (rules.currentUnresolvedWriterCount ?? 0)) {
    violations.push(
      `[unresolved-count-increased] found ${unresolved.length} unresolved writer sites > checked budget ${rules.currentUnresolvedWriterCount ?? 0}`,
    );
  }
  for (const site of unresolved) {
    if (!allowedUnresolvedKeys.has(unresolvedKey(site))) {
      violations.push(
        `[new-unresolved-writer] ${site.file}:${site.line} (${site.op}) expr=${site.expr} is not registered in currentUnresolvedWriters`,
      );
    }
  }

  for (const entry of rules.identifiers) {
    const matchedSites: WriterSite[] = [];
    for (const [wKey, locs] of writers.entries()) {
      if (writerMatchesEntry(wKey, entry)) {
        matchedSites.push(...locs);
      }
    }
    matchedWriterSites += matchedSites.length;

    if (entry.disposition && entry.disposition.startsWith("deferred")) {
      deferredCount += 1;
      violations.push(
        `[disallowed-deferred] ${entry.kind}:${entry.name} uses disallowed disposition "${entry.disposition}"; deferred bypass is forbidden`,
      );
      continue;
    }

    if (entry.canBlinkIdle && entry.disposition !== "renamed") {
      violations.push(
        `[idle-blink-not-renamed] ${entry.kind}:${entry.name} has canBlinkIdle=true and MUST be renamed (found disposition=${String(entry.disposition ?? "missing")})`,
      );
      continue;
    }

    if (!entry.idleVerdict || !VALID_IDLE_VERDICTS.has(entry.idleVerdict as RemoteIdleVerdict)) {
      violations.push(
        `[missing-idle-verdict] ${entry.kind}:${entry.name} must carry a valid idleVerdict (got ${String(entry.idleVerdict ?? "missing")})`,
      );
    }

    if (entry.disposition === "renamed") {
      renamedCount += 1;
      if (entry.idleVerdict && entry.idleVerdict !== "renamed") {
        violations.push(
          `[verdict-mismatch] ${entry.kind}:${entry.name} disposition=renamed must have idleVerdict=renamed`,
        );
      }
      if (matchedSites.length > 0) {
        const locs = matchedSites.map((s) => `${s.file}:${s.line} (${s.op})`).join(", ");
        violations.push(
          `[renamed-regression] ${entry.kind}:${entry.name} is created/written in current client: ${locs}`,
        );
      }
    } else if (entry.disposition === "allowlisted") {
      allowlistedCount += 1;
      if (!entry.allowReason || entry.allowReason.trim().length < 12) {
        violations.push(
          `[missing-allow-reason] ${entry.kind}:${entry.name} must give a concrete reason it cannot conflict`,
        );
      }
      if (entry.idleVerdict === "cleanup-only" && entry.legacyScope !== "cleanup-only") {
        violations.push(
          `[verdict-scope-mismatch] ${entry.kind}:${entry.name} claims idleVerdict=cleanup-only but legacyScope=${entry.legacyScope}`,
        );
      }
      if (entry.idleVerdict === "no-current-writer" && matchedSites.length > 0) {
        violations.push(
          `[verdict-writer-mismatch] ${entry.kind}:${entry.name} claims no-current-writer but has ${matchedSites.length} active writers`,
        );
      }
    } else {
      violations.push(
        `[untriaged] ${entry.kind}:${entry.name} is missing a valid disposition (renamed | allowlisted)`,
      );
    }
  }

  return {
    legacyNamesGraded: rules.identifiers.length,
    currentWriterKeysGraded: writers.size,
    unresolvedWritersGraded: unresolved.length,
    renamedCount,
    allowlistedCount,
    deferredCount,
    matchedWriterSites,
    violations,
  };
}

function resolveOptionalLegacyDir(): string | null {
  const candidates = [
    process.env.PASEO_LEGACY_900C50C_DIR,
    path.resolve(PLUGIN_ROOT, "..", "legacy-900c50c"),
  ].filter((p): p is string => Boolean(p && p.trim().length > 0));
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "client", "subagents-tree-web.ts"))) {
      return dir;
    }
  }
  return null;
}

test("E5/E12 gate: new client creates zero unallowlisted legacy 900c50c identifiers, verifies scan digest and unresolved writers", () => {
  assert.equal(fs.existsSync(RULES_PATH), true, "rules/legacy-shared-identifiers.json must exist");
  const raw = fs.readFileSync(RULES_PATH, "utf8");
  const rules = JSON.parse(raw) as LegacySharedIdentifiersFile;

  assert.equal(rules.schemaVersion, 2);
  assert.equal(rules.legacyCommit, "900c50c");
  assert.equal(rules.generatedBy, REPRO_COMMAND);
  assert.equal(
    rules.totalLegacyIdentifiers,
    rules.identifiers.length,
    "totalLegacyIdentifiers must match identifiers.length",
  );
  assert.equal(
    rules.currentUnresolvedWriterCount,
    rules.currentUnresolvedWriters.length,
    "currentUnresolvedWriterCount must match currentUnresolvedWriters.length",
  );
  assert.equal(
    rules.legacyScanDigest,
    EXPECTED_LEGACY_900C50C_SCAN_DIGEST,
    "rules/legacy-shared-identifiers.json legacyScanDigest must match expected 900c50c digest",
  );
  // Privacy guard: rules file must never contain local home directory paths
  assert.equal(/\/Users\/|\/home\//.test(raw), false, "rules file must not contain home directory paths");

  // Empty-sample guard must fail loudly
  assert.throws(
    () =>
      gradeLegacySharedIdentifiers(
        { ...rules, identifiers: [] },
        new Map([["testid:x", [{ file: "a.ts", line: 1, op: "setAttribute" }]]]),
      ),
    /Empty sample/,
    "empty identifiers list must fail",
  );
  assert.throws(
    () => gradeLegacySharedIdentifiers(rules, new Map()),
    /Empty sample/,
    "empty client writers map must fail",
  );

  // Guard against future "deferred" or unrenamed canBlinkIdle bypasses
  const deferredEntry: LegacySharedIdentifierEntry = {
    kind: "testid",
    name: "paseo-finder-synthetic-idle-blink",
    legacyOps: ["remove"],
    legacyScope: "runtime",
    legacyLocations: ["client/synthetic.ts:1"],
    canBlinkIdle: true,
    disposition: "deferred-wave6",
  };
  const deferredBypassProbe = gradeLegacySharedIdentifiers(
    {
      ...rules,
      legacyScanDigest: computeLegacyScanDigest([deferredEntry]),
      identifiers: [deferredEntry],
    },
    new Map([["testid:other", [{ file: "client/other.ts", line: 1, op: "setAttribute" }]]]),
  );
  assert.ok(
    deferredBypassProbe.violations.some((v) => v.includes("[disallowed-deferred]")),
    "deferred disposition must be rejected by the E5 gate",
  );

  const idleAllowEntry: LegacySharedIdentifierEntry = {
    kind: "testid",
    name: "paseo-finder-synthetic-idle-blink-2",
    legacyOps: ["remove"],
    legacyScope: "runtime",
    legacyLocations: ["client/synthetic.ts:2"],
    canBlinkIdle: true,
    disposition: "allowlisted",
    idleVerdict: "user-action-only",
    allowReason: "Attempted bypass on an idle-blinking identifier",
  };
  const idleAllowlistProbe = gradeLegacySharedIdentifiers(
    {
      ...rules,
      legacyScanDigest: computeLegacyScanDigest([idleAllowEntry]),
      identifiers: [idleAllowEntry],
    },
    new Map([["testid:other", [{ file: "client/other.ts", line: 1, op: "setAttribute" }]]]),
  );
  assert.ok(
    idleAllowlistProbe.violations.some((v) => v.includes("[idle-blink-not-renamed]")),
    "any canBlinkIdle=true entry that is not renamed must fail the E5 gate",
  );

  // Digest tamper guard: hand-editing legacyScope without regenerating fails
  const tamperedEntries = rules.identifiers.map((e, idx) =>
    idx === 0 ? { ...e, legacyScope: (e.legacyScope === "runtime" ? "cleanup-only" : "runtime") as "runtime" | "cleanup-only" } : e,
  );
  const tamperedProbe = gradeLegacySharedIdentifiers(
    { ...rules, identifiers: tamperedEntries },
    new Map([["testid:other", [{ file: "client/other.ts", line: 1, op: "setAttribute" }]]]),
  );
  assert.ok(
    tamperedProbe.violations.some((v) => v.includes("[digest-mismatch]")),
    "hand-editing legacy scan fields must trigger [digest-mismatch]",
  );

  // Unresolved writer budget guard: introducing a new dynamic write site fails
  const newUnresolvedProbe = gradeLegacySharedIdentifiers(
    rules,
    new Map([["testid:other", [{ file: "client/other.ts", line: 1, op: "setAttribute" }]]]),
    [
      ...rules.currentUnresolvedWriters,
      { file: "client/new-dynamic.ts", line: 42, op: "setAttribute(data-testid)", expr: "dynamicId" },
    ],
  );
  assert.ok(
    newUnresolvedProbe.violations.some((v) => v.includes("[new-unresolved-writer]")),
    "new unresolved writer sites must fail the E12 gate",
  );

  // Optional live re-scan of real legacy-900c50c when present on disk
  const legacyDir = resolveOptionalLegacyDir();
  if (legacyDir) {
    const liveLegacy = scanLegacyDestructiveIdentifiers(legacyDir);
    const liveSubset = rules.identifiers.map((e) => {
      const rec = liveLegacy.get(`${e.kind}:${e.name}`);
      assert.ok(rec, `legacy-900c50c live scan missing entry ${e.kind}:${e.name}`);
      return {
        kind: rec.kind,
        name: rec.name,
        legacyOps: [...rec.ops].sort(),
        legacyScope: (rec.runtimeHits > 0 ? "runtime" : "cleanup-only") as "runtime" | "cleanup-only",
        legacyLocations: [...rec.locations].sort(),
      };
    });
    const liveDigest = computeLegacyScanDigest(liveSubset);
    assert.equal(
      liveDigest,
      rules.legacyScanDigest,
      "live rescan of legacy-900c50c must match rules.legacyScanDigest",
    );
  } else {
    console.log("已跳过: legacy-900c50c 目录不存在，跳过旧版实时 AST 摘要复扫");
  }

  const { writers, unresolved } = scanClientWritersDetailed(PLUGIN_ROOT);
  const graded = gradeLegacySharedIdentifiers(rules, writers, unresolved);

  console.log(
    `[E5/E12 legacy-shared-identifiers] graded legacyNames=${graded.legacyNamesGraded} currentWriterKeys=${graded.currentWriterKeysGraded} unresolvedWriters=${graded.unresolvedWritersGraded} renamed=${graded.renamedCount} allowlisted=${graded.allowlistedCount} deferred=${graded.deferredCount} matchedWriterSites=${graded.matchedWriterSites}`,
  );

  assert.equal(graded.deferredCount, 0, "deferred count must be strictly 0");
  assert.ok(graded.legacyNamesGraded >= 70, `expected >= 70 legacy names graded, got ${graded.legacyNamesGraded}`);
  assert.ok(graded.currentWriterKeysGraded >= 20, `expected >= 20 current writer keys graded, got ${graded.currentWriterKeysGraded}`);
  assert.equal(
    graded.violations.length,
    0,
    `Legacy shared identifier conflicts found:\n${graded.violations.join("\n")}`,
  );
});

test("E12 scanner probe: detects all 12 reviewer write patterns, ternary/param removals, and reports unresolved dynamic writes", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-e12-probe-"));
  try {
    const clientDir = path.join(tmpRoot, "client");
    fs.mkdirSync(clientDir, { recursive: true });

    // Exact 12-pattern probe from Wave 5 review (11 in-scope patterns -> 12 identifiers; className is out of scope).
    const probeSource = `
const NAME = "paseo-finder-left-sidebar-subagents-block";
function tag(el: any, id: string) { el.setAttribute("data-testid", id); }
export function probe(d: any, flag: boolean, k: string) {
  const a = d.createElement("div"); a.setAttribute("data-testid", "paseo-finder-subagents-bar-literal");
  const b = d.createElement("div"); b.dataset.testid = "paseo-finder-session-lineage-bar";
  const c = d.createElement("div"); c.innerHTML = '<i data-testid="paseo-finder-quota-queue-banner"></i>';
  const e = d.createElement("div"); tag(e, "paseo-finder-subagents-composer-bar-helper");
  const f = d.createElement("div"); f.setAttribute("data-testid", flag ? "paseo-finder-ternary-a" : "paseo-finder-ternary-b");
  const g = d.createElement("div"); g.setAttribute("data-testid", ["paseo", "finder", "join"].join("-"));
  const h = d.createElement("div"); h.setAttribute("data-testid", "paseo-finder-" + "concat-name");
  const i = d.createElement("div"); Object.assign(i, { id: "paseo-finder-objassign" });
  const j = d.createElement("div"); j.className = "paseo-finder-classname";
  const l = d.createElement("div"); l.setAttribute("data-testid", NAME);
  const m = d.createElement("div"); m.toggleAttribute("data-vec-toggle-probe", true);
  const n = d.createElement("div"); for (const [q, v] of Object.entries({ "data-testid": "paseo-finder-entries" })) n.setAttribute(q, v);
}
`;
    fs.writeFileSync(path.join(clientDir, "probe.ts"), probeSource, "utf8");

    const { writers, unresolved } = scanClientWritersDetailed(tmpRoot);
    const expectedKeys = [
      "testid:paseo-finder-subagents-bar-literal",
      "testid:paseo-finder-session-lineage-bar",
      "testid:paseo-finder-quota-queue-banner",
      "testid:paseo-finder-subagents-composer-bar-helper",
      "testid:paseo-finder-ternary-a",
      "testid:paseo-finder-ternary-b",
      "testid:paseo-finder-join",
      "testid:paseo-finder-concat-name",
      "id:paseo-finder-objassign",
      "testid:paseo-finder-left-sidebar-subagents-block",
      "attr:data-vec-toggle-probe",
      "testid:paseo-finder-entries",
    ];
    for (const key of expectedKeys) {
      assert.equal(writers.has(key), true, `E12 scanner must detect ${key}`);
    }
    assert.equal(
      unresolved.length,
      0,
      `12-pattern probe should have 0 unresolved sites, got ${JSON.stringify(unresolved)}`,
    );

    // Unresolvable dynamic write sites MUST be listed and counted (never silently skipped).
    const dynamicSource = `
export function opaqueWriters(el: any, unknownId: string, cfg: { key: string }) {
  el.setAttribute("data-testid", unknownId);
  el.dataset.testid = cfg.key;
}
`;
    fs.writeFileSync(path.join(clientDir, "opaque.ts"), dynamicSource, "utf8");
    const withOpaque = scanClientWritersDetailed(tmpRoot);
    assert.equal(
      withOpaque.unresolved.length,
      2,
      `expected 2 unresolved dynamic writers, got ${JSON.stringify(withOpaque.unresolved)}`,
    );
    assert.ok(
      withOpaque.unresolved.some((u) => u.file === "client/opaque.ts" && u.expr === "unknownId"),
      "must report unknownId unresolved write",
    );
    assert.ok(
      withOpaque.unresolved.some((u) => u.file === "client/opaque.ts" && u.expr === "cfg.key"),
      "must report cfg.key unresolved dataset.testid write",
    );

    // Legacy destructive scanner MUST resolve ternary + function-param removeAttribute (entity-link pattern).
    const legacyRemovalSource = `
const PILL_A = "data-vec-alpha-pill";
const PILL_B = "data-vec-beta-pill";
function clearKind(el: any, kind: "a" | "b") {
  const attr = kind === "a" ? PILL_A : PILL_B;
  el.removeAttribute(attr);
}
export function run(el: any) {
  clearKind(el, "a");
  clearKind(el, "b");
  el.toggleAttribute("data-vec-gamma-toggle", false);
}
`;
    fs.writeFileSync(path.join(clientDir, "legacy-removal.ts"), legacyRemovalSource, "utf8");
    const legacyHits = scanLegacyDestructiveIdentifiers(tmpRoot);
    assert.equal(legacyHits.has("attr:data-vec-alpha-pill"), true, "must resolve ternary removeAttribute branch A");
    assert.equal(legacyHits.has("attr:data-vec-beta-pill"), true, "must resolve ternary removeAttribute branch B");
    assert.equal(legacyHits.has("attr:data-vec-gamma-toggle"), true, "must detect toggleAttribute destructive op");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
