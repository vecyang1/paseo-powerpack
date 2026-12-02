import { useRpc } from "@getpaseo/plugin/client";
import {
  SettingsCard,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  DEFAULT_ENTITY_LINK_SAMPLE,
  DEFAULT_ENTITY_LINK_SAMPLE_EN,
  type EntityLinkPreferences,
  type NotionOpenTarget,
  manageEntityLinksRpc,
  openEntityLinkRpc,
  resolveEntityRefsRpc,
} from "../shared/entity-link-contracts";
import { resolveMarkdownLinkRpc } from "../shared/markdown-link-contracts";
import {
  ENTITY_LINK_EVENT,
  type EntityLinkSelfTestResult,
  type EntityLinkStatus,
  applyEntityLinkManageResult,
  getEntityLinkStatus,
  openExternalBrowserUrl,
  resetEntityLinkPreferences,
  runEntityLinkSelfTest,
  syncEntityLinkPreferences,
} from "./entity-link-web";
import { getWebWindow, resolveCurrentActiveWorkspaceId } from "./web";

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

export function EntityLinkSettingsSection({
  isZh,
  styles,
}: {
  isZh: boolean;
  styles: Styles;
}) {
  const toast = useToast();
  const callResolveEntities = useRpc(resolveEntityRefsRpc);
  const callOpenEntity = useRpc(openEntityLinkRpc);
  const callManageEntities = useRpc(manageEntityLinksRpc);
  const callResolveMarkdownLink = useRpc(resolveMarkdownLinkRpc);

  const defaultSample = isZh ? DEFAULT_ENTITY_LINK_SAMPLE : DEFAULT_ENTITY_LINK_SAMPLE_EN;
  const [status, setStatus] = useState<EntityLinkStatus>(() => getEntityLinkStatus());
  const [probeInput, setProbeInput] = useState<string>(() => defaultSample);
  const [customPrefixesDraft, setCustomPrefixesDraft] = useState<string>(() =>
    getEntityLinkStatus().preferences.customCodePrefixes.join(", "),
  );
  const [selfTest, setSelfTest] = useState<EntityLinkSelfTestResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [discovering, setDiscovering] = useState(false);

  useEffect(() => {
    setProbeInput((prev) =>
      prev === DEFAULT_ENTITY_LINK_SAMPLE || prev === DEFAULT_ENTITY_LINK_SAMPLE_EN
        ? defaultSample
        : prev,
    );
  }, [defaultSample]);

  useEffect(() => {
    void callManageEntities({ action: "status" })
      .then((res) => {
        applyEntityLinkManageResult(res);
        setStatus(getEntityLinkStatus());
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const refresh = () => {
      const next = getEntityLinkStatus();
      setStatus(next);
      setCustomPrefixesDraft(next.preferences.customCodePrefixes.join(", "));
    };
    window.addEventListener(ENTITY_LINK_EVENT, refresh);
    return () => window.removeEventListener(ENTITY_LINK_EVENT, refresh);
  }, []);

  const updatePref = (patch: Partial<EntityLinkPreferences>) => {
    syncEntityLinkPreferences(patch);
    const bridge = (globalThis as Record<string, any>).__paseoFinderEntityLinks;
    bridge?.scanNow?.();
    setStatus(getEntityLinkStatus());
  };

  const applyCustomPrefixes = () => {
    const parsed = customPrefixesDraft
      .split(/[\s,，;；]+/)
      .map((s) => s.trim().toUpperCase().replace(/[^A-Z0-9]/g, ""))
      .filter((s) => s.length > 0 && s.length <= 8);
    updatePref({ customCodePrefixes: parsed });
    setCustomPrefixesDraft(parsed.join(", "));
    toast.show(
      isZh
        ? parsed.length > 0
          ? `已更新自定义编号前缀：${parsed.join("、")}`
          : "已清空自定义编号前缀"
        : parsed.length > 0
          ? `Updated custom code prefixes: ${parsed.join(", ")}`
          : "Cleared custom code prefixes",
    );
  };

  const discoverCodeSources = async () => {
    if (discovering) return;
    setDiscovering(true);
    try {
      const res = await callManageEntities({ action: "discover_code_sources" });
      applyEntityLinkManageResult(res);
      const bridge = (globalThis as Record<string, any>).__paseoFinderEntityLinks;
      bridge?.scanNow?.();
      setStatus(getEntityLinkStatus());
      toast.show(
        isZh
          ? res.ok
            ? `已扫描 ${res.codeSources?.length ?? 0} 个编号数据源，当前缓存 ${res.cacheCount} 条`
            : "未配置 Notion API Token，无法扫描编号数据源"
          : res.message,
        res.ok ? undefined : { variant: "error" },
      );
    } catch (err) {
      toast.show(err instanceof Error ? err.message : String(err), { variant: "error" });
    } finally {
      setDiscovering(false);
    }
  };

  const runProbe = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const win = getWebWindow();
      const doc = typeof document !== "undefined" ? document : null;
      const activeWsId = doc ? resolveCurrentActiveWorkspaceId(doc as never, win) ?? undefined : undefined;
      const result = await runEntityLinkSelfTest(probeInput, {
        workspaceId: activeWsId,
        client: {
          resolveEntities: (input) => callResolveEntities(input),
          openEntityLink: (input) => callOpenEntity(input),
          manageEntityLinks: (input) => callManageEntities(input),
          resolveMarkdownLink: (input) => callResolveMarkdownLink(input),
        },
      });
      setSelfTest(result);
      setStatus(getEntityLinkStatus());
      const matchedNotion = result.notionResults.filter((r) => r.kind !== "not_found").length;
      const matchedGitHub = result.githubResults.filter((r) => r.kind === "github_repo").length;
      toast.show(
        isZh
          ? `已验算：识别 ${result.candidatesDetected} 项，Notion 命中 ${matchedNotion} 项，GitHub 命中 ${matchedGitHub} 项`
          : `Checked ${result.candidatesDetected} candidate(s), ${matchedNotion} Notion hit(s), ${matchedGitHub} GitHub hit(s)`,
      );
    } catch (err) {
      toast.show(err instanceof Error ? err.message : String(err), { variant: "error" });
    } finally {
      setBusy(false);
    }
  };

  const clearServerCache = async () => {
    try {
      const res = await callManageEntities({ action: "clear_cache" });
      applyEntityLinkManageResult(res);
      const bridge = (globalThis as Record<string, any>).__paseoFinderEntityLinks;
      bridge?.scanNow?.();
      setStatus(getEntityLinkStatus());
      toast.show(isZh ? "已清理服务端与本地实体缓存" : res.message);
    } catch (err) {
      toast.show(err instanceof Error ? err.message : String(err), { variant: "error" });
    }
  };

  const prefs = status.preferences;
  const sourceBadge =
    status.source === "localStorage"
      ? isZh
        ? "本地覆盖"
        : "Custom override"
      : isZh
        ? "默认规则"
        : "Default";
  const sourceNamesSummary =
    status.serverCodeSources.length > 0
      ? (() => {
          const shown = status.serverCodeSources
            .slice(0, 8)
            .map((s) => `${s.name}(${s.codeProperty})`)
            .join(isZh ? "、" : ", ");
          const extra = status.serverCodeSources.length - 8;
          return extra > 0
            ? isZh
              ? `${shown} 等 ${status.serverCodeSources.length} 个`
              : `${shown} (+${extra} more)`
            : shown;
        })()
      : isZh
        ? "尚未扫描"
        : "Not discovered yet";
  const prefixSummary =
    status.knownCodePrefixes.length > 12
      ? `${status.knownCodePrefixes.slice(0, 12).join("、")} 等 ${status.knownCodePrefixes.length} 个`
      : status.knownCodePrefixes.join(isZh ? "、" : ", ");
  const prefixSummaryEn =
    status.knownCodePrefixes.length > 12
      ? `${status.knownCodePrefixes.slice(0, 12).join(", ")} (+${status.knownCodePrefixes.length - 12} more)`
      : status.knownCodePrefixes.join(", ");

  return (
    <SettingsSection
      title={isZh ? "Notion ID、外部链接与实体跳转" : "Notion IDs & clickable entity links"}
    >
      <SettingsCard>
        <SettingsSwitch
          label={isZh ? "启用纯文本 ID 与实体可点击识别" : "Enable clickable IDs & entity links"}
          hint={
            isZh
              ? "无需改写消息文本节点，自动让 Notion ID、结构化编号、外部协议链接及中文语境下的文件名可点击。"
              : "Makes plain-text Notion IDs, short-codes, app URIs, and CJK-adjacent file names clickable without altering message text nodes."
          }
          value={prefs.enabled}
          onValueChange={(val) => updatePref({ enabled: val })}
        />
        <SettingsSwitch
          label={isZh ? "识别 Notion 页面与数据库 ID / 链接" : "Resolve Notion page & database IDs"}
          hint={
            isZh
              ? "识别 UUID、32 位十六进制 ID、notion:// 与无协议域名，悬浮显示页面标题并直达打开。"
              : "Resolves UUIDs, 32-hex IDs, notion:// URIs, and bare Notion URLs with title tooltips."
          }
          value={prefs.enableNotionLinks}
          onValueChange={(val) => updatePref({ enableNotionLinks: val })}
        />
        <SettingsSwitch
          label={
            isZh
              ? "识别 Notion 结构化编号（PAIN-007、Q-016、SKU-001 等）"
              : "Resolve Notion structured short-codes (PAIN-007, Q-016, SKU-001)"
          }
          hint={
            isZh
              ? "自动发现工作区内的编号字段与原生唯一编号，仅在服务端验证命中真实 Notion 页面后高亮或生成胶囊，杜绝误标。"
              : "Auto-discovers workspace code properties and native unique IDs; highlights or upgrades to pills only after server verification."
          }
          value={prefs.enableNotionShortCodes}
          onValueChange={(val) => updatePref({ enableNotionShortCodes: val })}
        />
        <SettingsSwitch
          label={isZh ? "识别定时调度卡 ID（CAD-...）" : "Linkify Cadence IDs (CAD-...)"}
          hint={
            isZh
              ? "将消息中的 CAD-YYYYMMDD-... 转为可点击调度入口，点击直接打开 Paseo 调度详情与运行记录。"
              : "Turns CAD-YYYYMMDD-... tokens into clickable links that open Paseo schedule runs or Webhook Hub."
          }
          value={prefs.enableCadenceLinks}
          onValueChange={(val) => updatePref({ enableCadenceLinks: val })}
        />
        <SettingsSwitch
          label={isZh ? "识别 GitHub 仓库短名（owner/repo）" : "Linkify GitHub repo slugs (owner/repo)"}
          hint={
            isZh
              ? "仅在本地 Git 远程或 GitHub API 核验仓库真实存在后才生成可点击链接，自动排除本地目录、分支名、模型 ID 与常见词组。"
              : "Turns owner/repo slugs into clickable GitHub links only after server verification via local git remotes or GitHub API; skips local dirs, branches, model IDs, and prose pairs."
          }
          value={prefs.enableGitHubRepoLinks}
          onValueChange={(val) => updatePref({ enableGitHubRepoLinks: val })}
        />
        <SettingsSwitch
          label={isZh ? "识别中文紧邻的纯文本文件名" : "Linkify CJK-adjacent plain-text files"}
          hint={
            isZh
              ? "补全 Paseo 原生正则在中文标点（如“（”、“。”、“至 ”）旁遗漏的 .md / 代码文件名。"
              : "Resolves plain-text file references next to CJK characters or punctuation against the workspace and vault."
          }
          value={prefs.enablePlainTextCjkFiles}
          onValueChange={(val) => updatePref({ enablePlainTextCjkFiles: val })}
        />
        <SettingsSwitch
          label={isZh ? "识别外部应用协议与无协议域名" : "Linkify app URIs & bare domain URLs"}
          hint={
            isZh
              ? "支持 conversation://、obsidian://、beeper:// 及 github.com/owner/repo 等短路径。"
              : "Supports conversation://, obsidian://, beeper://, and bare github.com/linear.app paths."
          }
          value={prefs.enablePlainTextUriSchemes}
          onValueChange={(val) => updatePref({ enablePlainTextUriSchemes: val })}
        />
        <SettingsSwitch
          label={isZh ? "接管页面内 Notion 链接默认打开方式" : "Route Notion links to preferred surface"}
          hint={
            isZh
              ? "点击消息或预览中的 Notion 链接时遵循下方目标设置；按住 Option 点击可在桌面端与网页间切换。"
              : "Applies the preferred Notion target below to anchor links; Option+Click alternates between App and Web."
          }
          value={prefs.interceptAnchorNotionLinks}
          onValueChange={(val) => updatePref({ interceptAnchorNotionLinks: val })}
        />
        <SettingsSelect
          label={isZh ? "Notion 链接打开目标" : "Open Notion links in"}
          hint={
            isZh
              ? "桌面端通过 notion:// 协议直开；网页端支持 app.notion.com 或 www.notion.so。"
              : "Desktop opens via notion://; Web supports app.notion.com or www.notion.so."
          }
          value={prefs.notionOpenTarget}
          options={[
            {
              label: isZh ? "自动（已装 Notion 桌面端则直开）" : "Auto (Notion App if installed)",
              value: "auto",
            },
            {
              label: isZh ? "Notion 桌面端 (notion://)" : "Notion Desktop App (notion://)",
              value: "notion-app",
            },
            {
              label: isZh ? "网页端 (app.notion.com)" : "Web (app.notion.com)",
              value: "notion-web-app",
            },
            {
              label: isZh ? "网页端 (www.notion.so)" : "Web (www.notion.so)",
              value: "notion-web-so",
            },
          ]}
          onValueChange={(next) => updatePref({ notionOpenTarget: next as NotionOpenTarget })}
        />
      </SettingsCard>

      <View style={styles.diagBox} testID="entity-link-settings-section">
        <Text style={styles.detail}>
          {isZh
            ? `来源：${sourceBadge} · Notion API：${status.notionTokenConfigured ? "已配置" : "未配置"} · GitHub API：${status.githubTokenConfigured ? "已认证" : "仅公开"} · 桌面端：${status.notionAppInstalled ? "已安装" : "未安装"} · 缓存 ${status.serverCacheCount} 条（GitHub ${status.serverGitHubCacheCount}）· 当前高亮 ${status.activePlainTextHighlights} 处 · 胶囊 ${status.activeNotionPills} 个`
            : `Source: ${sourceBadge} · Notion API: ${status.notionTokenConfigured ? "configured" : "missing"} · GitHub API: ${status.githubTokenConfigured ? "authed" : "public-only"} · Desktop app: ${status.notionAppInstalled ? "installed" : "absent"} · Cache ${status.serverCacheCount} (GitHub ${status.serverGitHubCacheCount}) · Highlights ${status.activePlainTextHighlights} · Pills ${status.activeNotionPills}`}
        </Text>
        <Text style={styles.detail} testID="entity-link-code-sources-summary">
          {isZh
            ? `编号数据源：${status.serverCodeSources.length} 个（${sourceNamesSummary}）· 活跃前缀：${prefixSummary}`
            : `Code sources: ${status.serverCodeSources.length} (${sourceNamesSummary}) · Active prefixes: ${prefixSummaryEn}`}
        </Text>

        <View style={styles.row}>
          <TextInput
            value={customPrefixesDraft}
            onChangeText={setCustomPrefixesDraft}
            placeholder={
              isZh
                ? "补充自定义前缀（逗号分隔，如 PROJ, DEAL）"
                : "Extra custom prefixes (comma-separated, e.g. PROJ, DEAL)"
            }
            style={[styles.input, { flex: 1, minWidth: 180 }]}
            testID="entity-link-custom-prefixes-input"
          />
          <Pressable
            accessibilityRole="button"
            onPress={applyCustomPrefixes}
            style={styles.secondaryBtn}
            testID="entity-link-apply-prefixes-btn"
          >
            <Text style={styles.secondaryBtnText}>
              {isZh ? "应用前缀" : "Apply prefixes"}
            </Text>
          </Pressable>
        </View>

        <TextInput
          value={probeInput}
          onChangeText={setProbeInput}
          multiline
          placeholder={
            isZh
              ? "输入含 Notion ID、PAIN-007 编号或中文紧邻文件名的文本进行实测"
              : "Paste text with Notion IDs, PAIN-007 short-codes, URLs, or CJK-adjacent filenames to test"
          }
          style={[styles.input, { minHeight: 68 }]}
          testID="entity-link-probe-input"
        />

        <View style={styles.row}>
          <Pressable
            accessibilityRole="button"
            onPress={() => void runProbe()}
            style={styles.btn}
            testID="entity-link-probe-btn"
          >
            <Text style={styles.btnText}>
              {busy
                ? isZh
                  ? "验算中..."
                  : "Testing..."
                : isZh
                  ? "解析并验算"
                  : "Test resolution"}
            </Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            onPress={() => void discoverCodeSources()}
            style={styles.secondaryBtn}
            testID="entity-link-discover-codes-btn"
          >
            <Text style={styles.secondaryBtnText}>
              {discovering
                ? isZh
                  ? "扫描中..."
                  : "Scanning..."
                : isZh
                  ? "扫描编号库"
                  : "Discover code sources"}
            </Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            onPress={() => void clearServerCache()}
            style={styles.secondaryBtn}
            testID="entity-link-clear-cache-btn"
          >
            <Text style={styles.secondaryBtnText}>
              {isZh ? "清理缓存" : "Clear cache"}
            </Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            onPress={() => {
              resetEntityLinkPreferences();
              const bridge = (globalThis as Record<string, any>).__paseoFinderEntityLinks;
              bridge?.scanNow?.();
              const next = getEntityLinkStatus();
              setStatus(next);
              setCustomPrefixesDraft(next.preferences.customCodePrefixes.join(", "));
              toast.show(
                isZh ? "已恢复实体链接默认规则" : "Restored entity link defaults",
              );
            }}
            style={styles.secondaryBtn}
            testID="entity-link-reset-btn"
          >
            <Text style={styles.secondaryBtnText}>
              {isZh ? "恢复默认" : "Restore defaults"}
            </Text>
          </Pressable>
        </View>

        {selfTest ? (
          <View style={{ gap: 4, marginTop: 4 }} testID="entity-link-probe-result">
            <Text style={styles.label}>
              {isZh
                ? `候选识别：${selfTest.candidatesDetected} 处 · Notion 解析 ${selfTest.notionResults.length} 项 · GitHub 核验 ${selfTest.githubResults.filter((g) => g.kind === "github_repo").length}/${selfTest.githubResults.length} 项 · 文件解析 ${selfTest.fileResults.filter((f) => f.ok).length}/${selfTest.fileResults.length} 项`
                : `Detected ${selfTest.candidatesDetected} candidate(s) · Notion ${selfTest.notionResults.length} · GitHub ${selfTest.githubResults.filter((g) => g.kind === "github_repo").length}/${selfTest.githubResults.length} · Files ${selfTest.fileResults.filter((f) => f.ok).length}/${selfTest.fileResults.length}`}
            </Text>
            {selfTest.notionResults.map((nr) => (
              <View
                key={`${nr.token}-${nr.compactId ?? "none"}`}
                style={[styles.row, { justifyContent: "space-between", alignItems: "center" }]}
              >
                <Text style={styles.detail}>
                  {`${nr.kind} · ${nr.matchedCode ? `${nr.matchedCode} · ` : ""}${nr.title ?? nr.canonicalId ?? nr.token} (${nr.source})`}
                </Text>
                {nr.webUrl || nr.desktopUrl ? (
                  <Pressable
                    accessibilityRole="button"
                    onPress={async () => {
                      try {
                        const res = await callOpenEntity({
                          url: nr.webUrl ?? nr.desktopUrl ?? nr.token,
                          target: prefs.notionOpenTarget,
                          entityId: nr.compactId ?? undefined,
                        });
                        if (res.ok && res.openedVia === "server-web-fallback") {
                          toast.show(
                            isZh
                              ? "Notion 桌面端协议未响应，已改用网页端打开"
                              : "Notion desktop handler unavailable; opened in browser",
                          );
                        } else if (!res.ok) {
                          const fallbackUrl =
                            res.openUrl && /^https?:\/\//i.test(res.openUrl)
                              ? res.openUrl
                              : nr.webUrl;
                          if (fallbackUrl && /^https?:\/\//i.test(fallbackUrl)) {
                            const openedInClient = await openExternalBrowserUrl(
                              typeof window !== "undefined" ? window : null,
                              fallbackUrl,
                            );
                            if (openedInClient) {
                              if (res.fallbackFrom) {
                                toast.show(
                                  isZh
                                    ? "Notion 桌面端协议未响应，已改用网页端打开"
                                    : "Notion desktop handler unavailable; opened in browser",
                                );
                              }
                            } else {
                              toast.show(res.message, { variant: "error" });
                            }
                          } else {
                            toast.show(res.message, { variant: "error" });
                          }
                        }
                      } catch (err) {
                        toast.show(err instanceof Error ? err.message : String(err), {
                          variant: "error",
                        });
                      }
                    }}
                    style={styles.secondaryBtn}
                    testID={`entity-link-open-${nr.matchedCode ?? (nr.compactId ?? "item").slice(0, 8)}`}
                  >
                    <Text style={styles.secondaryBtnText}>
                      {isZh ? "打开" : "Open"}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            ))}
            {selfTest.githubResults.map((gr) => (
              <View
                key={`gh-${gr.token}`}
                style={[styles.row, { justifyContent: "space-between", alignItems: "center" }]}
              >
                <Text style={styles.detail}>
                  {`${gr.kind} · ${gr.canonicalId ?? gr.token}${gr.parentLabel ? ` · ${gr.parentLabel}` : ""} (${gr.source})`}
                </Text>
                {gr.kind === "github_repo" && gr.webUrl ? (
                  <Pressable
                    accessibilityRole="button"
                    onPress={async () => {
                      try {
                        const res = await callOpenEntity({ url: gr.webUrl! });
                        if (!res.ok) {
                          await openExternalBrowserUrl(
                            typeof window !== "undefined" ? window : null,
                            gr.webUrl!,
                          );
                        }
                      } catch (err) {
                        toast.show(err instanceof Error ? err.message : String(err), {
                          variant: "error",
                        });
                      }
                    }}
                    style={styles.secondaryBtn}
                    testID={`entity-link-open-gh-${gr.token}`}
                  >
                    <Text style={styles.secondaryBtnText}>
                      {isZh ? "打开" : "Open"}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            ))}
            {selfTest.fileResults.map((fr) => (
              <Text key={fr.token} style={styles.detail}>
                {`file · ${fr.token} -> ${fr.ok ? fr.resolvedPath : isZh ? "未匹配到文件" : "not found"}`}
              </Text>
            ))}
          </View>
        ) : null}

        {status.receipts.length > 0 ? (
          <View style={{ gap: 2, marginTop: 4 }}>
            {status.receipts.slice(0, 4).map((r, idx) => (
              <Text key={`${r.at}-${idx}`} style={styles.detail}>
                {`${r.ok ? (isZh ? "命中" : "OK") : isZh ? "未命中" : "MISS"} · ${r.kind} · ${r.token} -> ${r.target}`}
              </Text>
            ))}
          </View>
        ) : null}
      </View>
    </SettingsSection>
  );
}
