/**
 * The foreign-writer stimuli (FW sidebar copy, FWT footer module) and the timeline that says when
 * the loaded plugin stood down, what each 30 s probe did, and how it recovered.
 */
import { FW_MS, FW_PERIOD_MS, STYLE_ID, type Page } from "./config.mts";
import { focusParent, visibleRowPoints } from "./helpers.mts";
import { measureFooter, openSession } from "./footer.mts";
import { foreignWriter, oldFooterSource } from "./foreign-copy.mts";
import { countDelta, foreignOverwrites, readLedger } from "./identity.mts";
import type { FlapSpan, RawRecording } from "./recorder.mts";
import type { Stimulus } from "./stimuli.mts";
import { sleep } from "../paseo-harness.mts";

const RECOVERY_MS = 45_000;

/** In page: every time the current renderer writes rows or stylesheet. Self-contained. */
type ModeChange = { t: number; mode: string | null; reason: string | null };
type PluginWrite = { t: number; surface: string };

function installPluginWriteLog(cfg: { styleId: string }): void {
  const w = window as any;
  const log: Array<{ t: number; surface: "rows" | "style" | "overlay" }> = [];
  const modes: Array<{ t: number; mode: string | null; reason: string | null }> = [];
  w.__t196pluginWrites = log;
  w.__t196modes = modes;
  window.clearInterval(w.__t196modeTimer);
  w.__t196modeTimer = window.setInterval(() => {
    const conflict = w.__paseoFinderSidebarChildSessions?.status?.()?.conflict ?? null;
    if (modes.at(-1)?.mode !== (conflict?.mode ?? null)) modes.push({ t: performance.now(), mode: conflict?.mode ?? null, reason: conflict?.reason ?? null });
  }, 50);
  const oldCss = (text: string) => text.includes("gap:8px;height:32px");
  new MutationObserver((records) => {
    const t = performance.now();
    for (const m of records) {
      const target = (m.target.nodeType === 1 ? m.target : m.target.parentElement) as Element | null;
      if (target?.id === cfg.styleId) {
        if (!oldCss(target.textContent ?? "")) log.push({ t, surface: "style" });
        continue;
      }
      m.addedNodes.forEach((n) => {
        if (n.nodeType !== 1) return;
        const el = n as Element;
        if (el.id === cfg.styleId) log.push({ t, surface: "style" });
        else if (el.matches(".pff-row") || el.querySelector(".pff-row")) log.push({ t, surface: "rows" });
        else if ((el.getAttribute("data-paseo-finder-owner") ?? "").startsWith("sidebar-child-sessions:") && el.tagName !== "BUTTON") log.push({ t, surface: "overlay" });
      });
    }
  }).observe(document.documentElement, { childList: true, subtree: true, characterData: true });
}

const now = (page: Page): Promise<number> => page.evaluate(() => performance.now());

export const startForeign = async (page: Page) => {
  await page.evaluate(foreignWriter, { styleId: STYLE_ID, periodMs: FW_PERIOD_MS });
};
export const stopForeign = (page: Page): Promise<number> => page.evaluate(() => (window as any).__t196foreignStop());

/** What disposing the older copy does: origin/main's `clear()` removes its stylesheet and blocks. */
const removeForeignNodes = (page: Page) =>
  page.evaluate((styleId: string) => {
    document.getElementById(styleId)?.remove();
    document.querySelectorAll('[data-testid="paseo-finder-sidebar-child-rows"]').forEach((n) => n.remove());
  }, STYLE_ID);

async function runForeignWriter(page: Page): Promise<Record<string, unknown>> {
  const parent = await focusParent(page);
  const points = parent ? [parent.parent, ...parent.children] : await visibleRowPoints(page);
  const before = await readLedger(page);
  await page.evaluate(installPluginWriteLog, { styleId: STYLE_ID });
  const startedAt = await now(page);
  await startForeign(page);
  const begin = Date.now();
  for (let i = 0; Date.now() - begin < FW_MS; i += 1) {
    const p = points[i % points.length]!;
    await page.mouse.move(p.x, p.y, { steps: 3 });
    await sleep(2500);
  }
  const stoppedAt = await now(page);
  const foreignWrites = await stopForeign(page);
  await page.mouse.move(700, 450);
  // Phase A: it stopped writing but its nodes stay. Phase B: its nodes are removed, as a dispose does.
  await sleep(RECOVERY_MS);
  const cleanedAt = await now(page);
  await removeForeignNodes(page);
  await sleep(RECOVERY_MS);
  const after = await readLedger(page);
  const conflictLog = await page.evaluate(() => {
    const w = window as any;
    window.clearInterval(w.__t196modeTimer);
    return { modes: w.__t196modes, writes: w.__t196pluginWrites };
  }) as { modes: ModeChange[]; writes: PluginWrite[] };
  const timeline = await page.evaluate((since: number) => {
    const w = window as any;
    return {
      ledger: w.__t196ledger.changes.filter((c: any) => c.t >= since).map((c: any) => ({ t: c.t, counts: c.counts })),
      writes: w.__t196pluginWrites,
    };
  }, startedAt);
  const rel = (t: number) => Math.round((t - startedAt) / 100) / 10;
  const down = conflictLog.modes.find((m) => m.t >= startedAt && m.mode === "stood-down");
  const up = down ? conflictLog.modes.find((m) => m.t > down.t && m.mode === "active") : undefined;
  const downUntil = up?.t ?? Infinity;
  const writesBetween = (a: number, b: number) => conflictLog.writes.filter((w) => w.t >= a && w.t < b);
  const conflict = {
    // Sampled every 50 ms from the loaded build's own status().conflict.
    secondsToStandDown: down ? rel(down.t) : null,
    reason: down?.reason ?? null,
    ownWritesBeforeStandDown: down ? writesBetween(startedAt, down.t).length : null,
    // The resume render can land just before the 50 ms sampler sees "active" again: leave 300 ms out.
    ownWritesWhileStoodDown: down ? writesBetween(down.t + 100, downUntil - 300).map((w) => `${rel(w.t)}s ${w.surface}`).slice(0, 12) : null,
    resumedAtS: up ? rel(up.t) : null,
    writerStoppedAtS: rel(stoppedAt),
    nodesRemovedAtS: rel(cleanedAt),
    secondsToResumeAfterStop: up && up.t < cleanedAt ? rel(up.t) - rel(stoppedAt) : null,
    secondsToResumeAfterRemoval: up && up.t >= cleanedAt ? Math.round((up.t - cleanedAt) / 100) / 10 : null,
    modes: conflictLog.modes.map((m) => `${rel(m.t)}s ${m.mode}`),
    eventsAdded: countDelta(before.events, after.events),
  };
  return { startedAt, stoppedAt, cleanedAt, downAt: down?.t ?? null, foreignWrites, countsBefore: before.counts, countsAfter: after.counts, timeline, conflict };
}

const sidebarOverwrites = (counts: Record<string, number>, surface: string) =>
  counts[`sidebar-child-sessions|${surface}|foreign-overwrite|legacy`] ?? 0;

/** Turns the raw run into the numbers asked for: time to stand down, per-minute state, probes, recovery. */
function governorReport(raw: RawRecording, events: FlapSpan[], extra: any): Record<string, unknown> {
  const { startedAt, stoppedAt, timeline, countsBefore } = extra;
  const rel = (t: number) => Math.round((t - startedAt) / 100) / 10;
  const standDownAt: Record<string, number | null> = {};
  for (const surface of ["style", "tab-block"]) {
    const hit = timeline.ledger.find((c: any) => sidebarOverwrites(c.counts, surface) > sidebarOverwrites(countsBefore, surface));
    standDownAt[surface] = hit?.t ?? null;
  }
  const settled = extra.downAt ?? Math.max(...Object.values(standDownAt).map((t) => t ?? Infinity));
  const frames = raw.frames;
  const durationsIn = (from: number, to: number) => {
    const out = { mixedMs: 0, oldOnlyMs: 0, newOnlyMs: 0, noRowsMs: 0 };
    const variants = new Set<string>();
    let duplicateFrames = 0;
    for (let i = 0; i < frames.length; i += 1) {
      const f = frames[i];
      const start = Math.max(from, f.t);
      const end = Math.min(to, frames[i + 1]?.t ?? f.t);
      if (end <= start) continue;
      if (!f.lightRows) out.noRowsMs += end - start;
      else if (!f.legacyRows) out.newOnlyMs += end - start;
      else if (f.legacyRows === f.lightRows) out.oldOnlyMs += end - start;
      else out.mixedMs += end - start;
      if (Object.entries(f.decor).some(([k, n]) => k.startsWith("child-row|") && (n as number) > 1)) duplicateFrames += 1;
      for (const [k, g] of Object.entries(f.geom)) if (k.startsWith("light|")) variants.add(g as string);
    }
    return {
      mixedMs: Math.round(out.mixedMs),
      oldOnlyMs: Math.round(out.oldOnlyMs),
      newOnlyMs: Math.round(out.newOnlyMs),
      noRowsMs: Math.round(out.noRowsMs),
      rowVariants: [...variants],
      framesWithDuplicateRows: duplicateFrames,
    };
  };
  const flapsIn = (from: number, to: number) => events.filter((e) => e.from >= from && e.from < to).length;

  const minutes: Array<Record<string, unknown>> = [];
  const phases: Record<string, unknown> = {};
  if (Number.isFinite(settled)) {
    // How often this build rewrote while still contesting: the governor only counts an overwrite when it renders.
    const contesting = timeline.writes.filter((write: any) => write.t >= startedAt && write.t < settled);
    phases.beforeStandDown = {
      seconds: rel(settled),
      flaps: flapsIn(startedAt, settled),
      pluginWrites: contesting.length,
      pluginWriteAtS: contesting.slice(0, 12).map((write: any) => rel(write.t)),
      lastFlapAtS: events.length ? rel(Math.max(...events.filter((e) => e.from >= startedAt && e.from < stoppedAt).map((e) => e.from), startedAt)) : null,
      ...durationsIn(startedAt, settled),
    };
    for (let from = settled, i = 1; from < stoppedAt - 1000; from += 60_000, i += 1) {
      const to = Math.min(stoppedAt, from + 60_000);
      minutes.push({ minute: i, seconds: Math.round((to - from) / 1000), flaps: flapsIn(from, to), ...durationsIn(from, to) });
    }
  }

  // Plugin writes after it stood down are its probes; writes within 2 s belong to one probe.
  const probes: Array<{ atS: number; surfaces: string[]; flaps: number; newRowsVisibleMs: number; recorded: number }> = [];
  if (Number.isFinite(settled)) {
    let last = -Infinity;
    let group: { t: number; surfaces: Set<string> } | null = null;
    const groups: Array<{ t: number; surfaces: Set<string> }> = [];
    for (const write of timeline.writes) {
      if (write.t <= settled + 1500 || write.t >= stoppedAt) continue;
      if (write.t - last > 2000) groups.push((group = { t: write.t, surfaces: new Set() }));
      group!.surfaces.add(write.surface);
      last = write.t;
    }
    const totalAt = (t: number) => foreignOverwrites([...timeline.ledger].reverse().find((c: any) => c.t <= t)?.counts ?? countsBefore);
    for (const g of groups) {
      const state = durationsIn(g.t - 100, g.t + 5000);
      probes.push({
        atS: rel(g.t),
        surfaces: [...g.surfaces],
        flaps: flapsIn(g.t - 100, g.t + 5000),
        newRowsVisibleMs: state.newOnlyMs + state.mixedMs,
        recorded: totalAt(g.t + 5000) - totalAt(g.t - 100),
      });
    }
  }

  const end = frames[frames.length - 1];
  // Frames are stored only when something changed, so the old rows last until the next stored one.
  let lastOld = -1;
  for (let i = 0; i < frames.length; i += 1) if (frames[i].legacyRows > 0) lastOld = i;
  const cleared = frames[lastOld + 1]?.t;
  const recovery = {
    oldRowsAtStop: [...frames].reverse().find((f) => f.t <= stoppedAt)?.legacyRows ?? 0,
    secondsUntilNoOldRow: end.legacyRows ? null : lastOld >= 0 && cleared > stoppedAt ? Math.round((cleared - stoppedAt) / 100) / 10 : 0,
    oldRowsAtEnd: end.legacyRows,
    newRowsAtStart: frames[0].lightRows,
    newRowsAtEnd: end.lightRows - end.legacyRows,
    modelTagsAtStart: Object.keys(frames[0].decor).filter((k) => k.startsWith("row-model-tag|")).length,
    modelTagsAtEnd: Object.keys(end.decor).filter((k) => k.startsWith("row-model-tag|")).length,
    flapsAfterStop: flapsIn(stoppedAt, Infinity),
  };
  // What a person sees change: the child rows going from one design to the other (stored frames only change on change).
  const switches: string[] = [];
  let design = "";
  for (const f of frames) {
    const next = !f.lightRows ? "no rows" : !f.legacyRows ? "new" : f.legacyRows === f.lightRows ? "old" : "mixed";
    if (next !== design) switches.push(`${rel(f.t)}s ${next}`);
    design = next;
  }
  return {
    designSwitches: { count: switches.length - 1, sequence: switches.slice(0, 12) },
    foreignSeconds: rel(stoppedAt),
    secondsToStandDown: Object.fromEntries(Object.entries(standDownAt).map(([k, t]) => [k, t === null ? null : rel(t)])),
    phases,
    minutes,
    probes,
    recovery,
  };
}

export const FOREIGN_STIMULUS: Stimulus = {
  id: "FW",
  name: `foreign writer (older copy) every ${FW_PERIOD_MS} ms${FW_PERIOD_MS <= 300 ? " and on hover" : ""}, ${FW_MS / 1000} s plus recovery`,
  run: runForeignWriter,
  finish: (raw, events, extra: any) => {
    const added = Object.fromEntries(
      Object.entries(extra.countsAfter as Record<string, number>).map(([k, n]) => [k, n - (extra.countsBefore[k] ?? 0)]).filter(([, n]) => n),
    );
    return {
      foreignWrites: extra.foreignWrites,
      reportedByPlugin: foreignOverwrites(added) ? added : null,
      conflict: extra.conflict,
      governor: governorReport(raw, events, extra),
    };
  },
};

export const FOREIGN_FOOTER: Stimulus = {
  id: "FWT",
  name: `foreign writer: origin/main turn-footer module on a 300 ms timer, ${FW_MS / 1000} s`,
  prepare: async (page) => {
    await openSession(page);
    await sleep(3000);
  },
  run: async (page) => {
    const old = oldFooterSource();
    if (!old) return { skipped: "origin/main source not readable" };
    await page.evaluate(old.code); // in page memory only
    await page.evaluate(() => {
      const w = window as any;
      w.__t196oldRuns = { calls: 0, footerWrites: 0, errors: [] as string[] };
      w.__t196footerTimer = window.setInterval(() => {
        try {
          w.__t196oldRuns.footerWrites += w.__t196oldFooter().turnFootersUpdated;
          w.__t196oldRuns.calls += 1;
        } catch (err) {
          w.__t196oldRuns.errors.push(String(err).slice(0, 120));
        }
      }, 300);
    });
    const measured = await measureFooter(page, FW_MS);
    const oldRuns = await page.evaluate(() => {
      window.clearInterval((window as any).__t196footerTimer);
      const runs = (window as any).__t196oldRuns;
      return { ...runs, errors: runs.errors.slice(0, 2) };
    });
    return { oldRevision: old.rev, oldRuns, ...measured };
  },
};
