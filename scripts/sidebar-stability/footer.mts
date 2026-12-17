/** Turn-footer stimuli: open a session with a finished turn, sample the footer across hover cycles. */
import { LIGHT_ROW, SESSION_WS, type Page } from "./config.mts";
import { localRows } from "./helpers.mts";
import { sleep } from "../paseo-harness.mts";

export const FOOTER = '[role="button"][aria-label*=", ended "]';

/** Opens a session that has a finished turn: the given workspace row, else idle/running child rows. */
export async function openSession(page: Page): Promise<{ footer: boolean; via: string; tried: number }> {
  const hasFooter = () => page.waitForSelector(FOOTER, { timeout: 8000 }).then(() => true, () => false);
  let tried = 0;
  if (SESSION_WS) {
    const row = await page.$(`[data-testid^="sidebar-workspace-row-"][data-testid$=":${SESSION_WS}"]`);
    if (row) {
      tried += 1;
      await row.scrollIntoViewIfNeeded();
      await row.click();
      if (await hasFooter()) return { footer: true, via: "workspace row", tried };
    }
  }
  if (await hasFooter()) return { footer: true, via: "already open", tried };
  const ids: string[] = await page.$$eval(localRows("idle,running"), (els: Element[]) =>
    els.map((el) => el.getAttribute("data-agent-id")!));
  for (const id of ids.slice(0, 6)) {
    const row = await page.$(`${LIGHT_ROW}[data-agent-id="${id}"]`);
    if (!row) continue;
    tried += 1;
    await row.scrollIntoViewIfNeeded();
    await row.click();
    if (await hasFooter()) return { footer: true, via: "child row", tried };
  }
  return { footer: false, via: "none", tried };
}

/** Samples the last turn footer every frame across five hover cycles. */
export async function measureFooter(page: Page, holdMs = 0): Promise<Record<string, unknown>> {
  const startedAt = Date.now();
  const aria = await page.evaluate((sel: string) => {
    const el = Array.from(document.querySelectorAll<HTMLElement>(sel)).filter((e) => e.offsetParent !== null).pop();
    el?.scrollIntoView({ block: "center" });
    return el?.getAttribute("aria-label") ?? null;
  }, FOOTER);
  if (!aria) return { skipped: "footer not visible" };
  await sleep(1500);
  await page.evaluate(({ label }: { label: string }) => {
    const w = window as any;
    const state = { frames: [] as any[], textWrites: [] as string[], running: true, phase: "before" };
    w.__t196footer = state;
    const find = () => Array.from(document.querySelectorAll<HTMLElement>('[role="button"][aria-label]')).find((e) => e.getAttribute("aria-label") === label);
    new MutationObserver(() => {
      const btn = find();
      if (!btn || !state.running) return;
      const desired = btn.getAttribute("data-paseo-turn-desired-text");
      btn.querySelectorAll('[dir="auto"]').forEach((span) => {
        if (desired && span.textContent !== desired) state.textWrites.push(`${state.phase}: ${span.textContent}`);
      });
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
    const tick = () => {
      if (!state.running) return;
      const btn = find();
      state.frames.push(btn
        ? {
            t: performance.now(),
            phase: state.phase,
            desired: btn.getAttribute("data-paseo-turn-desired-text"),
            spans: Array.from(btn.querySelectorAll('[dir="auto"]'), (e) => e.textContent ?? ""),
            width: btn.offsetWidth,
          }
        : { t: performance.now(), phase: state.phase, gone: true });
      requestAnimationFrame(tick);
    };
    tick();
  }, { label: aria });
  const phase = (name: string) => page.evaluate((n: string) => ((window as any).__t196footer.phase = n), name);
  const read = () => page.evaluate(() => {
    const f = (window as any).__t196footer.frames.at(-1);
    return { text: f.spans?.at(-1) ?? null, width: f.width ?? 0, matches: Boolean(f.spans?.every((s: string) => s === f.desired)) };
  });
  const box = await (await page.$(`[aria-label="${aria.replace(/"/g, '\\"')}"]`)).boundingBox();
  const checkpoints: Array<Record<string, unknown>> = [];
  await sleep(300);
  checkpoints.push({ at: "before", ...(await read()) });
  for (let cycle = 1; cycle <= 5; cycle += 1) {
    await phase(`hover${cycle}`);
    await page.mouse.move(box.x + Math.min(40, box.width / 2), box.y + box.height / 2, { steps: 3 });
    await sleep(600);
    checkpoints.push({ at: `hover${cycle}`, ...(await read()) });
    await phase(`left${cycle}`);
    await page.mouse.move(box.x + box.width / 2, box.y - 120);
    let waited = 0;
    for (const ms of [0, 100, 300, 1000]) {
      await sleep(ms - waited);
      waited = ms;
      checkpoints.push({ at: `left${cycle}+${ms}ms`, ...(await read()) });
    }
  }
  // Keep sampling until the requested observation length, hovering every 10 s.
  await phase("hold");
  while (Date.now() - startedAt < holdMs) {
    await page.mouse.move(box.x + Math.min(40, box.width / 2), box.y + box.height / 2, { steps: 3 });
    await sleep(2000);
    await page.mouse.move(box.x + box.width / 2, box.y - 120);
    await sleep(8000);
  }
  const data = await page.evaluate(({ label }: { label: string }) => {
    const state = (window as any).__t196footer;
    state.running = false;
    // Does the React memo cache the plugin pokes still hold the two labels in slots 4 and 6?
    const btn = Array.from(document.querySelectorAll<any>('[role="button"][aria-label]')).find((e) => e.getAttribute("aria-label") === label);
    let fiber = btn?.[Object.keys(btn).find((k) => k.startsWith("__reactFiber$")) ?? ""];
    const caches: Array<Record<string, unknown>> = [];
    for (let depth = 0; fiber && depth < 16; depth += 1, fiber = fiber.return) {
      for (const slots of fiber.updateQueue?.memoCache?.data ?? []) {
        caches.push({ depth, size: slots.length, slot4: typeof slots[4] === "string" ? slots[4] : typeof slots[4], slot6: typeof slots[6] === "string" ? slots[6] : typeof slots[6] });
      }
    }
    return { frames: state.frames, textWrites: state.textWrites, caches, desired: btn?.getAttribute("data-paseo-turn-desired-text") ?? null };
  }, { label: aria });
  const decorated = data.frames.filter((f: any) => !f.gone && f.desired);
  const mismatched = decorated.filter((f: any) => f.spans.some((t: string) => t !== f.desired));
  const widths = [...new Set<number>(decorated.map((f: any) => f.width))];
  const seen: string[] = [];
  let labelReturns = 0;
  for (const f of data.frames) {
    if (f.gone) continue;
    const label = f.spans.join(" || ");
    if (label === seen.at(-1)) continue;
    if (seen.includes(label)) labelReturns += 1;
    seen.push(label);
  }
  // Every label change with how long it stayed, so a return can be told apart from a new label.
  const runs: Array<{ atMs: number; phase: string; label: string; decorated: boolean; frames: number; heldMs: number }> = [];
  const origin = data.frames[0]?.t ?? 0;
  data.frames.forEach((f: any, i: number) => {
    const label = f.gone ? "(footer gone)" : f.spans.join(" || ");
    const marked = Boolean(f.desired);
    const run = runs.at(-1);
    if (!run || run.label !== label || run.decorated !== marked) runs.push({ atMs: Math.round(f.t - origin), phase: f.phase, label, decorated: marked, frames: 0, heldMs: 0 });
    const open = runs.at(-1)!;
    open.frames += 1;
    open.heldMs = Math.round((data.frames[i + 1]?.t ?? f.t) - origin) - open.atMs;
  });
  return {
    decorated: decorated.length > 0,
    transitions: runs.slice(0, 40),
    undecoratedFrames: data.frames.length - decorated.length,
    labelReturns,
    labels: [...new Set(seen)].slice(0, 4),
    footerFrames: data.frames.length,
    goneFrames: data.frames.filter((f: any) => f.gone).length,
    mismatchFrames: mismatched.length,
    mismatchSamples: [...new Set<string>(mismatched.map((f: any) => `${f.phase}: ${JSON.stringify(f.spans)}`))].slice(0, 5),
    offDesiredDomWrites: data.textWrites.length,
    offDesiredSamples: [...new Set<string>(data.textWrites)].slice(0, 5),
    widths,
    checkpoints,
    checkpointMismatches: checkpoints.filter((c) => !c.matches).length,
    desired: data.desired,
    memoCaches: data.caches.slice(0, 6),
  };
}
