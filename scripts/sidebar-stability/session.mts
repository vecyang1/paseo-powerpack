/** Opening the real web app safely: only local sockets, only this machine's plugin copy. */
import { type Page } from "./config.mts";
import { sleep } from "../paseo-harness.mts";

/** Answers Paseo's per-host "Allow plugin in this app?" dialogs until none shows for a while. */
export async function answerApprovals(page: Page, localId: string | null): Promise<void> {
  let quietSince = Date.now();
  const started = Date.now();
  while (Date.now() - started < 90_000 && Date.now() - quietSince < 8_000) {
    const answered = await page.evaluate((opts: { localId: string | null }) => {
      const buttons = Array.from(document.querySelectorAll<HTMLElement>('button,[role="button"]'));
      const byText = (re: RegExp) => buttons.find((b) => re.test((b.textContent ?? "").trim()));
      const allow = byText(/^(Allow|允许)$/i);
      if (!allow) return false;
      // Walk up to the dialog to read which host this prompt is for.
      let dialog: HTMLElement | null = allow;
      while (dialog && !/srv_[A-Za-z0-9]+/.test(dialog.textContent ?? "")) dialog = dialog.parentElement;
      const hostId = /srv_[A-Za-z0-9]+/.exec(dialog?.textContent ?? "")?.[0] ?? null;
      const wanted = hostId !== null && hostId === opts.localId;
      (wanted ? allow : byText(/^(Don.t allow|不允许)$/i))?.click();
      return true;
    }, { localId });
    if (answered) quietSince = Date.now();
    await sleep(700);
  }
}

/** No direct connection to another host: it would see a closed port. Routed hosts are not affected. */
export function localSocketsOnly(port: number): void {
  const w = window as any;
  const Native = window.WebSocket;
  w.__t196blocked = [] as string[];
  w.WebSocket = class extends Native {
    constructor(url: string | URL, protocols?: string | string[]) {
      const target = new URL(String(url), location.href);
      const local = /^(localhost|127\.0\.0\.1)$/.test(target.hostname) && target.port === String(port);
      if (!local) w.__t196blocked.push(target.hostname);
      super(local ? url : "ws://127.0.0.1:9/blocked-by-stability-check", protocols);
    }
  };
}
