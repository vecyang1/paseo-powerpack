/** Sidebar geometry and navigation helpers shared by the stimuli. */
import { LIGHT_ROW, NATIVE_ROW, localServerId, type Page } from "./config.mts";
import { sleep } from "../paseo-harness.mts";

export async function visibleRowPoints(page: Page): Promise<Array<{ x: number; y: number }>> {
  return page.evaluate((sel: string) => Array.from(document.querySelectorAll<HTMLElement>(sel))
    .map((el) => el.getBoundingClientRect())
    .filter((r) => r.height > 0 && r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.left < 420)
    .sort((a, b) => a.top - b.top)
    .map((r) => ({ x: r.left + Math.min(70, r.width / 2), y: r.top + r.height / 2 })), `${NATIVE_ROW},${LIGHT_ROW}`);
}

export const LIST = '[data-testid^="sidebar-workspace-list-"],[data-testid^="sidebar-status-group-rows-"],[data-testid="sidebar-pinned-list"]';
/** Child rows drawn under a parent of this machine: the only ones ever clicked. */
export const localRows = (states: string) => {
  const host = localServerId() ?? "";
  return states.split(",").map((state) => `[data-row-key^="${host}:"] ${LIGHT_ROW}[data-state="${state}"]`).join(",");
};

/**
 * A local parent row with light child rows, scrolled to the middle. `inList` asks for a row inside
 * a container the plugin treats as a list: only there can a press suspend the order rules.
 */
export async function focusParent(page: Page, inList = false): Promise<{ parent: any; children: any[]; parentTestId: string; inList: boolean } | null> {
  const found = await page.evaluate((opts: { inList: boolean; list: string; host: string }) => {
    const local = Array.from(document.querySelectorAll<HTMLElement>(`[data-testid^="sidebar-workspace-row-${opts.host}:"]`));
    const hasChildren = (row: HTMLElement) => Boolean(row.parentElement?.querySelector('[data-testid="paseo-finder-sidebar-child-row"]'));
    const usable = opts.inList ? local.filter((row) => row.closest(opts.list)) : local;
    const row = usable.find(hasChildren) ?? (opts.inList ? usable[0] : undefined);
    if (!row) return null;
    row.scrollIntoView({ block: "center" });
    return row.getAttribute("data-testid");
  }, { inList, list: LIST, host: localServerId() ?? "" });
  if (!found) return null;
  await sleep(500);
  return page.evaluate((opts: { testid: string; list: string }) => {
    const row = document.querySelector<HTMLElement>(`[data-testid="${opts.testid}"]`)!;
    const point = (el: Element) => {
      const r = el.getBoundingClientRect();
      return { x: r.left + Math.min(70, r.width / 2), y: r.top + r.height / 2 };
    };
    const rowEls = Array.from(row.parentElement!.querySelectorAll('[data-testid="paseo-finder-sidebar-child-row"][data-agent-id]'));
    const children = rowEls.map((el) => ({ ...point(el), state: el.getAttribute("data-state") }));
    return { parent: point(row), children, parentTestId: opts.testid, inList: Boolean(row.closest(opts.list)) };
  }, { testid: found, list: LIST });
}

export const listOrder = (page: Page, testid: string) =>
  page.evaluate((id: string) => {
    const list = document.querySelector(`[data-testid="${id}"]`)?.closest('[data-testid^="sidebar-workspace-list-"],[data-testid^="sidebar-status-group-rows-"],[data-testid="sidebar-pinned-list"]');
    return Array.from(list?.querySelectorAll('[data-testid^="sidebar-workspace-row-"]') ?? []).map((r) => r.getAttribute("data-testid")).join(",");
  }, testid);

export const suspendedNow = (page: Page) => page.evaluate(() => (window as any).__paseoFinderSidebarChildSessions?.status().suspendedList ?? null);
