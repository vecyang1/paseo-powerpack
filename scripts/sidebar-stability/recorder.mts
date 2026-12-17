/** In-page recorder and per-stimulus analysis of the sidebar stability check. */

// ---------------------------------------------------------------------------
// In-page recorder. Serialized into the page, so it must be self-contained.
// ---------------------------------------------------------------------------

export function installRecorder(cfg: { styleId: string; prefsKey: string }): void {
  const w = window as any;
  const OWN = {
    "paseo-finder-sidebar-child-rows": "block",
    "paseo-finder-sidebar-child-row": "child-row",
    "paseo-finder-moved-child-brand": "moved-brand",
    "paseo-finder-moved-model-tag": "moved-tag",
    "paseo-finder-group-status": "group-ring",
  } as Record<string, string>;
  const ownSelector = Object.keys(OWN).map((id) => `[data-testid="${id}"]`).join(",");
  const short = (s: string | null | undefined) => (s ?? "").replace(/^srv_[A-Za-z0-9]+:/, "").slice(0, 16);
  const hash = (s: string) => {
    let h = 5381;
    for (let i = 0; i < s.length; i += 1) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
    return (h >>> 0).toString(36);
  };
  const keyOf = (el: Element) => {
    const kind = OWN[el.getAttribute("data-testid") ?? ""];
    // "N more" and restore rows carry no id of their own: name them after their block.
    const id = el.getAttribute("data-agent-id") ?? el.getAttribute("data-row-key") ?? `more@${short(el.parentElement?.getAttribute("data-row-key"))}`;
    return `${kind}|${short(id)}`;
  };
  const rec = {
    mutations: [] as Array<{ t: number; op: "add" | "remove" | "style"; key: string }>,
    frames: [] as any[],
    last: "",
    lastT: 0,
    samples: 0,
    maxGap: 0,
    running: false,
    styleSig: "absent",
    load: {} as Record<string, number>,
    renderedAt: new Set<string>(),
  };
  const anyOwn = '[data-testid^="paseo-finder-"],[id^="paseo-finder-"]';
  const plain = (s: string) => s.replace(/(srv|wks)_[A-Za-z0-9]+|[0-9a-f]{8}-[0-9a-f-]{20,}|\/Users\/[^"]*/g, "*").slice(0, 60);
  /** `region|nearest testid > tag` for a mutated node: ids stripped so writes group by place. */
  const describe = (el: Element) => {
    const host = el.closest("[data-testid],[id]");
    const name = host ? (host.getAttribute("data-testid") ?? `#${host.id}`) : el.tagName;
    const region = el.closest("head")
      ? "head"
      : el.closest('[data-testid="agent-timeline"]')
        ? "timeline"
        : el.closest('[data-testid="agent-composer"]')
          ? "composer"
          : el.closest('[data-testid^="sidebar-"],[data-testid^="paseo-finder-sidebar"]')
            ? "sidebar"
            : "other";
    return `${region}|${plain(name)}${host && host !== el ? ` >${el.tagName.toLowerCase()}` : ""}`;
  };
  const styleSignature = () => {
    const el = document.getElementById(cfg.styleId);
    if (!el) return "absent";
    const css = el.textContent ?? "";
    // Which tree-row geometry this stylesheet declares tells the writer apart.
    const h = /paseo-finder-sidebar-child-row"\]\{[^}]*height:(\d+px)/.exec(css)?.[1] ?? "-";
    return `${hash(css)}/row=${h}`;
  };
  rec.styleSig = styleSignature();
  new MutationObserver((records) => {
    const t = performance.now();
    for (const m of records) {
      const target = (m.target.nodeType === 1 ? m.target : m.target.parentElement) as Element | null;
      if (rec.running && target) {
        const where = describe(target);
        rec.load[where] = (rec.load[where] ?? 0) + 1;
      }
      if (target?.id === cfg.styleId) {
        const sig = styleSignature();
        if (sig !== rec.styleSig) rec.mutations.push({ t, op: "style", key: sig });
        rec.styleSig = sig;
        continue;
      }
      for (const [op, list] of [["add", m.addedNodes], ["remove", m.removedNodes]] as const) {
        list.forEach((n) => {
          if (n.nodeType !== 1) return;
          const el = n as Element;
          if (el.id === cfg.styleId) {
            rec.mutations.push({ t, op, key: "style" });
            rec.styleSig = styleSignature();
            return;
          }
          if (el.matches(ownSelector)) rec.mutations.push({ t, op, key: keyOf(el) });
          el.querySelectorAll(ownSelector).forEach((c) => rec.mutations.push({ t, op, key: keyOf(c) }));
        });
      }
    }
  }).observe(document.documentElement, { childList: true, subtree: true, characterData: true });

  const fontOf = (row: Element) => {
    const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    let best: Element | null = null;
    let len = 0;
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const text = (n.textContent ?? "").trim();
      // The title is the longest text in the row; badges and ages are short.
      if (text.length > len) {
        len = text.length;
        best = n.parentElement;
      }
    }
    return best ? getComputedStyle(best).fontSize : "-";
  };

  /** Ids only, placement-independent, so a suspend (moved -> listed) does not look like new data. */
  // The status hook belongs to whichever copy installed last; older copies report fewer fields.
  const dataSignature = (status: any) => {
    if (!status) return "no-status";
    const nested = status.nested.map((n: any) => `${n.workspaceId}>${n.parentWorkspaceId}:${[...(n.agentIds ?? [])].sort().join("+")}`);
    const nestedParents = new Set(status.nested.map((n: any) => n.parentWorkspaceId));
    const tabs = status.tabRows.filter((t: any) => !nestedParents.has(t.workspaceId)).map((t: any) => `${t.workspaceId}x${t.count}`);
    return hash([...nested.sort(), "#", ...tabs.sort()].join("|"));
  };

  const sample = () => {
    const status = w.__paseoFinderSidebarChildSessions?.status?.();
    const decor: Record<string, number> = {};
    const add = (k: string) => (decor[k] = (decor[k] ?? 0) + 1);
    const geom: Record<string, string> = {};
    let legacyRows = 0;
    let lightRows = 0;
    if (document.getElementById(cfg.styleId)) add("style");
    document.querySelectorAll(ownSelector).forEach((el) => {
      const key = keyOf(el);
      add(key);
      if (!key.startsWith("child-row|")) return;
      const id = key.slice("child-row|".length);
      lightRows += 1;
      if (el.tagName === "BUTTON") legacyRows += 1;
      if (el.querySelector('[data-testid="paseo-finder-compact-model-tag"]')) add(`row-model-tag|${id}`);
      if (el.querySelector('[data-testid="paseo-finder-model-brand-icon"]')) add(`row-brand-icon|${id}`);
      // Layout height: a transform (dnd-kit lifts a dragged item by 2%) is not a size change.
      const height = (el as HTMLElement).offsetHeight;
      if (height) geom[`light|${id}`] = `${height}px/${fontOf(el)}/${el.tagName}`;
    });
    const tracked = new Set<string>();
    for (const n of status?.nested ?? []) tracked.add(n.workspaceId), tracked.add(n.parentWorkspaceId);
    for (const t of status?.tabRows ?? []) tracked.add(t.workspaceId);
    const present: Record<string, 1> = {};
    document.querySelectorAll('[data-testid^="sidebar-workspace-row-"]').forEach((el) => {
      const testid = el.getAttribute("data-testid")!;
      const ws = testid.slice(testid.lastIndexOf(":") + 1);
      present[ws.slice(0, 16)] = 1;
      if (!tracked.has(ws)) return;
      // Without borders: Paseo draws a 1 px border on the row being dragged, decorated or not.
      const box = getComputedStyle(el);
      const height = (el as HTMLElement).offsetHeight - parseFloat(box.borderTopWidth) - parseFloat(box.borderBottomWidth);
      if (height) geom[`native|${ws.slice(0, 16)}`] = `${height}px/${fontOf(el)}/pl=${getComputedStyle(el).paddingLeft}`;
    });
    const others: Record<string, number> = {};
    document.querySelectorAll(anyOwn).forEach((el) => {
      if (el.tagName === "STYLE") return;
      const name = plain(el.getAttribute("data-testid") ?? `#${el.id}`);
      others[name] = (others[name] ?? 0) + 1;
    });
    document.querySelectorAll('button,[role="button"]').forEach((el) => {
      const text = (el.textContent ?? "").trim();
      if (/^\d+\s*(Referenced|个引用会话)/.test(text)) others["pill:Referenced"] = (others["pill:Referenced"] ?? 0) + 1;
      if (/^.{0,3}(System Prompt|系统提示词)$/.test(text)) others["pill:System Prompt"] = (others["pill:System Prompt"] ?? 0) + 1;
    });
    if (status?.renderedAt) rec.renderedAt.add(status.renderedAt);
    let prefs = "unset";
    try {
      prefs = localStorage.getItem(cfg.prefsKey) ?? "unset";
    } catch {}
    return {
      t: performance.now(),
      sig: dataSignature(status),
      susp: status?.suspendedList ?? null,
      style: rec.styleSig,
      decor,
      geom,
      present,
      prefs,
      lightRows,
      legacyRows,
      others,
    };
  };

  const take = () => {
    const f = sample();
    rec.samples += 1;
    if (rec.lastT) rec.maxGap = Math.max(rec.maxGap, f.t - rec.lastT);
    rec.lastT = f.t;
    const same = JSON.stringify({ ...f, t: 0 });
    if (same === rec.last && rec.frames.length) rec.frames[rec.frames.length - 1].n += 1;
    else rec.frames.push({ ...f, n: 1 });
    rec.last = same;
  };

  w.__t196 = {
    start() {
      rec.last = "";
      rec.lastT = 0;
      rec.samples = 0;
      rec.maxGap = 0;
      rec.frames = [];
      rec.mutations = [];
      rec.load = {};
      rec.renderedAt = new Set();
      rec.running = true;
      const tick = () => {
        if (!rec.running) return;
        take();
        requestAnimationFrame(tick);
      };
      tick();
    },
    stop() {
      rec.running = false;
      take();
      // Close the last run of identical frames so durations reach the end of the window.
      const end = rec.frames[rec.frames.length - 1];
      if (end.n > 1) rec.frames.push({ ...end, t: rec.lastT, n: 1 });
      // The first renderedAt seen is from before the window.
      return { frames: rec.frames, samples: rec.samples, maxGap: rec.maxGap, mutations: rec.mutations, load: rec.load, renders: Math.max(0, rec.renderedAt.size - 1) };
    },
    sample,
  };
}

// ---------------------------------------------------------------------------
// Analysis
// ---------------------------------------------------------------------------

export interface Result {
  id: string;
  name: string;
  note: string;
  frames: number;
  maxFrameGapMs: number;
  flaps: number;
  flapsDataChanged: number;
  flapsRowRemounted: number;
  maxMissingMs: number;
  flapKinds: Record<string, number>;
  lost: string[];
  rebuilds: number;
  duplicateKeys: string[];
  maxHeightDeltaPx: number;
  fontChanged: boolean;
  changedRows: Array<[string, string[]]>;
  variants: string[];
  styleRewrites: number;
  styleVariants: string[];
  maxLegacyRows: number;
  prefsVariants: string[];
  suspendedFrames: number;
  stuckSuspended: string | null;
  decorationsSeen: number;
  rowsTracked: number;
  seconds: number;
  mutationsPerSec: number;
  renders: number;
  topMutated: Array<[string, number]>;
  decorDips: Record<string, { dips: number; maxMs: number }>;
  failed: string[];
  /** Why this stimulus did not exercise what it names; it then counts as neither pass nor fail. */
  inconclusive: string | null;
  [extra: string]: unknown;
}

/** A count that drops and later comes back: something was removed and put back. */
function dipsOf(frames: any[]): Record<string, { dips: number; maxMs: number }> {
  const names = new Set<string>(frames.flatMap((f) => Object.keys(f.others)));
  const out: Record<string, { dips: number; maxMs: number }> = {};
  for (const name of names) {
    let level = frames[0].others[name] ?? 0;
    let since: number | null = null;
    for (const f of frames) {
      const n = f.others[name] ?? 0;
      if (since === null && n < level) since = f.t;
      else if (since !== null && n >= level) {
        const hit = (out[name] ??= { dips: 0, maxMs: 0 });
        hit.dips += 1;
        hit.maxMs = Math.max(hit.maxMs, Math.round(f.t - since));
        since = null;
      }
      if (since === null) level = n;
    }
  }
  return out;
}

export interface RawRecording {
  frames: any[];
  samples: number;
  maxGap: number;
  mutations: any[];
  load: Record<string, number>;
  renders: number;
}

/** One decoration absent from `from` to `to` (page performance.now ms). */
export interface FlapSpan {
  key: string;
  from: number;
  to: number;
}

/** Stimuli where nothing the user does should remove a decoration, so a dip is a defect. */
const QUIET_STIMULI = new Set(["S0", "S7", "T1", "S11"]);
/** Appear and disappear by design. */
const TRANSIENT = /toast|menu|popover|tooltip|toolbar|hover|hud|overlay/i;

export function analyze(id: string, name: string, raw: RawRecording, stuck: string | null): { result: Result; decor: Set<string>; rows: Set<string>; events: FlapSpan[] } {
  const { frames, mutations } = raw;
  const keys = new Set<string>();
  const rows = new Set<string>();
  for (const f of frames) {
    Object.keys(f.decor).forEach((k) => keys.add(k));
    Object.keys(f.geom).forEach((k) => rows.add(k));
  }
  // The native row a decoration belongs to (workspace-keyed decorations only).
  const nativeKey = (key: string) => /^(block|moved-brand|moved-tag|group-ring)\|(wks_.*)$/.exec(key)?.[2] ?? null;
  let flaps = 0;
  let flapsDataChanged = 0;
  let flapsRowRemounted = 0;
  let maxMissingMs = 0;
  const flapKinds: Record<string, number> = {};
  const lost: string[] = [];
  const events: FlapSpan[] = [];
  const duplicates = new Set<string>();
  const first = frames[0];
  const last = frames[frames.length - 1];
  for (const key of keys) {
    let lastPresent = -1;
    for (let i = 0; i < frames.length; i += 1) {
      if ((frames[i].decor[key] ?? 0) > 1) duplicates.add(key);
      if (!frames[i].decor[key]) continue;
      if (lastPresent >= 0 && i > lastPresent + 1) {
        const span = frames.slice(lastPresent, i + 1);
        const ws = nativeKey(key);
        if (span.some((f) => f.sig !== span[0].sig)) flapsDataChanged += 1;
        else if (ws && span.some((f) => !f.present[ws])) flapsRowRemounted += 1;
        else {
          flaps += 1;
          const kind = key.split("|")[0]!;
          flapKinds[kind] = (flapKinds[kind] ?? 0) + 1;
          maxMissingMs = Math.max(maxMissingMs, frames[i].t - frames[lastPresent + 1].t);
          events.push({ key, from: frames[lastPresent + 1].t, to: frames[i].t });
        }
      }
      lastPresent = i;
    }
    if (first.decor[key] && !last.decor[key] && first.sig === last.sig && !first.susp && !last.susp) {
      const ws = nativeKey(key);
      if (!ws || last.present[ws]) lost.push(key);
    }
  }
  let maxHeightDeltaPx = 0;
  let fontChanged = false;
  const changedRows: Array<[string, string[]]> = [];
  const variants = new Set<string>();
  for (const row of rows) {
    const heights: number[] = [];
    const fonts = new Set<string>();
    for (const f of frames) {
      const g = f.geom[row];
      if (!g) continue;
      const [h, font] = g.split("/");
      heights.push(parseFloat(h));
      fonts.add(font);
      if (row.startsWith("light|")) variants.add(g);
    }
    maxHeightDeltaPx = Math.max(maxHeightDeltaPx, Math.max(...heights) - Math.min(...heights));
    if (new Set(heights).size > 1 || fonts.size > 1) changedRows.push([row, [...new Set<string>(frames.map((f) => f.geom[row]).filter(Boolean))]]);
    if (fonts.size > 1) fontChanged = true;
  }
  // Nodes removed and put back with no frame in between are invisible; count them for the report.
  const rebuilds = mutations.filter((m) => m.op === "remove").length;
  const styleVariants = [...new Set<string>(frames.map((f) => f.style))];
  const result: Result = {
    id,
    name,
    note: "",
    frames: raw.samples,
    seconds: Math.round((last.t - first.t) / 100) / 10,
    mutationsPerSec: Math.round((Object.values(raw.load).reduce((a, b) => a + b, 0) * 1000) / Math.max(1, last.t - first.t)),
    renders: raw.renders,
    topMutated: Object.entries(raw.load).sort((a, b) => b[1] - a[1]).slice(0, 10),
    decorDips: dipsOf(frames),
    maxFrameGapMs: Math.round(raw.maxGap),
    flaps,
    flapsDataChanged,
    flapsRowRemounted,
    maxMissingMs: Math.round(maxMissingMs),
    flapKinds,
    lost: lost.slice(0, 20),
    rebuilds,
    duplicateKeys: [...duplicates].slice(0, 10),
    maxHeightDeltaPx: Math.round(maxHeightDeltaPx * 10) / 10,
    fontChanged,
    changedRows: changedRows.slice(0, 6),
    variants: [...variants],
    styleRewrites: mutations.filter((m) => m.op === "style").length,
    styleVariants,
    maxLegacyRows: Math.max(0, ...frames.map((f) => f.legacyRows)),
    prefsVariants: [...new Set<string>(frames.map((f) => f.prefs))],
    suspendedFrames: frames.reduce((sum, f) => sum + (f.susp ? f.n : 0), 0),
    stuckSuspended: stuck,
    decorationsSeen: keys.size,
    rowsTracked: rows.size,
    failed: [],
    inconclusive: null,
  };
  if (flaps) result.failed.push("flap");
  if (lost.length) result.failed.push("lost");
  if (result.maxHeightDeltaPx > 0.5 || fontChanged) result.failed.push("row-size");
  if (result.maxLegacyRows) result.failed.push("legacy-renderer");
  if (duplicates.size) result.failed.push("duplicate");
  if (stuck) result.failed.push("stuck-suspend");
  if (QUIET_STIMULI.has(id) && Object.keys(result.decorDips).some((k) => !TRANSIENT.test(k))) result.failed.push("decor-dip");
  return { result, decor: keys, rows, events };
}
