import type {
  OrchestratorAcpCapabilities,
  OrchestratorAcpExtraControl,
  OrchestratorHarnessResponse,
  OrchestratorSettingsDrift,
} from "./orchestrator-harness-contracts";

export interface UpstreamIssueLink {
  ref: string;
  url: string;
}

const GITHUB_ISSUE_REF_RE = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9_.-]+)#([1-9]\d*)$/;

export function parseUpstreamIssueRef(raw: string): UpstreamIssueLink | null {
  const trimmed = raw.trim();
  const match = GITHUB_ISSUE_REF_RE.exec(trimmed);
  if (!match) return null;
  const [, owner, repo, num] = match;
  if (
    repo === "." ||
    repo === ".." ||
    repo.startsWith(".") ||
    repo.endsWith(".")
  ) {
    return null;
  }
  return {
    ref: `${owner}/${repo}#${num}`,
    url: `https://github.com/${owner}/${repo}/issues/${num}`,
  };
}

export function collectUpstreamIssueLinks(
  snap: Pick<OrchestratorHarnessResponse, "acpCapabilities" | "upstreamRefs"> | null | undefined,
): UpstreamIssueLink[] {
  if (!snap) return [];
  const rawRefs: string[] = [];
  if (Array.isArray(snap.acpCapabilities?.upstreamRefs)) {
    rawRefs.push(...snap.acpCapabilities.upstreamRefs);
  }
  if (Array.isArray(snap.upstreamRefs)) {
    rawRefs.push(...snap.upstreamRefs);
  }
  const seen = new Set<string>();
  const links: UpstreamIssueLink[] = [];
  for (const raw of rawRefs) {
    if (typeof raw !== "string") continue;
    const parsed = parseUpstreamIssueRef(raw);
    if (!parsed || seen.has(parsed.ref)) continue;
    seen.add(parsed.ref);
    links.push(parsed);
  }
  return links;
}

export function isExecutorExtraControl(ctrl: OrchestratorAcpExtraControl): boolean {
  const idLower = ctrl.id.trim().toLowerCase();
  const catLower = ctrl.category.trim().toLowerCase();
  return (
    idLower.includes("executor") ||
    idLower.includes("worker") ||
    idLower.includes("planner") ||
    catLower === "model" ||
    catLower === "thought_level"
  );
}

export function formatAcpExtraControl(
  ctrl: OrchestratorAcpExtraControl,
  isZh: boolean,
): string {
  const name = ctrl.name.trim();
  const id = ctrl.id.trim();
  const title =
    name && id && name !== id
      ? `${name} [${id}]`
      : name || id || (isZh ? "未命名控件" : "unnamed");
  const current =
    ctrl.currentValue !== null && ctrl.currentValue.trim() !== ""
      ? ctrl.currentValue.trim()
      : isZh
        ? "未设置"
        : "unset";

  if (ctrl.type.trim().toLowerCase() === "boolean") {
    return isZh ? `${title} = ${current}，开关` : `${title} = ${current}, toggle`;
  }
  if (ctrl.choiceCount > 0) {
    const choices = isZh ? `${ctrl.choiceCount} 个选项` : `${ctrl.choiceCount} choices`;
    return isZh ? `${title} = ${current}，${choices}` : `${title} = ${current}, ${choices}`;
  }
  return `${title} = ${current}`;
}

export interface AcpCapabilitiesFormattedLines {
  overviewLine: string;
  plannerEffortLine: string | null;
  executorConfigLine: string | null;
  otherControlsLine: string | null;
}

export function formatAcpCapabilitiesLines(
  cap: OrchestratorAcpCapabilities,
  isZh: boolean,
): AcpCapabilitiesFormattedLines {
  const version = cap.agyVersion.trim() || (isZh ? "未知" : "unknown");
  const modelPart = cap.modelId.trim() ? ` · ${cap.modelId.trim()}` : "";
  const exposedList =
    cap.exposedConfigIds.length > 0
      ? cap.exposedConfigIds.join(", ")
      : isZh
        ? "无"
        : "none";

  if (!cap.ok) {
    const errText = cap.error?.trim() || (isZh ? "未知错误" : "unknown error");
    const overviewLine = isZh
      ? `探测失败（agy ${version}${modelPart}）：${errText}`
      : `Probe failed (agy ${version}${modelPart}): ${errText}`;
    return {
      overviewLine,
      plannerEffortLine: null,
      executorConfigLine: null,
      otherControlsLine: null,
    };
  }

  const overviewLine = isZh
    ? `agy ${version}${modelPart} · 已暴露 configOptions：${exposedList}`
    : `agy ${version}${modelPart} · Exposed configOptions: ${exposedList}`;

  const plannerEffortLine = cap.supportsPlannerEffort
    ? cap.thoughtLevels.length > 0
      ? isZh
        ? `规划推理强度：已暴露 · ${cap.thoughtLevels.join(", ")}`
        : `Planner effort: exposed · ${cap.thoughtLevels.join(", ")}`
      : isZh
        ? "规划推理强度：已暴露"
        : "Planner effort: exposed"
    : isZh
      ? "规划推理强度：ACP 未暴露"
      : "Planner effort: not exposed by ACP";

  const executorControls = cap.extraControls.filter(isExecutorExtraControl);
  const otherControls = cap.extraControls.filter((c) => !isExecutorExtraControl(c));

  const executorConfigLine = cap.supportsExecutorConfig
    ? executorControls.length > 0
      ? isZh
        ? `执行器配置：已暴露 · ${executorControls.map((c) => formatAcpExtraControl(c, true)).join("；")}`
        : `Executor config: exposed · ${executorControls.map((c) => formatAcpExtraControl(c, false)).join("; ")}`
      : isZh
        ? "执行器配置：已暴露"
        : "Executor config: exposed"
    : isZh
      ? "执行器配置：ACP 未暴露"
      : "Executor config: not exposed by ACP";

  const otherControlsLine =
    otherControls.length > 0
      ? isZh
        ? `其他 ACP 控件：${otherControls.map((c) => formatAcpExtraControl(c, true)).join("；")}`
        : `Other ACP controls: ${otherControls.map((c) => formatAcpExtraControl(c, false)).join("; ")}`
      : null;

  return {
    overviewLine,
    plannerEffortLine,
    executorConfigLine,
    otherControlsLine,
  };
}

export function formatSettingsDriftLine(
  drift: OrchestratorSettingsDrift | null | undefined,
  isZh: boolean,
): string | null {
  if (!drift || !drift.configured) return null;
  const entries: string[] = [];
  if (drift.planner.trim()) entries.push(`planner=${drift.planner.trim()}`);
  if (drift.executor.trim()) entries.push(`executor=${drift.executor.trim()}`);
  const summary =
    entries.length > 0
      ? entries.join(" · ")
      : isZh
        ? "已配置编排器项"
        : "orchestrator entries configured";
  const pathText = drift.settingsPath.trim() || "settings.json";
  if (drift.ignoredByAcp) {
    return isZh
      ? `配置漂移：${pathText} 已设 ${summary}；当前 agy acp 忽略此配置，仅原生终端 agy 生效。`
      : `Config drift: ${pathText} sets ${summary}; current agy acp ignores this and it only applies in native terminal agy.`;
  }
  return isZh
    ? `本机配置：${pathText} 已设 ${summary}。`
    : `Local config: ${pathText} sets ${summary}.`;
}
