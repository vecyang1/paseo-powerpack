/** The single-copy stimuli (S0..S11, T1). Each one only navigates, hovers, presses or right-clicks. */
import { IDLE_MS, PREFS_KEY, type Page } from "./config.mts";
import { focusParent, listOrder, localRows, suspendedNow, visibleRowPoints } from "./helpers.mts";
import { measureFooter, openSession } from "./footer.mts";
import type { FlapSpan, RawRecording } from "./recorder.mts";
import { sleep } from "../paseo-harness.mts";

export interface Stimulus {
  id: string;
  name: string;
  /** Navigation that must finish before recording starts. */
  prepare?: (page: Page) => Promise<Record<string, unknown> | void>;
  run: (page: Page) => Promise<Record<string, unknown> | void>;
  /** For stimuli that leave the sidebar on purpose: these failures replace the sidebar verdicts. */
  grade?: (extra: any, recorderAdded: Record<string, number>, events: Record<string, number>) => string[];
  /** Replaces the raw `run` result once the recording is analysed. */
  finish?: (raw: RawRecording, events: FlapSpan[], extra: Record<string, unknown>) => Record<string, unknown>;
}

export const STIMULI: Stimulus[] = [
  {
    id: "S0",
    name: `idle ${IDLE_MS / 1000} s`,
    run: async () => {
      await sleep(IDLE_MS);
    },
  },
  {
    id: "S1",
    name: "mouse sweep over visible rows, twice",
    run: async (page) => {
      await focusParent(page);
      const points = await visibleRowPoints(page);
      for (let pass = 0; pass < 2; pass += 1) {
        for (const p of points) {
          await page.mouse.move(p.x, p.y, { steps: 4 });
          await sleep(90);
        }
      }
      await page.mouse.move(700, 450);
      return { rowsSwept: points.length };
    },
  },
  {
    id: "S2",
    name: "hover a parent, then each child",
    run: async (page) => {
      const f = await focusParent(page);
      if (!f) return { skipped: "no parent with listed children" };
      await page.mouse.move(f.parent.x, f.parent.y, { steps: 4 });
      await sleep(1200);
      for (const c of f.children) {
        await page.mouse.move(c.x, c.y, { steps: 4 });
        await sleep(600);
      }
      await page.mouse.move(f.parent.x, f.parent.y, { steps: 4 });
      await sleep(600);
      await page.mouse.move(700, 450);
      return { childrenHovered: f.children.length };
    },
  },
  {
    id: "S3",
    name: "press, 8 px sideways jitter, release on a parent row",
    run: async (page) => {
      const f = await focusParent(page, true);
      if (!f) return { skipped: "no parent with listed children" };
      const before = await listOrder(page, f.parentTestId);
      await page.mouse.move(f.parent.x, f.parent.y);
      await page.mouse.down();
      await page.mouse.move(f.parent.x + 8, f.parent.y, { steps: 4 });
      await sleep(400);
      const whileHeld = await suspendedNow(page);
      await page.mouse.up();
      await sleep(1500);
      await page.mouse.move(700, 450);
      return { suspendedWhileHeld: Boolean(whileHeld), orderUnchanged: (await listOrder(page, f.parentTestId)) === before };
    },
  },
  {
    id: "S4",
    name: "press, 8 px, leave viewport, wait 3 s, then release",
    run: async (page) => {
      const f = await focusParent(page, true);
      if (!f) return { skipped: "no parent with listed children" };
      const before = await listOrder(page, f.parentTestId);
      await page.mouse.move(f.parent.x, f.parent.y);
      await page.mouse.down();
      await page.mouse.move(f.parent.x + 8, f.parent.y, { steps: 4 });
      await page.mouse.move(-40, f.parent.y, { steps: 4 });
      await sleep(3000);
      const whileOutside = await suspendedNow(page);
      await page.mouse.up();
      await sleep(1000);
      const afterRelease = await suspendedNow(page);
      await page.mouse.move(700, 450);
      return { suspendedWhileOutside: Boolean(whileOutside), suspendedAfterRelease: Boolean(afterRelease), orderUnchanged: (await listOrder(page, f.parentTestId)) === before };
    },
  },
  {
    id: "S5",
    name: "right-click a parent row and a child row, Escape",
    run: async (page) => {
      const f = await focusParent(page);
      if (!f) return { skipped: "no parent with listed children" };
      const out: boolean[] = [];
      for (const p of [f.parent, f.children[0]].filter(Boolean)) {
        await page.mouse.click(p.x, p.y, { button: "right" });
        await sleep(900);
        await page.keyboard.press("Escape");
        await sleep(900);
        out.push(Boolean(await suspendedNow(page)));
      }
      await page.mouse.move(700, 450);
      return { suspendedAfterEach: out };
    },
  },
  {
    id: "S6",
    name: "pref sync path: setPrefs({}) and partial no-op writes",
    run: async (page) => {
      const out = await page.evaluate(async (key: string) => {
        const api = (window as any).__paseoFinderSidebarChildSessions;
        const before = localStorage.getItem(key);
        const prefs = api.status().prefs;
        const calls: Array<Record<string, unknown>> = [{}, { enabled: prefs.enabled }, { tabChildren: prefs.tabChildren }, {}];
        if (prefs.modelIcons) calls.push({ modelIcons: prefs.modelIcons });
        const written: Array<string | null> = [];
        for (const call of calls) {
          api.setPrefs(call);
          written.push(localStorage.getItem(key));
          await new Promise((r) => setTimeout(r, 700));
        }
        if (before === null) localStorage.removeItem(key);
        else localStorage.setItem(key, before);
        api.setPrefs({});
        await new Promise((r) => setTimeout(r, 700));
        return { calls: calls.length, before, written: [...new Set(written)], readBack: localStorage.getItem(key) };
      }, PREFS_KEY);
      return out;
    },
  },
  {
    id: "S7",
    name: "window blur/focus and visibilitychange (synthetic)",
    run: async (page) => {
      for (let i = 0; i < 2; i += 1) {
        await page.evaluate(async () => {
          const set = (state: string) => {
            Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
            Object.defineProperty(document, "hidden", { configurable: true, get: () => state === "hidden" });
            document.dispatchEvent(new Event("visibilitychange"));
          };
          window.dispatchEvent(new Event("blur"));
          set("hidden");
          await new Promise((r) => setTimeout(r, 1500));
          set("visible");
          window.dispatchEvent(new Event("focus"));
          await new Promise((r) => setTimeout(r, 1500));
          delete (document as any).visibilityState;
          delete (document as any).hidden;
        });
      }
    },
  },
  {
    // A pointerup the document never sees is what a context menu, a native drag or a pointer
    // capture elsewhere produces; this makes that happen on demand.
    id: "S8",
    name: "lost pointerup (synthetic): press, 8 px, release swallowed, move on",
    run: async (page) => {
      const f = await focusParent(page, true);
      if (!f) return { skipped: "no parent with listed children" };
      await page.mouse.move(f.parent.x, f.parent.y);
      await page.mouse.down();
      await page.mouse.move(f.parent.x + 8, f.parent.y, { steps: 4 });
      await sleep(400);
      await page.evaluate(() => {
        const swallow = (e: Event) => e.stopImmediatePropagation();
        window.addEventListener("pointerup", swallow, true);
        (window as any).__t196unswallow = () => window.removeEventListener("pointerup", swallow, true);
      });
      await page.mouse.up();
      await page.evaluate(() => (window as any).__t196unswallow());
      for (let i = 0; i < 6; i += 1) {
        await page.mouse.move(200 + i * 60, 200 + i * 40, { steps: 4 });
        await sleep(500);
      }
      const stillSuspended = await suspendedNow(page);
      return { suspendedAfterLostRelease: Boolean(stillSuspended), stuck: stillSuspended };
    },
  },
  {
    id: "S9",
    name: "scroll the sidebar down and back",
    run: async (page) => {
      await focusParent(page);
      await page.mouse.move(150, 450);
      for (const dy of [600, 600, 600, -600, -600, -600]) {
        await page.mouse.wheel(0, dy);
        await sleep(500);
      }
    },
  },
  {
    // The current renderer rebuilds its block when the selected session changes.
    id: "S10",
    name: "click a child row (opens its tab)",
    run: async (page) => {
      await focusParent(page);
      // Opening an "attention" row would clear the owner's unread mark, which is a write.
      const row = await page.$(localRows("idle,running"));
      if (!row) return { skipped: "no idle or running child row" };
      await row.scrollIntoViewIfNeeded();
      const box = await row.boundingBox();
      await page.mouse.click(box.x + 70, box.y + box.height / 2);
      await sleep(3000);
      await page.mouse.move(700, 450);
    },
  },
  {
    // The press handler records any button; with the release swallowed (native menu), a later
    // plain move with no button held must not count as a drag.
    id: "S8b",
    name: "lost pointerup (synthetic): right press, release swallowed, plain mouse move",
    run: async (page) => {
      const f = await focusParent(page, true);
      if (!f) return { skipped: "no parent with listed children" };
      await page.evaluate(() => {
        const swallow = (e: Event) => e.stopImmediatePropagation();
        window.addEventListener("pointerup", swallow, true);
        (window as any).__t196unswallow = () => window.removeEventListener("pointerup", swallow, true);
      });
      await page.mouse.click(f.parent.x, f.parent.y, { button: "right" });
      await page.evaluate(() => (window as any).__t196unswallow());
      await page.keyboard.press("Escape");
      await sleep(600);
      await page.mouse.move(f.parent.x + 60, f.parent.y + 90, { steps: 6 });
      await sleep(1500);
      const stillSuspended = await suspendedNow(page);
      return { suspendedAfterPlainMove: Boolean(stillSuspended), stuck: stillSuspended };
    },
  },
  {
    id: "T1",
    name: "turn footer: hover in and out 5 times",
    prepare: async (page) => {
      const found = await openSession(page);
      await sleep(3000);
      return { openedVia: found.via, sessionsTried: found.tried };
    },
    run: (page) => measureFooter(page),
  },
  {
    id: "S11",
    name: `idle ${IDLE_MS / 1000} s with a session open`,
    prepare: async (page) => {
      const found = await openSession(page);
      await sleep(3000);
      return { openedVia: found.via, footer: found.footer };
    },
    run: async (page) => {
      // Native relative ages tick on their own; count how often they changed, so "0 recorder
      // entries" can be read against how many chances there were to record one.
      await page.evaluate(() => {
        const w = window as any;
        const state = { relativeAgeChanges: 0, footerLabels: [] as string[], running: true, reverts: [] as Array<{ where: string; shown: string; wanted: string; ms: number; frames: number }> };
        w.__t196ages = state;
        const age = /(\d+\s*(s|m|h|d|mo|y)(\s+ago)?\b)|分钟前|小时前|秒前|天前/;
        const observer = new MutationObserver((records) => {
          for (const m of records) {
            const text = (m.target.textContent ?? "").trim();
            if (text.length < 80 && age.test(text)) state.relativeAgeChanges += 1;
          }
        });
        observer.observe(document.body, { childList: true, subtree: true, characterData: true });
        // Is a recorded "revert" ever painted? Compare every plugin-labelled element on every frame.
        const open = new Map<Element, { where: string; shown: string; wanted: string; from: number; frames: number }>();
        const frame = () => {
          const t = performance.now();
          const seen = new Set<Element>();
          document.querySelectorAll("[data-paseo-finder-desired-text]").forEach((el) => {
            const wanted = el.getAttribute("data-paseo-finder-desired-text") ?? "";
            const shown = el.textContent ?? "";
            if (shown === wanted) return;
            seen.add(el);
            const hit = open.get(el);
            if (hit) hit.frames += 1;
            else {
              const host = el.closest("[data-testid]")?.getAttribute("data-testid") ?? el.tagName;
              open.set(el, { where: host.replace(/(-host:|-remote:|-srv_).*/, ""), shown: shown.slice(0, 24), wanted: wanted.slice(0, 24), from: t, frames: 1 });
            }
          });
          for (const [el, hit] of open) {
            if (seen.has(el)) continue;
            state.reverts.push({ where: hit.where, shown: hit.shown, wanted: hit.wanted, ms: Math.round(t - hit.from), frames: hit.frames });
            open.delete(el);
          }
          if (state.running) requestAnimationFrame(frame);
          else for (const hit of open.values()) state.reverts.push({ where: hit.where, shown: hit.shown, wanted: hit.wanted, ms: Math.round(t - hit.from), frames: hit.frames });
        };
        requestAnimationFrame(frame);
        const poll = window.setInterval(() => {
          const btn = Array.from(document.querySelectorAll<HTMLElement>('[role="button"][aria-label*=", ended "]')).pop();
          const label = btn?.getAttribute("data-paseo-turn-desired-text") ?? btn?.textContent ?? "";
          if (label && state.footerLabels.at(-1) !== label) state.footerLabels.push(label);
          if (!state.running) {
            window.clearInterval(poll);
            observer.disconnect();
          }
        }, 1000);
      });
      await sleep(IDLE_MS);
      return page.evaluate(async () => {
        const s = (window as any).__t196ages;
        s.running = false;
        await new Promise((r) => setTimeout(r, 100));
        const reverts = s.reverts as Array<{ ms: number; frames: number; where: string; shown: string; wanted: string }>;
        return {
          relativeAgeChanges: s.relativeAgeChanges,
          footerLabelChanges: Math.max(0, s.footerLabels.length - 1),
          labelledElements: document.querySelectorAll("[data-paseo-finder-desired-text]").length,
          paintedReverts: reverts.length,
          longestRevertMs: Math.max(0, ...reverts.map((r) => r.ms)),
          stillRevertedAtEnd: Array.from(document.querySelectorAll("[data-paseo-finder-desired-text]")).filter((e) => e.textContent !== e.getAttribute("data-paseo-finder-desired-text")).length,
          revertSamples: reverts.slice(0, 8),
        };
      });
    },
  },
];
