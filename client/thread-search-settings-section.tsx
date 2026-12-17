import { useRpc } from "@getpaseo/plugin/client";
import { SettingsSection, SettingsSwitch, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import type { RpcOutput } from "@getpaseo/plugin";
import {
  DEFAULT_THREAD_SEARCH_PREFS,
  openPastThreadRpc,
  searchPastThreadsRpc,
  type PastThreadSearchHit,
  type ThreadSearchIndexStats,
  type ThreadSearchPrefs,
} from "../shared/thread-search-contracts";
import {
  getThreadSearchRuntimeStatus,
  openPastThreadHit,
  openPastThreadSearchPanel,
  writeThreadSearchPrefsLocal,
} from "./thread-search-web";

type OpenOutput = RpcOutput<typeof openPastThreadRpc>;

type Styles = Record<
  | "diagBox"
  | "row"
  | "input"
  | "btn"
  | "btnText"
  | "secondaryBtn"
  | "secondaryBtnText"
  | "label"
  | "detail",
  object
>;

export function ThreadSearchSettingsSection({
  isZh,
  styles,
}: {
  isZh: boolean;
  styles: Styles;
}) {
  const toast = useToast();
  const callOpen = useRpc(openPastThreadRpc);
  const callSearch = useRpc(searchPastThreadsRpc);
  const [stats, setStats] = useState<ThreadSearchIndexStats | null>(null);
  const [prefs, setPrefs] = useState<ThreadSearchPrefs>(DEFAULT_THREAD_SEARCH_PREFS);
  const [configSource, setConfigSource] = useState<"default" | "override">("default");
  const [probeQuery, setProbeQuery] = useState("140w");
  const [probeHits, setProbeHits] = useState<PastThreadSearchHit[]>([]);
  const [probeSummary, setProbeSummary] = useState<string>("");
  const [busy, setBusy] = useState(false);

  const applyServerSnapshot = (res: OpenOutput) => {
    if (res.stats) setStats(res.stats);
    if (res.prefs) {
      const merged: ThreadSearchPrefs = { ...DEFAULT_THREAD_SEARCH_PREFS, ...res.prefs };
      setPrefs(merged);
      writeThreadSearchPrefsLocal(merged);
    }
    if (res.configSource) setConfigSource(res.configSource);
  };

  useEffect(() => {
    let alive = true;
    void callOpen({ action: "status" })
      .then((res) => {
        if (alive) applyServerSnapshot(res);
      })
      .catch(() => {
        // silent initial read
      });
    return () => {
      alive = false;
    };
  }, [callOpen]);

  const updatePrefs = (patch: Partial<ThreadSearchPrefs>, toastMsg: string) => {
    if (busy) return;
    setBusy(true);
    const optimistic = { ...prefs, ...patch };
    setPrefs(optimistic);
    writeThreadSearchPrefsLocal(optimistic);
    void callOpen({ action: "config", prefs: optimistic })
      .then((res) => {
        applyServerSnapshot(res);
        toast.show(toastMsg);
      })
      .catch((err: unknown) => {
        toast.show(err instanceof Error ? err.message : String(err), { variant: "error" });
      })
      .finally(() => setBusy(false));
  };

  const runProbe = () => {
    const q = probeQuery.trim();
    if (!q || busy) return;
    setBusy(true);
    void callSearch({ query: q, limit: 8, includeSnippets: true, source: "settings-ui" })
      .then((res) => {
        setStats(res.stats);
        setProbeHits(res.hits);
        setProbeSummary(
          isZh
            ? `命中 ${res.hits.length} 条会话，耗时 ${res.elapsedMs}ms${res.usedLiveFallback ? "（含实时正文补检）" : ""}`
            : `Matched ${res.hits.length} threads in ${res.elapsedMs}ms${res.usedLiveFallback ? " (with live transcript scan)" : ""}`,
        );
      })
      .catch((err: unknown) => {
        toast.show(err instanceof Error ? err.message : String(err), { variant: "error" });
      })
      .finally(() => setBusy(false));
  };

  const rebuildIndex = () => {
    if (busy) return;
    setBusy(true);
    void callOpen({ action: "rebuild_index" })
      .then((res) => {
        applyServerSnapshot(res);
        toast.show(isZh ? "本地全文索引已重建" : "Local full-text index rebuilt");
      })
      .catch((err: unknown) => {
        toast.show(err instanceof Error ? err.message : String(err), { variant: "error" });
      })
      .finally(() => setBusy(false));
  };

  const resetDefaults = () => {
    if (busy) return;
    setBusy(true);
    void callOpen({ action: "reset" })
      .then((res) => {
        applyServerSnapshot(res);
        toast.show(isZh ? "已恢复默认历史会话检索设置" : "Restored default thread search settings");
      })
      .catch((err: unknown) => {
        toast.show(err instanceof Error ? err.message : String(err), { variant: "error" });
      })
      .finally(() => setBusy(false));
  };

  const rt = getThreadSearchRuntimeStatus();
  const sourceText =
    configSource === "override"
      ? isZh
        ? "自定义覆盖"
        : "Custom override"
      : isZh
        ? "默认规则"
        : "Default rule";

  return (
    <SettingsSection
      title={
        isZh
          ? "历史、归档与云端会话全文检索"
          : "Past, Archived & Cloud Thread Full-Text Search"
      }
    >
      <View style={styles.diagBox} testID="thread-search-settings-card">
        <Text style={styles.label}>
          {isZh
            ? "扩展命令面板并建立本地全文索引，按正文、工具标题、已归档工作区、外部会话与云端归档检索任意历史对话，点击归档项自动恢复打开，同时降低散落网址误匹配权重。"
            : "Extends the Command Center with a local full-text index across active messages, archived workspaces, external sessions, and cloud archives. Archived matches auto-restore on open, and scattered URL matches are demoted."}
        </Text>

        <Text style={styles.detail} testID="thread-search-live-summary">
          {isZh
            ? `规则来源：${sourceText} · 活跃工作区：${stats?.paseoActiveWorkspaces ?? 0} · 已归档：${stats?.paseoArchivedWorkspaces ?? 0} · 外部会话索引：${(stats?.antigravityCliSummaries ?? 0) + (stats?.antigravityIdeSummaries ?? 0)} · 云端冷备条目：${stats?.cloudVaultEntries ?? 0} · 全文已索引：${stats?.indexedDocs ?? 0}`
            : `Source: ${sourceText} · Active: ${stats?.paseoActiveWorkspaces ?? 0} · Archived: ${stats?.paseoArchivedWorkspaces ?? 0} · External summaries: ${(stats?.antigravityCliSummaries ?? 0) + (stats?.antigravityIdeSummaries ?? 0)} · Cloud vault: ${stats?.cloudVaultEntries ?? 0} · Indexed docs: ${stats?.indexedDocs ?? 0}`}
        </Text>

        <Text style={styles.detail} testID="thread-search-hook-summary">
          {isZh
            ? `命令面板挂钩：${rt.archivedSearchHooked ? "已就绪" : "待激活"} · 最近检索：${rt.lastQuery ?? "暂无"}（命中 ${rt.lastHitCount}，归档 ${rt.lastArchivedInjected}，外部/云端 ${rt.lastExternalInjected}，降权网址噪声 ${rt.lastDemotedUrlRows}）`
            : `Command Center hook: ${rt.archivedSearchHooked ? "ready" : "standby"} · Last query: ${rt.lastQuery ?? "none"} (${rt.lastHitCount} hits, ${rt.lastArchivedInjected} archived, ${rt.lastExternalInjected} external/cloud, ${rt.lastDemotedUrlRows} URL noise demoted)`}
        </Text>

        <SettingsSwitch
          label={isZh ? "启用命令面板正文、归档与云端检索" : "Enable deep Command Center search"}
          hint={
            isZh
              ? "在命令面板输入关键词时同步检索会话正文、已归档工作区、外部会话和云端备份。"
              : "Searches conversation bodies, archived workspaces, external sessions, and cloud backups right inside Command Center."
          }
          value={prefs.enabled && prefs.enhanceCommandCenter}
          onValueChange={(next) =>
            updatePrefs(
              { enabled: next, enhanceCommandCenter: next },
              isZh
                ? next
                  ? "已启用命令面板深检索"
                  : "已关闭命令面板深检索"
                : next
                  ? "Enabled deep Command Center search"
                  : "Disabled deep Command Center search",
            )
          }
        />

        <SettingsSwitch
          label={isZh ? "降权散落字符匹配的网址噪声行" : "Demote scattered URL subsequence matches"}
          hint={
            isZh
              ? "当关键词仅按零散字母匹配到网页链接时，将其排在真实命中结果之后。"
              : "Places genuine title and body hits above noisy URL rows matched only by scattered characters."
          }
          value={prefs.demoteUrlSubsequenceNoise}
          onValueChange={(next) =>
            updatePrefs(
              { demoteUrlSubsequenceNoise: next },
              isZh ? "已更新网址降权规则" : "Updated URL noise demotion",
            )
          }
        />

        <SettingsSwitch
          label={isZh ? "包含已归档工作区（点击自动恢复）" : "Include archived workspaces"}
          hint={
            isZh
              ? "检索全部历史归档工作区，选中后自动取消归档并跳转。"
              : "Searches archived workspaces and restores them automatically when selected."
          }
          value={prefs.includeArchivedPaseo}
          onValueChange={(next) =>
            updatePrefs(
              { includeArchivedPaseo: next },
              isZh ? "已更新归档检索范围" : "Updated archived search scope",
            )
          }
        />

        <SettingsSwitch
          label={isZh ? "包含外部会话与云端归档" : "Include external sessions and cloud archives"}
          hint={
            isZh
              ? "检索独立桌面客户端、命令行历史与云端冷备会话，支持侧滑预览与一键拉回。"
              : "Includes standalone IDE, CLI, Claude, Codex, and cloud-backed conversations with inline preview and cloud restore."
          }
          value={prefs.includeExternalHarnesses && prefs.includeCloudVault}
          onValueChange={(next) =>
            updatePrefs(
              {
                includeExternalHarnesses: next,
                includeCloudVault: next,
                includeClaudeCodex: next,
              },
              isZh ? "已更新外部与云端检索范围" : "Updated external and cloud search scope",
            )
          }
        />

        <View style={styles.row}>
          <TextInput
            value={probeQuery}
            onChangeText={setProbeQuery}
            placeholder={isZh ? "输入测试关键词，例如 140w" : "Enter test query, e.g. 140w"}
            style={[styles.input, { flex: 1, minHeight: 44 }]}
            testID="thread-search-probe-input"
          />
          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={runProbe}
            style={[styles.btn, { minHeight: 44, justifyContent: "center" }]}
            testID="thread-search-probe-btn"
          >
            <Text style={styles.btnText}>{isZh ? "实测检索" : "Test Search"}</Text>
          </Pressable>
        </View>

        {probeSummary ? (
          <Text style={styles.detail} testID="thread-search-probe-summary">
            {probeSummary}
          </Text>
        ) : null}

        {probeHits.slice(0, 5).map((hit, idx) => (
          <Pressable
            key={`${hit.id}-${idx}`}
            accessibilityRole="button"
            onPress={() => void openPastThreadHit(hit)}
            style={{
              paddingVertical: 8,
              paddingHorizontal: 10,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: "rgba(128,128,128,0.22)",
              marginTop: 4,
            }}
            testID={`thread-search-probe-hit-${idx}`}
          >
            <Text style={styles.label} numberOfLines={1}>
              {hit.title}
            </Text>
            <Text style={styles.detail} numberOfLines={2}>
              {`${hit.subtitle}${hit.matchSnippet ? ` · ${hit.matchSnippet}` : ""}`}
            </Text>
          </Pressable>
        ))}

        <View style={styles.row}>
          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={() => openPastThreadSearchPanel(probeQuery)}
            style={[styles.secondaryBtn, { minHeight: 44, justifyContent: "center" }]}
            testID="thread-search-open-panel-btn"
          >
            <Text style={styles.secondaryBtnText}>
              {isZh ? "打开全文检索面板" : "Open Search Panel"}
            </Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={rebuildIndex}
            style={[styles.secondaryBtn, { minHeight: 44, justifyContent: "center" }]}
            testID="thread-search-rebuild-btn"
          >
            <Text style={styles.secondaryBtnText}>
              {isZh ? "重建索引" : "Rebuild Index"}
            </Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={resetDefaults}
            style={[styles.secondaryBtn, { minHeight: 44, justifyContent: "center" }]}
            testID="thread-search-reset-btn"
          >
            <Text style={styles.secondaryBtnText}>{isZh ? "恢复默认" : "Reset"}</Text>
          </Pressable>
        </View>
      </View>
    </SettingsSection>
  );
}
