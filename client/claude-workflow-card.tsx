// Live progress card for Claude Code `Workflow` runs (T-160 / D-103).
//
// Paseo shows a Workflow as one subagent whose pane holds only the run description until the run
// ends. This card replaces the parent timeline's Workflow tool card through the official
// timeline transformer + renderer API: phases with their planned detail, each agent's state,
// model, tokens, tool calls and latest step, totals, and logs/result when the run finishes.
// "Open" still opens Paseo's own Workflow pane.
import type { PluginClientContext, PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { createVisibilityAwareInterval } from "./dom-observer-bus";
import {
  CLAUDE_WORKFLOW_CARD_KIND,
  CLAUDE_WORKFLOW_CARD_VERSION,
  ClaudeWorkflowCardDataSchema,
  buildClaudeWorkflowCardData,
  formatWorkflowDuration,
  formatWorkflowTokens,
  inspectClaudeWorkflowRpc,
  type ClaudeWorkflowAgent,
  type ClaudeWorkflowCardData,
  type ClaudeWorkflowPhase,
  type ClaudeWorkflowRun,
  type ClaudeWorkflowStep,
  type InspectClaudeWorkflowInput,
  type InspectClaudeWorkflowOutput,
} from "../shared/claude-workflow-contracts";
import { isChineseLocale } from "./i18n";
import { openWorkspaceTargetTabViaStore } from "./session-lineage-web";

export const CLAUDE_WORKFLOW_PREFS_KEY = "paseo:finder-plugin:claude-workflow-card-v1";

export interface ClaudeWorkflowCardPrefs {
  enabled: boolean;
  pollMs: number;
}
export const DEFAULT_CLAUDE_WORKFLOW_CARD_PREFS: ClaudeWorkflowCardPrefs = { enabled: true, pollMs: 4000 };
const POLL_CHOICES = [2000, 4000, 10000];
/** How long a card keeps asking for a run whose launch result is not in the transcript yet. */
const PENDING_RETRY_WINDOW_MS = 3 * 60_000;

let cachedPrefs: ClaudeWorkflowCardPrefs | null = null;

function storage(): Storage | null {
  try {
    return typeof globalThis.localStorage === "undefined" ? null : globalThis.localStorage;
  } catch {
    return null;
  }
}

export function readClaudeWorkflowCardPrefs(): ClaudeWorkflowCardPrefs {
  if (cachedPrefs) return cachedPrefs;
  let next = { ...DEFAULT_CLAUDE_WORKFLOW_CARD_PREFS };
  try {
    const raw = storage()?.getItem(CLAUDE_WORKFLOW_PREFS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<ClaudeWorkflowCardPrefs>;
      next = {
        enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : next.enabled,
        pollMs: POLL_CHOICES.includes(Number(parsed.pollMs)) ? Number(parsed.pollMs) : next.pollMs,
      };
    }
  } catch {
    // keep defaults
  }
  cachedPrefs = next;
  return next;
}

export function writeClaudeWorkflowCardPrefs(patch: Partial<ClaudeWorkflowCardPrefs> | null): ClaudeWorkflowCardPrefs {
  const next = patch === null ? { ...DEFAULT_CLAUDE_WORKFLOW_CARD_PREFS } : { ...readClaudeWorkflowCardPrefs(), ...patch };
  cachedPrefs = next;
  try {
    if (patch === null) storage()?.removeItem(CLAUDE_WORKFLOW_PREFS_KEY);
    else storage()?.setItem(CLAUDE_WORKFLOW_PREFS_KEY, JSON.stringify(next));
  } catch {
    // preference still applies for this session
  }
  return next;
}

/** Counters the settings section reads (能读). */
export const claudeWorkflowCardStatus = {
  transformed: 0,
  mounted: 0,
  polls: 0,
  lastPollMs: null as number | null,
  lastError: null as string | null,
  lastRunId: null as string | null,
};

type Rpc = (input: InspectClaudeWorkflowInput) => Promise<InspectClaudeWorkflowOutput>;
type Colors = PluginTimelineItemProps["theme"]["colors"];

function labels(zh: boolean) {
  return zh
    ? {
        workflow: "工作流",
        running: "运行中",
        stalled: "无进展",
        completed: "已完成",
        failed: "失败",
        killed: "已停止",
        pending: "未开始",
        done: "完成",
        stopped: "已停止",
        agents: (n: number) => `${n} 个代理`,
        runningN: (n: number) => `${n} 运行中`,
        failedN: (n: number) => `${n} 失败`,
        tokens: "tokens",
        tools: (n: number) => `${n} 次工具调用`,
        idle: (d: string) => `${d} 无写入`,
        open: "打开",
        logs: (n: number) => `日志 (${n})`,
        result: "结果",
        steps: "最近步骤",
        noSteps: "还没有步骤",
        waiting: "等待运行编号…",
        unavailable: "进度不可用",
      }
    : {
        workflow: "Workflow",
        running: "Running",
        stalled: "Stalled",
        completed: "Completed",
        failed: "Failed",
        killed: "Stopped",
        pending: "Pending",
        done: "Done",
        stopped: "Stopped",
        agents: (n: number) => `${n} agent${n === 1 ? "" : "s"}`,
        runningN: (n: number) => `${n} running`,
        failedN: (n: number) => `${n} failed`,
        tokens: "tokens",
        tools: (n: number) => `${n} tool call${n === 1 ? "" : "s"}`,
        idle: (d: string) => `no writes for ${d}`,
        open: "Open",
        logs: (n: number) => `Logs (${n})`,
        result: "Result",
        steps: "Recent steps",
        noSteps: "No steps yet",
        waiting: "Waiting for the run id…",
        unavailable: "Progress unavailable",
      };
}
type Labels = ReturnType<typeof labels>;

function stateColor(state: string, colors: Colors): string {
  switch (state) {
    case "running":
    case "stalled":
      return colors.statusWarning;
    case "done":
    case "completed":
      return colors.statusSuccess;
    case "failed":
      return colors.statusDanger;
    default:
      return colors.foregroundMuted;
  }
}

function stateLabel(state: string, l: Labels): string {
  return (l as unknown as Record<string, unknown>)[state] as string ?? state;
}

function Dot({ color, hollow }: { color: string; hollow?: boolean }) {
  return (
    <View
      style={{
        width: 7,
        height: 7,
        borderRadius: 4,
        backgroundColor: hollow ? "transparent" : color,
        borderWidth: 1,
        borderColor: color,
      }}
    />
  );
}

function joinMeta(parts: Array<string | null | false | undefined>): string {
  return parts.filter((p): p is string => typeof p === "string" && p.length > 0).join(" · ");
}

function AgentRow({
  agent,
  colors,
  l,
  rpc,
  agentId,
  runId,
  pollMs,
}: {
  agent: ClaudeWorkflowAgent;
  colors: Colors;
  l: Labels;
  rpc: Rpc;
  agentId: string;
  runId: string;
  pollMs: number;
}) {
  const [open, setOpen] = useState(false);
  const [steps, setSteps] = useState<ClaudeWorkflowStep[] | null>(null);
  useEffect(() => {
    if (!open) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const load = async () => {
      try {
        const out = await rpc({ action: "agent_steps", agentId, runId, workflowAgentId: agent.agentId, limit: 12 });
        if (alive) setSteps(out.steps);
      } catch {
        if (alive) setSteps([]);
      }
      if (alive && agent.state === "running") timer = setTimeout(load, pollMs);
    };
    void load();
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
  }, [open, rpc, agentId, runId, agent.agentId, agent.state, pollMs]);

  const meta = joinMeta([
    formatWorkflowTokens(agent.tokens),
    agent.toolCalls !== null ? String(agent.toolCalls) : null,
    formatWorkflowDuration(agent.durationMs),
  ]);
  const secondary =
    agent.state === "running"
      ? joinMeta([agent.lastTool, agent.lastToolSummary])
      : (agent.resultPreview ?? joinMeta([agent.lastTool, agent.lastToolSummary]));
  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${agent.label}, ${stateLabel(agent.state, l)}`}
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen((v) => !v)}
        style={{ flexDirection: "row", alignItems: "flex-start", gap: 8, paddingVertical: 4, paddingLeft: 18 }}
        testID={`claude-workflow-agent-${agent.agentId}`}
      >
        <View style={{ paddingTop: 5 }}>
          <Dot color={stateColor(agent.state, colors)} hollow={agent.state === "running"} />
        </View>
        <View style={{ flex: 1, minWidth: 0 }}>
          <View style={{ flexDirection: "row", gap: 8, alignItems: "baseline" }}>
            <Text numberOfLines={1} style={{ flex: 1, fontSize: 13, color: colors.foreground }}>
              {agent.label}
            </Text>
            {meta ? (
              <Text style={{ fontSize: 12, color: colors.foregroundMuted, fontVariant: ["tabular-nums"] }}>{meta}</Text>
            ) : null}
          </View>
          {secondary ? (
            <Text numberOfLines={open ? 4 : 1} style={{ fontSize: 12, color: colors.foregroundMuted }}>
              {secondary}
            </Text>
          ) : null}
        </View>
      </Pressable>
      {open ? (
        <View style={{ marginLeft: 33, marginBottom: 6, gap: 3 }}>
          <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>
            {joinMeta([l.steps, agent.model, agent.attempt && agent.attempt > 1 ? `#${agent.attempt}` : null])}
          </Text>
          {steps === null ? null : steps.length === 0 ? (
            <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>{l.noSteps}</Text>
          ) : (
            steps.map((step, i) => (
              <Text
                key={`${step.atMs ?? i}-${i}`}
                numberOfLines={2}
                selectable
                style={{ fontSize: 12, color: step.kind === "tool" ? colors.foregroundMuted : colors.foreground }}
              >
                {step.kind === "tool" ? joinMeta([step.title, step.detail]) : step.title}
              </Text>
            ))
          )}
        </View>
      ) : null}
    </View>
  );
}

function PhaseBlock({
  phase,
  colors,
  l,
  defaultOpen,
  children,
}: {
  phase: ClaudeWorkflowPhase;
  colors: Colors;
  l: Labels;
  defaultOpen: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const lastDefault = useRef(defaultOpen);
  useEffect(() => {
    if (lastDefault.current !== defaultOpen) {
      lastDefault.current = defaultOpen;
      setOpen(defaultOpen);
    }
  }, [defaultOpen]);
  const done = phase.agents.filter((a) => a.state === "done").length;
  const count = phase.agents.length > 0 ? `${done}/${phase.agents.length}` : stateLabel(phase.state, l);
  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        disabled={phase.agents.length === 0}
        onPress={() => setOpen((v) => !v)}
        style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 5 }}
        testID={`claude-workflow-phase-${phase.index}`}
      >
        <Dot color={stateColor(phase.state, colors)} hollow={phase.state === "running" || phase.state === "pending"} />
        <Text style={{ fontSize: 13, fontWeight: "600", color: phase.state === "pending" ? colors.foregroundMuted : colors.foreground }}>
          {phase.title || "—"}
        </Text>
        <Text style={{ fontSize: 12, color: colors.foregroundMuted, fontVariant: ["tabular-nums"] }}>{count}</Text>
        {phase.detail ? (
          <Text numberOfLines={1} style={{ flex: 1, fontSize: 12, color: colors.foregroundMuted }}>
            {phase.detail}
          </Text>
        ) : null}
      </Pressable>
      {open ? children : null}
    </View>
  );
}

function Disclosure({ title, colors, children }: { title: string; colors: Colors; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <View>
      <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }} onPress={() => setOpen((v) => !v)} style={{ paddingVertical: 4 }}>
        <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>{`${open ? "▾" : "▸"} ${title}`}</Text>
      </Pressable>
      {open ? children : null}
    </View>
  );
}

function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = createVisibilityAwareInterval(
      "claude-workflow-card:now",
      () => setNow(Date.now()),
      1_000,
    );
    return () => timer.stop();
  }, [active]);
  return now;
}

function useWorkflowRun(rpc: Rpc, agentId: string, callId: string, pollMs: number) {
  const [run, setRun] = useState<ClaudeWorkflowRun | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const mountedAt = Date.now();
    const tick = async () => {
      const hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
      let keepPolling = true;
      if (!hidden) {
        try {
          const out = await rpc({ action: "inspect", agentId, callId });
          claudeWorkflowCardStatus.polls += 1;
          claudeWorkflowCardStatus.lastPollMs = out.durationMs;
          if (!alive) return;
          if (out.ok && out.run) {
            setRun(out.run);
            setMessage(null);
            claudeWorkflowCardStatus.lastRunId = out.run.runId;
            keepPolling = out.run.status === "running" || out.run.status === "stalled";
          } else {
            setMessage(out.message);
            keepPolling = Date.now() - mountedAt < PENDING_RETRY_WINDOW_MS && /not in the transcript yet|no files yet/.test(out.message);
          }
        } catch (error) {
          claudeWorkflowCardStatus.lastError = error instanceof Error ? error.message : String(error);
          if (alive) setMessage(claudeWorkflowCardStatus.lastError);
        }
      }
      if (alive && keepPolling) timer = setTimeout(tick, pollMs);
    };
    void tick();
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
  }, [rpc, agentId, callId, pollMs]);
  return { run, message };
}

function createClaudeWorkflowCard(getRpc: () => Rpc, getLocale: () => string) {
  return function ClaudeWorkflowCard(props: PluginTimelineItemProps<ClaudeWorkflowCardData>) {
    const { agentId, item, theme } = props;
    const colors = theme.colors;
    const data = item.data;
    const l = useMemo(() => labels(isChineseLocale(getLocale())), []);
    const rpc = useMemo(() => getRpc(), []);
    const pollMs = readClaudeWorkflowCardPrefs().pollMs;
    useEffect(() => {
      claudeWorkflowCardStatus.mounted += 1;
      return () => {
        claudeWorkflowCardStatus.mounted -= 1;
      };
    }, []);
    const { run, message } = useWorkflowRun(rpc, agentId, data.callId, pollMs);
    const active = run?.status === "running";
    const now = useNow(active);
    const openPane = useCallback(() => {
      openWorkspaceTargetTabViaStore({
        workspaceId: run?.paseoWorkspaceId ?? null,
        parentAgentId: agentId,
        subagentId: data.callId,
      });
    }, [agentId, data.callId, run?.paseoWorkspaceId]);

    const status = run?.status ?? null;
    const elapsed = run
      ? run.endedAtMs !== null && run.startedAtMs !== null
        ? run.endedAtMs - run.startedAtMs
        : run.startedAtMs !== null
          ? now - run.startedAtMs
          : null
      : null;
    const t = run?.totals;
    const metaLine = run
      ? joinMeta([
          l.agents(t!.agents),
          t!.running > 0 ? l.runningN(t!.running) : null,
          t!.failed > 0 ? l.failedN(t!.failed) : null,
          formatWorkflowTokens(t!.tokens) ? `${formatWorkflowTokens(t!.tokens)} ${l.tokens}` : null,
          t!.toolCalls !== null ? l.tools(t!.toolCalls) : null,
          formatWorkflowDuration(elapsed),
          status === "stalled" && run.lastWriteAtMs !== null ? l.idle(formatWorkflowDuration(now - run.lastWriteAtMs) ?? "") : null,
        ])
      : null;

    return (
      <View
        testID={`claude-workflow-card-${data.callId}`}
        style={{
          borderWidth: 1,
          borderColor: colors.border,
          borderRadius: 10,
          backgroundColor: colors.surface0,
          paddingHorizontal: 12,
          paddingVertical: 10,
          gap: 4,
          marginVertical: 4,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>{l.workflow}</Text>
          <Text numberOfLines={1} style={{ flex: 1, fontSize: 13, fontWeight: "600", color: colors.foreground }}>
            {run?.name ?? data.description ?? data.callId}
          </Text>
          {status ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }} testID="claude-workflow-status">
              <Dot color={stateColor(status, colors)} hollow={status === "running"} />
              <Text style={{ fontSize: 12, color: stateColor(status, colors) }}>{stateLabel(status, l)}</Text>
            </View>
          ) : null}
          <Pressable accessibilityRole="button" onPress={openPane} style={{ paddingHorizontal: 6, paddingVertical: 2 }} testID="claude-workflow-open">
            <Text style={{ fontSize: 12, color: colors.accent }}>{l.open}</Text>
          </Pressable>
        </View>
        {(run?.description ?? data.description) ? (
          <Text numberOfLines={2} style={{ fontSize: 12, color: colors.foregroundMuted }}>
            {run?.description ?? data.description}
          </Text>
        ) : null}
        {metaLine ? (
          <Text style={{ fontSize: 12, color: colors.foregroundMuted, fontVariant: ["tabular-nums"] }} testID="claude-workflow-meta">
            {metaLine}
          </Text>
        ) : (
          <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
            {message && !/not in the transcript yet|no files yet/.test(message) ? `${l.unavailable}: ${message}` : l.waiting}
          </Text>
        )}
        {run && run.phases.length > 0 ? (
          <View style={{ marginTop: 4, borderTopWidth: 1, borderTopColor: colors.border, paddingTop: 4 }}>
            {run.phases.map((phase) => (
              <PhaseBlock
                key={`${phase.index}-${phase.title}`}
                phase={phase}
                colors={colors}
                l={l}
                defaultOpen={phase.state === "running" || (run.phases.length === 1 && phase.agents.length <= 12)}
              >
                {phase.agents.map((agent) => (
                  <AgentRow
                    key={agent.agentId}
                    agent={agent}
                    colors={colors}
                    l={l}
                    rpc={rpc}
                    agentId={agentId}
                    runId={run.runId}
                    pollMs={pollMs}
                  />
                ))}
              </PhaseBlock>
            ))}
          </View>
        ) : null}
        {run?.error ? (
          <Text selectable style={{ fontSize: 12, color: colors.statusDanger }}>
            {run.error}
          </Text>
        ) : null}
        {run && run.logs.length > 0 ? (
          <Disclosure title={l.logs(run.logs.length)} colors={colors}>
            {run.logs.map((log, i) => (
              <Text key={i} selectable style={{ fontSize: 12, color: colors.foregroundMuted }}>
                {log}
              </Text>
            ))}
          </Disclosure>
        ) : null}
        {run?.resultText ? (
          <Disclosure title={l.result} colors={colors}>
            <Text selectable style={{ fontSize: 12, color: colors.foreground, fontFamily: "monospace" }}>
              {run.resultText}
            </Text>
          </Disclosure>
        ) : null}
      </View>
    );
  };
}

export function installClaudeWorkflowCard(client: PluginClientContext): () => void {
  const rpc: Rpc = (input) => client.rpc(inspectClaudeWorkflowRpc, input);
  const cleanups = [
    client.addTimelineTransformer({
      id: "claude-workflow-card",
      query: { itemType: "tool_call" },
      transform: ({ item }) => {
        if (!readClaudeWorkflowCardPrefs().enabled) return undefined;
        const data = buildClaudeWorkflowCardData(item);
        if (!data) return undefined;
        claudeWorkflowCardStatus.transformed += 1;
        return {
          items: [
            {
              type: "plugin",
              id: `claude-workflow-${data.callId}`,
              kind: CLAUDE_WORKFLOW_CARD_KIND,
              version: CLAUDE_WORKFLOW_CARD_VERSION,
              data,
            },
          ],
        };
      },
    }),
    client.addTimelineRenderer({
      kind: CLAUDE_WORKFLOW_CARD_KIND,
      version: CLAUDE_WORKFLOW_CARD_VERSION,
      schema: ClaudeWorkflowCardDataSchema,
      Component: createClaudeWorkflowCard(
        () => rpc,
        () => client.i18n.locale,
      ),
    }),
  ];
  return () => {
    for (const cleanup of cleanups) void cleanup();
  };
}
