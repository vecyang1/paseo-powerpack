import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  PLUGIN_INJECTED_ATTR,
  isPluginInternalMutationBatch,
  markPluginInjected,
  mountPluginModalPopover,
  unmountPluginModalPopover,
} from "../client/dom-overlay-guard";

const CLIENT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../client");

/**
 * Every interactive modal/drawer mounted on `document.body` that handles `Escape` or renders dynamic
 * child lists MUST declare `popover="manual"` (via `mountPluginModalPopover` or `setAttribute("popover", "manual")`)
 * and `data-paseo-finder-injected="true"`, preventing Paseo's root `Escape -> agent.interrupt` capture
 * handler (`T-110`) and isolating `MutationObserver` cascades (`T-130` / `D-072`).
 */
const INTERACTIVE_BODY_MODAL_FILES = [
  "intake-decisions-web.ts",
  "model-routing-web.ts",
  "schedule-runs-web.ts",
  "session-lineage-web.ts",
  "subagents-tree-web.ts",
  "thread-search-web.ts",
  "web.ts",
];

test("isPluginInternalMutationBatch isolates plugin-owned subtrees and never suppresses host DOM mutations", () => {
  assert.equal(isPluginInternalMutationBatch(null), false);
  assert.equal(isPluginInternalMutationBatch([]), false);

  const makeEl = (injected = false, parent: any = null) => {
    const attrs = new Map<string, string>();
    if (injected) attrs.set(PLUGIN_INJECTED_ATTR, "true");
    return {
      nodeType: 1,
      parentElement: parent,
      getAttribute: (k: string) => attrs.get(k) ?? null,
      setAttribute: (k: string, v: string) => attrs.set(k, v),
    };
  };

  const bodyEl = makeEl(false, null);
  const hostMessageEl = makeEl(false, bodyEl);
  const pluginModalEl = makeEl(true, bodyEl);
  const pluginRowEl = makeEl(false, pluginModalEl);
  const pluginTextNode = { nodeType: 3, parentElement: pluginRowEl };

  // 1) Mutation inside a nested child of `[data-paseo-finder-injected="true"]` -> ignored (true)
  assert.equal(
    isPluginInternalMutationBatch([{ target: pluginRowEl, addedNodes: [makeEl(false, pluginRowEl)] }]),
    true,
  );
  assert.equal(isPluginInternalMutationBatch([{ target: pluginTextNode }]), true);

  // 2) Mounting/unmounting a top-level `[data-paseo-finder-injected="true"]` overlay directly on `document.body` -> ignored (true)
  assert.equal(
    isPluginInternalMutationBatch([{ target: bodyEl, addedNodes: [pluginModalEl], removedNodes: [] }]),
    true,
  );
  assert.equal(
    isPluginInternalMutationBatch([{ target: bodyEl, addedNodes: [], removedNodes: [pluginModalEl] }]),
    true,
  );

  // 3) Host element mutation or mixed batch (1 plugin + 1 host) -> MUST NOT be suppressed (false)
  assert.equal(
    isPluginInternalMutationBatch([{ target: hostMessageEl, addedNodes: [makeEl(false, hostMessageEl)] }]),
    false,
  );
  assert.equal(
    isPluginInternalMutationBatch([
      { target: pluginRowEl, addedNodes: [] },
      { target: hostMessageEl, addedNodes: [makeEl(false, hostMessageEl)] },
    ]),
    false,
  );
});

test("mountPluginModalPopover and unmountPluginModalPopover stamp popover=manual + data-paseo-finder-injected", () => {
  const attrs = new Map<string, string>();
  const appended: unknown[] = [];
  let shown = 0;
  let hidden = 0;
  let removed = 0;

  const overlay = {
    nodeType: 1,
    style: {} as Record<string, string>,
    getAttribute: (k: string) => attrs.get(k) ?? null,
    setAttribute: (k: string, v: string) => {
      attrs.set(k, v);
    },
    showPopover: () => {
      shown += 1;
    },
    hidePopover: () => {
      hidden += 1;
    },
    remove: () => {
      removed += 1;
    },
  };

  mountPluginModalPopover(overlay, { appendChild: (c) => appended.push(c) });
  assert.equal(attrs.get(PLUGIN_INJECTED_ATTR), "true");
  assert.equal(attrs.get("popover"), "manual");
  assert.equal(overlay.style.margin, "0");
  assert.equal(overlay.style.border, "none");
  assert.equal(appended.length, 1);
  assert.equal(shown, 1);

  unmountPluginModalPopover(overlay);
  assert.equal(hidden, 1);
  assert.equal(removed, 1);

  const toast = {
    nodeType: 1,
    setAttribute: (k: string, v: string) => {
      attrs.set(`toast:${k}`, v);
    },
  };
  markPluginInjected(toast);
  assert.equal(attrs.get(`toast:${PLUGIN_INJECTED_ATTR}`), "true");
});

function hasUnexemptedBodyObserveWithoutGuard(src: string): boolean {
  const bodyObserveRe = /\.observe(?:\?\.)?\(\s*(?:doc|document|dom)\.body\b/;
  if (!bodyObserveRe.test(src)) return false;
  if (src.includes("paseo-observer-watches-plugin-ui")) return false;
  return !src.includes("isPluginInternalMutationBatch");
}

function checkModalSourceCompliance(src: string): { hasPopover: boolean; hasInjected: boolean } {
  const usesHelper = src.includes("mountPluginModalPopover(");
  const hasPopover =
    usesHelper || /setAttribute(?:\?\.)?\(\s*["']popover["']\s*,\s*["']manual["']\s*\)/.test(src);
  const hasInjected =
    usesHelper || src.includes("markPluginInjected(") || src.includes("data-paseo-finder-injected");
  return { hasPopover, hasInjected };
}

test("Self-test: contract scanners flag unguarded body observers and modals missing popover/injected markers", () => {
  assert.equal(
    hasUnexemptedBodyObserveWithoutGuard(`observer.observe(doc.body, { childList: true, subtree: true });`),
    true,
  );
  assert.equal(
    hasUnexemptedBodyObserveWithoutGuard(`observer.observe?.(document.body, { childList: true });`),
    true,
  );
  assert.equal(
    hasUnexemptedBodyObserveWithoutGuard(
      `if (isPluginInternalMutationBatch(m)) return; observer.observe(doc.body, { childList: true });`,
    ),
    false,
  );

  const badModal = checkModalSourceCompliance(`doc.body.appendChild(overlay);`);
  assert.equal(badModal.hasPopover, false);
  assert.equal(badModal.hasInjected, false);

  const goodModal = checkModalSourceCompliance(`mountPluginModalPopover(overlay, doc.body);`);
  assert.equal(goodModal.hasPopover, true);
  assert.equal(goodModal.hasInjected, true);
});

test("Contract: every client file observing document.body/doc.body short-circuits plugin-internal mutations", () => {
  // Protects against MutationObserver N×M amplification (`T-130` / `D-072`):
  // Any file that attaches `.observe(doc.body | document.body, ...)` MUST filter out
  // `[data-paseo-finder-injected="true"]` batches via `isPluginInternalMutationBatch`
  // unless explicitly exempted with `paseo-observer-watches-plugin-ui`.
  const files = fs.readdirSync(CLIENT_DIR).filter((f) => f.endsWith(".ts") || f.endsWith(".tsx"));
  const offenders: string[] = [];

  for (const file of files) {
    const src = fs.readFileSync(path.join(CLIENT_DIR, file), "utf8");
    if (hasUnexemptedBodyObserveWithoutGuard(src)) {
      offenders.push(file);
    }
  }
  console.log(`graded ${files.length} client files for document.body MutationObserver isolation`);

  assert.deepEqual(
    offenders,
    [],
    `Client files observing document.body without isPluginInternalMutationBatch(): ${offenders.join(", ")}. ` +
      `Import isPluginInternalMutationBatch from "./dom-overlay-guard" and return early in the MutationObserver callback.`,
  );

  // Also enforce the shared-bus invariant: no client file outside dom-observer-bus.ts may mount
  // its own direct document.body MutationObserver or raw setInterval timer.
  const directBodyObservers = files.filter((file) => {
    if (file === "dom-observer-bus.ts") return false;
    const src = fs.readFileSync(path.join(CLIENT_DIR, file), "utf8");
    return /\.observe(?:\?\.)?\(\s*(?:doc|document|dom)\.body\b/.test(src);
  });
  assert.deepEqual(
    directBodyObservers,
    [],
    `Client files mounting direct document.body MutationObserver outside dom-observer-bus.ts: ${directBodyObservers.join(", ")}. ` +
      `Use subscribeDomMutations() from "./dom-observer-bus" instead.`,
  );
});

test("Contract: every interactive body-mounted plugin modal/drawer sets popover=manual and data-paseo-finder-injected", () => {
  // Protects running Paseo agents from `Escape -> agent.interrupt` (`T-110`) and prevents modal
  // DOM updates from waking all `document.body` MutationObservers (`T-130`).
  const missingPopover: string[] = [];
  const missingInjectedAttr: string[] = [];

  for (const file of INTERACTIVE_BODY_MODAL_FILES) {
    const src = fs.readFileSync(path.join(CLIENT_DIR, file), "utf8");
    const { hasPopover, hasInjected } = checkModalSourceCompliance(src);
    if (!hasPopover) missingPopover.push(file);
    if (!hasInjected) missingInjectedAttr.push(file);
  }

  assert.deepEqual(
    missingPopover,
    [],
    `Interactive modal/drawer files missing popover="manual" / mountPluginModalPopover(): ${missingPopover.join(", ")}`,
  );
  assert.deepEqual(
    missingInjectedAttr,
    [],
    `Interactive modal/drawer files missing data-paseo-finder-injected / mountPluginModalPopover(): ${missingInjectedAttr.join(", ")}`,
  );
});
