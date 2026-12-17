/**
 * Settings → Plugins → File Inspector & Finder → Window stability, read and operated as a user
 * would. Writes stay in the throwaway browser profile (localStorage).
 */
import { PLUGIN_ID, PORT, localServerId, type Page } from "./config.mts";
import { startForeign, stopForeign } from "./governor.mts";
import { readLedger } from "./identity.mts";
import type { Stimulus } from "./stimuli.mts";
import { sleep } from "../paseo-harness.mts";

const SELF_TEST = "Run stability self-test";
const RESTORE = "Restore default";
const SWITCH_LABEL = "Stand down when an older copy conflicts";
const PREF = "paseo:finder-plugin:stand-down-on-legacy-conflict";

const settingsPath = () => `/settings/hosts/${localServerId()}/plugins/${PLUGIN_ID}/finder-settings`;

/** Client-side navigation keeps the window (and so the recorder and the leader) alive. */
export async function openSettings(page: Page): Promise<"in-window" | "reload"> {
  await page.evaluate((url: string) => {
    history.pushState(history.state, "", url);
    window.dispatchEvent(new PopStateEvent("popstate", { state: history.state }));
  }, settingsPath());
  const shown = () => page.getByText(SELF_TEST).first().waitFor({ state: "visible", timeout: 10_000 }).then(() => true, () => false);
  if (await shown()) return "in-window";
  await page.goto(`http://localhost:${PORT}${settingsPath()}`, { waitUntil: "domcontentloaded" });
  if (!(await shown())) throw new Error("the Window stability section never appeared");
  return "reload";
}

/** The section's text lines: role, copies, older copy, remedy, flaps, ledger path, check results. */
const panelLines = (page: Page): Promise<string[]> =>
  page.getByText(SELF_TEST).first().evaluate((button: HTMLElement) => {
    let box: HTMLElement | null = button;
    while (box && !/Ledger:/.test(box.innerText)) box = box.parentElement;
    return (box?.innerText ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
  });

export const switchFor = (page: Page, label: string | RegExp) =>
  page.getByText(label, { exact: true }).locator('xpath=ancestor::*[.//*[@role="switch"]][1]').getByRole("switch");
const standDownSwitch = (page: Page) => switchFor(page, SWITCH_LABEL);

const ownedNodes = (page: Page) =>
  page.evaluate(() => {
    const out: Record<string, number> = {};
    document.querySelectorAll("[data-paseo-finder-owner]").forEach((el) => {
      const owner = el.getAttribute("data-paseo-finder-owner")!;
      if (owner.startsWith("sidebar-child-sessions:")) out[owner] = (out[owner] ?? 0) + 1;
    });
    return out;
  });

export const PANEL_STIMULUS: Stimulus = {
  id: "P1",
  name: "settings panel: read, self-test, switch off, restore default",
  grade: (x) => [
    ...(x.selfTest.length && x.selfTest.every((l: string) => l.includes("PASS")) ? [] : ["self-test"]),
    ...(x.afterOff.stored === "false" && x.restored.stored === null && x.restored.checked === x.switchInitially ? [] : ["switch"]),
    ...(JSON.stringify(x.sidebarNodesBefore) === JSON.stringify(x.sidebarNodesAfter) ? [] : ["leftover-nodes"]),
  ],
  run: async (page) => {
    const nodesBefore = await ownedNodes(page);
    const navigation = await openSettings(page);
    await sleep(1500);
    const read = await panelLines(page);
    await page.getByText(SELF_TEST).first().click();
    await sleep(1500);
    const selfTest = (await panelLines(page)).filter((l) => l.startsWith("•"));
    const toggle = standDownSwitch(page);
    const initially = await toggle.isChecked();
    await toggle.click();
    await sleep(800);
    const afterOff = { checked: await toggle.isChecked(), stored: await page.evaluate((k: string) => localStorage.getItem(k), PREF) };
    await page.getByText(SELF_TEST).first().locator(`xpath=ancestor::*[.//*[text()="${RESTORE}"]][1]`).getByText(RESTORE, { exact: true }).click();
    await sleep(800);
    const restored = { checked: await toggle.isChecked(), stored: await page.evaluate((k: string) => localStorage.getItem(k), PREF) };
    await page.evaluate(() => history.back());
    await sleep(3000);
    return { navigation, panel: read, selfTest, switchInitially: initially, afterOff, restored, sidebarNodesBefore: nodesBefore, sidebarNodesAfter: await ownedNodes(page) };
  },
};

export const PANEL_DURING_FOREIGN: Stimulus = {
  id: "P2",
  name: "settings panel while the foreign writer runs",
  grade: (x) => (x.panel.some((l: string) => /^Older copy: detected/.test(l)) && x.panel.length > 6 ? [] : ["panel-no-warning"]),
  run: async (page) => {
    await startForeign(page);
    // Long enough for three overwrites in 10 s, the stand-down threshold.
    await sleep(15_000);
    const beforeOpen = await readLedger(page);
    const navigation = await openSettings(page);
    await sleep(3000);
    const panel = await panelLines(page);
    const foreignWrites = await stopForeign(page);
    await page.evaluate(() => history.back());
    await sleep(40_000);
    return { navigation, panel, foreignWrites, evidenceTokens: beforeOpen.evidence?.length ?? null };
  },
};

/** Ordinary use: open Settings and come straight back. Nothing here is a second writer. */
export const QUICK_SETTINGS_STIMULUS: Stimulus = {
  id: "N1",
  name: "open Settings and go back within a second, five times",
  grade: (_x, recorderAdded, events) => [
    ...(Object.keys(recorderAdded).some((k) => k.includes("|remove|")) ? ["remove-flaps"] : []),
    ...(Object.keys(recorderAdded).length ? ["recorder-counts-navigation"] : []),
    ...(Object.keys(events).some((k) => k.includes("|native-refresh|")) ? [] : ["no-native-refresh-event"]),
  ],
  run: async (page) => {
    for (let i = 0; i < 5; i += 1) {
      await openSettings(page);
      await sleep(400);
      await page.evaluate(() => history.back());
      await sleep(3000);
    }
  },
};

/** Does the switch survive a reload? Run last: a reload starts a new window instance. */
export async function checkSwitchPersists(page: Page): Promise<Record<string, unknown>> {
  await openSettings(page);
  await standDownSwitch(page).click();
  await sleep(800);
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.getByText(SELF_TEST).first().waitFor({ state: "visible", timeout: 60_000 });
  await sleep(1500);
  const afterReload = { checked: await standDownSwitch(page).isChecked(), stored: await page.evaluate((k: string) => localStorage.getItem(k), PREF) };
  await page.getByText(SELF_TEST).first().locator(`xpath=ancestor::*[.//*[text()="${RESTORE}"]][1]`).getByText(RESTORE, { exact: true }).click();
  await sleep(800);
  return { afterReload, afterRestore: { checked: await standDownSwitch(page).isChecked(), stored: await page.evaluate((k: string) => localStorage.getItem(k), PREF) } };
}
