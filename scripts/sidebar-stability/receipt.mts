/**
 * What the upgrade receipt says about identity, for `antigravity-ops plugin-land` step 4:
 * a fingerprint of each source tree and the build id of each side. The fingerprint is computed by
 * `antigravity-ops plugin-land digest` only (one implementation). A value that cannot be determined
 * is left out and explained in `warnings`; none of this changes the upgrade check's verdict.
 */
import { spawnSync } from "node:child_process";

export interface TreePrint {
  sha?: string;
  reason?: string;
}

/** The fingerprint of one tree, or why there is none. `antigravity-ops` comes from PATH. */
export function treePrint(dir: string, excludes: string[]): TreePrint {
  const args = ["plugin-land", "digest", dir, ...excludes.flatMap((name) => ["--exclude", name]), "--json"];
  const run = spawnSync("antigravity-ops", args, { encoding: "utf8", timeout: 120_000 });
  if (run.error) return { reason: (run.error as NodeJS.ErrnoException).code === "ENOENT" ? "antigravity-ops is not on PATH" : `antigravity-ops could not run (${(run.error as NodeJS.ErrnoException).code ?? run.error.name})` };
  if (run.status !== 0) return { reason: `antigravity-ops plugin-land digest exited ${run.status ?? run.signal}` };
  try {
    const sha = JSON.parse(run.stdout).treeSha256;
    if (typeof sha === "string" && /^[0-9a-f]{64}$/.test(sha)) return { sha };
  } catch {
    /* reported below */
  }
  return { reason: "antigravity-ops plugin-land digest printed no readable treeSha256" };
}

/** The one build id the instances of `bundleSha` reported, or why there is none. */
export function buildIdOf(results: any[], bundleSha: string): { buildId?: string; reason?: string } {
  const seen = results
    .flatMap((r) => [r?.x, r?.y, r?.back])
    .filter((side) => side && side.evaluatedSha === bundleSha && side.instance)
    .map((side) => (typeof side.instance.buildId === "string" && side.instance.buildId ? side.instance.buildId : null));
  const distinct = [...new Set(seen)];
  if (!distinct.length) return { reason: "no instance that evaluated this bundle was seen" };
  if (distinct.length > 1) return { reason: `instances of this bundle reported different build ids: ${distinct.map((id) => id ?? "none").join(", ")}` };
  return distinct[0] ? { buildId: distinct[0] } : { reason: "this build reports no build id" };
}

export interface Identity {
  from: { treeSha256?: string; treeExcludes?: string[]; buildId?: string };
  to: { treeSha256?: string; treeExcludes?: string[]; buildId?: string };
  warnings: string[];
}

/**
 * `before` is each tree's print taken before the bundle was built; a tree that prints differently now
 * changed during the run, and then neither side gets a fingerprint.
 */
export function identityOf(input: {
  dirs: { from: string; to: string };
  shas: { from: string; to: string };
  before: { from: TreePrint; to: TreePrint };
  excludes: string[];
  results: any[];
}): Identity {
  const out: Identity = { from: {}, to: {}, warnings: [] };
  const prints: Partial<Record<"from" | "to", string>> = {};
  for (const side of ["from", "to"] as const) {
    const first = input.before[side];
    const now = first.sha ? treePrint(input.dirs[side], input.excludes) : first;
    if (!first.sha || !now.sha) out.warnings.push(`no tree fingerprint: ${side}: ${first.reason ?? now.reason}`);
    else if (first.sha !== now.sha) out.warnings.push(`no tree fingerprint: the ${side} tree changed during the run`);
    else prints[side] = now.sha;
    const id = buildIdOf(input.results, input.shas[side]);
    if (id.buildId) out[side].buildId = id.buildId;
    else out.warnings.push(`no ${side}.buildId: ${id.reason}`);
  }
  // Both or neither: a receipt bound on one side only would read as bound.
  if (prints.from && prints.to) {
    for (const side of ["from", "to"] as const) Object.assign(out[side], { treeSha256: prints[side], treeExcludes: input.excludes });
  }
  return out;
}

/** Every value of a repeatable flag; null when one has no value. */
export function repeatedArg(argv: string[], flag: string): string[] | null {
  const values: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] !== flag) continue;
    const value = argv[i + 1];
    if (!value || value.startsWith("--")) return null;
    values.push(value);
  }
  return values;
}
