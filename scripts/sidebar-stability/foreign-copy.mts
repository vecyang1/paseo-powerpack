/** An older copy of the plugin acted out in page memory, as the sidebar module and the footer module. */
import { execFileSync } from "node:child_process";
import { stripTypeScriptTypes } from "node:module";
import { PLUGIN_ROOT } from "./config.mts";

/** An older copy of the plugin, acted out on the same nodes (see the header). Page DOM only. */
export function foreignWriter(cfg: { styleId: string; periodMs: number }): void {
  const w = window as any;
  const tab = '[data-testid="paseo-finder-sidebar-child-row"]';
  // Row geometry rules as written by origin/main:client/sidebar-child-sessions-web.ts `baseCss`.
  const oldBase = [
    `[data-testid="paseo-finder-sidebar-child-rows"]{display:flex;flex-direction:column;position:relative;}`,
    `${tab}{all:unset;box-sizing:border-box;position:relative;display:flex;align-items:center;gap:8px;height:32px;padding:0 12px 0 8px;border-radius:8px;cursor:pointer;font:400 14px system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;}`,
    `${tab} .pff-title{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}`,
    `${tab} .pff-age{flex:0 0 auto;font-size:12px;}`,
  ].join("\n");
  let writes = 0;
  const write = () => {
    const style = document.getElementById(cfg.styleId);
    if (style && !(style.textContent ?? "").startsWith(oldBase)) {
      const layout = (style.textContent ?? "").split("\n").filter((l) => l.includes("sidebar-workspace-list-") || l.includes("sidebar-pinned-list") || l.includes("sidebar-status-group-rows-"));
      style.textContent = [oldBase, ...layout].join("\n");
      writes += 1;
    }
    document.querySelectorAll<HTMLElement>('[data-testid="paseo-finder-sidebar-child-rows"]').forEach((block) => {
      const rows = Array.from(block.querySelectorAll<HTMLElement>(`${tab}[data-agent-id]`));
      if (!rows.length || rows.every((r) => r.tagName === "BUTTON")) return;
      // origin/main lists no `colleague-of` children: drop blocks made only of those.
      if (rows.every((r) => /Started by another session|由另一个会话发起/.test(r.title))) {
        block.remove();
        writes += 1;
        return;
      }
      const buttons = rows.map((row) => {
        const btn = document.createElement("button");
        btn.type = "button";
        for (const name of ["data-testid", "data-agent-id", "data-state", "aria-current", "title", "style"]) {
          const value = row.getAttribute(name);
          if (value !== null) btn.setAttribute(name, value);
        }
        for (const sel of [".pff-elbow", ".pff-stem", ".pff-brand-icon", ".pff-title", ".pff-age"]) {
          const part = row.querySelector(sel);
          if (part) btn.appendChild(part.cloneNode(true));
        }
        return btn;
      });
      block.textContent = "";
      block.append(...buttons);
      block.setAttribute("data-sig", `foreign:${writes}`);
      writes += 1;
    });
  };
  const timer = window.setInterval(write, cfg.periodMs);
  if (cfg.periodMs <= 300) document.addEventListener("pointerover", write, true);
  w.__t196foreignStop = () => {
    window.clearInterval(timer);
    document.removeEventListener("pointerover", write, true);
    return writes;
  };
}

/** origin/main's own turn-footer module, type-stripped, to run beside the loaded plugin. */
export function oldFooterSource(): { rev: string; code: string } | null {
  try {
    const git = (...a: string[]) => execFileSync("git", ["-C", PLUGIN_ROOT, ...a], { stdio: ["ignore", "pipe", "ignore"] }).toString();
    const source = git("show", "origin/main:client/session-time-web.ts")
      .replace(/^import(?:\s+type)?\s[\s\S]*?\sfrom\s+["'][^"']+["'];?\s*$/gm, "")
      .replace(/^import\s+["'][^"']+["'];?\s*$/gm, "")
      .replace(/^export /gm, "");
    const stubs = [
      "const isChineseLocale = () => false;",
      "const getFlapClockNowMs = () => Date.now();",
      "const markOwned = () => {};",
      "const recordFlap = () => {};",
      "const subscribeDomMutations = () => () => {};",
      "const createVisibilityAwareInterval = () => () => {};",
    ].join("\n");
    const js = stripTypeScriptTypes(`${stubs}\n${source}`);
    return { rev: git("rev-parse", "--short", "origin/main").trim(), code: `(() => {${js}\nreadSessionTimePreferences(); window.__t196oldFooter = () => decorateSessionTimestampsDom(document);})()` };
  } catch {
    return null;
  }
}
