/**
 * Turns a plugin source tree into the client bundle the way this machine's daemon does: the
 * daemon's own compile module (copied out of app.asar) and its own esbuild. Writes only under
 * `workDir`; the source tree is read.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { APP, PLUGIN_ROOT } from "./config.mts";

const ASAR = `${APP}/Resources/app.asar`;
const PLUGIN_SERVER = "node_modules/@getpaseo/server/dist/server/server/plugins";
const COMPILER_FILES = ["compiler-build.js", "compiler-esbuild.js", "compiler-imports.js", "plugin-sdk-specifiers.js"];
const SKIP = new Set(["node_modules", ".git", "graphify-out"]);

export const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

function readAsar(file: string): Buffer {
  const fd = fs.openSync(ASAR, "r");
  try {
    const sizes = Buffer.alloc(16);
    fs.readSync(fd, sizes, 0, 16, 0);
    const headerSize = sizes.readUInt32LE(4);
    const json = Buffer.alloc(sizes.readUInt32LE(12));
    fs.readSync(fd, json, 0, json.length, 16);
    let node: any = JSON.parse(json.toString("utf8"));
    for (const part of file.split("/")) node = node.files[part];
    if (node.unpacked) return fs.readFileSync(path.join(`${ASAR}.unpacked`, file));
    const out = Buffer.alloc(node.size);
    fs.readSync(fd, out, 0, node.size, 8 + headerSize + Number(node.offset));
    return out;
  } finally {
    fs.closeSync(fd);
  }
}

/** A private copy of the daemon's compiler; only the client target is called, so two imports are stubbed. */
function prepareCompiler(workDir: string): string {
  const dir = path.join(workDir, "compiler");
  fs.rmSync(dir, { recursive: true, force: true });
  const protocol = path.join(dir, "node_modules/@getpaseo/protocol");
  fs.mkdirSync(protocol, { recursive: true });
  for (const name of COMPILER_FILES) fs.writeFileSync(path.join(dir, name), readAsar(`${PLUGIN_SERVER}/${name}`));
  fs.writeFileSync(path.join(dir, "package.json"), '{"type":"module"}');
  fs.writeFileSync(path.join(dir, "manifest.js"), "export function readPluginManifest() { throw new Error('not used'); }\n");
  fs.writeFileSync(path.join(protocol, "package.json"), '{"type":"module","exports":{"./plugin-requirements":"./plugin-requirements.js"}}');
  fs.writeFileSync(path.join(protocol, "plugin-requirements.js"), "export function assertPluginCompatibility() {}\n");
  fs.symlinkSync(`${ASAR}.unpacked/node_modules/esbuild`, path.join(dir, "node_modules/esbuild"));
  fs.symlinkSync(path.join(PLUGIN_ROOT, "node_modules/typescript"), path.join(dir, "node_modules/typescript"));
  return dir;
}

export interface ClientBuild {
  dir: string;
  bundle: string;
  sha: string;
  packageVersion: string;
  /** True when the tree had no node_modules and the live plugin's were borrowed. */
  borrowedModules: boolean;
}

export async function buildClientBundles(trees: string[], workDir: string): Promise<ClientBuild[]> {
  const compiler = prepareCompiler(workDir);
  const { compilePlugin } = await import(pathToFileURL(path.join(compiler, "compiler-build.js")).href);
  const builds: ClientBuild[] = [];
  for (const [index, tree] of trees.entries()) {
    const source = fs.realpathSync(tree);
    const copy = path.join(workDir, "trees", String(index));
    fs.rmSync(copy, { recursive: true, force: true });
    fs.cpSync(source, copy, { recursive: true, filter: (from: string) => from === source || !SKIP.has(path.basename(from)) });
    const own = path.join(source, "node_modules");
    const borrowedModules = !fs.existsSync(own);
    fs.symlinkSync(borrowedModules ? path.join(PLUGIN_ROOT, "node_modules") : own, path.join(copy, "node_modules"));
    const entry = ["index.client.ts", "index.client.tsx"].map((n) => path.join(copy, n)).find((f) => fs.existsSync(f));
    if (!entry) throw new Error(`no client entry in ${path.basename(source)}`);
    const { clientBundle } = await compilePlugin({ client: entry, server: null });
    const packageVersion = JSON.parse(fs.readFileSync(path.join(source, "package.json"), "utf8")).version;
    builds.push({ dir: source, bundle: clientBundle, sha: sha256(clientBundle), packageVersion, borrowedModules });
  }
  return builds;
}
