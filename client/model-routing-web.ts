import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type {
  ModelRoutingLaneId,
  manageModelRoutingRpc,
} from "../shared/model-routing-contracts";
import { createVisibilityAwareInterval } from "./dom-observer-bus";
import { mountPluginModalPopover, unmountPluginModalPopover } from "./dom-overlay-guard";
import { resolveExplicitWebWindow } from "./metro-registry";
import { syncPaseoThemeCssVariables } from "./theme-web";
import type { MinimalWindow } from "./web";

export type ManageModelRoutingFn = (
  input: RpcInput<typeof manageModelRoutingRpc>,
) => Promise<RpcOutput<typeof manageModelRoutingRpc>>;

type RoutingSnapshot = RpcOutput<typeof manageModelRoutingRpc>;

const OVERLAY_ID = "paseo-finder-model-routing-overlay";
const STYLE_ID = "paseo-finder-model-routing-style";
const SCHEDULES_BTN_ID = "paseo-finder-schedules-model-routing-btn";

function detectZhLocale(win: Window): boolean {
  try {
    const htmlLang = win.document?.documentElement?.getAttribute("lang") ?? "";
    if (htmlLang.toLowerCase().startsWith("zh")) return true;
    const navLang = win.navigator?.language ?? "";
    return navLang.toLowerCase().startsWith("zh");
  } catch {
    return false;
  }
}

function laneTitle(lane: ModelRoutingLaneId, isZh: boolean): string {
  switch (lane) {
    case "bug_fix":
      return isZh ? "生产缺陷自愈与排障" : "Production Fix & Debug";
    case "cadence":
      return isZh ? "周期调度任务" : "Recurring Cadences";
    case "intake":
      return isZh ? "收件箱任务自治分流" : "Task Inbox Routing";
  }
}

function laneHint(lane: ModelRoutingLaneId, isZh: boolean): string {
  switch (lane) {
    case "bug_fix":
      return isZh
        ? "默认由最新高速高推理模型接管线上故障，同目录自动防重归并，二次重试自动升级强推理模型。"
        : "Routes production incidents to the newest high-reasoning Flash model, deduplicates concurrent workspace runs, and escalates on retry.";
    case "cadence":
      return isZh
        ? "统一控制全部周期巡检与后台计划的默认模型，池耗尽时自动回退备用高速档位。"
        : "Governs all recurring schedules with automatic quota-aware fallback when primary pool accounts are exhausted.";
    case "intake":
      return isZh
        ? "常规执行与修复优先走最新高速高推理模型，复杂跨模块设计自动上浮至旗舰模型。"
        : "Prioritizes the newest Flash model for routine work and escalates complex multi-module architecture automatically.";
  }
}

function ensureModalStyles(doc: Document): void {
  if (doc.getElementById(STYLE_ID)) return;
  const style = doc.createElement("style");
  style.id = STYLE_ID;
  style.textContent = `
    #${OVERLAY_ID} {
      position: fixed;
      inset: 0;
      z-index: 9999;
      display: flex;
      align-items: center;
      justify-content: center;
      background: rgba(0, 0, 0, 0.42);
      padding: 16px;
      box-sizing: border-box;
      font-family: -apple-system, BlinkMacSystemFont, "Inter", "SF Pro Text", sans-serif;
    }
    .pf-mr-dialog {
      width: min(860px, 96vw);
      max-height: 90vh;
      display: flex;
      flex-direction: column;
      background: var(--paseo-finder-surface-0, #ffffff);
      color: var(--paseo-finder-fg, #111827);
      border: 1px solid var(--paseo-finder-border, #e5e7eb);
      border-radius: 14px;
      overflow: hidden;
      box-shadow: 0 24px 60px rgba(0, 0, 0, 0.26);
    }
    .pf-mr-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 14px 18px;
      border-bottom: 1px solid var(--paseo-finder-border, #e5e7eb);
      background: var(--paseo-finder-surface-1, #f9fafb);
    }
    .pf-mr-title {
      font-size: 15px;
      font-weight: 600;
      margin: 0;
    }
    .pf-mr-body {
      padding: 16px 18px;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 14px;
    }
    .pf-mr-lane {
      border: 1px solid var(--paseo-finder-border, #e5e7eb);
      border-radius: 10px;
      padding: 12px 14px;
      background: var(--paseo-finder-surface-1, #f9fafb);
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .pf-mr-lane-top {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .pf-mr-badge {
      font-size: 12px;
      font-weight: 600;
      padding: 4px 10px;
      border-radius: 999px;
      border: 1px solid var(--paseo-finder-border, #d1d5db);
      background: var(--paseo-finder-surface-0, #ffffff);
    }
    .pf-mr-meta {
      font-size: 12px;
      opacity: 0.78;
      line-height: 1.45;
    }
    .pf-mr-controls {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
    }
    .pf-mr-select {
      min-height: 44px;
      padding: 0 12px;
      border-radius: 8px;
      border: 1px solid var(--paseo-finder-border, #d1d5db);
      background: var(--paseo-finder-surface-0, #ffffff);
      color: var(--paseo-finder-fg, #111827);
      font-size: 13px;
      flex: 1 1 240px;
    }
    .pf-mr-btn {
      min-height: 44px;
      padding: 0 14px;
      border-radius: 8px;
      border: 1px solid var(--paseo-finder-border, #d1d5db);
      background: var(--paseo-finder-surface-0, #ffffff);
      color: var(--paseo-finder-fg, #111827);
      font-size: 13px;
      font-weight: 500;
      cursor: pointer;
    }
    .pf-mr-btn-primary {
      background: #1e6f47;
      color: #ffffff;
      border-color: #1e6f47;
    }
    .pf-mr-footer {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 12px 18px;
      border-top: 1px solid var(--paseo-finder-border, #e5e7eb);
      background: var(--paseo-finder-surface-1, #f9fafb);
    }
    @media (max-width: 640px) {
      #${OVERLAY_ID} {
        padding: 8px;
      }
      .pf-mr-dialog {
        width: 100%;
        max-height: 94vh;
      }
      .pf-mr-lane .pf-mr-controls {
        flex-direction: column;
        align-items: stretch;
      }
      .pf-mr-footer .pf-mr-controls {
        width: 100%;
      }
      .pf-mr-footer .pf-mr-btn {
        flex: 1 1 140px;
      }
      .pf-mr-select {
        flex: 1 1 auto;
        width: 100%;
      }
    }
  `;
  doc.head.appendChild(style);
}

export async function openModelRoutingDrawer(
  rpc: ManageModelRoutingFn,
): Promise<void> {
  if (typeof window === "undefined" || !window.document) return;
  const win = window;
  const doc = win.document;
  syncPaseoThemeCssVariables(doc);
  ensureModalStyles(doc);
  const isZh = detectZhLocale(win);

  const existing = doc.getElementById(OVERLAY_ID);
  if (existing) unmountPluginModalPopover(existing);

  const overlay = doc.createElement("div");
  overlay.id = OVERLAY_ID;
  overlay.setAttribute("data-testid", "model-routing-drawer");

  const closeOverlay = () => {
    win.removeEventListener("keydown", onKeyDown, true);
    unmountPluginModalPopover(overlay);
  };
  const onKeyDown = (ev: KeyboardEvent) => {
    if (ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      closeOverlay();
    }
  };
  win.addEventListener("keydown", onKeyDown, true);
  overlay.addEventListener("click", (ev) => {
    if (ev.target === overlay) closeOverlay();
  });

  const dialog = doc.createElement("div");
  dialog.className = "pf-mr-dialog";
  overlay.appendChild(dialog);
  mountPluginModalPopover(overlay, doc.body);

  let state: RoutingSnapshot | null = null;
  let statusLine = isZh ? "正在读取实时模型路由配置..." : "Loading live model routing...";

  const render = () => {
    dialog.innerHTML = "";
    const header = doc.createElement("div");
    header.className = "pf-mr-header";

    const title = doc.createElement("h2");
    title.className = "pf-mr-title";
    title.textContent = isZh
      ? "默认模型与智能路由中枢"
      : "Default Model & Autonomous Task Routing";

    const closeBtn = doc.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "pf-mr-btn";
    closeBtn.setAttribute("data-testid", "model-routing-close-btn");
    closeBtn.textContent = isZh ? "关闭" : "Close";
    closeBtn.onclick = () => closeOverlay();

    header.appendChild(title);
    header.appendChild(closeBtn);
    dialog.appendChild(header);

    const body = doc.createElement("div");
    body.className = "pf-mr-body";

    const summaryBar = doc.createElement("div");
    summaryBar.className = "pf-mr-meta";
    summaryBar.setAttribute("data-testid", "model-routing-summary");
    if (state) {
      const al = state.scheduleAlignment;
      summaryBar.textContent = isZh
        ? `决策模式：${state.decisionMode === "auto" ? "智能自动选型" : "人工固定覆盖"} · 调度对齐：${al.aligned}/${al.total}（待同步 ${al.drifted}） · 配置存储：${state.configPath}`
        : `Decision mode: ${state.decisionMode === "auto" ? "Autonomous latest" : "Manual override"} · Schedules aligned: ${al.aligned}/${al.total} (${al.drifted} drifted) · Config: ${state.configPath}`;
    } else {
      summaryBar.textContent = statusLine;
    }
    body.appendChild(summaryBar);

    if (state) {
      const lanes: ModelRoutingLaneId[] = ["bug_fix", "cadence", "intake"];
      for (const laneId of lanes) {
        const lane = state.lanes[laneId];
        const card = doc.createElement("div");
        card.className = "pf-mr-lane";
        card.setAttribute("data-testid", `model-routing-lane-${laneId}`);

        const top = doc.createElement("div");
        top.className = "pf-mr-lane-top";

        const lTitle = doc.createElement("strong");
        lTitle.textContent = laneTitle(laneId, isZh);

        const badge = doc.createElement("span");
        badge.className = "pf-mr-badge";
        badge.setAttribute("data-testid", `model-routing-resolved-${laneId}`);
        const hasEffortInLabel = lane.displayLabel
          .toLowerCase()
          .includes(`(${lane.effort.toLowerCase()})`);
        const effSuffix = hasEffortInLabel
          ? ""
          : isZh
            ? ` · 推理 ${lane.effort.toUpperCase()}`
            : ` · ${lane.effort.toUpperCase()}`;
        badge.textContent = isZh
          ? `${lane.displayLabel}${effSuffix} · 可用号 ${lane.readyAccounts} (${Math.round(lane.bestQuotaPct)}%)`
          : `${lane.displayLabel}${effSuffix} · ${lane.readyAccounts} ready (${Math.round(lane.bestQuotaPct)}%)`;

        top.appendChild(lTitle);
        top.appendChild(badge);
        card.appendChild(top);

        const desc = doc.createElement("div");
        desc.className = "pf-mr-meta";
        desc.textContent = laneHint(laneId, isZh);
        card.appendChild(desc);

        const controls = doc.createElement("div");
        controls.className = "pf-mr-controls";

        const select = doc.createElement("select");
        select.className = "pf-mr-select";
        select.setAttribute("data-testid", `model-routing-select-${laneId}`);
        for (const preset of state.presets) {
          const opt = doc.createElement("option");
          opt.value = preset.id;
          opt.textContent = isZh ? preset.labelZh : preset.labelEn;
          if (preset.id === lane.presetId) opt.selected = true;
          select.appendChild(opt);
        }
        select.onchange = () => {
          const chosen = select.value;
          statusLine = isZh ? "正在保存并对齐..." : "Saving policy...";
          void rpc({
            action: "set",
            lane: laneId,
            presetId: chosen,
            syncSchedules: laneId === "cadence",
          }).then((next) => {
            state = next;
            statusLine = next.message;
            render();
          });
        };
        controls.appendChild(select);

        if (laneId === "bug_fix") {
          const dedupBtn = doc.createElement("button");
          dedupBtn.type = "button";
          dedupBtn.className = "pf-mr-btn";
          dedupBtn.setAttribute("data-testid", "model-routing-dedup-toggle");
          dedupBtn.textContent = isZh
            ? lane.dedupPerWorkspace
              ? `同目录并发去重：已开启 (${lane.dedupCooldownMinutes}分钟)`
              : "同目录并发去重：已关闭"
            : lane.dedupPerWorkspace
              ? `Workspace Dedup: On (${lane.dedupCooldownMinutes}m)`
              : "Workspace Dedup: Off";
          dedupBtn.onclick = () => {
            void rpc({
              action: "set",
              lane: "bug_fix",
              dedupPerWorkspace: !lane.dedupPerWorkspace,
            }).then((next) => {
              state = next;
              render();
            });
          };
          controls.appendChild(dedupBtn);

          const escSel = doc.createElement("select");
          escSel.className = "pf-mr-select";
          escSel.style.flex = "0 1 170px";
          escSel.setAttribute("data-testid", "model-routing-escalate-select");
          const escOpts: Array<[string, string, string]> = [
            ["pro", "重试升级：Argon / Pro", "Retry: Argon / Pro"],
            ["carbon", "重试升级：Carbon", "Retry: Carbon"],
            ["opus-ag", "重试升级：Opus", "Retry: Opus"],
            ["flash", "重试保留 Flash", "Retry: Keep Flash"],
          ];
          const curEsc = lane.escalateOnRetryTier || "pro";
          for (const [val, zh, en] of escOpts) {
            const o = doc.createElement("option");
            o.value = val;
            o.textContent = isZh ? zh : en;
            if (val === curEsc) o.selected = true;
            escSel.appendChild(o);
          }
          escSel.onchange = () => {
            void rpc({
              action: "set",
              lane: "bug_fix",
              escalateOnRetryTier: escSel.value as "pro" | "carbon" | "opus-ag" | "flash",
            }).then((next) => {
              state = next;
              render();
            });
          };
          controls.appendChild(escSel);

          const coolSel = doc.createElement("select");
          coolSel.className = "pf-mr-select";
          coolSel.style.flex = "0 1 130px";
          coolSel.setAttribute("data-testid", "model-routing-cooldown-select");
          const curCool = lane.dedupCooldownMinutes || 30;
          for (const mins of [10, 15, 30, 60, 120]) {
            const o = doc.createElement("option");
            o.value = String(mins);
            o.textContent = isZh ? `去重冷却 ${mins}分` : `Cooldown ${mins}m`;
            if (mins === curCool) o.selected = true;
            coolSel.appendChild(o);
          }
          coolSel.onchange = () => {
            void rpc({
              action: "set",
              lane: "bug_fix",
              dedupCooldownMinutes: Number(coolSel.value),
            }).then((next) => {
              state = next;
              render();
            });
          };
          controls.appendChild(coolSel);
        }

        if (laneId === "cadence") {
          const qfbBtn = doc.createElement("button");
          qfbBtn.type = "button";
          qfbBtn.className = "pf-mr-btn";
          qfbBtn.setAttribute("data-testid", "model-routing-quota-fallback-toggle");
          const qfbOn = lane.quotaFallbackEnabled !== false;
          qfbBtn.textContent = isZh
            ? qfbOn
              ? "配额耗尽自动回退：已开启"
              : "配额耗尽自动回退：已关闭"
            : qfbOn
              ? "Quota Fallback: On"
              : "Quota Fallback: Off";
          qfbBtn.onclick = () => {
            void rpc({
              action: "set",
              lane: "cadence",
              quotaFallbackEnabled: !qfbOn,
            }).then((next) => {
              state = next;
              render();
            });
          };
          controls.appendChild(qfbBtn);
        }

        if (laneId === "intake") {
          const rmSel = doc.createElement("select");
          rmSel.className = "pf-mr-select";
          rmSel.style.flex = "0 1 200px";
          rmSel.setAttribute("data-testid", "model-routing-intake-mode-select");
          const rmOpts: Array<[string, string, string]> = [
            ["flash_for_routine", "常规走 Flash，高难升旗舰", "Flash for routine"],
            ["by_difficulty", "按难度分级路由", "By difficulty"],
            ["flash_first", "优先最新 Flash", "Flash first"],
          ];
          const curRm = lane.routingMode || "flash_for_routine";
          for (const [val, zh, en] of rmOpts) {
            const o = doc.createElement("option");
            o.value = val;
            o.textContent = isZh ? zh : en;
            if (val === curRm) o.selected = true;
            rmSel.appendChild(o);
          }
          rmSel.onchange = () => {
            void rpc({
              action: "set",
              lane: "intake",
              routingMode: rmSel.value as "flash_for_routine" | "by_difficulty" | "flash_first",
            }).then((next) => {
              state = next;
              render();
            });
          };
          controls.appendChild(rmSel);
        }

        const simScenario =
          laneId === "bug_fix"
            ? "bug_fix"
            : laneId === "cadence"
              ? "cadence"
              : "intake_routine";
        const simBtn = doc.createElement("button");
        simBtn.type = "button";
        simBtn.className = "pf-mr-btn";
        simBtn.setAttribute("data-testid", `model-routing-sim-${laneId}`);
        simBtn.textContent = isZh ? "预演路由" : "Simulate";
        simBtn.onclick = () => {
          void rpc({ action: "simulate", scenario: simScenario }).then((next) => {
            state = next;
            render();
          });
        };
        controls.appendChild(simBtn);

        card.appendChild(controls);
        body.appendChild(card);
      }

      if (state.simulation) {
        const sim = state.simulation;
        const simBox = doc.createElement("div");
        simBox.className = "pf-mr-lane";
        simBox.setAttribute("data-testid", "model-routing-simulation-result");
        simBox.textContent = isZh
          ? sim.summary
          : `Simulated ${sim.scenario}: ${sim.displayLabel} (${sim.target}, ${sim.readyAccounts} ready at ${Math.round(sim.bestQuotaPct)}%${sim.dedupPerWorkspace ? `, workspace dedup ${sim.dedupCooldownMinutes}m` : ""})`;
        body.appendChild(simBox);
      }
    }

    dialog.appendChild(body);

    const footer = doc.createElement("div");
    footer.className = "pf-mr-footer";

    const leftGroup = doc.createElement("div");
    leftGroup.className = "pf-mr-controls";

    const syncBtn = doc.createElement("button");
    syncBtn.type = "button";
    syncBtn.className = "pf-mr-btn pf-mr-btn-primary";
    syncBtn.setAttribute("data-testid", "model-routing-sync-btn");
    syncBtn.textContent = isZh
      ? "一键同步全量周期调度"
      : "Sync All Schedules Now";
    syncBtn.onclick = () => {
      syncBtn.disabled = true;
      syncBtn.textContent = isZh ? "正在同步调度..." : "Syncing schedules...";
      void rpc({ action: "sync" }).then((next) => {
        state = next;
        render();
      });
    };

    const resetBtn = doc.createElement("button");
    resetBtn.type = "button";
    resetBtn.className = "pf-mr-btn";
    resetBtn.setAttribute("data-testid", "model-routing-reset-btn");
    resetBtn.textContent = isZh ? "恢复智能自动默认" : "Restore Auto Defaults";
    resetBtn.onclick = () => {
      void rpc({ action: "reset", syncSchedules: true }).then((next) => {
        state = next;
        render();
      });
    };

    leftGroup.appendChild(syncBtn);
    leftGroup.appendChild(resetBtn);
    footer.appendChild(leftGroup);
    dialog.appendChild(footer);
  };

  render();
  try {
    state = await rpc({ action: "status" });
  } catch (err) {
    statusLine = err instanceof Error ? err.message : String(err);
  }
  render();
}

export function installModelRoutingSchedulesButton(
  rpc: ManageModelRoutingFn,
  win?: MinimalWindow | Window | null,
): () => void {
  const targetWin = resolveExplicitWebWindow<Window>(win as Window | null | undefined);
  if (!targetWin?.document) return () => {};
  const doc = targetWin.document;

  const injectIfOnSchedules = () => {
    const loc = `${targetWin.location?.pathname ?? ""} ${targetWin.location?.hash ?? ""}`;
    if (!loc.toLowerCase().includes("schedule")) return;
    if (doc.getElementById(SCHEDULES_BTN_ID)) return;

    const allRunsBtn = doc.getElementById("paseo-finder-all-runs-toolbar-btn");
    const hostBar = allRunsBtn?.parentElement;
    if (!hostBar) return;

    const isZh = detectZhLocale(targetWin);
    const btn = doc.createElement("button");
    btn.id = SCHEDULES_BTN_ID;
    btn.type = "button";
    btn.setAttribute("data-testid", "schedules-model-routing-btn");
    btn.textContent = isZh ? "默认模型路由" : "Model Routing";
    btn.style.cssText =
      "min-height:32px;padding:0 12px;border-radius:8px;border:1px solid var(--paseo-finder-border,#d1d5db);" +
      "background:var(--paseo-finder-surface-0,#ffffff);color:var(--paseo-finder-fg,#111827);" +
      "font-size:12px;font-weight:500;cursor:pointer;margin-right:6px;";
    btn.onclick = (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      void openModelRoutingDrawer(rpc);
    };
    hostBar.insertBefore(btn, allRunsBtn);
  };

  const timer = createVisibilityAwareInterval(
    "model-routing:schedules-btn",
    injectIfOnSchedules,
    1_200,
    {
      doc,
      win: targetWin,
      shouldRun: () => {
        const loc = `${targetWin.location?.pathname ?? ""} ${targetWin.location?.hash ?? ""}`;
        return loc.toLowerCase().includes("schedule") && !doc.getElementById(SCHEDULES_BTN_ID);
      },
    },
  );
  injectIfOnSchedules();
  return () => {
    timer.stop();
    doc.getElementById(SCHEDULES_BTN_ID)?.remove();
  };
}
