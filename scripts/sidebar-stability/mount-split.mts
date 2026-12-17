/**
 * MS: where the time goes between a turn footer (or a sidebar timestamp rewrite) and our text on screen.
 *   ... --only MS --session-workspace wks_... [--bundle <tree>]
 *
 * Four instants per sample, all `performance.now()` in the page:
 *   t0  the host's DOM write (footer inserted, or the timestamp text replaced)
 *   t1  the plugin's DOM-bus observer callback that runs next
 *   t2  our write (the footer's label attribute, or the text matching the label again)
 *   t3  the first task posted from an animation frame after t2 (after the rendering step)
 * `nativePainted` = the same kind of post-frame task saw the native text before t2.
 * The hooks are an init script registered before the plugin, so no product code changes.
 */
import { LIGHT_ROW, type Page } from "./config.mts";
import { openSession } from "./footer.mts";
import { localRows } from "./helpers.mts";
import { openSettings } from "./panel.mts";
import type { Stimulus } from "./stimuli.mts";
import { sleep } from "../paseo-harness.mts";

/** Init script. Records only between `start()` and `stop()`. Self-contained. */
export function installMountProbe(): void {
  const w = window as any;
  const FOOT = '[role="button"][aria-label*=", ended "]';
  const LABEL = "data-paseo-turn-desired-text";
  const TEXT = "data-paseo-finder-desired-text";
  const STAMP = '[data-testid="sidebar-workspace-timestamp"]';
  type Sample = Record<string, any>;
  let running = false;
  let trigger = "";
  let samples: Sample[] = [];
  let footers = new Map<Element, Sample>();
  let stamps = new Map<Element, Sample>();
  const busCallbacks: { at: number; end: number; tag: string }[] = [];
  const observerTags = new Set<string>();
  let longTasks: { at: number; ms: number }[] = [];

  const frames = (limit = 40) => {
    const before = (Error as any).stackTraceLimit;
    (Error as any).stackTraceLimit = limit;
    const stack = new Error().stack ?? "";
    (Error as any).stackTraceLimit = before;
    return [...stack.matchAll(/^\s*at (?:async )?(?:new )?([\w$.<>]+)/gm)].map((m) => m[1]!);
  };
  const PATHS = ["invokeSyncSubscriber", "flushBus", "runPass", "syncOnPointer", "enqueueFallbackRaf", "installDesktopSessionTimeEnhancer"];
  const pathOf = () => frames().filter((f) => PATHS.some((p) => f.endsWith(p))).join(" < ") || "other";

  const NativeObserver = window.MutationObserver;
  (window as any).MutationObserver = class extends NativeObserver {
    constructor(callback: MutationCallback) {
      const made = frames();
      const bus = made.some((f) => /subscribeDomMutations|BodyBus|ensureBus/i.test(f));
      const tag = made.slice(1, 5).join(" < ");
      super((records, observer) => {
        if (!running || !bus) return callback.call(observer, records, observer);
        const entry = { at: performance.now(), end: 0, tag };
        observerTags.add(tag);
        busCallbacks.push(entry);
        try {
          return callback.call(observer, records, observer);
        } finally {
          entry.end = performance.now();
        }
      });
    }
  };

  const afterFrame = (fn: () => void) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = fn;
    channel.port2.postMessage(0);
  };

  const trackFooter = (el: Element) => {
    if (footers.has(el) || el.hasAttribute(LABEL)) return;
    const sample: Sample = { kind: "footer-mount", trigger, t0: performance.now(), t1: null, t2: null, t3: null, nativePaintedAt: null, visible: false, path: null };
    footers.set(el, sample);
    samples.push(sample);
  };
  const noteInserted = (node: Node) => {
    if (!running || node.nodeType !== 1) return;
    const el = node as Element;
    if (!el.isConnected) return;
    if (el.matches(FOOT)) trackFooter(el);
    el.querySelectorAll(FOOT).forEach(trackFooter);
  };
  for (const name of ["appendChild", "insertBefore"] as const) {
    const original = Node.prototype[name] as (...args: any[]) => any;
    (Node.prototype as any)[name] = function (this: Node, ...args: any[]) {
      const result = original.apply(this, args);
      noteInserted(args[0] as Node);
      return result;
    };
  }

  const setAttribute = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function (name: string, value: string) {
    setAttribute.call(this, name, value);
    if (!running) return;
    // A button that was in the page before it was recognisable as a finished footer.
    if (name === "aria-label" && this.isConnected && this.matches(FOOT)) trackFooter(this);
    if (name === LABEL) {
      const sample = footers.get(this);
      if (sample && sample.t2 === null) {
        sample.t2 = performance.now();
        sample.path = pathOf();
      }
    }
  };

  const onTextWrite = (node: Node) => {
    if (!running) return;
    const element = node.nodeType === 1 ? (node as Element) : node.parentElement;
    const stamp = element?.closest(STAMP);
    if (!element || !stamp) return;
    const labelled = element.closest(`[${TEXT}]`) ?? stamp.querySelector(`[${TEXT}]`);
    if (!labelled) return;
    const matches = labelled.textContent === labelled.getAttribute(TEXT);
    const open = stamps.get(labelled);
    if (!matches && !open) {
      const sample: Sample = { kind: "sidebar-timestamp", trigger, t0: performance.now(), t1: null, t2: null, t3: null, nativePaintedAt: null, visible: (labelled as HTMLElement).offsetParent !== null, path: null };
      stamps.set(labelled, sample);
      samples.push(sample);
    } else if (matches && open && open.t2 === null) {
      open.t2 = performance.now();
      open.path = pathOf();
    }
  };
  for (const [proto, prop] of [[Node.prototype, "textContent"], [Node.prototype, "nodeValue"], [CharacterData.prototype, "data"]] as const) {
    const descriptor = Object.getOwnPropertyDescriptor(proto, prop)!;
    Object.defineProperty(proto, prop, {
      ...descriptor,
      set(this: Node, value: string) {
        descriptor.set!.call(this, value);
        onTextWrite(this);
      },
    });
  }

  const fillCallback = (sample: Sample) => {
    if (sample.t1 !== null) return;
    const hit = busCallbacks.find((c) => c.at >= sample.t0);
    if (hit) sample.t1 = hit.at;
  };
  const native = (el: Element, sample: Sample) =>
    sample.kind === "footer-mount" ? !el.hasAttribute(LABEL) : el.textContent !== el.getAttribute(TEXT);

  const tick = (now: number) => {
    if (!running) return;
    const pending: [Element, Sample][] = [];
    for (const map of [footers, stamps]) {
      for (const [el, sample] of map) {
        if (!el.isConnected) {
          sample.removed = true;
          map.delete(el);
        } else if ((el as HTMLElement).offsetParent !== null) {
          sample.visible = true;
          pending.push([el, sample]);
        }
      }
    }
    if (pending.length) {
      afterFrame(() => {
        const at = performance.now();
        for (const [el, sample] of pending) {
          if (native(el, sample)) {
            sample.nativePaintedAt ??= now;
          } else if (sample.t2 !== null) {
            sample.t3 = at;
            (sample.kind === "footer-mount" ? footers : stamps).delete(el);
          }
        }
      });
    }
    requestAnimationFrame(tick);
  };

  w.__t196mounts = {
    start() {
      samples = [];
      footers = new Map();
      stamps = new Map();
      busCallbacks.length = 0;
      longTasks = [];
      running = true;
      try {
        new PerformanceObserver((list) => {
          for (const e of list.getEntries()) longTasks.push({ at: e.startTime, ms: e.duration });
        }).observe({ type: "longtask" });
      } catch {
        /* longtask is not available */
      }
      requestAnimationFrame(tick);
    },
    trigger(name: string) {
      trigger = name;
    },
    count: () => samples.filter((s) => s.kind === "footer-mount" && s.visible && s.t3 !== null).length,
    stop() {
      running = false;
      samples.forEach(fillCallback);
      for (const s of samples) {
        const end = s.t2 ?? s.t0;
        s.longestTaskMs = Math.max(0, ...longTasks.filter((t) => t.at <= end && t.at + t.ms >= s.t0).map((t) => t.ms));
      }
      return { samples, observerTags: [...observerTags] };
    },
  };
}

const round = (v: number | null) => (v === null ? null : Math.round(v));
const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? Math.round(sorted[Math.floor(sorted.length / 2)]!) : null;
};

function split(samples: any[], kind: string) {
  const all = samples.filter((s) => s.kind === kind);
  const done = all.filter((s) => s.visible && s.t1 !== null && s.t2 !== null && s.t3 !== null);
  const rows = done.map((s) => ({
    trigger: s.trigger,
    hostToCallbackMs: round(s.t1 - s.t0),
    callbackToWriteMs: round(s.t2 - s.t1),
    writeToPaintMs: round(s.t3 - s.t2),
    totalMs: round(s.t3 - s.t0),
    nativePainted: s.nativePaintedAt !== null,
    nativeVisibleMs: s.nativePaintedAt === null ? 0 : round(s.t3 - s.nativePaintedAt),
    longestTaskMs: round(s.longestTaskMs),
    path: s.path,
  }));
  const segment = (key: string) => median(rows.map((r: any) => r[key]));
  return {
    seen: all.length,
    visible: all.filter((s) => s.visible).length,
    complete: rows.length,
    nativePainted: rows.filter((r) => r.nativePainted).length,
    median: { hostToCallbackMs: segment("hostToCallbackMs"), callbackToWriteMs: segment("callbackToWriteMs"), writeToPaintMs: segment("writeToPaintMs"), totalMs: segment("totalMs") },
    rows,
  };
}

const probe = (page: Page, name: "start" | "stop" | "count") => page.evaluate((n: string) => (window as any).__t196mounts[n](), name) as Promise<any>;
const setTrigger = (page: Page, name: string) => page.evaluate((n: string) => (window as any).__t196mounts.trigger(n), name);

export function mountSplit(idleMs: number): Stimulus {
  return {
    id: "MS",
    name: "time split of footer mounts and sidebar timestamp rewrites",
    prepare: async (page) => {
      const found = await openSession(page);
      await sleep(3000);
      return { openedVia: found.via, footer: found.footer };
    },
    run: async (page) => {
      await probe(page, "start");
      // Fresh footers: open sessions that have no tab yet, then leave for Settings and come back.
      const ids: string[] = await page.$$eval(localRows("idle,running"), (els: Element[]) => els.map((el) => el.getAttribute("data-agent-id")!));
      let opened = 0;
      for (const id of ids.slice(0, 12)) {
        const row = await page.$(`${LIGHT_ROW}[data-agent-id="${id}"]`);
        if (!row) continue;
        await setTrigger(page, "first open of a session");
        await row.scrollIntoViewIfNeeded();
        await row.click();
        opened += 1;
        await sleep(3500);
      }
      let roundTrips = 0;
      for (let i = 0; i < 4; i += 1) {
        await setTrigger(page, "back from Settings");
        await openSettings(page);
        await sleep(1000);
        await page.goBack();
        roundTrips += 1;
        await sleep(3500);
      }
      // Sidebar timestamp rewrites come from the host's minute tick.
      await setTrigger(page, "idle");
      await sleep(idleMs);
      const raw = await probe(page, "stop");
      return { sessionsOpened: opened, settingsRoundTrips: roundTrips, observerTags: raw.observerTags, footerMount: split(raw.samples, "footer-mount"), sidebarTimestamp: split(raw.samples, "sidebar-timestamp") };
    },
    grade: () => [],
    finish: (_raw, _events, extra: any) => (extra.footerMount?.complete >= 5 ? extra : { ...extra, skipped: `only ${extra.footerMount?.complete ?? 0} complete footer mounts` }),
  };
}

/**
 * IR: the host did not rewrite a footer during the comparison runs, so act one out. Each round puts the
 * undecorated text into a labelled footer's spans, once on its own and once after eight unrelated DOM
 * writes in separate microtasks of the same frame (review B4's W1 sequence), and reads whether a frame
 * painted it. Injected, not a host render. Page DOM only.
 */
export const INJECTED_REWRITE: Stimulus = {
  id: "IR",
  name: "injected in-place footer rewrites, alone and after unrelated mutations in the same frame",
  prepare: async (page) => {
    const found = await openSession(page);
    await sleep(3000);
    return { openedVia: found.via, footer: found.footer };
  },
  run: async (page) => {
    await page.mouse.move(2, 2);
    return page.evaluate(async () => {
      const btn = Array.from(document.querySelectorAll<HTMLElement>('[role="button"][data-paseo-turn-desired-text]')).filter((e) => e.offsetParent !== null).at(-1);
      if (!btn) return { skipped: "no labelled footer on screen" };
      btn.scrollIntoView({ block: "center" });
      const spans = Array.from(btn.querySelectorAll<HTMLElement>('[dir="auto"]'));
      const base = btn.getAttribute("data-paseo-turn-base-duration")!;
      const ours = () => spans.every((s) => s.textContent === btn.getAttribute("data-paseo-turn-desired-text"));
      const noise = document.body.appendChild(document.createElement("div"));
      noise.style.cssText = "position:fixed;left:-99px;top:-99px";
      const frame = () => new Promise<void>((r) => requestAnimationFrame(() => r()));
      const afterFrame = () => new Promise<void>((r) => requestAnimationFrame(() => { const c = new MessageChannel(); c.port1.onmessage = () => r(); c.port2.postMessage(0); }));
      const round = async (unrelated: number) => {
        await new Promise((r) => setTimeout(r, 400));
        await frame();
        for (let i = 0; i < unrelated; i += 1) {
          noise.appendChild(document.createElement("span"));
          await Promise.resolve();
          await Promise.resolve();
        }
        const at = performance.now();
        for (const s of spans) s.textContent = base;
        await Promise.resolve();
        await Promise.resolve();
        const sameTask = ours();
        await afterFrame();
        const painted = !ours();
        while (!ours() && performance.now() - at < 2000) await frame();
        return { sameTask, painted, restoredMs: ours() ? performance.now() - at : null };
      };
      const summarize = (rows: { sameTask: boolean; painted: boolean; restoredMs: number | null }[]) => {
        const ms = rows.map((r) => r.restoredMs).filter((v): v is number => v !== null).sort((a, b) => a - b);
        return { rounds: rows.length, restoredBeforeTheTaskYielded: rows.filter((r) => r.sameTask).length, painted: rows.filter((r) => r.painted).length, restoredMsMedian: ms.length ? Math.round(ms[Math.floor(ms.length / 2)]!) : null, restoredMsMax: ms.length ? Math.round(ms.at(-1)!) : null, notRestored: rows.length - ms.length };
      };
      const alone = [];
      const afterUnrelated = [];
      for (let i = 0; i < 15; i += 1) {
        alone.push(await round(0));
        afterUnrelated.push(await round(8));
      }
      noise.remove();
      return { alone: summarize(alone), afterUnrelated: summarize(afterUnrelated) };
    });
  },
  grade: () => [],
};
