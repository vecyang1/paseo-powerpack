import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  formatMarkdownTableCell,
  formatMarkdownTableFromRows,
  formatTsvFromRows,
} from "../shared/table-ast-utils";
import { handleReadMarkdownSource } from "../server/handlers";
import {
  copyTableElement,
  extractDomTableAsMarkdown,
  extractDomTableAsTsv,
  extractMarkdownFromDomElement,
  getSmartCopyStatus,
  installSmartClipboardCopy,
  syncSmartCopyPreferences,
  writeDirectClipboardContent,
} from "../client/smart-copy-web";
import {
  clearMarkdownDocCopyCache,
  copyActiveMarkdownDocument,
  getMarkdownDocCopyStatus,
  installMarkdownDocCopy,
  revealActivePaneFile,
  scanAndMountMarkdownDocCopy,
} from "../client/markdown-doc-copy-web";
import { resolveActivePreviewFilePath } from "../client/markdown-link-web";
import { syncInlineRenamePreferences } from "../client/web";
import { pluginSettings } from "../shared/contracts";

function makeMiniDom() {
  const docListeners = new Map<string, Set<(ev: unknown) => void>>();
  const winListeners = new Map<string, Set<(ev: unknown) => void>>();

  type MiniNode = {
    nodeType: number;
    tagName?: string;
    nodeValue?: string | null;
    id?: string;
    className?: string;
    title?: string;
    type?: string;
    value?: string;
    innerHTML?: string;
    attributes: Map<string, string>;
    childNodes: MiniNode[];
    parentElement: MiniNode | null;
    parentNode: MiniNode | null;
    ownerDocument: unknown;
    style: Record<string, string>;
    listeners: Map<string, Array<(ev: unknown) => void>>;
    firstChild: MiniNode | null;
    firstElementChild: MiniNode | null;
    nextElementSibling: MiniNode | null;
    children: MiniNode[];
    textContent: string;
    outerHTML: string;
    setAttribute(k: string, v: string): void;
    getAttribute(k: string): string | null;
    hasAttribute(k: string): boolean;
    removeAttribute(k: string): void;
    getAttributeNames(): string[];
    appendChild(c: MiniNode): MiniNode;
    insertBefore(c: MiniNode, ref: MiniNode | null): MiniNode;
    remove(): void;
    cloneNode(deep?: boolean): MiniNode;
    addEventListener(ev: string, fn: (e: unknown) => void): void;
    removeEventListener(ev: string, fn: (e: unknown) => void): void;
    closest(sel: string): MiniNode | null;
    querySelector(sel: string): MiniNode | null;
    querySelectorAll(sel: string): MiniNode[];
    getBoundingClientRect(): { left: number; right: number; top: number; bottom: number; width: number; height: number };
    select?(): void;
    setSelectionRange?(a: number, b: number): void;
  };

  function matchAtom(el: MiniNode, atom: string): boolean {
    if (el.nodeType !== 1) return false;
    const clean = atom.replace(/^:scope\s*>\s*/, "");
    if (clean.startsWith(".")) {
      return (el.className ?? "").split(/\s+/).includes(clean.slice(1));
    }
    const tagPart = clean.split("[")[0]?.trim();
    if (tagPart && (el.tagName ?? "").toLowerCase() !== tagPart.toLowerCase()) return false;
    const bracketMatches = Array.from(clean.matchAll(/\[([^\]]+)\]/g));
    if (bracketMatches.length > 0) {
      for (const m of bracketMatches) {
        const inner = m[1]!;
        const prefixMatch = inner.match(/^([^=^]+)\^="([^"]*)"$/);
        if (prefixMatch) {
          const val = el.getAttribute(prefixMatch[1]!) ?? "";
          if (!val.startsWith(prefixMatch[2]!)) return false;
          continue;
        }
        const eqMatch = inner.match(/^([^=]+)="([^"]*)"$/);
        if (eqMatch) {
          if (el.getAttribute(eqMatch[1]!) !== eqMatch[2]) return false;
          continue;
        }
        if (!el.hasAttribute(inner)) return false;
      }
      return true;
    }
    return (el.tagName ?? "").toLowerCase() === clean.toLowerCase();
  }

  function matchSimple(el: MiniNode, sel: string): boolean {
    for (const part of sel.split(",").map((s) => s.trim()).filter(Boolean)) {
      const tokens = part.split(/\s+/);
      const last = tokens[tokens.length - 1] ?? "";
      if (!matchAtom(el, last)) continue;
      if (tokens.length === 1) return true;
      let cur = el.parentElement;
      let ti = tokens.length - 2;
      while (cur && ti >= 0) {
        if (tokens[ti] === ">") {
          ti--;
          continue;
        }
        if (matchAtom(cur, tokens[ti]!)) {
          ti--;
          if (ti < 0) return true;
        }
        cur = cur.parentElement;
      }
    }
    return false;
  }

  function queryAll(root: MiniNode, sel: string): MiniNode[] {
    const out: MiniNode[] = [];
    const parts = sel.split(",").map((s) => s.trim()).filter(Boolean);
    const visit = (node: MiniNode) => {
      for (const ch of node.childNodes) {
        if (ch.nodeType === 1) {
          for (const p of parts) {
            if (p.startsWith(":scope > ")) {
              if (ch.parentElement === root && matchAtom(ch, p.slice(":scope > ".length))) {
                out.push(ch);
                break;
              }
            } else if (matchSimple(ch, p)) {
              out.push(ch);
              break;
            }
          }
          visit(ch);
        }
      }
    };
    visit(root);
    return out;
  }

  function makeText(val: string): MiniNode {
    const n: MiniNode = {
      nodeType: 3,
      nodeValue: val,
      attributes: new Map(),
      childNodes: [],
      parentElement: null,
      parentNode: null,
      ownerDocument: doc,
      style: {},
      listeners: new Map(),
      firstChild: null,
      firstElementChild: null,
      nextElementSibling: null,
      children: [],
      get textContent() {
        return n.nodeValue ?? "";
      },
      set textContent(v: string) {
        n.nodeValue = v;
      },
      get outerHTML() {
        return n.nodeValue ?? "";
      },
      setAttribute() {},
      getAttribute() {
        return null;
      },
      hasAttribute() {
        return false;
      },
      removeAttribute() {},
      getAttributeNames() {
        return [];
      },
      appendChild(c) {
        return c;
      },
      insertBefore(c) {
        return c;
      },
      remove() {
        if (!n.parentElement) return;
        const idx = n.parentElement.childNodes.indexOf(n);
        if (idx >= 0) n.parentElement.childNodes.splice(idx, 1);
        n.parentElement = null;
      },
      cloneNode() {
        return makeText(n.nodeValue ?? "");
      },
      addEventListener() {},
      removeEventListener() {},
      closest() {
        return null;
      },
      querySelector() {
        return null;
      },
      querySelectorAll() {
        return [];
      },
      getBoundingClientRect() {
        return { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 };
      },
    };
    return n;
  }

  function makeEl(tag: string, text?: string): MiniNode {
    const attrs = new Map<string, string>();
    const el: MiniNode = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      id: "",
      className: "",
      attributes: attrs,
      childNodes: [],
      parentElement: null,
      parentNode: null,
      ownerDocument: doc,
      style: {},
      listeners: new Map(),
      get firstChild() {
        return el.childNodes[0] ?? null;
      },
      get firstElementChild() {
        return el.childNodes.find((c) => c.nodeType === 1) ?? null;
      },
      get nextElementSibling() {
        if (!el.parentElement) return null;
        const els = el.parentElement.children;
        const idx = els.indexOf(el);
        return idx >= 0 ? els[idx + 1] ?? null : null;
      },
      get children() {
        return el.childNodes.filter((c) => c.nodeType === 1);
      },
      get textContent() {
        return el.childNodes.map((c) => c.textContent).join("");
      },
      set textContent(v: string) {
        el.childNodes = v ? [makeText(v)] : [];
        if (el.childNodes[0]) {
          el.childNodes[0].parentElement = el;
          el.childNodes[0].parentNode = el;
        }
      },
      get outerHTML() {
        const tagLower = (el.tagName ?? "div").toLowerCase();
        const attrStr = Array.from(attrs.entries())
          .map(([k, v]) => ` ${k}="${v}"`)
          .join("");
        return `<${tagLower}${attrStr}>${el.childNodes.map((c) => c.outerHTML).join("")}</${tagLower}>`;
      },
      setAttribute(k, v) {
        attrs.set(k, String(v));
        if (k === "id") el.id = String(v);
        if (k === "class") el.className = String(v);
      },
      getAttribute(k) {
        if (k === "id") return el.id || null;
        if (k === "class") return el.className || null;
        return attrs.get(k) ?? null;
      },
      hasAttribute(k) {
        return attrs.has(k);
      },
      removeAttribute(k) {
        attrs.delete(k);
      },
      getAttributeNames() {
        return Array.from(attrs.keys());
      },
      appendChild(c) {
        if (c.parentElement) c.remove();
        c.parentElement = el;
        c.parentNode = el;
        el.childNodes.push(c);
        return c;
      },
      insertBefore(c, ref) {
        if (c.parentElement) c.remove();
        c.parentElement = el;
        c.parentNode = el;
        const idx = ref ? el.childNodes.indexOf(ref) : -1;
        if (idx >= 0) el.childNodes.splice(idx, 0, c);
        else el.childNodes.push(c);
        return c;
      },
      remove() {
        if (!el.parentElement) return;
        const idx = el.parentElement.childNodes.indexOf(el);
        if (idx >= 0) el.parentElement.childNodes.splice(idx, 1);
        el.parentElement = null;
        el.parentNode = null;
      },
      cloneNode(deep = false) {
        const clone = makeEl(tag);
        for (const [k, v] of attrs.entries()) clone.setAttribute(k, v);
        clone.className = el.className;
        clone.id = el.id;
        clone.style = { ...el.style };
        if (deep) {
          for (const ch of el.childNodes) clone.appendChild(ch.cloneNode(true));
        }
        return clone;
      },
      addEventListener(ev, fn) {
        const arr = el.listeners.get(ev) ?? [];
        arr.push(fn);
        el.listeners.set(ev, arr);
      },
      removeEventListener(ev, fn) {
        const arr = el.listeners.get(ev);
        if (!arr) return;
        const idx = arr.indexOf(fn);
        if (idx >= 0) arr.splice(idx, 1);
      },
      closest(sel) {
        let cur: MiniNode | null = el;
        while (cur) {
          if (matchSimple(cur, sel)) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      querySelector(sel) {
        return queryAll(el, sel)[0] ?? null;
      },
      querySelectorAll(sel) {
        return queryAll(el, sel);
      },
      getBoundingClientRect() {
        return { left: 0, right: 640, top: 0, bottom: 32, width: 640, height: 32 };
      },
    };
    if (text !== undefined) {
      el.textContent = text;
    }
    return el;
  }

  const doc: any = {
    head: null,
    body: null,
    documentElement: null,
    defaultView: null,
    createElement: (tag: string) => makeEl(tag),
    createTextNode: (t: string) => makeText(t),
    createTreeWalker: (root: MiniNode, whatToShow = 4) => {
      const nodes: MiniNode[] = [];
      const walk = (n: MiniNode) => {
        for (const ch of n.childNodes) {
          if (whatToShow === 4 && ch.nodeType === 3) nodes.push(ch);
          else if (whatToShow === 1 && ch.nodeType === 1) nodes.push(ch);
          walk(ch);
        }
      };
      walk(root);
      let idx = -1;
      return {
        nextNode: () => {
          idx += 1;
          return nodes[idx] ?? null;
        },
      };
    },
    getElementById: (id: string) => queryAll(doc.documentElement, `[id="${id}"]`)[0] ?? null,
    querySelector: (sel: string) => queryAll(doc.documentElement, sel)[0] ?? null,
    querySelectorAll: (sel: string) => queryAll(doc.documentElement, sel),
    addEventListener(ev: string, fn: (e: unknown) => void) {
      if (!docListeners.has(ev)) docListeners.set(ev, new Set());
      docListeners.get(ev)!.add(fn);
    },
    removeEventListener(ev: string, fn: (e: unknown) => void) {
      docListeners.get(ev)?.delete(fn);
    },
    dispatchEvent() {
      return true;
    },
  };

  doc.documentElement = makeEl("html");
  doc.head = makeEl("head");
  doc.body = makeEl("body");
  doc.documentElement.appendChild(doc.head);
  doc.documentElement.appendChild(doc.body);

  const storageMap = new Map<string, string>();
  const writtenTexts: string[] = [];
  const writtenItems: any[] = [];
  const win: any = {
    document: doc,
    localStorage: {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => storageMap.set(k, v),
      removeItem: (k: string) => storageMap.delete(k),
    },
    navigator: {
      language: "en-US",
      clipboard: {
        writeText: async (txt: string) => {
          writtenTexts.push(txt);
        },
        write: async (items: any[]) => {
          writtenItems.push(items);
        },
      },
    },
    getComputedStyle: () => ({ backgroundColor: "#ffffff" }),
    getSelection: () => null,
    requestAnimationFrame: (cb: () => void) => {
      cb();
      return 1;
    },
    cancelAnimationFrame: () => {},
    addEventListener(ev: string, fn: (e: unknown) => void) {
      if (!winListeners.has(ev)) winListeners.set(ev, new Set());
      winListeners.get(ev)!.add(fn);
    },
    removeEventListener(ev: string, fn: (e: unknown) => void) {
      winListeners.get(ev)?.delete(fn);
    },
    dispatchEvent: () => true,
  };
  doc.defaultView = win;

  return { doc, win, makeEl, makeText, writtenTexts, writtenItems, docListeners };
}

test("1. formatMarkdownTableFromRows & formatTsvFromRows handle pipes, inline code, <br>, and alignments", () => {
  assert.equal(formatMarkdownTableCell("a | b and `x | y`"), "a \\| b and `x | y`");
  assert.equal(formatMarkdownTableCell("line1\nline2"), "line1<br>line2");

  const md = formatMarkdownTableFromRows({
    headers: ["Name", "Usage", "Link"],
    rows: [
      ["`foo | bar`", "98% | ok\nnext", "[docs](https://example.com)"],
    ],
    alignments: ["left", "center", "right"],
  });
  assert.equal(
    md,
    [
      "| Name | Usage | Link |",
      "| :--- | :---: | ---: |",
      "| `foo | bar` | 98% \\| ok<br>next | [docs](https://example.com) |",
    ].join("\n"),
  );

  const tsv = formatTsvFromRows({
    headers: ["Col A", "Col B"],
    rows: [["a\tb", "line1\nline2"]],
  });
  assert.equal(tsv, 'Col A\tCol B\na b\t"line1\nline2"');
});

test("2. DOM table & Markdown extraction preserves bold/code/links/math and strips copy-ignore UI noise", () => {
  const { makeEl, makeText } = makeMiniDom();

  const root = makeEl("div");
  const h1 = makeEl("h1", "Plan Overview");
  const p = makeEl("p");
  p.appendChild(makeText("Includes "));
  p.appendChild(makeEl("strong", "critical"));
  p.appendChild(makeText(" "));
  p.appendChild(makeEl("code", "fn()"));

  const table = makeEl("table");
  const colgroup = makeEl("colgroup");
  table.appendChild(colgroup);
  const thead = makeEl("thead");
  const htr = makeEl("tr");
  const th1 = makeEl("th", "Service");
  th1.style.textAlign = "left";
  const th2 = makeEl("th", "Latency");
  th2.style.textAlign = "right";
  const grip = makeEl("span", "grip-noise");
  grip.setAttribute("data-markdown-copy-ignore", "true");
  th2.appendChild(grip);
  htr.appendChild(th1);
  htr.appendChild(th2);
  thead.appendChild(htr);

  const tbody = makeEl("tbody");
  const btr = makeEl("tr");
  const td1 = makeEl("td");
  const link = makeEl("a", "Paseo");
  link.setAttribute("href", "https://paseo.sh");
  td1.appendChild(link);
  const td2 = makeEl("td");
  td2.appendChild(makeEl("strong", "12ms"));
  td2.appendChild(makeEl("br"));
  td2.appendChild(makeText("p95"));
  btr.appendChild(td1);
  btr.appendChild(td2);
  tbody.appendChild(btr);
  table.appendChild(thead);
  table.appendChild(tbody);

  root.appendChild(h1);
  root.appendChild(p);
  root.appendChild(table);

  const tableMd = extractDomTableAsMarkdown(table as unknown as HTMLTableElement);
  assert.equal(
    tableMd,
    [
      "| Service | Latency |",
      "| :--- | ---: |",
      "| [Paseo](https://paseo.sh) | **12ms**<br>p95 |",
    ].join("\n"),
  );
  assert.equal(tableMd.includes("grip-noise"), false);

  const tsv = extractDomTableAsTsv(table as unknown as HTMLTableElement);
  assert.equal(tsv, 'Service\tLatency\nPaseo\t"12ms\np95"');

  const wholeMd = extractMarkdownFromDomElement(root as unknown as HTMLElement);
  assert.ok(wholeMd.includes("# Plan Overview"));
  assert.ok(wholeMd.includes("Includes **critical** `fn()`"));
  assert.ok(wholeMd.includes("| [Paseo](https://paseo.sh) | **12ms**<br>p95 |"));
});

test("3. handleReadMarkdownSource reads disk .md verbatim and locates target table", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-read-md-"));
  const mdPath = path.join(tmpDir, "plan.md");
  const rawContent = [
    "# Architecture Plan",
    "",
    "| Module | Role |",
    "| :--- | --- |",
    "| `smart-copy` | Clipboard |",
    "",
    "Trailing notes with **bold**.",
    "",
  ].join("\n");
  fs.writeFileSync(mdPath, rawContent, "utf8");

  try {
    const res = await handleReadMarkdownSource(
      {
        filePath: "plan.md",
        workspaceRoot: tmpDir,
        tableIndex: 0,
        expectedHeaders: ["Module", "Role"],
        columnCount: 2,
      },
      { workspaces: [] } as never,
    );
    assert.equal(res.ok, true);
    assert.equal(res.content, rawContent);
    assert.equal(res.lineCount, rawContent.split(/\r?\n/).length);
    assert.equal(
      res.matchedTableMarkdown,
      "| Module | Role |\n| :--- | --- |\n| `smart-copy` | Clipboard |",
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("4. Explicit Markdown/table copy bypasses smart-copy ** stripping and records receipt", async () => {
  const { doc, win, makeEl, writtenTexts } = makeMiniDom();
  const g = globalThis as Record<string, unknown>;
  const prevWin = g.window;
  const prevDoc = g.document;
  g.window = win;
  g.document = doc;

  const cleanupSmart = installSmartClipboardCopy(doc, win);
  try {
    syncSmartCopyPreferences({
      enabled: true,
      defaultMode: "smart",
      markdownCopyButtonsEnabled: true,
      tableCopyDefaultFormat: "markdown",
    });

    const table = makeEl("table");
    const tr1 = makeEl("tr");
    tr1.appendChild(makeEl("th", "Key"));
    tr1.appendChild(makeEl("th", "Val"));
    const tr2 = makeEl("tr");
    const td1 = makeEl("td");
    td1.appendChild(makeEl("strong", "Alpha"));
    const td2 = makeEl("td", "1");
    tr2.appendChild(td1);
    tr2.appendChild(td2);
    table.appendChild(tr1);
    table.appendChild(tr2);

    const copyRes = await copyTableElement(table as unknown as HTMLTableElement, {
      doc,
      win,
    });
    assert.equal(copyRes.ok, true);
    assert.equal(copyRes.formatUsed, "markdown");
    assert.ok(writtenTexts[0]!.includes("| **Alpha** | 1 |"), "keeps **bold** intact");

    const okDoc = await writeDirectClipboardContent(
      {
        plainText: "# Heading\n\n**Keep bold**",
        trigger: "doc-copy-button",
        modeUsed: "doc-markdown",
      },
      doc,
      win,
    );
    assert.equal(okDoc, true);
    assert.equal(writtenTexts[1], "# Heading\n\n**Keep bold**");

    const receipts = getSmartCopyStatus().receipts;
    assert.equal(receipts[0]?.trigger, "doc-copy-button");
    assert.equal(receipts[1]?.trigger, "table-copy-button");
  } finally {
    cleanupSmart();
    g.window = prevWin;
    g.document = prevDoc;
  }
});

test("5. Markdown doc copy button mounts on file-panel-bar for Markdown panes and injects into split-pane menu", async () => {
  const { doc, win, makeEl, writtenTexts } = makeMiniDom();
  const g = globalThis as Record<string, unknown>;
  const prevWin = g.window;
  const prevDoc = g.document;
  g.window = win;
  g.document = doc;

  // Build Markdown pane DOM matching Paseo TextFileToolbar + FileMarkdownPreview + Split Pane Menu
  const pane = makeEl("div");
  const tabBar = makeEl("div");
  const tab = makeEl("div", "architecture.md");
  tab.setAttribute("role", "tab");
  tab.setAttribute("aria-selected", "true");
  const menuTrigger = makeEl("button");
  menuTrigger.setAttribute("data-testid", "workspace-split-pane-menu");
  tabBar.appendChild(tab);
  tabBar.appendChild(menuTrigger);

  const fileBar = makeEl("div");
  fileBar.setAttribute("data-testid", "file-panel-bar");
  const fileRow = makeEl("div");
  const meta = makeEl("div", "29.1 KB 200 lines");
  const status = makeEl("div");
  fileRow.appendChild(meta);
  fileRow.appendChild(status);
  fileBar.appendChild(fileRow);

  const previewFrame = makeEl("div");
  previewFrame.setAttribute("data-testid", "markdown-preview-frame");
  previewFrame.appendChild(makeEl("h1", "Plan"));

  pane.appendChild(tabBar);
  pane.appendChild(fileBar);
  pane.appendChild(previewFrame);
  doc.body.appendChild(pane);

  // Also add a non-Markdown pane (no previewFrame, .ts tab) -> must NOT get button
  const tsPane = makeEl("div");
  const tsTab = makeEl("div", "index.ts");
  tsTab.setAttribute("role", "tab");
  tsTab.setAttribute("aria-selected", "true");
  const tsBar = makeEl("div");
  tsBar.setAttribute("data-testid", "file-panel-bar");
  const tsRow = makeEl("div");
  tsRow.appendChild(makeEl("div", "4.0 KB 90 lines"));
  tsBar.appendChild(tsRow);
  tsPane.appendChild(tsTab);
  tsPane.appendChild(tsBar);
  doc.body.appendChild(tsPane);

  // Split-pane menu open
  const splitMenu = makeEl("div");
  splitMenu.setAttribute("data-testid", "workspace-split-pane-menu-content");
  const splitRight = makeEl("div", "Split pane right");
  splitRight.setAttribute("data-testid", "workspace-split-pane-right");
  splitMenu.appendChild(splitRight);
  doc.body.appendChild(splitMenu);

  const cleanup = installMarkdownDocCopy({
    getLocale: () => "en",
    readMarkdownSource: async () => ({
      ok: true,
      resolvedPath: "/tmp/architecture.md",
      content: "# Architecture\n\nRaw markdown source.",
      lineCount: 3,
      sizeBytes: 36,
    }),
  });

  try {
    const count = scanAndMountMarkdownDocCopy(doc, win);
    assert.equal(count, 1, "mounts only on Markdown pane, not .ts pane");
    assert.equal(getMarkdownDocCopyStatus(doc).mountedButtonsCount, 1);

    const btn = fileBar.querySelector('[data-testid="paseo-finder-copy-markdown-btn"]');
    assert.ok(btn, "Copy Markdown button mounted inside file-panel-bar");
    assert.equal(btn.getAttribute("data-paseo-finder-injected"), "true");
    assert.equal(tsBar.querySelector('[data-testid="paseo-finder-copy-markdown-btn"]'), null);

    // Click Copy Markdown button
    const clickHandlers = btn.listeners.get("click") ?? [];
    assert.ok(clickHandlers.length > 0);
    clickHandlers[0]!({ preventDefault() {}, stopPropagation() {}, shiftKey: false, altKey: false });
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(writtenTexts.some((t) => t.includes("# Plan") || t.includes("# Architecture")));

    // Check split-pane menu injection
    const menuCopyItem = splitMenu.querySelector('[data-testid="workspace-split-pane-copy-markdown"]');
    assert.ok(menuCopyItem, "Copy Markdown injected into split-pane ... menu");

    const parsedSettings = pluginSettings.schema.parse({});
    assert.equal(parsedSettings.enableMarkdownCopyButtons, true);
    assert.equal(parsedSettings.tableCopyDefaultFormat, "markdown");
  } finally {
    cleanup();
    assert.equal(doc.querySelectorAll('[data-testid="paseo-finder-copy-markdown-btn"]').length, 0);
    g.window = prevWin;
    g.document = prevDoc;
  }
});

test("6. Reveal in Finder mounts on file-panel-bar & split-pane ... menu across Markdown and non-Markdown file tabs", async () => {
  const { doc, win, makeEl, writtenTexts, docListeners } = makeMiniDom();
  const g = globalThis as Record<string, unknown>;
  const prevWin = g.window;
  const prevDoc = g.document;
  g.window = win;
  g.document = doc;

  // Pane 1: Agent chat pane (must NOT receive Reveal in Finder when ... menu is clicked on it)
  const chatPane = makeEl("div");
  const chatTabsRow = makeEl("div");
  chatTabsRow.setAttribute("data-testid", "workspace-tabs-row");
  const agentTab = makeEl("div", "Main Agent");
  agentTab.setAttribute("data-testid", "workspace-tab-agent_abc123");
  agentTab.setAttribute("aria-selected", "true");
  const chatMenuTrigger = makeEl("button");
  chatMenuTrigger.setAttribute("data-testid", "workspace-split-pane-menu");
  chatTabsRow.appendChild(agentTab);
  chatTabsRow.appendChild(chatMenuTrigger);
  chatPane.appendChild(chatTabsRow);
  doc.body.appendChild(chatPane);

  // Pane 2: Non-Markdown file pane (index.ts) with file-panel-bar and ... menu trigger
  const tsPane = makeEl("div");
  const tsTabsRow = makeEl("div");
  tsTabsRow.setAttribute("data-testid", "workspace-tabs-row");
  const tsTab = makeEl("div", "index.ts");
  tsTab.setAttribute("data-testid", "workspace-tab-file_src/index.ts");
  tsTab.setAttribute("aria-selected", "true");
  const tsMenuTrigger = makeEl("button");
  tsMenuTrigger.setAttribute("data-testid", "workspace-split-pane-menu");
  tsTabsRow.appendChild(tsTab);
  tsTabsRow.appendChild(tsMenuTrigger);

  const tsBar = makeEl("div");
  tsBar.setAttribute("data-testid", "file-panel-bar");
  const tsRow = makeEl("div");
  tsRow.appendChild(makeEl("div", "4.0 KB 90 lines"));
  tsBar.appendChild(tsRow);
  tsPane.appendChild(tsTabsRow);
  tsPane.appendChild(tsBar);
  doc.body.appendChild(tsPane);

  // Split-pane menu template (mounted into doc.body when ... trigger is clicked, matching Paseo MenuOverlay)
  const splitMenu = makeEl("div");
  splitMenu.setAttribute("data-testid", "workspace-split-pane-menu-content");
  const menuList = makeEl("div");
  const splitRight = makeEl("div");
  splitRight.setAttribute("data-testid", "workspace-split-pane-right");
  splitRight.setAttribute("role", "menuitem");
  const iconSlot = makeEl("div");
  iconSlot.appendChild(makeEl("svg"));
  const labelSlot = makeEl("div", "Split pane right");
  const shortcutSlot = makeEl("div");
  shortcutSlot.appendChild(makeEl("div"));
  shortcutSlot.appendChild(makeEl("div", "⌘\\"));
  splitRight.appendChild(iconSlot);
  splitRight.appendChild(labelSlot);
  splitRight.appendChild(shortcutSlot);
  menuList.appendChild(splitRight);
  splitMenu.appendChild(menuList);

  const revealCalls: Array<{ filePath: string; target: string }> = [];
  const cleanup = installMarkdownDocCopy({
    getLocale: () => "en",
    revealFileInFinder: async ({ filePath, target }) => {
      revealCalls.push({ filePath, target });
      return { ok: true, resolvedPath: `/repo/${filePath}` };
    },
  });

  try {
    // 1. file-panel-bar reveal button mounted on .ts pane (without Copy Markdown)
    assert.equal(Boolean(tsBar.querySelector('[data-testid="paseo-finder-copy-markdown-btn"]')), false);
    const barRevealBtn = tsBar.querySelector('[data-testid="paseo-finder-reveal-file-btn"]');
    assert.ok(barRevealBtn, "Reveal in Finder button mounted on non-Markdown file-panel-bar");

    // Normal click -> finder-reveal
    barRevealBtn.listeners.get("click")?.[0]?.({
      preventDefault() {},
      stopPropagation() {},
      altKey: false,
      shiftKey: false,
    });
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(revealCalls[0], { filePath: "src/index.ts", target: "finder-reveal" });

    // Option+Click -> finder-folder
    barRevealBtn.listeners.get("click")?.[0]?.({
      preventDefault() {},
      stopPropagation() {},
      altKey: true,
      shiftKey: false,
    });
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(revealCalls[1], { filePath: "src/index.ts", target: "finder-folder" });

    // Shift+Click -> copies file path
    barRevealBtn.listeners.get("click")?.[0]?.({
      preventDefault() {},
      stopPropagation() {},
      altKey: false,
      shiftKey: true,
    });
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(writtenTexts.includes("src/index.ts"));

    // 2. Simulate clicking ... on agent chat pane -> must NOT inject file reveal item
    for (const fn of docListeners.get("pointerdown") ?? []) {
      fn({ target: chatMenuTrigger });
    }
    doc.body.appendChild(splitMenu);
    scanAndMountMarkdownDocCopy(doc, win);
    assert.equal(
      Boolean(splitMenu.querySelector('[data-testid="workspace-split-pane-reveal-in-finder"]')),
      false,
      "Chat pane ... menu does not inherit file reveal from sibling pane",
    );
    splitMenu.remove();

    // 3. Simulate clicking ... on .ts file pane -> injects Reveal in Finder and strips shortcut badge (children.length === 2)
    for (const fn of docListeners.get("pointerdown") ?? []) {
      fn({ target: tsMenuTrigger });
    }
    doc.body.appendChild(splitMenu);
    scanAndMountMarkdownDocCopy(doc, win);
    const menuRevealItem = splitMenu.querySelector(
      '[data-testid="workspace-split-pane-reveal-in-finder"]',
    );
    assert.ok(menuRevealItem, "Reveal in Finder injected into ... split-pane menu");
    assert.equal(
      menuRevealItem.children.length,
      2,
      "trailing shortcut badge wrapper removed cleanly (no stray '-' glyph)",
    );
    assert.equal(menuRevealItem.textContent, "Reveal in Finder");

    menuRevealItem.listeners.get("click")?.[0]?.({
      preventDefault() {},
      stopPropagation() {},
      altKey: false,
    });
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(revealCalls[2], { filePath: "src/index.ts", target: "finder-reveal" });
    const status = getMarkdownDocCopyStatus(doc);
    assert.equal(status.mountedRevealButtonsCount, 1);
    assert.equal(status.lastRevealTrigger, "split-pane-menu");
    assert.equal(status.lastRevealOk, true);

    // 4. Disabling enableDesktopContextMenuHelper removes reveal button cleanly
    syncInlineRenamePreferences({ enableDesktopContextMenuHelper: false }, win.localStorage);
    scanAndMountMarkdownDocCopy(doc, win);
    assert.equal(Boolean(tsBar.querySelector('[data-testid="paseo-finder-reveal-file-btn"]')), false);
  } finally {
    syncInlineRenamePreferences({ enableDesktopContextMenuHelper: true }, win.localStorage);
    cleanup();
    assert.equal(doc.querySelectorAll('[data-testid="paseo-finder-reveal-file-btn"]').length, 0);
    assert.equal(
      doc.querySelectorAll('[data-testid="workspace-split-pane-reveal-in-finder"]').length,
      0,
    );
    g.window = prevWin;
    g.document = prevDoc;
  }
});

test("7. resolveActivePreviewFilePath reads Paseo 0.15.x root.group.children[].pane.focusedTabId accurately", () => {
  const { doc, win } = makeMiniDom();
  win.localStorage.setItem(
    "workspace-layout-state",
    JSON.stringify({
      state: {
        layoutByWorkspace: {
          "srv_1:wks_1": {
            focusedPaneId: "pane_file",
            root: {
              kind: "group",
              group: {
                children: [
                  {
                    kind: "pane",
                    pane: {
                      id: "pane_file",
                      focusedTabId: "file_docs/first.md",
                      tabs: [
                        { tabId: "file_docs/first.md", target: { kind: "file", path: "docs/first.md" } },
                        { tabId: "file_docs/second.md", target: { kind: "file", path: "docs/second.md" } },
                      ],
                    },
                  },
                ],
              },
            },
          },
        },
      },
    }),
  );

  const resolved = resolveActivePreviewFilePath(doc, win, "wks_1");
  assert.equal(resolved, "docs/first.md");
});

test("8. read_markdown_source negative-caches misses on client and never walks homedir on server", async () => {
  clearMarkdownDocCopyCache();
  const { doc, win, makeEl } = makeMiniDom();
  const g = globalThis as Record<string, unknown>;
  const prevWin = g.window;
  const prevDoc = g.document;
  g.window = win;
  g.document = doc;

  const pane = makeEl("div");
  const tab = makeEl("div", "missing-notes.md");
  tab.setAttribute("role", "tab");
  tab.setAttribute("aria-selected", "true");
  tab.setAttribute("data-testid", "workspace-tab-file_docs/missing-notes.md");
  const fileBar = makeEl("div");
  fileBar.setAttribute("data-testid", "file-panel-bar");
  const row = makeEl("div");
  row.appendChild(makeEl("div", "0 B"));
  fileBar.appendChild(row);
  const previewFrame = makeEl("div");
  previewFrame.setAttribute("data-testid", "markdown-preview-frame");
  pane.appendChild(tab);
  pane.appendChild(fileBar);
  pane.appendChild(previewFrame);
  doc.body.appendChild(pane);

  let rpcCalls = 0;
  const cleanup = installMarkdownDocCopy({
    getLocale: () => "en",
    getActiveWorkspaceId: () => "wks_miss_test",
    readMarkdownSource: async () => {
      rpcCalls += 1;
      return {
        ok: false,
        resolvedPath: "docs/missing-notes.md",
        content: "",
        lineCount: 0,
        sizeBytes: 0,
      };
    },
  });

  try {
    scanAndMountMarkdownDocCopy(doc, win);
    await new Promise((r) => setTimeout(r, 10));
    scanAndMountMarkdownDocCopy(doc, win);
    scanAndMountMarkdownDocCopy(doc, win);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(rpcCalls, 1, "negative miss cached so repeated scans do not spam RPC");

    // Server must refuse walking os.homedir() cleanly in <50ms
    const t0 = Date.now();
    const serverMiss = await handleReadMarkdownSource(
      {
        filePath: `nonexistent-${Date.now()}.md`,
        workspaceRoot: os.homedir(),
      },
      { paseo: {} } as never,
    );
    const elapsed = Date.now() - t0;
    assert.equal(serverMiss.ok, false);
    assert.ok(elapsed < 500, `Expected homedir skip in <500ms, got ${elapsed}ms`);
  } finally {
    cleanup();
    clearMarkdownDocCopyCache();
    g.window = prevWin;
    g.document = prevDoc;
  }
});

test("9. Paseo 0.17.5 RetainedPanel regression: hidden 0x0 background tab never hijacks revealActivePaneFile or copyActiveMarkdownDocument", async () => {
  clearMarkdownDocCopyCache();
  const { doc, win, makeEl } = makeMiniDom();
  const g = globalThis as Record<string, unknown>;
  const prevWin = g.window;
  const prevDoc = g.document;
  g.window = win;
  g.document = doc;

  const zeroRect = () => ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 });
  const pane = makeEl("div");
  pane.setAttribute("data-testid", "workspace-pane-right");

  // Tab #1: retained background file tab (mounted in DOM, hidden via display:none -> 0x0 rect)
  const hiddenWrap = makeEl("div");
  const hiddenBar = makeEl("div");
  hiddenBar.setAttribute("data-testid", "file-panel-bar");
  hiddenBar.getBoundingClientRect = zeroRect;
  const hiddenPathBar = makeEl("div");
  hiddenPathBar.setAttribute("data-testid", "paseo-finder-file-path-bar");
  hiddenPathBar.setAttribute("data-absolute-path", "/tmp/docs/hidden-retained.md");
  hiddenPathBar.getBoundingClientRect = zeroRect;
  const hiddenFrame = makeEl("div");
  hiddenFrame.setAttribute("data-testid", "markdown-preview-frame");
  hiddenFrame.getBoundingClientRect = zeroRect;
  hiddenFrame.appendChild(makeEl("p", "STALE HIDDEN CONTENT"));
  hiddenWrap.appendChild(hiddenBar);
  hiddenWrap.appendChild(hiddenPathBar);
  hiddenWrap.appendChild(hiddenFrame);

  // Tab #2: active visible file tab
  const activeTab = makeEl("button", "active-visible.md");
  activeTab.setAttribute("role", "tab");
  activeTab.setAttribute("aria-selected", "true");
  activeTab.setAttribute("data-testid", "workspace-tab-file_docs/active-visible.md");
  const visibleWrap = makeEl("div");
  const visibleBar = makeEl("div");
  visibleBar.setAttribute("data-testid", "file-panel-bar");
  const visiblePathBar = makeEl("div");
  visiblePathBar.setAttribute("data-testid", "paseo-finder-file-path-bar");
  visiblePathBar.setAttribute("data-absolute-path", "/tmp/docs/active-visible.md");
  const visibleFrame = makeEl("div");
  visibleFrame.setAttribute("data-testid", "markdown-preview-frame");
  visibleFrame.appendChild(makeEl("h1", "Active Heading"));
  visibleWrap.appendChild(visibleBar);
  visibleWrap.appendChild(visiblePathBar);
  visibleWrap.appendChild(visibleFrame);

  pane.appendChild(activeTab);
  pane.appendChild(hiddenWrap);
  pane.appendChild(visibleWrap);
  doc.body.appendChild(pane);

  const revealed: string[] = [];
  const readPaths: string[] = [];
  let copiedText = "";
  (win as any).navigator = {
    clipboard: {
      writeText: async (text: string) => {
        copiedText = text;
      },
    },
  };
  const cleanup = installMarkdownDocCopy({
    getLocale: () => "en",
    getActiveWorkspaceId: () => "wks_retained_test",
    revealFileInFinder: async ({ filePath }) => {
      revealed.push(filePath);
      return { ok: true, resolvedPath: filePath, message: "ok" };
    },
    readMarkdownSource: async ({ filePath }) => {
      readPaths.push(filePath);
      return {
        ok: true,
        resolvedPath: filePath,
        content: "# Active Heading\n\nFresh content",
        lineCount: 3,
        sizeBytes: 31,
      };
    },
  });

  try {
    const rev = await revealActivePaneFile({ doc, win });
    assert.equal(rev.ok, true);
    assert.equal(revealed[0], "docs/active-visible.md");

    const copied = await copyActiveMarkdownDocument({ doc, win });
    assert.equal(copied.ok, true);
    assert.equal(readPaths[0], "docs/active-visible.md");
    assert.equal(copiedText, "# Active Heading\n\nFresh content");
  } finally {
    cleanup();
    clearMarkdownDocCopyCache();
    g.window = prevWin;
    g.document = prevDoc;
  }
});
