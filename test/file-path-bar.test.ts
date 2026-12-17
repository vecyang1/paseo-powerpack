import assert from "node:assert/strict";
import test from "node:test";
import {
  collapseBreadcrumbSegmentsForWidth,
  cycleFilePathDisplayMode,
  estimateBreadcrumbMaxChars,
  formatModeBadgeLabel,
  inferHomeDirFromPath,
  resolveFilePathInfo,
} from "../shared/file-path-bar";
import {
  FILE_PATH_BAR_TESTID,
  FILE_PATH_COPY_BTN_TESTID,
  FILE_PATH_MODE_BTN_TESTID,
  copyActiveFilePathFromBars,
  getFilePathBarStatus,
  resetFilePathBarPreferences,
  runFilePathBarSelfTest,
  syncFilePathBarPreferences,
} from "../client/file-path-bar-web";
import {
  installMarkdownDocCopy,
  scanAndMountMarkdownDocCopy,
} from "../client/markdown-doc-copy-web";
import { pluginSettings } from "../shared/contracts";

function makeMiniDom(initialBarWidth = 640) {
  let barWidth = initialBarWidth;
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
    setAttribute(k: string, v: string): void;
    getAttribute(k: string): string | null;
    hasAttribute(k: string): boolean;
    removeAttribute(k: string): void;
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
            if (matchSimple(ch, p)) {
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
      setAttribute() {},
      getAttribute() {
        return null;
      },
      hasAttribute() {
        return false;
      },
      removeAttribute() {},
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

  let domMutationCount = 0;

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
        domMutationCount += 1;
        el.childNodes = v ? [makeText(v)] : [];
        if (el.childNodes[0]) {
          el.childNodes[0].parentElement = el;
          el.childNodes[0].parentNode = el;
        }
      },
      setAttribute(k, v) {
        if (attrs.get(k) !== String(v)) domMutationCount += 1;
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
        if (attrs.has(k)) domMutationCount += 1;
        attrs.delete(k);
      },
      appendChild(c) {
        domMutationCount += 1;
        if (c.parentElement) c.remove();
        c.parentElement = el;
        c.parentNode = el;
        el.childNodes.push(c);
        return c;
      },
      insertBefore(c, ref) {
        domMutationCount += 1;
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
        domMutationCount += 1;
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
        return { left: 0, right: barWidth, top: 0, bottom: 32, width: barWidth, height: 32 };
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
    dispatchEvent: () => true,
  };

  doc.documentElement = makeEl("html");
  doc.head = makeEl("head");
  doc.body = makeEl("body");
  doc.documentElement.appendChild(doc.head);
  doc.documentElement.appendChild(doc.body);

  const storageMap = new Map<string, string>();
  const writtenTexts: string[] = [];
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

  return {
    doc,
    win,
    makeEl,
    writtenTexts,
    setBarWidth: (w: number) => {
      barWidth = w;
    },
    getMutationCount: () => domMutationCount,
    resetMutationCount: () => {
      domMutationCount = 0;
    },
  };
}

test("1. resolveFilePathInfo resolves tilde, relative, absolute, external, root-level, and Windows paths", () => {
  const wsRoot = "/Users/example/workspace/workspace-hub/knowledge-vault";
  const rel = "02 - Initiatives/2026-11-20-alpha/00-workbench.md";

  const tilde = resolveFilePathInfo({ rawPath: rel, workspaceRoot: wsRoot, mode: "tilde" });
  assert.equal(tilde.absolutePath, `${wsRoot}/${rel}`);
  assert.equal(tilde.relativePath, rel);
  assert.equal(
    tilde.displayPath,
    "~/workspace/workspace-hub/knowledge-vault/02 - Initiatives/2026-11-20-alpha/00-workbench.md",
  );
  assert.equal(tilde.segments[0]?.label, "~");
  assert.equal(tilde.segments[0]?.targetPath, "/Users/example");
  assert.equal(tilde.segments[tilde.segments.length - 1]?.label, "00-workbench.md");
  assert.equal(tilde.segments[tilde.segments.length - 1]?.isFile, true);
  assert.equal(tilde.segments[tilde.segments.length - 1]?.targetPath, `${wsRoot}/${rel}`);

  const relInfo = resolveFilePathInfo({ rawPath: rel, workspaceRoot: wsRoot, mode: "relative" });
  assert.equal(relInfo.displayPath, rel);
  assert.equal(relInfo.segments[0]?.label, "02 - Initiatives");
  assert.equal(relInfo.segments[0]?.targetPath, `${wsRoot}/02 - Initiatives`);

  const absInfo = resolveFilePathInfo({ rawPath: rel, workspaceRoot: wsRoot, mode: "absolute" });
  assert.equal(absInfo.displayPath, `${wsRoot}/${rel}`);
  assert.equal(absInfo.segments[0]?.label, "/Users");
  assert.equal(absInfo.segments[0]?.targetPath, "/Users");

  // External file outside workspace gracefully falls back to tilde even in relative mode
  const extInfo = resolveFilePathInfo({
    rawPath: "/Users/example/.config/skills/paseo/SKILL.md",
    workspaceRoot: wsRoot,
    mode: "relative",
  });
  assert.equal(extInfo.isExternal, true);
  assert.equal(extInfo.relativePath, null);
  assert.equal(extInfo.displayPath, "~/.config/skills/paseo/SKILL.md");
  assert.equal(extInfo.modeUsed, "tilde");

  // Root-level file inside workspace keeps unambiguous tilde path by default
  const rootFile = resolveFilePathInfo({
    rawPath: "VAULT.md",
    workspaceRoot: wsRoot,
    mode: "tilde",
  });
  assert.equal(
    rootFile.displayPath,
    "~/workspace/workspace-hub/knowledge-vault/VAULT.md",
  );

  // Windows paths normalize cleanly
  const winSampleFile = ["C:", "Users", "example", "repo", "main.ts"].join("\\");
  const winSampleRoot = ["C:", "Users", "example", "repo"].join("\\");
  assert.equal(inferHomeDirFromPath(winSampleFile), "C:/Users/example");
  const winInfo = resolveFilePathInfo({
    rawPath: "src\\app.ts",
    workspaceRoot: winSampleRoot,
    mode: "absolute",
  });
  assert.equal(winInfo.displayPath, "C:/Users/example/repo/src/app.ts");
  assert.equal(winInfo.segments[0]?.label, "C:");

  assert.equal(cycleFilePathDisplayMode("tilde"), "relative");
  assert.equal(cycleFilePathDisplayMode("relative"), "absolute");
  assert.equal(cycleFilePathDisplayMode("absolute"), "tilde");
  assert.equal(formatModeBadgeLabel("tilde"), "~/");
  assert.equal(formatModeBadgeLabel("relative"), "./");
  assert.equal(formatModeBadgeLabel("absolute"), "/");
});

test("2. collapseBreadcrumbSegmentsForWidth keeps root anchor and deepest parents + filename on narrow panes", () => {
  const info = resolveFilePathInfo({
    rawPath: "02 - Initiatives/2026-11-20-alpha/notes/00-workbench.md",
    workspaceRoot: "/Users/example/workspace/workspace-hub/knowledge-vault",
    mode: "tilde",
  });

  // Wide pane shows every segment
  const wide = collapseBreadcrumbSegmentsForWidth(info.segments, estimateBreadcrumbMaxChars(1100));
  assert.equal(wide.length, info.segments.length);
  assert.equal(wide.some((s) => s.isEllipsis), false);

  // Narrow pane collapses middle ancestors into one `…` while keeping `~` and filename
  const narrow = collapseBreadcrumbSegmentsForWidth(info.segments, estimateBreadcrumbMaxChars(340));
  assert.equal(narrow[0]?.label, "~");
  assert.equal(narrow[1]?.isEllipsis, true);
  assert.equal(narrow[1]?.label, "…");
  assert.ok((narrow[1]?.collapsedLabels?.length ?? 0) >= 2);
  assert.equal(narrow[narrow.length - 1]?.label, "00-workbench.md");
  assert.equal(narrow[narrow.length - 1]?.isFile, true);
});

test("3. File path bar mounts beneath file-panel-bar for Markdown & code split panes, stays 0-write on rescan, and handles clicks", async () => {
  const { doc, win, makeEl, writtenTexts, getMutationCount, resetMutationCount } = makeMiniDom(760);
  const g = globalThis as Record<string, unknown>;
  const prevWin = g.window;
  const prevDoc = g.document;
  g.window = win;
  g.document = doc;

  const wsRoot = "/Users/example/workspace/workspace-hub/2026-11-08 Meta harness";

  // Build split layout: Pane 1 = Markdown file, Pane 2 = TypeScript file
  const buildFilePane = (relPath: string, baseName: string, isMd: boolean) => {
    const pane = makeEl("div");
    const tabsRow = makeEl("div");
    tabsRow.setAttribute("data-testid", "workspace-tabs-row");
    const tab = makeEl("div", baseName);
    tab.setAttribute("data-testid", `workspace-tab-file_${relPath}`);
    tab.setAttribute("aria-selected", "true");
    tabsRow.appendChild(tab);

    const chrome = makeEl("div");
    const bar = makeEl("div");
    bar.setAttribute("data-testid", "file-panel-bar");
    const row = makeEl("div");
    row.appendChild(makeEl("div", "11.7 KB 153 lines"));
    bar.appendChild(row);
    chrome.appendChild(bar);

    pane.appendChild(tabsRow);
    pane.appendChild(chrome);
    if (isMd) {
      const preview = makeEl("div");
      preview.setAttribute("data-testid", "markdown-preview-frame");
      pane.appendChild(preview);
    }
    doc.body.appendChild(pane);
    return { pane, chrome, bar };
  };

  const mdPane = buildFilePane("02 - Initiatives/00-workbench.md", "00-workbench.md", true);
  const tsPane = buildFilePane("client/file-path-bar-web.ts", "file-path-bar-web.ts", false);

  const finderCalls: Array<{ filePath: string; target: string }> = [];
  const cleanup = installMarkdownDocCopy({
    getLocale: () => "en",
    getActiveWorkspaceId: () => "wks_test",
    getWorkspaceRoot: () => wsRoot,
    revealFileInFinder: async ({ filePath, target }) => {
      finderCalls.push({ filePath, target });
      return { ok: true, resolvedPath: filePath };
    },
  });

  try {
    const status = getFilePathBarStatus(doc);
    assert.equal(status.mountedBarsCount, 2, "mounts on both Markdown and TypeScript file panes");

    const mdPathBar = mdPane.chrome.querySelector(`[data-testid="${FILE_PATH_BAR_TESTID}"]`);
    const tsPathBar = tsPane.chrome.querySelector(`[data-testid="${FILE_PATH_BAR_TESTID}"]`);
    assert.ok(mdPathBar, "Markdown pane receives file path bar inside w.chrome");
    assert.ok(tsPathBar, "TypeScript pane receives file path bar inside w.chrome");
    assert.equal(mdPathBar.getAttribute("data-paseo-finder-injected"), "true");
    assert.equal(mdPathBar.getAttribute("data-markdown-copy-ignore"), "true");
    assert.equal(
      mdPathBar.getAttribute("data-display-path"),
      "~/workspace/workspace-hub/2026-11-08 Meta harness/02 - Initiatives/00-workbench.md",
    );
    assert.equal(
      tsPathBar.getAttribute("data-display-path"),
      "~/workspace/workspace-hub/2026-11-08 Meta harness/client/file-path-bar-web.ts",
    );

    // Steady-state rescan must execute 0 DOM writes inside path bar (memoized by data-paseo-path-sig)
    resetMutationCount();
    scanAndMountMarkdownDocCopy(doc, win);
    // Note: style/copy/reveal buttons may check attributes without mutating when unchanged
    assert.equal(getMutationCount(), 0, "steady-state rescan performs zero DOM writes");

    // Click parent folder segment (`02 - Initiatives`) -> opens folder in Finder
    const folderSeg = mdPathBar
      .querySelectorAll(".paseo-finder-path-seg")
      .find((el: any) => el.textContent === "02 - Initiatives");
    assert.ok(folderSeg, "parent folder breadcrumb segment rendered");
    folderSeg.listeners.get("click")?.[0]?.({ preventDefault() {}, stopPropagation() {}, shiftKey: false, altKey: false });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(finderCalls.length, 1);
    assert.equal(finderCalls[0]?.target, "finder-folder");
    assert.equal(finderCalls[0]?.filePath, `${wsRoot}/02 - Initiatives`);

    // Click mode toggle button (`~/` -> `./` relative) -> updates both mounted panes live
    const modeBtn = mdPathBar.querySelector(`[data-testid="${FILE_PATH_MODE_BTN_TESTID}"]`);
    assert.ok(modeBtn);
    assert.equal(modeBtn.textContent, "~/");
    modeBtn.listeners.get("click")?.[0]?.({ preventDefault() {}, stopPropagation() {} });
    assert.equal(mdPathBar.getAttribute("data-display-path"), "02 - Initiatives/00-workbench.md");
    assert.equal(tsPathBar.getAttribute("data-display-path"), "client/file-path-bar-web.ts");
    assert.equal(
      mdPathBar.querySelector(`[data-testid="${FILE_PATH_MODE_BTN_TESTID}"]`)?.textContent,
      "./",
    );

    // Click copy icon -> copies displayed path; Option+Click copies full absolute path
    const copyBtn = mdPathBar.querySelector(`[data-testid="${FILE_PATH_COPY_BTN_TESTID}"]`);
    assert.ok(copyBtn);
    copyBtn.listeners.get("click")?.[0]?.({ preventDefault() {}, stopPropagation() {}, shiftKey: false, altKey: false });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(writtenTexts[writtenTexts.length - 1], "02 - Initiatives/00-workbench.md");

    copyBtn.listeners.get("click")?.[0]?.({ preventDefault() {}, stopPropagation() {}, shiftKey: false, altKey: true });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(writtenTexts[writtenTexts.length - 1], `${wsRoot}/02 - Initiatives/00-workbench.md`);

    // Programmatic helper copies active path cleanly
    const copiedRes = await copyActiveFilePathFromBars({ doc, win, modeOverride: "absolute" });
    assert.equal(copiedRes.ok, true);
    assert.equal(copiedRes.path, `${wsRoot}/02 - Initiatives/00-workbench.md`);

    // Disabling preference unmounts path bars cleanly; re-enabling mounts again
    syncFilePathBarPreferences({ enabled: false }, win.localStorage);
    assert.equal(doc.querySelectorAll(`[data-testid="${FILE_PATH_BAR_TESTID}"]`).length, 0);
    resetFilePathBarPreferences(win.localStorage);
    assert.equal(doc.querySelectorAll(`[data-testid="${FILE_PATH_BAR_TESTID}"]`).length, 2);

    // Settings schema defaults & self-test
    const parsed = pluginSettings.schema.parse({});
    assert.equal(parsed.enableFilePathBar, true);
    assert.equal(parsed.filePathDisplayMode, "tilde");
    assert.equal(runFilePathBarSelfTest().ok, true);
  } finally {
    cleanup();
    assert.equal(doc.querySelectorAll(`[data-testid="${FILE_PATH_BAR_TESTID}"]`).length, 0);
    assert.equal(g.__paseoFinderFilePathBar, undefined);
    g.window = prevWin;
    g.document = prevDoc;
  }
});
