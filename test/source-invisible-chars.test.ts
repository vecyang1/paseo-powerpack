import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Agent file tools can decode an escape like the one for U+E000 into the raw character while
// writing (measured 2026-11-18 in scripts/chat-mask-leak-e2e.mts; 2026-11-07 in a Python file).
// The source then reads identically in every editor and review while holding a character nobody
// typed, and grep stops matching the line. Source must spell these code points as escapes or
// String.fromCharCode, never raw.

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCANNED_DIRS = ["client", "shared", "server", "scripts", "test"];
const EXTENSIONS = [".ts", ".tsx", ".mts", ".mjs"];

/** Control, zero-width, bidi-override, BOM and private-use code points. */
export function isInvisibleCodePoint(code: number): boolean {
  if (code < 0x20) return code !== 0x09 && code !== 0x0a && code !== 0x0d;
  return (
    code === 0x7f ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x2064) ||
    code === 0xfeff ||
    (code >= 0xe000 && code <= 0xf8ff)
  );
}

function listSourceFiles(): string[] {
  const out = EXTENSIONS.flatMap((ext) =>
    fs
      .readdirSync(ROOT)
      .filter((name) => name.endsWith(ext))
      .map((name) => path.join(ROOT, name)),
  );
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (EXTENSIONS.some((ext) => entry.name.endsWith(ext))) out.push(full);
    }
  };
  for (const dir of SCANNED_DIRS) {
    const full = path.join(ROOT, dir);
    if (fs.existsSync(full)) walk(full);
  }
  return out;
}

test("isInvisibleCodePoint flags private-use, zero-width, bidi and control code points and passes visible text", () => {
  for (const code of [0x00, 0x1b, 0x7f, 0x200b, 0x202e, 0x2060, 0xfeff, 0xe000, 0xe001, 0xf8ff]) {
    assert.equal(isInvisibleCodePoint(code), true, code.toString(16));
  }
  for (const code of [0x09, 0x0a, 0x0d, 0x20, 0x41, 0xb7, 0x2192, 0x4e2d, 0x3002, 0xff08]) {
    assert.equal(isInvisibleCodePoint(code), false, code.toString(16));
  }
});

test("plugin source files contain no raw invisible code points", () => {
  const files = listSourceFiles();
  assert.ok(files.length >= 50, `degenerate sample: only ${files.length} source files found under ${ROOT}`);
  const hits: string[] = [];
  for (const file of files) {
    const lines = fs.readFileSync(file, "utf8").split("\n");
    lines.forEach((line, index) => {
      const codes = new Set<string>();
      for (const ch of line) {
        const code = ch.codePointAt(0) ?? 0;
        if (isInvisibleCodePoint(code)) codes.add(`U+${code.toString(16).toUpperCase().padStart(4, "0")}`);
      }
      if (codes.size) hits.push(`${path.relative(ROOT, file)}:${index + 1} ${[...codes].join(",")}`);
    });
  }
  console.log(`graded ${files.length} source files for raw invisible code points`);
  assert.deepEqual(hits, [], "write these as escapes or String.fromCharCode instead");
});
