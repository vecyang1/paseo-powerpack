import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  computeBreakoutGeometry,
  computeChartFingerprint,
  computeColumnDropTarget,
  computeColumnResizeDelta,
  computeHandleDragWidth,
  computeHorizontalDragAutoScrollDelta,
  computeSmartColumnAutoWidth,
  computeWideTargetWidth,
  invertColumnOrder,
  pruneChartLayoutMap,
  scaleColumnWidthsProportionally,
} from "../shared/chart-width-math";
import {
  composeColumnOrders,
  moveColumnOrder,
  parseMarkdownTables,
  reorderMarkdownTableInDocument,
} from "../shared/table-ast-utils";
import { extractDomTableAsMarkdown } from "../client/smart-copy-web";
import {
  CHART_WIDTH_LAYOUTS_STORAGE_KEY,
  TABLE_TOOLBAR_OFFSET_PX,
  clearSavedChartLayouts,
  getChartWidthStatus,
  getSavedChartLayout,
  installChartWidthEnhancer,
  loadSavedChartLayouts,
  readChartWidthPreferences,
  reorderDomTableColumns,
  runChartWidthSelfTest,
  scanAndEnhanceChartWidths,
  syncChartWidthPreferences,
  upsertSavedChartLayout,
} from "../client/chart-width-web";
import { handleReorderMarkdownTable } from "../server/handlers";
import { pluginSettings } from "../shared/contracts";

function makeMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
  };
}

interface FakeEl {
  tagName: string;
  className: string;
  id: string;
  textContent: string;
  attributes: Map<string, string>;
  children: FakeEl[];
  parentElement: FakeEl | null;
  parentNode: FakeEl | null;
  ownerDocument: FakeDoc;
  style: Record<string, string> & {
    setProperty: (k: string, v: string) => void;
    removeProperty: (k: string) => void;
    getPropertyValue: (k: string) => string;
  };
  listeners: Map<string, Array<(ev: unknown) => void>>;
  setAttribute: (k: string, v: string) => void;
  getAttribute: (k: string) => string | null;
  hasAttribute: (k: string) => boolean;
  removeAttribute: (k: string) => void;
  appendChild: (child: FakeEl) => FakeEl;
  insertBefore: (child: FakeEl, ref: FakeEl | null) => FakeEl;
  remove: () => void;
  addEventListener: (ev: string, fn: (e: unknown) => void) => void;
  removeEventListener: (ev: string, fn: (e: unknown) => void) => void;
  closest: (sel: string) => FakeEl | null;
  querySelector: (sel: string) => FakeEl | null;
  querySelectorAll: (sel: string) => FakeEl[];
  getBoundingClientRect: () => { left: number; right: number; top: number; bottom: number; width: number; height: number };
  firstChild: FakeEl | null;
  offsetHeight: number;
  offsetTop: number;
  type?: string;
  title?: string;
}

interface FakeDoc {
  head: FakeEl;
  body: FakeEl;
  documentElement: FakeEl;
  defaultView: unknown;
  createElement: (tag: string) => FakeEl;
  getElementById: (id: string) => FakeEl | null;
  querySelectorAll: (sel: string) => FakeEl[];
  querySelector: (sel: string) => FakeEl | null;
}

function createFakeDom(viewportWidth = 1440) {
  const doc: FakeDoc = {
    head: null as unknown as FakeEl,
    body: null as unknown as FakeEl,
    documentElement: null as unknown as FakeEl,
    defaultView: null,
    createElement(tag: string) {
      return makeEl(tag);
    },
    getElementById(id: string) {
      return walkFind(doc.documentElement, (el) => el.id === id);
    },
    querySelectorAll(sel: string) {
      return matchSelectorAll(doc.documentElement, sel);
    },
    querySelector(sel: string) {
      return matchSelectorAll(doc.documentElement, sel)[0] ?? null;
    },
  };

  function makeEl(tag: string): FakeEl {
    const attrs = new Map<string, string>();
    const styleProps = new Map<string, string>();
    const styleObj: FakeEl["style"] = {
      setProperty(k: string, v: string) {
        styleProps.set(k, v);
      },
      removeProperty(k: string) {
        styleProps.delete(k);
      },
      getPropertyValue(k: string) {
        return styleProps.get(k) ?? "";
      },
    } as FakeEl["style"];

    const el: FakeEl & { childNodes?: unknown[] } = {
      tagName: tag.toUpperCase(),
      className: "",
      id: "",
      textContent: "",
      attributes: attrs,
      children: [],
      parentElement: null,
      parentNode: null,
      ownerDocument: doc,
      style: styleObj,
      listeners: new Map(),
      offsetHeight: 160,
      offsetTop: 0,
      get childNodes() {
        const nodes: unknown[] = [];
        if (el.textContent) {
          nodes.push({ nodeType: 3, nodeValue: el.textContent });
        }
        return [...nodes, ...el.children];
      },
      get firstChild() {
        return el.children[0] ?? null;
      },
      setAttribute(k: string, v: string) {
        attrs.set(k, String(v));
        if (k === "id") el.id = String(v);
        if (k === "class") el.className = String(v);
      },
      getAttribute(k: string) {
        if (k === "id") return el.id || null;
        if (k === "class") return el.className || null;
        return attrs.get(k) ?? null;
      },
      hasAttribute(k: string) {
        return attrs.has(k);
      },
      removeAttribute(k: string) {
        attrs.delete(k);
      },
      appendChild(child: FakeEl) {
        if (child.parentElement) child.remove();
        child.parentElement = el;
        child.parentNode = el;
        el.children.push(child);
        return child;
      },
      insertBefore(child: FakeEl, ref: FakeEl | null) {
        if (child.parentElement) child.remove();
        child.parentElement = el;
        child.parentNode = el;
        const idx = ref ? el.children.indexOf(ref) : -1;
        if (idx >= 0) el.children.splice(idx, 0, child);
        else el.children.push(child);
        return child;
      },
      remove() {
        if (!el.parentElement) return;
        const idx = el.parentElement.children.indexOf(el);
        if (idx >= 0) el.parentElement.children.splice(idx, 1);
        el.parentElement = null;
        el.parentNode = null;
      },
      addEventListener(ev: string, fn: (e: unknown) => void) {
        const list = el.listeners.get(ev) ?? [];
        list.push(fn);
        el.listeners.set(ev, list);
      },
      removeEventListener(ev: string, fn: (e: unknown) => void) {
        const list = el.listeners.get(ev);
        if (!list) return;
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      },
      closest(sel: string) {
        let cur: FakeEl | null = el;
        while (cur) {
          if (matchesSimple(cur, sel)) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      querySelector(sel: string) {
        return matchSelectorAll(el, sel)[0] ?? null;
      },
      querySelectorAll(sel: string) {
        return matchSelectorAll(el, sel);
      },
      getBoundingClientRect() {
        const customW = Number.parseFloat(styleProps.get("width") || "");
        const width = Number.isFinite(customW) && customW > 0
          ? customW
          : el.className.includes("enrm-text")
            ? 800
            : el.tagName === "TH"
              ? 120
              : 600;
        let left = el.className.includes("enrm-text") ? Math.round((viewportWidth - 800) / 2) : 320;
        if (el.tagName === "TH" && el.parentElement) {
          const thSiblings = el.parentElement.children.filter((c) => c.tagName === "TH" || c.tagName === "TD");
          const idx = Math.max(0, thSiblings.indexOf(el));
          left = 320 + idx * 120;
        }
        return { left, right: left + width, top: 0, bottom: 160, width, height: 160 };
      },
    };
    return el;
  }

  function matchesSimple(el: FakeEl, rawSel: string): boolean {
    for (const part of rawSel.split(",").map((s) => s.trim()).filter(Boolean)) {
      const tokens = part.split(/\s+/);
      const last = tokens[tokens.length - 1] ?? "";
      if (!matchAtom(el, last)) continue;
      if (tokens.length === 1) return true;
      // Check ancestor chain for remaining tokens
      let cur = el.parentElement;
      let ti = tokens.length - 2;
      let matched = false;
      while (cur && ti >= 0) {
        if (tokens[ti] === ">") {
          ti--;
          continue;
        }
        if (matchAtom(cur, tokens[ti]!)) {
          ti--;
          if (ti < 0) {
            matched = true;
            break;
          }
        }
        cur = cur.parentElement;
      }
      if (matched) return true;
    }
    return false;
  }

  function matchAtom(el: FakeEl, atom: string): boolean {
    if (atom === ":scope") return true;
    const clean = atom.replace(/^:scope\s*>\s*/, "");
    if (clean === ".enrm-text") return el.className.split(/\s+/).includes("enrm-text");
    if (clean.startsWith(".")) {
      const cls = clean.slice(1).split("[")[0]!;
      if (!el.className.split(/\s+/).includes(cls)) return false;
      if (!clean.includes("[")) return true;
    }
    if (clean === '[data-testid="mermaid-viewport"]') {
      return el.getAttribute("data-testid") === "mermaid-viewport";
    }
    if (clean === '[data-testid="mermaid-settings-result"]') {
      return el.getAttribute("data-testid") === "mermaid-settings-result";
    }
    if (clean === '[data-testid="markdown-preview-frame"]') {
      return el.getAttribute("data-testid") === "markdown-preview-frame";
    }
    const attrEq = clean.match(/\[([^=\]]+)="([^"]+)"\]/);
    if (attrEq) {
      const tagPart = clean.split("[")[0]?.split(".")[0]?.trim();
      if (tagPart && el.tagName.toLowerCase() !== tagPart.toLowerCase()) return false;
      return el.getAttribute(attrEq[1]!) === attrEq[2];
    }
    const attrHas = clean.match(/^\[([^=\]]+)\]$/);
    if (attrHas) return el.hasAttribute(attrHas[1]!);
    if (clean === '[data-testid^="settings-"]') {
      return (el.getAttribute("data-testid") ?? "").startsWith("settings-");
    }
    return el.tagName.toLowerCase() === clean.toLowerCase();
  }

  function walkFind(root: FakeEl, pred: (el: FakeEl) => boolean): FakeEl | null {
    for (const ch of root.children) {
      if (pred(ch)) return ch;
      const hit = walkFind(ch, pred);
      if (hit) return hit;
    }
    return null;
  }

  function matchSelectorAll(root: FakeEl, sel: string): FakeEl[] {
    const out: FakeEl[] = [];
    const parts = sel.split(",").map((s) => s.trim()).filter(Boolean);
    const visit = (node: FakeEl) => {
      for (const ch of node.children) {
        for (const p of parts) {
          if (p.startsWith(":scope > ")) {
            const sub = p.slice(":scope > ".length);
            if (ch.parentElement === root && matchAtom(ch, sub)) {
              out.push(ch);
              break;
            }
          } else if (matchesSimple(ch, p)) {
            out.push(ch);
            break;
          }
        }
        visit(ch);
      }
    };
    visit(root);
    return out;
  }

  doc.documentElement = makeEl("html");
  doc.head = makeEl("head");
  doc.body = makeEl("body");
  doc.documentElement.appendChild(doc.head);
  doc.documentElement.appendChild(doc.body);

  const storage = makeMemoryStorage();
  const winListeners = new Map<string, Array<(ev: unknown) => void>>();
  const win = {
    innerWidth: viewportWidth,
    localStorage: storage,
    document: doc,
    addEventListener(ev: string, fn: (e: unknown) => void) {
      const list = winListeners.get(ev) ?? [];
      list.push(fn);
      winListeners.set(ev, list);
    },
    removeEventListener(ev: string, fn: (e: unknown) => void) {
      const list = winListeners.get(ev);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    fire(ev: string, payload: unknown) {
      for (const fn of [...(winListeners.get(ev) ?? [])]) {
        fn(payload);
      }
    },
    dispatchEvent() {
      return true;
    },
    requestAnimationFrame(cb: () => void) {
      cb();
      return 1;
    },
    cancelAnimationFrame() {},
    getComputedStyle(el: FakeEl) {
      return {
        opacity: el.style.getPropertyValue("opacity") || "1",
        overflowY: "visible",
        backgroundColor: "#ffffff",
      };
    },
  };
  doc.defaultView = win;
  return { doc, win, storage, makeEl };
}

test("1. Chart fingerprint stability across whitespace variations", () => {
  const fp1 = computeChartFingerprint("table", "Rank|Item|Sales|Revenue|Link", 5);
  const fp2 = computeChartFingerprint("table", "Rank |  Item\n| Sales | Revenue | Link ", 5);
  const fpOther = computeChartFingerprint("table", "Rank|Country|Orders", 3);
  assert.equal(fp1, fp2);
  assert.notEqual(fp1, fpOther);
  assert.ok(fp1.startsWith("table:5:"));

  const m1 = computeChartFingerprint("mermaid", "flowchart TD\n  A --> B");
  const m2 = computeChartFingerprint("mermaid", "flowchart TD   A --> B");
  assert.equal(m1, m2);
  assert.ok(m1.startsWith("mermaid:"));
});

test("2. Breakout geometry: centered shrink, symmetric wide expansion, asymmetric pane, narrow mobile scroll", () => {
  // Shrink narrower than reading column
  const shrunk = computeBreakoutGeometry({
    desiredWidthPx: 540,
    columnWidthPx: 820,
    paneLeftPx: 260,
    paneRightPx: 1440,
    colLeftPx: 440,
    colRightPx: 1260,
  });
  assert.equal(shrunk.centered, true);
  assert.equal(shrunk.frameWidthPx, 540);
  assert.equal(shrunk.overflowsPane, false);

  // Symmetric expansion into empty margins (like Notion wide block)
  const wide = computeBreakoutGeometry({
    desiredWidthPx: 1100,
    columnWidthPx: 820,
    paneLeftPx: 260,
    paneRightPx: 1440,
    colLeftPx: 440,
    colRightPx: 1260,
  });
  assert.equal(wide.centered, false);
  assert.equal(wide.frameWidthPx, 1100);
  assert.equal(wide.marginLeftPx, -140);
  assert.equal(wide.marginRightPx, -140);
  assert.equal(wide.overflowsPane, false);

  // Asymmetric gutter: left has 30px, right has 300px -> shifts remainder onto right
  const asym = computeBreakoutGeometry({
    desiredWidthPx: 1000,
    columnWidthPx: 800,
    paneLeftPx: 100,
    paneRightPx: 1262,
    colLeftPx: 142,
    colRightPx: 942,
    gutterPaddingPx: 12,
  });
  assert.equal(asym.frameWidthPx, 1000);
  assert.equal(asym.marginLeftPx, -30);
  assert.equal(asym.marginRightPx, -170);

  // Narrow split pane or mobile: frame clamps to pane, innerWidth stays readable for horizontal scroll
  const narrow = computeBreakoutGeometry({
    desiredWidthPx: 900,
    columnWidthPx: 500,
    paneLeftPx: 260,
    paneRightPx: 784,
    colLeftPx: 272,
    colRightPx: 772,
    gutterPaddingPx: 12,
  });
  assert.equal(narrow.frameWidthPx, 500);
  assert.equal(narrow.innerWidthPx, 900);
  assert.equal(narrow.overflowsPane, true);
});

test("3. Drag handle multiplier & column delta math match Notion pointer tracking", () => {
  // Symmetric margins allow 2x expansion so dragged edge tracks cursor 1:1
  const draggedRight = computeHandleDragWidth({
    startWidthPx: 820,
    side: "right",
    deltaX: 80,
    columnWidthPx: 820,
    availLeftGutterPx: 160,
    availRightGutterPx: 160,
  });
  assert.equal(draggedRight, 980);

  const draggedLeft = computeHandleDragWidth({
    startWidthPx: 820,
    side: "left",
    deltaX: -80,
    columnWidthPx: 820,
    availLeftGutterPx: 160,
    availRightGutterPx: 160,
  });
  assert.equal(draggedLeft, 980);

  // Narrow pane (no gutter) uses 1x multiplier
  const narrowDrag = computeHandleDragWidth({
    startWidthPx: 500,
    side: "right",
    deltaX: 80,
    columnWidthPx: 500,
    availLeftGutterPx: 0,
    availRightGutterPx: 0,
  });
  assert.equal(narrowDrag, 580);

  // Column delta & proportional scaling
  const colRes = computeColumnResizeDelta({
    colWidthsPx: [60, 220, 90, 90, 120],
    colIndex: 1,
    deltaX: 45,
  });
  assert.deepEqual(colRes.nextColWidthsPx, [60, 265, 90, 90, 120]);
  assert.equal(colRes.nextTotalWidthPx, 625);

  const clampedCol = computeColumnResizeDelta({
    colWidthsPx: [60, 120],
    colIndex: 0,
    deltaX: -200,
  });
  assert.equal(clampedCol.nextColWidthsPx[0], 44);

  const scaled = scaleColumnWidthsProportionally([100, 200, 100], 800);
  assert.equal(scaled.reduce((a, b) => a + b, 0), 800);
  assert.equal(scaled[1], 400);

  assert.ok(computeWideTargetWidth({ columnWidthPx: 800, paneWidthPx: 1200 }) >= 1100);
  assert.ok(computeSmartColumnAutoWidth({ headerTextLength: 4, maxCellTextLength: 10 }) >= 56);
});

test("4. LRU pruning & pluginSettings schema defaults", () => {
  const raw: Record<string, any> = {};
  for (let i = 0; i < 10; i++) {
    raw[`id-${i}`] = {
      id: `id-${i}`,
      kind: "table",
      widthMode: "custom",
      blockWidthPx: 900 + i,
      updatedAt: new Date(1_700_000_000_000 + i * 1000).toISOString(),
    };
  }
  const pruned = pruneChartLayoutMap(raw, 4);
  assert.equal(Object.keys(pruned).length, 4);
  assert.ok("id-9" in pruned && "id-6" in pruned);
  assert.ok(!("id-0" in pruned));

  const parsed = pluginSettings.schema.parse({});
  assert.equal(parsed.enableChartWidthResize, true);
  assert.equal(parsed.antiCrushWideTables, true);
  assert.equal(parsed.defaultChartWidthMode, "auto");
});

test("5. DOM enhancer mounts handles on chat/preview tables & Mermaid viewports, skips Settings, and persists", () => {
  const { doc, win, storage, makeEl } = createFakeDom(1440);
  const g = globalThis as Record<string, unknown>;
  const savedWin = g.window;
  const savedDoc = g.document;
  g.window = win;
  g.document = doc;

  try {
    // Chat table (5 columns like user screenshot)
    const chatRoot = makeEl("div");
    chatRoot.className = "enrm-text";
    const wrapper = makeEl("div");
    const table = makeEl("table");
    const thead = makeEl("thead");
    const tr = makeEl("tr");
    for (const h of ["排名", "历史订单品名", "销量", "销售额", "前台商品直达"]) {
      const th = makeEl("th");
      th.textContent = h;
      tr.appendChild(th);
    }
    thead.appendChild(tr);
    const tbody = makeEl("tbody");
    const btr = makeEl("tr");
    const td1 = makeEl("td");
    td1.textContent = "1";
    const td2 = makeEl("td");
    td2.textContent = "Aluminum Alloy Heel Cleat";
    const td3 = makeEl("td");
    td3.textContent = "231 件";
    const td4 = makeEl("td");
    td4.textContent = "$11,090";
    const td5 = makeEl("td");
    const link = makeEl("a");
    link.textContent = "查看商品页";
    td5.appendChild(link);
    for (const td of [td1, td2, td3, td4, td5]) btr.appendChild(td);
    tbody.appendChild(btr);
    table.appendChild(thead);
    table.appendChild(tbody);
    wrapper.appendChild(table);
    chatRoot.appendChild(wrapper);
    doc.body.appendChild(chatRoot);

    // Mermaid viewport in chat
    const mermaid = makeEl("div");
    mermaid.setAttribute("data-testid", "mermaid-viewport");
    mermaid.textContent = "flowchart TD\nA-->B";
    chatRoot.appendChild(mermaid);

    // Settings preview mermaid (MUST be excluded)
    const settingsResult = makeEl("div");
    settingsResult.setAttribute("data-testid", "mermaid-settings-result");
    const settingsMermaid = makeEl("div");
    settingsMermaid.setAttribute("data-testid", "mermaid-viewport");
    settingsResult.appendChild(settingsMermaid);
    doc.body.appendChild(settingsResult);

    const cleanup = installChartWidthEnhancer({ getLocale: () => "zh-CN" });
    try {
      const res = scanAndEnhanceChartWidths(doc as unknown as ParentNode);
      assert.equal(res.tablesEnhanced, 1);
      assert.equal(res.mermaidsEnhanced, 1);

      assert.equal(table.getAttribute("data-paseo-table-anti-crush"), "true");
      assert.equal(link.getAttribute("data-paseo-short-link"), "true");

      const colHandles = table.querySelectorAll(".paseo-chart-col-handle");
      assert.equal(colHandles.length, 5, "all 5 header columns receive resize dividers");
      for (const h of colHandles) {
        assert.equal(h.getAttribute("data-markdown-copy-ignore"), "true");
      }

      const tableEdges = wrapper.querySelectorAll(".paseo-chart-edge-handle");
      assert.equal(tableEdges.length, 2, "table gets left & right drag pills");

      const mermaidEdges = mermaid.querySelectorAll(".paseo-chart-edge-handle");
      const mermaidBottom = mermaid.querySelectorAll(".paseo-chart-bottom-handle");
      assert.equal(mermaidEdges.length, 2, "mermaid gets left & right drag pills");
      assert.equal(mermaidBottom.length, 1, "mermaid gets bottom height drag pill");

      assert.equal(
        settingsMermaid.querySelectorAll('[data-paseo-chart-ui="true"]').length,
        0,
        "Settings preview Mermaid must remain untouched",
      );

      // Persist & reload layout
      const chartId = wrapper.getAttribute("data-paseo-chart-id")!;
      upsertSavedChartLayout(
        {
          id: chartId,
          kind: "table",
          widthMode: "custom",
          blockWidthPx: 1080,
          colWidthsPx: [64, 320, 96, 120, 180],
          updatedAt: new Date().toISOString(),
        },
        storage,
      );
      assert.equal(getSavedChartLayout(chartId, storage)?.blockWidthPx, 1080);
      assert.ok(storage.getItem(CHART_WIDTH_LAYOUTS_STORAGE_KEY)?.includes("1080"));
      assert.equal(Object.keys(loadSavedChartLayouts(storage)).length, 1);

      const selfTest = runChartWidthSelfTest();
      assert.equal(selfTest.ok, true, selfTest.summary);

      const cleared = clearSavedChartLayouts(doc as unknown as Document, storage);
      assert.equal(cleared, 1);
      assert.equal(getSavedChartLayout(chartId, storage), null);

      syncChartWidthPreferences({ enabled: false }, storage);
      assert.equal(readChartWidthPreferences(storage).enabled, false);
      assert.equal(wrapper.querySelectorAll('[data-paseo-chart-ui="true"]').length, 0);

      syncChartWidthPreferences({ enabled: true, antiCrushWideTables: true, defaultWidthMode: "auto" }, storage);
      assert.ok(getChartWidthStatus().preferences.enabled);
    } finally {
      cleanup();
    }
  } finally {
    g.window = savedWin;
    g.document = savedDoc;
  }
});

test("6. Column drop target math, composition, inversion & AST Markdown preservation", () => {
  const rects = [
    { left: 0, right: 100 },
    { left: 100, right: 200 },
    { left: 200, right: 300 },
    { left: 300, right: 400 },
  ];

  // Dragging col 1 within its own boundaries is a no-op
  assert.equal(computeColumnDropTarget({ colRects: rects, fromIndex: 1, pointerX: 120 }).changed, false);
  assert.equal(computeColumnDropTarget({ colRects: rects, fromIndex: 1, pointerX: 230 }).changed, false);

  // Dragging col 1 left before col 0
  const leftDrop = computeColumnDropTarget({ colRects: rects, fromIndex: 1, pointerX: 20 });
  assert.equal(leftDrop.changed, true);
  assert.equal(leftDrop.toIndex, 0);
  assert.equal(leftDrop.indicatorLeftPx, 0);

  // Dragging col 1 right past col 3 midpoint
  const rightDrop = computeColumnDropTarget({ colRects: rects, fromIndex: 1, pointerX: 380 });
  assert.equal(rightDrop.changed, true);
  assert.equal(rightDrop.toIndex, 3);
  assert.equal(rightDrop.indicatorLeftPx, 400);

  // Sequential permutation compose & invert round-trip
  const step1 = moveColumnOrder(4, 0, 2); // [1, 2, 0, 3]
  const step2 = moveColumnOrder(4, 3, 1); // [0, 3, 1, 2]
  const composed = composeColumnOrders(step1, step2); // [1, 3, 2, 0]
  assert.deepEqual(composed, [1, 3, 2, 0]);
  const inv = invertColumnOrder(composed);
  assert.deepEqual(composeColumnOrders(composed, inv), [0, 1, 2, 3]);

  // AST table scanner skips front-matter & code fences, preserves alignments, escaped pipes & inline code
  const docMd = [
    "---",
    "title: Test",
    "---",
    "",
    "```md",
    "| Fake | Fence |",
    "| --- | --- |",
    "| 0 | 1 |",
    "```",
    "",
    "> | Col A | Col B | Col C |",
    "> | :--- | :---: | ---: |",
    "> | `x | y` | a\\|b | 42 |",
    "",
  ].join("\n");

  const tables = parseMarkdownTables(docMd);
  assert.equal(tables.length, 1);
  const reordered = reorderMarkdownTableInDocument(docMd, {
    columnOrder: [2, 0, 1],
    expectedHeaders: ["Col A", "Col B", "Col C"],
  });
  assert.equal(reordered.ok, true);
  if (reordered.ok) {
    assert.equal(reordered.changed, true);
    assert.deepEqual(reordered.nextHeaders, ["Col C", "Col A", "Col B"]);
    assert.ok(reordered.updatedMarkdown.includes("> | Col C | Col A | Col B |"));
    assert.ok(reordered.updatedMarkdown.includes("> | ---: | :--- | :---: |"));
    assert.ok(reordered.updatedMarkdown.includes("> | 42 | `x | y` | a\\|b |"));
    assert.ok(reordered.updatedMarkdown.includes("| Fake | Fence |"), "code fence untouched");
  }
});

test("7. Pointer drag-and-drop reorders DOM columns, syncs colgroup widths, persists & resets, and writes back preview .md files", async () => {
  const { doc, win, storage, makeEl } = createFakeDom(1440);
  const g = globalThis as Record<string, unknown>;
  const savedWin = g.window;
  const savedDoc = g.document;
  g.window = win;
  g.document = doc;

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-table-reorder-"));
  const mdFile = path.join(tempDir, "flights.md");
  fs.writeFileSync(
    mdFile,
    [
      "# Flights",
      "",
      "| Route | Nov | Dec | Carrier |",
      "| :--- | :---: | ---: | --- |",
      "| BKK | 1519 | 2799 | SC |",
      "",
    ].join("\n"),
    "utf8",
  );

  try {
    // A. Chat table drag-and-drop + persistence across DOM re-mount + Reset
    const buildChatTable = () => {
      const chatRoot = makeEl("div");
      chatRoot.className = "enrm-text";
      const wrapper = makeEl("div");
      const table = makeEl("table");
      const thead = makeEl("thead");
      const htr = makeEl("tr");
      for (const h of ["Route", "Nov", "Dec", "Carrier"]) {
        const th = makeEl("th");
        th.textContent = h;
        htr.appendChild(th);
      }
      thead.appendChild(htr);
      const tbody = makeEl("tbody");
      const btr = makeEl("tr");
      for (const v of ["BKK", "1519", "2799", "SC"]) {
        const td = makeEl("td");
        td.textContent = v;
        btr.appendChild(td);
      }
      tbody.appendChild(btr);
      table.appendChild(thead);
      table.appendChild(tbody);
      wrapper.appendChild(table);
      chatRoot.appendChild(wrapper);
      doc.body.appendChild(chatRoot);
      return { chatRoot, wrapper, table };
    };

    const previewCalls: Array<{ columnOrder: number[]; tableIndex: number }> = [];
    // Each writeback's promise, so the test awaits the disk write instead of guessing a delay
    // (a fixed 30 ms wait failed under the full suite's parallel load, 2026-11-18).
    const previewWrites: Array<Promise<unknown>> = [];
    const cleanup = installChartWidthEnhancer({
      getLocale: () => "en",
      onReorderPreviewTable: (ctx) => {
        const write = (async () => {
          previewCalls.push({ columnOrder: [...ctx.columnOrder], tableIndex: ctx.tableIndex });
          const out = await handleReorderMarkdownTable(
            {
              filePath: mdFile,
              workspaceRoot: tempDir,
              tableIndex: ctx.tableIndex,
              expectedHeaders: ctx.prevHeaders,
              firstRowCells: ctx.firstRowCells,
              columnOrder: ctx.columnOrder,
            },
            { workspaces: [] } as never,
          );
          return { ok: out.ok, changed: out.changed, resolvedPath: out.resolvedPath, message: out.message };
        })();
        previewWrites.push(write);
        return write;
      },
    });

    try {
      const { chatRoot, wrapper, table } = buildChatTable();
      scanAndEnhanceChartWidths(doc as unknown as ParentNode);

      const ths = table.querySelectorAll("thead tr th");
      assert.equal(ths.length, 4);
      assert.equal(ths[0]!.getAttribute("data-paseo-col-reorderable"), "true");

      // Fire real pointerdown -> pointermove -> pointerup dragging col 0 (left 320..440) right to col 2 (560..680)
      const fireOn = (el: FakeEl, evName: string, payload: unknown) => {
        for (const fn of [...(el.listeners.get(evName) ?? [])]) fn(payload);
      };
      const mkEvt = (clientX: number, target: FakeEl) => ({
        button: 0,
        clientX,
        clientY: 20,
        pointerId: 1,
        target,
        preventDefault() {},
        stopPropagation() {},
      });

      fireOn(ths[0]!, "pointerdown", mkEvt(360, ths[0]!));
      win.fire("pointermove", mkEvt(650, ths[0]!)); // past col 2 midpoint (620) -> moves col 0 to index 2
      win.fire("pointerup", mkEvt(650, ths[0]!));

      assert.deepEqual(
        table.querySelectorAll("thead tr th").map((h) => h.textContent),
        ["Nov", "Dec", "Route", "Carrier"],
      );
      assert.deepEqual(
        table.querySelectorAll("tbody tr td").map((d) => d.textContent),
        ["1519", "2799", "BKK", "SC"],
      );
      assert.equal(
        table.querySelectorAll("thead tr th").map((h) => h.querySelector(".paseo-chart-col-handle")?.getAttribute("data-col-index")).join(","),
        "0,1,2,3",
        "col resize handles keep sequential data-col-index after reorder",
      );

      const chartId = wrapper.getAttribute("data-paseo-chart-id")!;
      assert.deepEqual(getSavedChartLayout(chartId, storage)?.colOrder, [1, 2, 0, 3]);

      // Clicking a link inside TH or .paseo-chart-col-handle must NOT reorder columns
      const linkEl = makeEl("a");
      linkEl.textContent = "link";
      ths[0]!.appendChild(linkEl);
      fireOn(ths[0]!, "pointerdown", mkEvt(360, linkEl));
      win.fire("pointermove", mkEvt(750, linkEl));
      win.fire("pointerup", mkEvt(750, linkEl));
      assert.deepEqual(
        table.querySelectorAll("thead tr th").map((h) => h.textContent),
        ["Nov", "Dec", "Route", "Carrier"],
      );

      // Simulate chat virtualization remount (fresh table with original markdown order)
      chatRoot.remove();
      const remounted = buildChatTable();
      scanAndEnhanceChartWidths(doc as unknown as ParentNode);
      assert.deepEqual(
        remounted.table.querySelectorAll("thead tr th").map((h) => h.textContent),
        ["Nov", "Dec", "Route", "Carrier"],
        "persisted colOrder restores automatically on remount",
      );

      // Click toolbar Reset -> restores original column order
      const resetBtn = remounted.wrapper.querySelector('[data-chart-action="reset"]')!;
      fireOn(resetBtn, "click", { preventDefault() {}, stopPropagation() {} });
      assert.deepEqual(
        remounted.table.querySelectorAll("thead tr th").map((h) => h.textContent),
        ["Route", "Nov", "Dec", "Carrier"],
      );
      assert.equal(getSavedChartLayout(chartId, storage), null);

      // B. Markdown preview table drag-and-drop writes back to .md file via handleReorderMarkdownTable
      const previewFrame = makeEl("div");
      previewFrame.setAttribute("data-testid", "markdown-preview-frame");
      const pWrap = makeEl("div");
      const pTable = makeEl("table");
      const pThead = makeEl("thead");
      const pHtr = makeEl("tr");
      for (const h of ["Route", "Nov", "Dec", "Carrier"]) {
        const th = makeEl("th");
        th.textContent = h;
        pHtr.appendChild(th);
      }
      pThead.appendChild(pHtr);
      const pTbody = makeEl("tbody");
      const pBtr = makeEl("tr");
      for (const v of ["BKK", "1519", "2799", "SC"]) {
        const td = makeEl("td");
        td.textContent = v;
        pBtr.appendChild(td);
      }
      pTbody.appendChild(pBtr);
      pTable.appendChild(pThead);
      pTable.appendChild(pTbody);
      pWrap.appendChild(pTable);
      previewFrame.appendChild(pWrap);
      doc.body.appendChild(previewFrame);

      scanAndEnhanceChartWidths(doc as unknown as ParentNode);
      const pThs = pTable.querySelectorAll("thead tr th");
      fireOn(pThs[3]!, "pointerdown", mkEvt(740, pThs[3]!));
      win.fire("pointermove", mkEvt(460, pThs[3]!)); // drag col 3 (Carrier) before col 1 (Nov)
      win.fire("pointerup", mkEvt(460, pThs[3]!));

      // Wait for the writeback to be requested, then for its disk write to finish (bounded).
      for (const deadline = Date.now() + 5000; previewWrites.length === 0 && Date.now() < deadline; ) {
        await new Promise((r) => setTimeout(r, 5));
      }
      await Promise.all(previewWrites);
      assert.equal(previewCalls.length, 1);
      const diskMd = fs.readFileSync(mdFile, "utf8");
      assert.ok(diskMd.includes("| Route | Carrier | Nov | Dec |"), `expected reordered header in ${diskMd}`);
      assert.ok(diskMd.includes("| :--- | --- | :---: | ---: |"), "column alignments moved with columns");
      assert.ok(diskMd.includes("| BKK | SC | 1519 | 2799 |"), "body cells reordered on disk");

      // Missing file returns graceful ok:false without throwing
      const missingRes = await handleReorderMarkdownTable(
        { filePath: path.join(tempDir, "does-not-exist.md"), workspaceRoot: tempDir, columnOrder: [1, 0] },
        { workspaces: [] } as never,
      );
      assert.equal(missingRes.ok, false);
      assert.equal(missingRes.changed, false);
      assert.equal(reorderDomTableColumns(pTable as unknown as HTMLTableElement, [0, 1, 2, 3]), false);
    } finally {
      cleanup();
    }
  } finally {
    g.window = savedWin;
    g.document = savedDoc;
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("8. Markdown table toolbar lives strictly outside and above the table (never blocking cells)", () => {
  const { doc, win, makeEl } = createFakeDom(1440);
  const g = globalThis as Record<string, unknown>;
  const savedWin = g.window;
  const savedDoc = g.document;
  g.window = win;
  g.document = doc;

  try {
    const chatRoot = makeEl("div");
    chatRoot.className = "enrm-text";
    const wrapper = makeEl("div");
    wrapper.offsetHeight = 232; // wrapper includes top toolbar gutter
    const table = makeEl("table");
    table.offsetHeight = 200;
    table.getBoundingClientRect = () => ({ left: 320, right: 920, top: 32, bottom: 232, width: 600, height: 200 });
    wrapper.getBoundingClientRect = () => ({ left: 320, right: 920, top: 0, bottom: 232, width: 600, height: 232 });
    const thead = makeEl("thead");
    const htr = makeEl("tr");
    for (const h of ["库名", "本轮判决", "处理方式"]) {
      const th = makeEl("th");
      th.textContent = h;
      htr.appendChild(th);
    }
    thead.appendChild(htr);
    const tbody = makeEl("tbody");
    const btr = makeEl("tr");
    for (const v of ["Context", "北极星总表", "保留并补全"]) {
      const td = makeEl("td");
      td.textContent = v;
      btr.appendChild(td);
    }
    tbody.appendChild(btr);
    table.appendChild(thead);
    table.appendChild(tbody);
    wrapper.appendChild(table);
    chatRoot.appendChild(wrapper);
    doc.body.appendChild(chatRoot);

    const cleanup = installChartWidthEnhancer({ getLocale: () => "en" });
    try {
      scanAndEnhanceChartWidths(doc as unknown as ParentNode);

      const styleEl = doc.getElementById("paseo-finder-chart-width-style");
      assert.ok(styleEl, "chart width stylesheet injected");
      const css = styleEl!.textContent;

      // 1. Wrapper reserves an explicit top action lane above the table
      assert.ok(
        css.includes(`--paseo-table-toolbar-offset: ${TABLE_TOOLBAR_OFFSET_PX}px;`),
        "table wrapper declares --paseo-table-toolbar-offset",
      );
      assert.ok(
        css.includes("padding-top: var(--paseo-table-toolbar-offset"),
        "table wrapper reserves top padding lane for external toolbar",
      );

      // 2. Table toolbar is anchored above the table via bottom offset, never top: 40px inside table body
      const tableToolbarRule = css.match(/\[data-paseo-chart-kind="table"\] \.paseo-chart-toolbar \{[^}]*\}/)?.[0] ?? "";
      assert.ok(tableToolbarRule.includes("top: auto;"), `expected top: auto in ${tableToolbarRule}`);
      assert.ok(tableToolbarRule.includes("bottom: 5px;"), `expected bottom: 5px in ${tableToolbarRule}`);
      assert.ok(!tableToolbarRule.includes("top: 40px"), "toolbar must never sit inside row 1 at top: 40px");

      // 3. Hover highlight targets > table (not the wrapper's transparent top gutter)
      assert.ok(
        css.includes('[data-paseo-chart-kind="table"]:hover > table'),
        "hover border targets the table itself, not the top toolbar lane",
      );
      assert.ok(
        !css.includes('[data-paseo-chart-kind="table"]:hover,\n[data-paseo-chart-kind="table"][data-paseo-chart-dragging="true"] {\n  box-shadow: inset'),
        "wrapper inset box-shadow removed so empty top gutter is never framed",
      );

      // 4. Column reorder drop guide starts at the table top border, not above the toolbar lane
      assert.ok(
        css.includes('[data-paseo-chart-kind="table"] > .paseo-table-col-drop-indicator {\n  top: var(--paseo-table-toolbar-offset'),
        "column drop indicator aligned to table top border",
      );

      // 5. Edge resize handles center on the table height (200px), not wrapper+gutter height (232px)
      assert.equal(
        wrapper.style.getPropertyValue("--paseo-chart-block-h"),
        "200px",
        "edge handle vertical center uses table height excluding top toolbar gutter",
      );

      // 6. Self-test enforces toolbarOutsideTable invariant
      const selfTest = runChartWidthSelfTest();
      assert.equal(selfTest.toolbarOutsideTable, true);
      assert.equal(selfTest.ok, true, selfTest.summary);
    } finally {
      cleanup();
    }
  } finally {
    g.window = savedWin;
    g.document = savedDoc;
  }
});

test("9. Horizontal drag auto-scroll math handles right/left edge zones, past-edge drag, clamps & non-overflow", () => {
  // Right edge triggers positive step bounded by remaining scroll
  const rightStep = computeHorizontalDragAutoScrollDelta({
    pointerX: 790,
    containerLeft: 0,
    containerRight: 800,
    scrollLeft: 0,
    scrollWidth: 1410,
    clientWidth: 804,
  });
  assert.ok(rightStep > 0 && rightStep <= 606);

  // Dragging past containerRight keeps smooth positive scroll without NaN/overflow
  const pastRightStep = computeHorizontalDragAutoScrollDelta({
    pointerX: 840,
    containerLeft: 0,
    containerRight: 800,
    scrollLeft: 595,
    scrollWidth: 1410,
    clientWidth: 804,
  });
  assert.equal(pastRightStep, 11);

  // Already at maxScroll -> 0
  assert.equal(
    computeHorizontalDragAutoScrollDelta({
      pointerX: 798,
      containerLeft: 0,
      containerRight: 800,
      scrollLeft: 606,
      scrollWidth: 1410,
      clientWidth: 804,
    }),
    0,
  );

  // Middle deadzone -> 0
  assert.equal(
    computeHorizontalDragAutoScrollDelta({
      pointerX: 400,
      containerLeft: 0,
      containerRight: 800,
      scrollLeft: 200,
      scrollWidth: 1410,
      clientWidth: 804,
    }),
    0,
  );

  // Left edge scrolls negatively toward 0
  const leftStep = computeHorizontalDragAutoScrollDelta({
    pointerX: 12,
    containerLeft: 0,
    containerRight: 800,
    scrollLeft: 180,
    scrollWidth: 1410,
    clientWidth: 804,
  });
  assert.ok(leftStep < 0 && leftStep >= -180);

  // Already at left 0 -> 0
  assert.equal(
    computeHorizontalDragAutoScrollDelta({
      pointerX: 10,
      containerLeft: 0,
      containerRight: 800,
      scrollLeft: 0,
      scrollWidth: 1410,
      clientWidth: 804,
    }),
    0,
  );

  // Non-overflowing wrapper -> 0
  assert.equal(
    computeHorizontalDragAutoScrollDelta({
      pointerX: 795,
      containerLeft: 0,
      containerRight: 800,
      scrollLeft: 0,
      scrollWidth: 800,
      clientWidth: 800,
    }),
    0,
  );
});

test("10. Overflowing chat table auto-scrolls to off-screen columns, blocks dragstart/diagonal mouse abort, and exports reordered Markdown", () => {
  const { doc, win, makeEl } = createFakeDom(1200);
  const g = globalThis as Record<string, unknown>;
  const savedWin = g.window;
  const savedDoc = g.document;
  g.window = win;
  g.document = doc;

  try {
    const chatRoot = makeEl("div");
    chatRoot.className = "enrm-text";
    const wrapper = makeEl("div") as FakeEl & {
      scrollLeft: number;
      scrollWidth: number;
      clientWidth: number;
    };
    wrapper.scrollLeft = 0;
    wrapper.clientWidth = 480;
    wrapper.scrollWidth = 960;
    wrapper.getBoundingClientRect = () => ({ left: 0, right: 480, top: 0, bottom: 200, width: 480, height: 200 });

    const table = makeEl("table");
    table.offsetHeight = 166;
    table.getBoundingClientRect = () => ({ left: -wrapper.scrollLeft, right: 960 - wrapper.scrollLeft, top: 34, bottom: 200, width: 960, height: 166 });
    const thead = makeEl("thead");
    const htr = makeEl("tr");
    const ths: FakeEl[] = [];
    for (const h of ["Col A", "Col B", "Col C", "Col D"]) {
      const th = makeEl("th");
      th.textContent = h;
      th.getBoundingClientRect = () => {
        const siblings = th.parentElement ? th.parentElement.children.filter((c) => c.tagName === "TH") : [];
        const idx = Math.max(0, siblings.indexOf(th));
        const left = idx * 240 - wrapper.scrollLeft;
        return { left, right: left + 240, top: 34, bottom: 70, width: 240, height: 36 };
      };
      htr.appendChild(th);
      ths.push(th);
    }
    thead.appendChild(htr);
    const tbody = makeEl("tbody");
    const btr = makeEl("tr");
    for (const v of ["1", "2", "3", "4"]) {
      const td = makeEl("td");
      td.textContent = v;
      btr.appendChild(td);
    }
    tbody.appendChild(btr);
    table.appendChild(thead);
    table.appendChild(tbody);
    wrapper.appendChild(table);
    chatRoot.appendChild(wrapper);
    doc.body.appendChild(chatRoot);

    const cleanup = installChartWidthEnhancer({ getLocale: () => "en" });
    try {
      scanAndEnhanceChartWidths(doc as unknown as ParentNode);

      const fireOn = (el: FakeEl, evName: string, payload: unknown) => {
        for (const fn of [...(el.listeners.get(evName) ?? [])]) fn(payload);
      };

      // Verify pre-selected dragstart & mousedown are prevented on draggable headers
      let dragStartPrevented = false;
      let mouseDownPrevented = false;
      fireOn(ths[0]!, "dragstart", {
        target: ths[0]!,
        preventDefault() {
          dragStartPrevented = true;
        },
        stopPropagation() {},
      });
      fireOn(ths[0]!, "mousedown", {
        button: 0,
        target: ths[0]!,
        preventDefault() {
          mouseDownPrevented = true;
        },
      });
      assert.equal(dragStartPrevented, true, "dragstart on header must be prevented");
      assert.equal(mouseDownPrevented, true, "mousedown on header prevents stale selection drag");

      // Mouse drag with slight diagonal arc (dx=6, dy=14) must NOT abort and must auto-scroll right to Col D
      let pointerDownPrevented = false;
      fireOn(ths[0]!, "pointerdown", {
        button: 0,
        pointerType: "mouse",
        clientX: 120,
        clientY: 50,
        pointerId: 1,
        target: ths[0]!,
        preventDefault() {
          pointerDownPrevented = true;
        },
        stopPropagation() {},
      });
      assert.equal(pointerDownPrevented, true);

      win.fire("pointermove", { clientX: 126, clientY: 64, pointerType: "mouse", pointerId: 1 });
      win.fire("pointermove", { clientX: 468, clientY: 52, pointerType: "mouse", pointerId: 1 });

      assert.ok(
        wrapper.scrollLeft >= 400,
        `expected right-edge auto-scroll to reveal off-screen Col D (scrollLeft=${wrapper.scrollLeft})`,
      );
      assert.equal(
        wrapper.style.getPropertyValue("--paseo-chart-table-h"),
        "166px",
        "wrapper receives exact table height CSS variable for drop guide",
      );

      win.fire("pointerup", { clientX: 468, clientY: 52, pointerType: "mouse", pointerId: 1 });

      assert.deepEqual(
        table.querySelectorAll("thead tr th").map((h) => h.textContent),
        ["Col B", "Col C", "Col D", "Col A"],
        "Col A moves freely past originally off-screen Col D",
      );
      const mdCopied = extractDomTableAsMarkdown(table as unknown as HTMLTableElement);
      assert.ok(
        mdCopied.includes("| Col B | Col C | Col D | Col A |") &&
          mdCopied.includes("| 2 | 3 | 4 | 1 |"),
        `Copy exports reordered column order:\n${mdCopied}`,
      );

      // Drag Col A back toward left edge (scrollLeft currently ~480) to move back to index 0
      const movedA = table.querySelectorAll("thead tr th")[3]!;
      fireOn(movedA, "pointerdown", {
        button: 0,
        pointerType: "mouse",
        clientX: 400,
        clientY: 50,
        pointerId: 2,
        target: movedA,
        preventDefault() {},
        stopPropagation() {},
      });
      win.fire("pointermove", { clientX: 10, clientY: 50, pointerType: "mouse", pointerId: 2 });
      assert.equal(wrapper.scrollLeft, 0, "left-edge auto-scroll scrolls smoothly back to 0");
      win.fire("pointerup", { clientX: 10, clientY: 50, pointerType: "mouse", pointerId: 2 });
      assert.deepEqual(
        table.querySelectorAll("thead tr th").map((h) => h.textContent),
        ["Col A", "Col B", "Col C", "Col D"],
      );

      // Touch vertical swipe yields to scrolling
      fireOn(ths[0]!, "pointerdown", {
        button: 0,
        pointerType: "touch",
        clientX: 120,
        clientY: 50,
        pointerId: 3,
        target: ths[0]!,
        preventDefault() {},
        stopPropagation() {},
      });
      win.fire("pointermove", { clientX: 121, clientY: 66, pointerType: "touch", pointerId: 3 });
      assert.equal(doc.body.getAttribute("data-paseo-table-col-dragging"), null);
      win.fire("pointerup", { clientX: 121, clientY: 66, pointerType: "touch", pointerId: 3 });
    } finally {
      cleanup();
    }
  } finally {
    g.window = savedWin;
    g.document = savedDoc;
  }
});

test("11. Hot reload cleans up TH_REORDER_BOUND_ATTR & listeners cleanly, and React in-place cell overwrite restores saved colOrder", () => {
  const { doc, win, makeEl } = createFakeDom(1440);
  const g = globalThis as Record<string, unknown>;
  const savedWin = g.window;
  const savedDoc = g.document;
  g.window = win;
  g.document = doc;

  try {
    const chatRoot = makeEl("div");
    chatRoot.className = "enrm-text";
    const wrapper = makeEl("div");
    const table = makeEl("table");
    const thead = makeEl("thead");
    const htr = makeEl("tr");
    const ths: FakeEl[] = [];
    for (const h of ["Col A", "Col B", "Col C"]) {
      const th = makeEl("th");
      th.textContent = h;
      htr.appendChild(th);
      ths.push(th);
    }
    thead.appendChild(htr);
    const tbody = makeEl("tbody");
    const btr = makeEl("tr");
    const tds: FakeEl[] = [];
    for (const v of ["1", "2", "3"]) {
      const td = makeEl("td");
      td.textContent = v;
      btr.appendChild(td);
      tds.push(td);
    }
    tbody.appendChild(btr);
    table.appendChild(thead);
    table.appendChild(tbody);
    wrapper.appendChild(table);
    chatRoot.appendChild(wrapper);
    doc.body.appendChild(chatRoot);

    const fireOn = (el: FakeEl, evName: string, payload: unknown) => {
      for (const fn of [...(el.listeners.get(evName) ?? [])]) fn(payload);
    };

    // Mount -> cleanup (simulating plugin reload) -> re-mount
    const cleanup1 = installChartWidthEnhancer({ getLocale: () => "en" });
    scanAndEnhanceChartWidths(doc as unknown as ParentNode);
    assert.equal(ths[0]!.getAttribute("data-paseo-col-reorder-bound"), "true");
    assert.equal((ths[0]!.listeners.get("pointerdown") ?? []).length, 1);

    cleanup1();
    assert.equal(ths[0]!.getAttribute("data-paseo-col-reorder-bound"), null);
    assert.equal(ths[0]!.getAttribute("data-paseo-col-reorderable"), null);
    assert.equal((ths[0]!.listeners.get("pointerdown") ?? []).length, 0);
    assert.equal((wrapper.listeners.get("mouseenter") ?? []).length, 0);

    const cleanup2 = installChartWidthEnhancer({ getLocale: () => "en" });
    try {
      scanAndEnhanceChartWidths(doc as unknown as ParentNode);
      assert.equal(ths[0]!.getAttribute("data-paseo-col-reorder-bound"), "true");
      assert.equal((ths[0]!.listeners.get("pointerdown") ?? []).length, 1);

      // Reorder Col A -> Col C after reload
      fireOn(ths[0]!, "pointerdown", {
        button: 0,
        pointerType: "mouse",
        clientX: 360,
        clientY: 20,
        pointerId: 1,
        target: ths[0]!,
        preventDefault() {},
        stopPropagation() {},
      });
      win.fire("pointermove", { clientX: 650, clientY: 20, pointerType: "mouse", pointerId: 1 });
      win.fire("pointerup", { clientX: 650, clientY: 20, pointerType: "mouse", pointerId: 1 });

      assert.deepEqual(
        table.querySelectorAll("thead tr th").map((h) => h.textContent),
        ["Col B", "Col C", "Col A"],
      );

      // Simulate React streaming/re-render overwriting cell text in-place back to original order
      // while reusing the SAME <table> element (data-paseo-applied-col-order still present!)
      const currentThs = table.querySelectorAll("thead tr th");
      const currentTds = table.querySelectorAll("tbody tr td");
      ["Col A", "Col B", "Col C"].forEach((txt, i) => {
        currentThs[i]!.textContent = txt;
      });
      ["1", "2", "3"].forEach((txt, i) => {
        currentTds[i]!.textContent = txt;
      });

      scanAndEnhanceChartWidths(doc as unknown as ParentNode);
      assert.deepEqual(
        table.querySelectorAll("thead tr th").map((h) => h.textContent),
        ["Col B", "Col C", "Col A"],
        "saved colOrder automatically re-applies after React overwrites table cells in-place",
      );
      assert.deepEqual(
        table.querySelectorAll("tbody tr td").map((d) => d.textContent),
        ["2", "3", "1"],
      );
    } finally {
      cleanup2();
    }
  } finally {
    g.window = savedWin;
    g.document = savedDoc;
  }
});
