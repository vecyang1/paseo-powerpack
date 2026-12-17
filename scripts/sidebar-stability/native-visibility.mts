/**
 * NV: how long React's own text is on screen after it overwrites a label the plugin had written.
 * Run alone and with the same arguments before and after a change:
 *   ... --only NV --idle-ms 180000 [--session-workspace wks_...] [--bundle <tree>]
 *
 * One "rewrite" = an element carrying `data-paseo-finder-desired-text` whose text stops matching it.
 * One "mount" = a visible finished turn footer that has not been labelled yet (a fresh React node).
 *  - The mutation observer is registered by an init script, before the plugin's own, so it sees the
 *    native text even when the plugin restores it in the same microtask checkpoint.
 *  - `frames` = animation frames that began while it was native; `paintedFrames` = those where it
 *    was still native in a task posted from that frame, i.e. after the rendering step.
 *  - `domMs` = rewrite to restore; `visibleMs` = first painted native frame to the first frame
 *    after the restore (0 when no frame was painted).
 * A calibration before the run makes one rewrite that no frame can see, one held 200 ms and one
 * unlabelled footer held 200 ms. NV stays idle; NVS switches between two sessions ten times.
 */
import { LIGHT_ROW, type Page } from "./config.mts";
import { openSession } from "./footer.mts";
import { localRows } from "./helpers.mts";
import type { Stimulus } from "./stimuli.mts";
import { sleep } from "../paseo-harness.mts";

/** Init script. Idle until `start()`. Self-contained. */
export function installRewriteMeter(): void {
  const w = window as any;
  const ATTR = "data-paseo-finder-desired-text";
  const LABELLED = "data-paseo-turn-desired-text";
  const FOOT = '[role="button"][aria-label*=", ended "]';
  type Hit = { mount: boolean; where: string; shown: string; wanted: string; at: number; frames: number; paintedFrames: number; firstPainted: number | null; domMs: number; visibleMs: number; end: string };
  let open = new Map<Element, Hit>();
  let done: Hit[] = [];
  let closing: Hit[] = [];
  let running = false;
  let frames = 0;
  let maxGap = 0;
  let last = 0;
  let startedAt = 0;
  const bareFooter = (el: Element) => el.matches(FOOT) && !el.hasAttribute(LABELLED) && (el as HTMLElement).offsetParent !== null;
  const nativeNow = (el: Element) => el.isConnected && (el.hasAttribute(ATTR) ? el.textContent !== el.getAttribute(ATTR) : bareFooter(el));
  const scan = () => {
    if (!running) return;
    const t = performance.now();
    for (const [el, hit] of open) {
      if (nativeNow(el)) continue;
      hit.domMs = t - hit.at;
      hit.end = el.isConnected ? "restored" : "removed";
      open.delete(el);
      closing.push(hit);
    }
    document.querySelectorAll(`[${ATTR}]`).forEach((el) => {
      if (open.has(el) || !nativeNow(el)) return;
      const where = (el.closest("[data-testid]")?.getAttribute("data-testid") ?? el.tagName).replace(/(-host:|-remote:|-srv_|_srv_).*/, "");
      open.set(el, { mount: false, where, shown: (el.textContent ?? "").slice(0, 32), wanted: (el.getAttribute(ATTR) ?? "").slice(0, 32), at: t, frames: 0, paintedFrames: 0, firstPainted: null, domMs: 0, visibleMs: 0, end: "open" });
    });
    document.querySelectorAll(FOOT).forEach((el) => {
      if (open.has(el) || !bareFooter(el)) return;
      const text = Array.from(el.querySelectorAll('[dir="auto"]'), (s) => s.textContent ?? "").join(" || ").slice(0, 32);
      open.set(el, { mount: true, where: "footer-mount", shown: text, wanted: "", at: t, frames: 0, paintedFrames: 0, firstPainted: null, domMs: 0, visibleMs: 0, end: "open" });
    });
  };
  new MutationObserver(scan).observe(document, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: [ATTR, LABELLED] });
  const tick = (now: number) => {
    if (!running) return;
    frames += 1;
    maxGap = Math.max(maxGap, now - last);
    last = now;
    // A restore seen in an earlier frame: this is the first frame that can show the new text.
    for (const hit of closing) {
      if (hit.firstPainted !== null) hit.visibleMs = now - hit.firstPainted;
      done.push(hit);
    }
    closing = [];
    const seen = [...open].filter(([el]) => nativeNow(el));
    for (const [, hit] of seen) hit.frames += 1;
    if (seen.length) {
      const channel = new MessageChannel();
      channel.port1.onmessage = () => {
        for (const [el, hit] of seen) {
          if (!nativeNow(el)) continue;
          hit.paintedFrames += 1;
          hit.firstPainted ??= now;
        }
      };
      channel.port2.postMessage(0);
    }
    requestAnimationFrame(tick);
  };
  w.__t196rewrites = {
    start() {
      open = new Map();
      done = [];
      closing = [];
      running = true;
      frames = 0;
      maxGap = 0;
      startedAt = last = performance.now();
      scan();
      requestAnimationFrame(tick);
    },
    stop() {
      running = false;
      const t = performance.now();
      for (const hit of closing) done.push(hit);
      for (const hit of open.values()) done.push({ ...hit, domMs: t - hit.at, visibleMs: hit.firstPainted === null ? 0 : t - hit.firstPainted });
      return { seconds: (t - startedAt) / 1000, frames, maxFrameGapMs: maxGap, hits: done };
    },
  };
}

/** Two rewrites of a label of our own: one restored before any frame, one held for 200 ms. */
async function calibrate(page: Page): Promise<Record<string, unknown>> {
  return page.evaluate(async () => {
    const w = window as any;
    const el = document.createElement("div");
    el.setAttribute("data-paseo-finder-desired-text", "wanted");
    el.textContent = "wanted";
    el.style.cssText = "position:fixed;left:0;top:0;z-index:99999";
    document.body.appendChild(el);
    w.__t196rewrites.start();
    await new Promise((r) => setTimeout(r, 100));
    el.textContent = "native-short";
    await new Promise<void>((r) => queueMicrotask(() => queueMicrotask(() => r())));
    el.textContent = "wanted";
    await new Promise((r) => setTimeout(r, 100));
    el.textContent = "native-long";
    await new Promise((r) => setTimeout(r, 200));
    el.textContent = "wanted";
    await new Promise((r) => setTimeout(r, 100));
    // An unlabelled footer of our own, labelled after 200 ms.
    const foot = document.createElement("div");
    foot.setAttribute("role", "button");
    foot.setAttribute("aria-label", "t196 calibration, ended now");
    foot.innerHTML = '<span dir="auto">t196-mount</span>';
    foot.style.cssText = "position:absolute;left:0;top:20px;z-index:99999";
    document.body.appendChild(foot);
    await new Promise((r) => setTimeout(r, 200));
    foot.setAttribute("data-paseo-turn-desired-text", "labelled");
    await new Promise((r) => setTimeout(r, 100));
    const hits = w.__t196rewrites.stop().hits;
    const mine = hits.filter((h: any) => h.wanted === "wanted");
    const mount = hits.find((h: any) => h.mount && h.shown === "t196-mount");
    el.remove();
    foot.remove();
    const short = mine.find((h: any) => h.shown === "native-short");
    const long = mine.find((h: any) => h.shown === "native-long");
    // A loaded page may paint only a few frames in 200 ms: require painting and the time, not a frame rate.
    const held = (h: any) => Boolean(h && h.paintedFrames >= 1 && h.domMs >= 180 && h.visibleMs >= 180);
    const ok = Boolean(short && short.paintedFrames === 0 && held(long) && held(mount));
    return { ok, mount: mount ? { paintedFrames: mount.paintedFrames, visibleMs: Math.round(mount.visibleMs) } : "not seen", short: short ? { paintedFrames: short.paintedFrames, domMs: Math.round(short.domMs) } : "not seen", long: long ? { paintedFrames: long.paintedFrames, domMs: Math.round(long.domMs), visibleMs: Math.round(long.visibleMs) } : "not seen" };
  });
}

const stats = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? { median: Math.round(sorted[Math.floor(sorted.length / 2)]!), max: Math.round(sorted.at(-1)!) } : null;
};

function summarizeHits(hits: any[], seconds: number) {
  const painted = hits.filter((h) => h.paintedFrames > 0);
  const perMin = (n: number) => Math.round((n / seconds) * 600) / 10;
  return {
    rewrites: hits.length,
    rewritesPerMin: perMin(hits.length),
    painted: painted.length,
    paintedPerMin: perMin(painted.length),
    paintedFramesEach: painted.map((h) => h.paintedFrames),
    visibleMs: stats(painted.map((h) => h.visibleMs)),
    domMs: stats(hits.map((h) => h.domMs)),
    stillNativeAtEnd: hits.filter((h) => h.end === "open").length,
  };
}

async function report(page: Page): Promise<Record<string, unknown>> {
  const raw = await page.evaluate(() => (window as any).__t196rewrites.stop());
  const text = raw.hits.filter((h: any) => !h.mount);
  const byWhere = raw.hits.reduce((out: Record<string, number>, h: any) => ((out[h.where] = (out[h.where] ?? 0) + 1), out), {});
  return {
    seconds: Math.round(raw.seconds),
    frames: raw.frames,
    maxFrameGapMs: Math.round(raw.maxFrameGapMs),
    turnFooter: summarizeHits(text.filter((h: any) => h.where.startsWith("turn-footer")), raw.seconds),
    footerMount: summarizeHits(raw.hits.filter((h: any) => h.mount), raw.seconds),
    otherLabels: summarizeHits(text.filter((h: any) => !h.where.startsWith("turn-footer")), raw.seconds),
    byWhere,
    samples: raw.hits.slice(0, 8).map((h: any) => ({ where: h.where, shown: h.shown, wanted: h.wanted, frames: h.frames, paintedFrames: h.paintedFrames, visibleMs: Math.round(h.visibleMs), domMs: Math.round(h.domMs) })),
  };
}

const judged = (_raw: unknown, _events: unknown, extra: any) => (extra.calibration?.ok ? extra : { ...extra, skipped: extra.skipped ?? "the meter failed its calibration" });
const start = (page: Page) => page.evaluate(() => (window as any).__t196rewrites.start());

/** Child rows whose session shows a finished turn footer; the first two are switched between. */
async function twoSessions(page: Page): Promise<string[]> {
  const found: string[] = [];
  const seen = new Set<string>();
  const ids: string[] = await page.$$eval(localRows("idle,running"), (els: Element[]) => els.map((el) => el.getAttribute("data-agent-id")!));
  for (const id of ids.slice(0, 8)) {
    const row = await page.$(`${LIGHT_ROW}[data-agent-id="${id}"]`);
    if (!row) continue;
    await row.scrollIntoViewIfNeeded();
    await row.click();
    await sleep(3000);
    const labels: string[] = await page.$$eval('[role="button"][aria-label*=", ended "]', (els: Element[]) => els.filter((e) => (e as HTMLElement).offsetParent).map((e) => e.getAttribute("aria-label")!));
    const label = labels.at(-1);
    if (label && !seen.has(label)) {
      seen.add(label);
      found.push(id);
    }
    if (found.length === 2) break;
  }
  return found;
}

export function nativeVisibility(idleMs: number): Stimulus {
  return {
    id: "NV",
    name: `native text after a rewrite, ${idleMs / 1000} s idle with a session open`,
    prepare: async (page) => {
      const found = await openSession(page);
      await sleep(3000);
      return { openedVia: found.via, footer: found.footer, calibration: await calibrate(page) };
    },
    run: async (page) => {
      await start(page);
      let workingSamples = 0;
      const end = Date.now() + idleMs;
      while (Date.now() < end) {
        await sleep(Math.min(5000, Math.max(0, end - Date.now())));
        workingSamples += (await page.$('[data-testid="turn-working-elapsed"]')) ? 1 : 0;
      }
      return { ...(await report(page)), sessionWasWorking: workingSamples > 0 };
    },
    finish: judged,
  };
}

let switched: string[] = [];

export const NATIVE_ON_SWITCH: Stimulus = {
  id: "NVS",
  name: "native text while switching between two sessions, ten switches",
  prepare: async (page) => {
    switched = await twoSessions(page);
    await sleep(2000);
    return { sessionsFound: switched.length, calibration: await calibrate(page) };
  },
  run: async (page) => {
    if (switched.length < 2) return { skipped: "fewer than two sessions with a finished turn" };
    await start(page);
    for (let i = 0; i < 10; i += 1) {
      const row = await page.$(`${LIGHT_ROW}[data-agent-id="${switched[i % 2]}"]`);
      if (!row) return { skipped: `a switched session left the sidebar after ${i} switches` };
      await row.click();
      await sleep(2500);
    }
    return { switches: 10, ...(await report(page)) };
  },
  grade: () => [],
  finish: judged,
};
