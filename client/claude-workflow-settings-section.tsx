// Settings for the Claude Workflow progress card (T-160): read the runtime counters,
// list a session's workflow runs through the same RPC the card uses, and toggle the card.
import { useRpc } from "@getpaseo/plugin/client";
import { SettingsSection, SettingsSelect, SettingsSwitch, TextInput } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  formatWorkflowDuration,
  inspectClaudeWorkflowRpc,
  type InspectClaudeWorkflowOutput,
} from "../shared/claude-workflow-contracts";
import {
  claudeWorkflowCardStatus,
  readClaudeWorkflowCardPrefs,
  writeClaudeWorkflowCardPrefs,
} from "./claude-workflow-card";
import { extractCurrentWorkspaceAndAgent } from "./session-lineage-web";

type Styles = Record<"diagBox" | "row" | "btn" | "btnText" | "secondaryBtn" | "secondaryBtnText" | "label" | "detail", object>;

export function ClaudeWorkflowSettingsSection({ isZh, styles }: { isZh: boolean; styles: Styles }) {
  const inspect = useRpc(inspectClaudeWorkflowRpc);
  const [prefs, setPrefs] = useState(() => readClaudeWorkflowCardPrefs());
  const [target, setTarget] = useState(() =>
    typeof document !== "undefined" && typeof window !== "undefined"
      ? (extractCurrentWorkspaceAndAgent(document, window).agentId ?? "")
      : "",
  );
  const [result, setResult] = useState<InspectClaudeWorkflowOutput | null>(null);
  const [busy, setBusy] = useState(false);
  const s = claudeWorkflowCardStatus;

  const listRuns = async () => {
    const value = target.trim();
    if (!value) return;
    setBusy(true);
    try {
      const byAgent = await inspect({ action: "list_runs", agentId: value, limit: 20 });
      setResult(byAgent.ok ? byAgent : await inspect({ action: "list_runs", sessionId: value, limit: 20 }));
    } catch (error) {
      setResult({
        ok: false,
        action: "list_runs",
        message: error instanceof Error ? error.message : String(error),
        run: null,
        runs: [],
        steps: [],
        durationMs: 0,
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsSection title={isZh ? "Claude 工作流进度" : "Claude workflow progress"}>
      <View style={styles.diagBox as never} testID="paseo-claude-workflow-settings">
        <Text style={styles.detail as never}>
          {isZh
            ? "把对话里的 Workflow 卡换成实时进度：阶段、每个代理的状态、tokens、工具调用和最近一步。数据来自 Claude 自己写的运行文件。"
            : "Replaces the Workflow card in a chat with live progress: phases, each agent's state, tokens, tool calls and latest step. Read from the run files Claude writes."}
        </Text>
        <SettingsSwitch
          label={isZh ? "显示工作流进度卡" : "Show the workflow progress card"}
          value={prefs.enabled}
          onValueChange={(enabled) => setPrefs(writeClaudeWorkflowCardPrefs({ enabled }))}
        />
        <SettingsSelect
          label={isZh ? "刷新间隔" : "Refresh interval"}
          value={String(prefs.pollMs)}
          options={[
            { value: "2000", label: "2s" },
            { value: "4000", label: "4s" },
            { value: "10000", label: "10s" },
          ]}
          onValueChange={(value) => setPrefs(writeClaudeWorkflowCardPrefs({ pollMs: Number(value) }))}
        />
        <Text style={styles.label as never} testID="paseo-claude-workflow-counters">
          {`cards=${s.mounted} · transformed=${s.transformed} · polls=${s.polls} · last=${s.lastPollMs ?? "-"}ms · run=${s.lastRunId ?? "-"}${s.lastError ? ` · error=${s.lastError}` : ""}`}
        </Text>
        <View style={styles.row as never}>
          <TextInput
            value={target}
            onChangeText={setTarget}
            placeholder={isZh ? "Paseo 会话 ID 或 Claude session ID" : "Paseo agent id or Claude session id"}
            style={{ flex: 1, minWidth: 260 }}
          />
          <Pressable accessibilityRole="button" onPress={() => void listRuns()} style={styles.btn as never} testID="paseo-claude-workflow-list">
            <Text style={styles.btnText as never}>{busy ? (isZh ? "读取中…" : "Reading…") : isZh ? "列出运行" : "List runs"}</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            onPress={() => setPrefs(writeClaudeWorkflowCardPrefs(null))}
            style={styles.secondaryBtn as never}
          >
            <Text style={styles.secondaryBtnText as never}>{isZh ? "恢复默认" : "Reset"}</Text>
          </Pressable>
        </View>
        {result ? (
          <View style={{ gap: 2 }} testID="paseo-claude-workflow-runs">
            <Text style={styles.detail as never}>{result.message}</Text>
            {result.runs.map((run) => (
              <Text key={run.runId} style={styles.detail as never}>
                {`${run.runId} · ${run.name ?? "-"} · ${run.status} · ${run.agents} ${isZh ? "个代理" : "agents"} · ${
                  run.lastWriteAtMs
                    ? isZh
                      ? `${formatWorkflowDuration(Date.now() - run.lastWriteAtMs)} 前写入`
                      : `last write ${formatWorkflowDuration(Date.now() - run.lastWriteAtMs)} ago`
                    : "-"
                }`}
              </Text>
            ))}
          </View>
        ) : null}
      </View>
    </SettingsSection>
  );
}
