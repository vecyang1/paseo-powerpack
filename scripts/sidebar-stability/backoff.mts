/**
 * BO: a second writer that rewrites one turn footer every 10 ms (wave 4.1, D27).
 *   ... --only BO --session-workspace wks_... [--bundle <tree>]
 * Phase `native` writes the host's undecorated text; phase `12h` writes what a 12-hour older copy
 * would write. Read back: the `sync-backoff` event and its writer, the gaps between our restores,
 * the text after the writer stops, the real ledger rows of this page, the Settings row, and that no
 * key or row names `foreign`. Page DOM only; the plugin reports to the ledger as it always does.
 */
import fs from "node:fs";
import path from "node:path";
import type { Page } from "./config.mts";
import { openSession } from "./footer.mts";
import { openSettings } from "./panel.mts";
import type { Stimulus } from "./stimuli.mts";
import { sleep } from "../paseo-harness.mts";

const FIGHT_MS = 12_000;
const SETTLE_MS = 6_000;
const RATE_MS = 125;
const LEDGER = path.join(process.env.HOME!, ".paseo/file-inspector-finder/flaps.jsonl");

const events = (page: Page): Promise<Record<string, number>> =>
  page.evaluate(() => ({ ...((window as any).__paseoFinderDomBus?.flaps?.().eventCounts ?? {}) }));

async function fight(page: Page, phase: "native" | "12h"): Promise<Record<string, unknown>> {
  return page.evaluate(
    async ({ phase, fightMs, settleMs }: { phase: string; fightMs: number; settleMs: number }) => {
      const footers = Array.from(document.querySelectorAll<HTMLElement>('[role="button"][data-paseo-turn-desired-text]')).filter((e) => e.offsetParent !== null);
      const btn = footers.at(-1);
      if (!btn) return { skipped: "no labelled footer on screen" };
      btn.scrollIntoView({ block: "center" });
      const spans = Array.from(btn.querySelectorAll<HTMLElement>('[dir="auto"]'));
      const desired = () => btn.getAttribute("data-paseo-turn-desired-text")!;
      const base = btn.getAttribute("data-paseo-turn-base-duration")!;
      const foreignText = phase === "native" ? base : `${base} · 6:33 PM`;
      if (foreignText === desired()) return { skipped: "the writer's text equals ours" };
      const ours = () => spans.every((s) => s.textContent === desired());
      const flaps = () => (window as any).__paseoFinderDomBus.flaps().eventCounts as Record<string, number>;
      const backoffs = () => Object.entries(flaps()).filter(([k]) => k.includes("|sync-backoff|")).reduce((n, [, v]) => n + v, 0);

      const writes: number[] = [];
      const restores: number[] = [];
      let engagedAt: number | null = null;
      const startCount = backoffs();
      const observer = new MutationObserver(() => {
        const now = performance.now();
        // The writer's text never equals our label, so a match here is a restore. The plugin's observer was
        // registered first, so it has already run when this one does.
        if (ours() && (!restores.length || now - restores.at(-1)! > 5)) restores.push(now);
        if (engagedAt === null && backoffs() > startCount) engagedAt = now;
      });
      observer.observe(btn, { subtree: true, childList: true, characterData: true });
      // The plugin asks the window for its trailing timer and frame at call time, so both can be timed.
      const nativeTimeout = window.setTimeout;
      const nativeFrame = window.requestAnimationFrame;
      const timers: { asked: number; took: number }[] = [];
      const frameWaits: number[] = [];
      const fromFallback = () => /scheduleFallbackWrite|enqueueFallbackRaf|onTimer/.test(new Error().stack ?? "");
      (window as any).setTimeout = (fn: () => void, ms?: number, ...rest: unknown[]) => {
        if (!fromFallback()) return nativeTimeout(fn, ms, ...rest);
        const at = performance.now();
        return nativeTimeout(() => {
          timers.push({ asked: ms ?? 0, took: performance.now() - at });
          fn();
        }, ms);
      };
      window.requestAnimationFrame = (fn: FrameRequestCallback) => {
        if (!fromFallback()) return nativeFrame.call(window, fn);
        const at = performance.now();
        return nativeFrame.call(window, (ts) => {
          frameWaits.push(performance.now() - at);
          fn(ts);
        });
      };
      // Who wrote our label: the call path of every write inside this footer that matches it.
      const paths: { at: number; path: string }[] = [];
      const patched: [object, string, PropertyDescriptor][] = [];
      for (const [proto, prop] of [[Node.prototype, "textContent"], [Node.prototype, "nodeValue"], [CharacterData.prototype, "data"]] as const) {
        const descriptor = Object.getOwnPropertyDescriptor(proto, prop)!;
        patched.push([proto, prop, descriptor]);
        Object.defineProperty(proto, prop, {
          ...descriptor,
          set(this: Node, value: string) {
            descriptor.set!.call(this, value);
            if (value !== desired() || !btn.contains(this) || (paths.length && performance.now() - paths.at(-1)!.at < 5)) return;
            const limit = (Error as any).stackTraceLimit;
            (Error as any).stackTraceLimit = 30;
            const names = [...(new Error().stack ?? "").matchAll(/^\s*at (?:async )?(?:new )?([\w$.<>]+)/gm)].map((m) => m[1]!);
            (Error as any).stackTraceLimit = limit;
            const known = names.filter((n) => /runPass|syncOnPointer|flushBus|invokeSyncSubscriber|enqueueFallbackRaf|decorateSessionTimestampsDom|createVisibilityAwareInterval|tick|flush/i.test(n));
            paths.push({ at: performance.now(), path: known.join(" < ") || names.slice(1, 6).join(" < ") });
          },
        });
      }
      const write = () => {
        for (const s of spans) s.textContent = foreignText;
        writes.push(performance.now());
      };
      const timer = window.setInterval(write, 10);
      await new Promise((r) => setTimeout(r, fightMs));
      clearInterval(timer);
      const stoppedAt = performance.now();
      let oursAt: number | null = null;
      while (performance.now() - stoppedAt < settleMs) {
        if (ours()) {
          oursAt ??= performance.now();
        } else {
          oursAt = null;
        }
        await new Promise((r) => requestAnimationFrame(r));
      }
      observer.disconnect();
      for (const [proto, prop, descriptor] of patched) Object.defineProperty(proto, prop, descriptor);
      window.setTimeout = nativeTimeout;
      window.requestAnimationFrame = nativeFrame;
      return { paths, timers, frameWaits, writes, restores, engagedAt, stoppedAt, startedAt: writes[0], backoffEvents: backoffs() - startCount, oursAfterMs: oursAt === null ? null : oursAt - stoppedAt, finalText: spans.map((s) => s.textContent), desired: desired() };
    },
    { phase, fightMs: FIGHT_MS, settleMs: SETTLE_MS },
  );
}

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? Math.round(sorted[Math.floor(sorted.length / 2)]! * 10) / 10 : null;
};

/** Which code wrote our label while the backoff was engaged, and who was behind any write inside the rate. */
function restorePaths(raw: any, during: number[]) {
  if (raw.engagedAt === null || !during.length) return {};
  const engaged = raw.paths.filter((p: any) => p.at > raw.engagedAt && p.at < raw.stoppedAt);
  const tally: Record<string, number> = {};
  for (const p of engaged) tally[p.path] = (tally[p.path] ?? 0) + 1;
  const early = engaged.slice(1).flatMap((p: any, i: number) => (p.at - engaged[i].at < RATE_MS - 2 ? [{ gapMs: Math.round(p.at - engaged[i].at), first: engaged[i].path, second: p.path }] : []));
  return { writePaths: tally, writesInsideRate: early };
}

function summarize(raw: any) {
  if (raw.skipped) return raw;
  const gaps = (values: number[]) => values.slice(1).map((v, i) => v - values[i]!);
  const during = raw.restores.filter((t: number) => t < raw.stoppedAt);
  const engaged = raw.engagedAt === null ? [] : during.filter((t: number) => t > raw.engagedAt);
  const engagedGaps = gaps(engaged);
  return {
    writerWrites: raw.writes.length,
    writerGapMedianMs: median(gaps(raw.writes)),
    engagedAfterMs: raw.engagedAt === null ? null : Math.round(raw.engagedAt - raw.startedAt),
    restoresBeforeEngaging: raw.engagedAt === null ? during.length : during.filter((t: number) => t <= raw.engagedAt).length,
    restoresWhileEngaged: engaged.length,
    engagedSeconds: raw.engagedAt === null ? 0 : Math.round((raw.stoppedAt - raw.engagedAt) / 100) / 10,
    restoreGapMinMs: engagedGaps.length ? Math.round(Math.min(...engagedGaps)) : null,
    restoreGapMedianMs: median(engagedGaps),
    restoreGapsUnderRate: engagedGaps.filter((g: number) => g < RATE_MS - 2).length,
    backoffEvents: raw.backoffEvents,
    oursAfterStopMs: raw.oursAfterMs === null ? null : Math.round(raw.oursAfterMs),
    finalTextIsOurs: raw.finalText.every((t: string) => t === raw.desired),
    trailingTimers: { count: raw.timers.length, askedMedianMs: median(raw.timers.map((t: any) => t.asked)), tookMedianMs: median(raw.timers.map((t: any) => t.took)) },
    fallbackFrameWaitMedianMs: median(raw.frameWaits),
    fallbackFrames: raw.frameWaits.length,
    ...restorePaths(raw, during),
  };
}

function ledgerRows(instanceId: string): any[] {
  return fs
    .readFileSync(LEDGER, "utf8")
    .split("\n")
    .flatMap((line) => {
      try {
        const row = JSON.parse(line);
        return row.instanceId === instanceId ? [row] : [];
      } catch {
        return [];
      }
    });
}

export const BACKOFF: Stimulus = {
  id: "BO",
  name: "a writer rewriting one footer every 10 ms: backoff, rate, recovery, ledger, settings",
  prepare: async (page) => {
    const found = await openSession(page);
    await sleep(3000);
    return { openedVia: found.via, footer: found.footer };
  },
  run: async (page) => {
    await page.mouse.move(2, 2);
    const native = summarize(await fight(page, "native"));
    await sleep(3000);
    const older = summarize(await fight(page, "12h"));
    const pageEvents = await events(page);
    const counts: Record<string, number> = await page.evaluate(() => ({ ...((window as any).__paseoFinderDomBus.flaps().counts ?? {}) }));
    const instanceId: string = await page.evaluate(() => (window as any)[Symbol.for("paseo.powerpack.window-instances.v2")].currentLeaderId);
    // The next ledger report carries the events; reports come about every 40 s.
    let rows: any[] = [];
    for (let waited = 0; waited < 90_000; waited += 3000) {
      rows = ledgerRows(instanceId);
      if (rows.some((r) => Object.keys(r.eventCounts ?? {}).some((k) => k.includes("|sync-backoff|")))) break;
      await sleep(3000);
    }
    const last = rows.at(-1) ?? {};
    await openSettings(page);
    await sleep(2000);
    const settingsRow: string[] = await page.evaluate(() => {
      const lines = document.body.innerText.split("\n").map((l) => l.trim()).filter(Boolean);
      const at = lines.findIndex((l) => /Events \(last 10 min\)|近 10 分钟事件/.test(l));
      // One line: "Events (last 10 min): N (module surface kind writer: count, ...)", top six kinds only.
      return at < 0 ? [] : lines.slice(at, at + 1);
    });
    await page.goBack();
    const names = [...Object.keys(pageEvents), ...Object.keys(counts), ...rows.flatMap((r) => [...Object.keys(r.eventCounts ?? {}), ...Object.keys(r.counts ?? {}), JSON.stringify(r.evidence ?? [])]), ...settingsRow];
    return {
      instanceId,
      native,
      older,
      pageEvents,
      pageFlapCounts: counts,
      ledger: { rows: rows.length, eventCounts: last.eventCounts ?? null, last10mEventCounts: last.last10mEventCounts ?? null, totalFlaps: last.totalFlaps ?? null },
      settingsRow,
      namesForeign: names.filter((n) => /foreign(?![- ]overwrite)|other writer|外部写入/i.test(n)),
    };
  },
  grade: (extra: any) => {
    const failed: string[] = [];
    for (const phase of [extra.native, extra.older]) {
      if (!phase || phase.skipped) continue;
      if (!phase.backoffEvents) failed.push("no-sync-backoff");
      if (phase.restoreGapsUnderRate) failed.push("restored-faster-than-rate");
      if (!phase.finalTextIsOurs) failed.push("text-not-ours-after-stop");
    }
    if (!Object.keys(extra.pageEvents ?? {}).some((k) => k.includes("|sync-backoff|native"))) failed.push("writer-not-native");
    if (!Object.keys(extra.ledger?.eventCounts ?? {}).some((k) => k.includes("|sync-backoff|"))) failed.push("not-in-ledger");
    if (!extra.settingsRow?.some((l: string) => /sync.?backoff|退避/i.test(l))) failed.push("not-in-settings-row");
    if (extra.namesForeign?.length) failed.push("foreign-named");
    return [...new Set(failed)];
  },
  finish: (_raw, _events, extra: any) => (extra.native?.skipped || extra.older?.skipped ? { ...extra, skipped: extra.native?.skipped ?? extra.older?.skipped } : extra),
};
