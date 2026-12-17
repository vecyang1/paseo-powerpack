/**
 * Readings taken after an in-place upgrade (cases U4 and up; run with `--only`, never graded):
 * do turn-time preferences still take effect, and what makes the new build stand down.
 */
import { STYLE_ID, type Page } from "./config.mts";
import { foreignWriter } from "./foreign-copy.mts";
import { FOOTER, openSession } from "./footer.mts";
import type { ClientBuild } from "./bundle-build.mts";
import { openSettings, switchFor } from "./panel.mts";
import type { Case } from "./upgrade.mts";
import type { Wire } from "./wire.mts";
import { sleep } from "../paseo-harness.mts";

const MARKER = "/* paseo-powerpack:sidebar-child-sessions:p2 */";
const OLD_CSS = '[data-testid="paseo-finder-sidebar-child-row"]{display:flex;gap:8px;height:32px;}';

/** What the chat shows for turn times right now. Times only: no titles, no message text. */
const footerTexts = (page: Page): Promise<string[]> =>
  page.evaluate((selector: string) => Array.from(document.querySelectorAll<HTMLElement>(selector)).filter((e) => e.offsetParent !== null).slice(-3).map((e) => Array.from(e.querySelectorAll('[dir="auto"]'), (s) => s.textContent ?? "").join(" || ").slice(0, 80)), FOOTER);

async function backToChat(page: Page): Promise<string[]> {
  await page.evaluate(() => history.back());
  await sleep(2000);
  // Hovering re-renders the footer, so a cached label cannot hide a change.
  const last = await page.$$(FOOTER);
  if (last.length) await last[last.length - 1].hover().catch(() => {});
  await sleep(1000);
  await page.mouse.move(700, 450);
  await sleep(4000);
  return footerTexts(page);
}

async function toggleTurnPrefs(page: Page): Promise<Record<string, unknown>> {
  const opened = await openSession(page);
  await sleep(4000);
  const before = await footerTexts(page);
  if (!opened.footer || !before.length) return { skipped: "no finished turn footer to read" };
  const stored = () => page.evaluate(() => {
    const key = Object.keys(localStorage).find((k) => /session-time/i.test(k));
    const value = key ? JSON.parse(localStorage.getItem(key) ?? "{}") : {};
    return { clockFormat: value.clockFormat ?? null, showRelativeAgeInTurnFooter: value.showRelativeAgeInTurnFooter ?? null };
  });

  const relativeLabel = "Include relative age in chat turn footer (e.g. Worked for 1h 29m · 01:38 (7h ago))";
  await openSettings(page);
  const toggle = switchFor(page, relativeLabel);
  const relativeWas = await toggle.isChecked();
  await toggle.click();
  await sleep(1000);
  const relative = { switchWas: relativeWas, switchNow: await toggle.isChecked(), stored: await stored() };
  const afterRelative = await backToChat(page);

  await openSettings(page);
  await page.getByText("24-Hour Concise (01:38 / 11/09 23:48 · Recommended)", { exact: true }).first().click();
  await sleep(800);
  await page.getByText("12-Hour Clock (1:38 AM / 11/09 11:48 PM)", { exact: true }).last().click();
  await sleep(1000);
  const clock = { stored: await stored() };
  const afterClock = await backToChat(page);

  return {
    openedVia: opened.via,
    before,
    relativeAgeToggle: relative,
    afterRelativeAge: afterRelative,
    relativeAgeApplied: before.some((t) => / ago\)/.test(t)) !== afterRelative.some((t) => / ago\)/.test(t)),
    clockFormatChoice: clock,
    afterClock12h: afterClock,
    clock12hApplied: !before.some((t) => /\b(AM|PM)\b.*\(|· *[\d/ ]*\d{1,2}:\d{2} ?(AM|PM)/.test(t)) && afterClock.some((t) => /· *[\d/ ]*\d{1,2}:\d{2} ?(AM|PM)/.test(t)),
  };
}

/** One second of samples of the conflict state and the sidebar stylesheet. */
const sidebarState = (page: Page) =>
  page.evaluate(({ styleId, marker }: { styleId: string; marker: string }) => {
    const w = window as any;
    const style = document.getElementById(styleId);
    const conflict = w.__paseoFinderSidebarChildSessions?.status?.()?.conflict ?? null;
    const registry = w[Symbol.for("paseo.powerpack.window-instances.v2")];
    return {
      mode: conflict?.mode ?? null,
      reason: conflict?.reason ?? null,
      style: !style ? "absent" : (style.textContent ?? "").trimStart().startsWith(marker) ? "marked" : "unmarked",
      childBlocks: document.querySelectorAll('[data-testid="paseo-finder-sidebar-child-rows"]').length,
      buttonRows: document.querySelectorAll('button[data-testid="paseo-finder-sidebar-child-row"]').length,
      evidence: registry?.legacyEvidence ? Array.from(registry.legacyEvidence as Set<string>).filter((e) => !e.startsWith("pre-existing-global:")) : null,
      emitted: registry?.emittedLegacyEvidence ? Array.from(registry.emittedLegacyEvidence as Set<string>) : null,
      events: w.__paseoFinderDomBus?.flaps?.()?.eventCounts ?? null,
    };
  }, { styleId: STYLE_ID, marker: MARKER });

async function watch(page: Page, seconds: number): Promise<Record<string, unknown>> {
  const samples: Array<Awaited<ReturnType<typeof sidebarState>>> = [];
  for (let i = 0; i < seconds; i += 1) {
    samples.push(await sidebarState(page));
    await sleep(1000);
  }
  const last = samples.at(-1)!;
  const count = (key: "mode" | "style") => samples.reduce<Record<string, number>>((out, s) => ((out[String(s[key])] = (out[String(s[key])] ?? 0) + 1), out), {});
  return { seconds, modeSeconds: count("mode"), styleSeconds: count("style"), end: last, legacyStyleInEvidence: samples.some((s) => [...(s.evidence ?? []), ...(s.emitted ?? [])].some((e) => e.startsWith("legacy-style:"))) };
}

const writeOldCss = (page: Page) =>
  page.evaluate(({ styleId, css }: { styleId: string; css: string }) => {
    const style = document.getElementById(styleId);
    if (style) style.textContent = css;
    return Boolean(style);
  }, { styleId: STYLE_ID, css: OLD_CSS });

/** Init script: a stylesheet without the marker already in the document, nobody writing it. */
function seedStaticStyle({ styleId, css }: { styleId: string; css: string }): void {
  const add = () => {
    if (document.getElementById(styleId)) return;
    const style = document.createElement("style");
    style.id = styleId;
    style.textContent = css;
    document.head.appendChild(style);
  };
  if (document.head) add();
  else document.addEventListener("readystatechange", add, { once: true });
}

async function disposeOnly(page: Page, wire: Wire): Promise<Record<string, unknown>> {
  const before = await sidebarState(page);
  wire.target = null;
  wire.inject!();
  await sleep(10_000);
  return { before, afterDispose: await sidebarState(page) };
}

export function followupCases(from: ClientBuild, to: ClientBuild): Case[] {
  return [
    { id: "U4", title: "from → to, then change turn-time preferences in Settings", x: from, y: to, oldCopy: false, settingsStayInPage: true, afterY: toggleTurnPrefs },
    { id: "U4C", title: "control: to in a fresh page, same preference changes", x: to, y: null, oldCopy: false, settingsStayInPage: true, afterY: toggleTurnPrefs },
    { id: "U5", title: "static unmarked stylesheet present before the build starts, no writer", x: to, y: null, oldCopy: false, seed: { fn: seedStaticStyle, arg: { styleId: STYLE_ID, css: OLD_CSS } }, afterY: (page) => watch(page, 40) },
    {
      id: "U6",
      title: "from → to, one unmarked write afterwards and nothing more, then the style removed",
      x: from,
      y: to,
      oldCopy: false,
      afterY: async (page) => {
        const quiet = await watch(page, 40);
        const wrote = await writeOldCss(page);
        const afterOneWrite = await watch(page, 90);
        await page.evaluate((id: string) => document.getElementById(id)?.remove(), STYLE_ID);
        return { withoutOldCopy: quiet, wrote, afterOneWrite, afterStyleRemoved: await watch(page, 20) };
      },
    },
    { id: "U7", title: "from, then disposed with no replacement: what it leaves behind", x: from, y: null, oldCopy: false, afterY: disposeOnly },
    {
      id: "U8",
      title: "old copy present, from → to, then the old writer stops, then its nodes are removed",
      x: from,
      y: to,
      oldCopy: false,
      afterY: async (page) => {
        await page.evaluate(foreignWriter, { styleId: STYLE_ID, periodMs: 300 });
        const writing = await watch(page, 40);
        await page.evaluate(() => (window as any).__t196foreignStop());
        const stopped = await watch(page, 40);
        await page.evaluate((id: string) => {
          document.getElementById(id)?.remove();
          document.querySelectorAll('[data-testid="paseo-finder-sidebar-child-rows"]').forEach((n) => n.remove());
        }, STYLE_ID);
        return { writing, stopped, cleaned: await watch(page, 20) };
      },
    },
  ];
}
