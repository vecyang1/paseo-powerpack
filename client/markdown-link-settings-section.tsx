import { useRpc } from "@getpaseo/plugin/client";
import {
  SettingsCard,
  SettingsSection,
  SettingsSwitch,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  DEFAULT_MARKDOWN_LINK_SAMPLE,
  DEFAULT_MARKDOWN_LINK_SAMPLE_EN,
  type MarkdownLinkPreferences,
  type ResolveMarkdownLinkOutput,
  resolveMarkdownLinkRpc,
} from "../shared/markdown-link-contracts";
import { openFileTargetRpc } from "../shared/contracts";
import { SITE_PATH_ROUTE_SITES } from "../shared/site-path-web-link";
import {
  MARKDOWN_LINK_EVENT,
  type MarkdownLinkSelfTestResult,
  type MarkdownLinkStatus,
  getMarkdownLinkStatus,
  healRenderedDomCjkUrlLinks,
  healRenderedDomWikiLinks,
  openResolvedFileInPaseoWorkspace,
  resetMarkdownLinkPreferences,
  runMarkdownLinkSelfTest,
  syncMarkdownLinkPreferences,
} from "./markdown-link-web";
import { findActiveFileTabPath, getWebWindow, resolveCurrentActiveWorkspaceId } from "./web";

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

export function MarkdownLinkSettingsSection({
  isZh,
  styles,
}: {
  isZh: boolean;
  styles: Styles;
}) {
  const toast = useToast();
  const callResolveLink = useRpc(resolveMarkdownLinkRpc);
  const callOpenFileTarget = useRpc(openFileTargetRpc);
  const defaultSample = isZh ? DEFAULT_MARKDOWN_LINK_SAMPLE : DEFAULT_MARKDOWN_LINK_SAMPLE_EN;
  const [status, setStatus] = useState<MarkdownLinkStatus>(() => getMarkdownLinkStatus());
  const [probeInput, setProbeInput] = useState<string>(() => defaultSample);
  const [selfTest, setSelfTest] = useState<MarkdownLinkSelfTestResult | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setProbeInput((prev) =>
      prev === DEFAULT_MARKDOWN_LINK_SAMPLE || prev === DEFAULT_MARKDOWN_LINK_SAMPLE_EN
        ? defaultSample
        : prev,
    );
  }, [defaultSample]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const refresh = () => setStatus(getMarkdownLinkStatus());
    window.addEventListener(MARKDOWN_LINK_EVENT, refresh);
    return () => window.removeEventListener(MARKDOWN_LINK_EVENT, refresh);
  }, []);

  const updatePref = (patch: Partial<MarkdownLinkPreferences>) => {
    syncMarkdownLinkPreferences(patch);
    setStatus(getMarkdownLinkStatus());
  };

  const runProbe = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const win = getWebWindow();
      const doc = typeof document !== "undefined" ? document : null;
      if (doc) {
        healRenderedDomWikiLinks(doc);
        healRenderedDomCjkUrlLinks(doc);
      }
      const activeWsId = doc ? resolveCurrentActiveWorkspaceId(doc as never, win) ?? undefined : undefined;
      const sourceFile = doc ? findActiveFileTabPath(doc as never) ?? undefined : undefined;
      const result = await runMarkdownLinkSelfTest(probeInput, {
        workspaceId: activeWsId,
        sourceFilePath: sourceFile,
        resolveRpc: (input) => callResolveLink(input),
      });
      setSelfTest(result);
      setStatus(getMarkdownLinkStatus());
      toast.show(
        isZh
          ? result.rpcResolution?.ok
            ? `已解析：${result.rpcResolution.matchedStrategy}`
            : `已完成语法验算（${result.wikiLinksConverted} 处双链）`
          : result.rpcResolution?.ok
            ? `Resolved via ${result.rpcResolution.matchedStrategy}`
            : result.summary,
      );
    } catch (err) {
      toast.show(err instanceof Error ? err.message : String(err), { variant: "error" });
    } finally {
      setBusy(false);
    }
  };

  const openResolved = async (res: ResolveMarkdownLinkOutput | null | undefined) => {
    if (res?.kind === "web" && res.webUrl) {
      (getWebWindow() as { open?: (u: string, t: string, f: string) => unknown } | null)?.open?.(
        res.webUrl,
        "_blank",
        "noopener",
      );
      toast.show(isZh ? `已在浏览器打开 ${res.webUrl}` : `Opened ${res.webUrl}`);
      return;
    }
    if (!res?.ok || !res.resolvedPath) return;
    const doc = typeof document !== "undefined" ? document : null;
    const win = getWebWindow();
    const activeWsId = doc
      ? resolveCurrentActiveWorkspaceId(doc as never, win) ?? undefined
      : undefined;
    const onSettingsRoute =
      typeof window !== "undefined" && window.location.pathname.startsWith("/settings");
    const opened = !onSettingsRoute
      ? openResolvedFileInPaseoWorkspace(res.resolvedPath, {
          workspaceId: activeWsId,
          workspaceRelativePath: res.workspaceRelativePath,
          lineStart: res.lineStart,
          lineEnd: res.lineEnd,
          lineAnchor: res.lineAnchor ?? null,
          headingAnchor: res.headingAnchor,
        })
      : false;
    if (opened) {
      toast.show(
        isZh
          ? `已在侧栏打开 ${res.workspaceRelativePath ?? res.resolvedPath}`
          : `Opened ${res.workspaceRelativePath ?? res.resolvedPath}`,
      );
      return;
    }
    try {
      await callOpenFileTarget({
        workspaceId: activeWsId,
        path: res.resolvedPath,
        target: "finder-reveal",
      });
      toast.show(
        isZh
          ? `已在访达中定位 ${res.workspaceRelativePath ?? res.resolvedPath}`
          : `Revealed ${res.workspaceRelativePath ?? res.resolvedPath} in Finder`,
      );
    } catch {
      toast.show(
        isZh
          ? "已解析目标路径，请切换至工作区标签页查看"
          : "Resolved path ready; switch to a workspace view to open tab",
      );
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

  return (
    <SettingsSection
      title={isZh ? "文档链接与双链跳转" : "Document link navigation"}
    >
      <SettingsCard>
        <SettingsSwitch
          label={isZh ? "启用增强链接跳转" : "Enable enhanced link navigation"}
          hint={
            isZh
              ? "打通聊天与预览面板中的双链、含空格路径、无后缀笔记及章节锚点跳转。"
              : "Resolves WikiLinks, paths with spaces, extensionless notes, and heading anchors across chat and preview."
          }
          value={prefs.enabled}
          onValueChange={(val) => updatePref({ enabled: val })}
        />
        <SettingsSwitch
          label={isZh ? "转换双链语法 [[路径|别名]]" : "Convert [[path|alias]] WikiLinks"}
          hint={
            isZh
              ? "自动将知识库双链渲染为可点击跳转链接，并修复已打开预览页中的半截链接。"
              : "Renders vault WikiLinks as clickable links and heals half-linked brackets in open previews."
          }
          value={prefs.enableWikiLinks}
          onValueChange={(val) => updatePref({ enableWikiLinks: val })}
        />
        <SettingsSwitch
          label={isZh ? "支持含空格路径与无后缀补全" : "Resolve space paths and extensionless notes"}
          hint={
            isZh
              ? "自动编码含空格目录，并按当前文档目录、工作区根目录与知识库索引顺序补全文档后缀。"
              : "Encodes spaces in link targets and matches .md/.mdx notes across current folder, workspace root, and vault index."
          }
          value={prefs.enableSpacePathLinks && prefs.enableExtensionlessMdFallback}
          onValueChange={(val) =>
            updatePref({
              enableSpacePathLinks: val,
              enableExtensionlessMdFallback: val,
            })
          }
        />
        <SettingsSwitch
          label={isZh ? "支持 #章节标题锚点定位" : "Scroll to #heading anchors"}
          hint={
            isZh
              ? "点击同文档或跨文档 #标题 链接时平滑滚动并高亮对应章节。"
              : "Smooth-scrolls and highlights target headings on same-file and cross-file #section links."
          }
          value={prefs.enableHeadingAnchors}
          onValueChange={(val) => updatePref({ enableHeadingAnchors: val })}
        />
        <SettingsSwitch
          label={isZh ? "Markdown 行号链接默认保持预览视图" : "Keep Markdown line links in Preview"}
          hint={
            isZh
              ? "点击含 #L66 或 :66 的 Markdown 链接时以渲染预览打开并定位到对应段落或表格行；按住 Shift 点击可直达源码行，代码文件不受影响。"
              : "Opens Markdown #L66 and :66 links in rendered Preview and scrolls to the matching section or row. Hold Shift+Click for Source; code files still jump to Source."
          }
          value={prefs.openMarkdownLineLinksInPreview}
          onValueChange={(val) => updatePref({ openMarkdownLineLinksInPreview: val })}
        />
        <SettingsSwitch
          label={isZh ? "隔离网址末尾中文标点（如 。，、）】）" : "Stop auto-links before CJK punctuation"}
          hint={
            isZh
              ? "防止网址自动识别把中文句号、逗号、顿号或全角括号并入链接导致打开 404。"
              : "Prevents bare HTTP(S) auto-links from swallowing trailing CJK punctuation or fullwidth brackets."
          }
          value={prefs.enableCjkUrlPunctuationBoundary}
          onValueChange={(val) => updatePref({ enableCjkUrlPunctuationBoundary: val })}
        />
        <SettingsSwitch
          label={isZh ? "找不到文件的站内路径按网页打开" : "Open site paths as web pages"}
          hint={
            isZh
              ? `如 /p/DbYBm_xjv78/ 打开 Instagram 帖子。本地文件优先；其次匹配对话里出现过的网址，再按平台路径识别（${SITE_PATH_ROUTE_SITES.join("、")}）。`
              : `e.g. /p/DbYBm_xjv78/ opens the Instagram post. Local files win; then URLs earlier in the chat, then known routes (${SITE_PATH_ROUTE_SITES.join(", ")}).`
          }
          value={prefs.enableSitePathWebLinks}
          onValueChange={(val) => updatePref({ enableSitePathWebLinks: val })}
        />
      </SettingsCard>

      <View style={styles.diagBox} testID="markdown-link-settings-section">
        <Text style={styles.detail}>
          {isZh
            ? `来源：${sourceBadge} · 钩子：${status.metroHookInstalled ? `已挂载 (${status.hookedExports.length})` : "待挂载"} · 双链转换 ${status.wikiLinksConvertedTotal} · 网址标点防护 ${status.cjkUrlBoundariesFixedTotal + status.cjkUrlAstRepairedTotal + status.cjkUrlDomHealedTotal} · 页面修复 ${status.domWikiLinksHealedTotal} · 路径解析 ${status.linksResolvedTotal} · 站内网页 ${status.sitePathWebOpenedTotal} · 章节定位 ${status.headingJumpsTotal} · 行号预览定位 ${status.linePreviewJumpsTotal}`
            : `Source: ${sourceBadge} · Hooks: ${status.metroHookInstalled ? `active (${status.hookedExports.length})` : "pending"} · WikiLinks ${status.wikiLinksConvertedTotal} · URL punct guards ${status.cjkUrlBoundariesFixedTotal + status.cjkUrlAstRepairedTotal + status.cjkUrlDomHealedTotal} · Healed ${status.domWikiLinksHealedTotal} · Resolved ${status.linksResolvedTotal} · Web paths ${status.sitePathWebOpenedTotal} · Headings ${status.headingJumpsTotal} · Line preview ${status.linePreviewJumpsTotal}`}
        </Text>

        <TextInput
          value={probeInput}
          onChangeText={setProbeInput}
          multiline
          placeholder={
            isZh
              ? "输入双链 [[04 - Wiki/concepts/Pathless Path|Pathless Path]] 或路径链接进行验算"
              : "Paste a [[WikiLink]] or Markdown link to test resolution"
          }
          style={[styles.input, { minHeight: 68 }]}
          testID="markdown-link-probe-input"
        />

        <View style={styles.row}>
          <Pressable
            accessibilityRole="button"
            onPress={() => void runProbe()}
            style={styles.btn}
            testID="markdown-link-probe-btn"
          >
            <Text style={styles.btnText}>
              {busy
                ? isZh
                  ? "验算中..."
                  : "Testing..."
                : isZh
                  ? "解析并验算"
                  : "Test link resolution"}
            </Text>
          </Pressable>

          {selfTest?.rpcResolution?.ok &&
          (selfTest.rpcResolution.resolvedPath || selfTest.rpcResolution.webUrl) ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => void openResolved(selfTest.rpcResolution)}
              style={styles.secondaryBtn}
              testID="markdown-link-open-btn"
            >
              <Text style={styles.secondaryBtnText}>
                {selfTest.rpcResolution.kind === "web"
                  ? isZh
                    ? "打开网页"
                    : "Open web page"
                  : isZh
                    ? "打开目标文档"
                    : "Open resolved file"}
              </Text>
            </Pressable>
          ) : null}

          <Pressable
            accessibilityRole="button"
            onPress={() => {
              resetMarkdownLinkPreferences();
              setStatus(getMarkdownLinkStatus());
              toast.show(
                isZh ? "已恢复文档链接默认规则" : "Restored document link defaults",
              );
            }}
            style={styles.secondaryBtn}
            testID="markdown-link-reset-btn"
          >
            <Text style={styles.secondaryBtnText}>
              {isZh ? "恢复默认" : "Restore defaults"}
            </Text>
          </Pressable>
        </View>

        {selfTest ? (
          <View style={{ gap: 4, marginTop: 4 }} testID="markdown-link-probe-result">
            <Text style={styles.label}>
              {isZh
                ? `语法转换：双链 ${selfTest.wikiLinksConverted} 处 · 空格路径 ${selfTest.spaceLinksEncoded} 处 · 网址标点防护 ${selfTest.cjkUrlBoundariesFixed} 处（${selfTest.cjkUrlBoundaryProtected ? "句号隔离正常" : "句号隔离异常"}）· ${selfTest.linePreviewPolicyProtected ? "行号预览分流正常" : "行号预览分流异常"} · ${selfTest.idempotent ? "重复转换稳定" : "重复转换异常"} · ${selfTest.codeBlockProtected ? "代码块原样保留" : "代码块受影响"} · ${selfTest.nestedMaskRestored ? "链接内代码正常" : "链接内代码泄漏占位符"}`
                : `Normalized: ${selfTest.wikiLinksConverted} WikiLinks · ${selfTest.spaceLinksEncoded} space paths · ${selfTest.cjkUrlBoundariesFixed} URL punct guards (${selfTest.cjkUrlBoundaryProtected ? "CJK boundary safe" : "CJK boundary failed"}) · ${selfTest.linePreviewPolicyProtected ? "line-to-preview policy ok" : "line-to-preview policy failed"} · ${selfTest.idempotent ? "idempotent" : "non-idempotent"} · ${selfTest.codeBlockProtected ? "code blocks preserved" : "code blocks altered"} · ${selfTest.nestedMaskRestored ? "code-in-link labels intact" : "code-in-link labels leaked"}`}
            </Text>
            {selfTest.rpcResolution ? (
              <Text style={styles.detail}>
                {isZh
                  ? `物理落盘：${selfTest.rpcResolution.ok ? selfTest.rpcResolution.resolvedPath ?? selfTest.rpcResolution.webUrl ?? selfTest.rpcResolution.kind : selfTest.rpcResolution.message}（策略：${selfTest.rpcResolution.matchedStrategy}${selfTest.rpcResolution.lineAnchor ? ` · 预览锚点 L${selfTest.rpcResolution.lineAnchor.resolvedLine}${selfTest.rpcResolution.lineAnchor.sectionHeading ? ` · ${selfTest.rpcResolution.lineAnchor.sectionHeading}` : ""}` : ""}）`
                  : `Resolved: ${selfTest.rpcResolution.ok ? selfTest.rpcResolution.resolvedPath ?? selfTest.rpcResolution.webUrl ?? selfTest.rpcResolution.kind : selfTest.rpcResolution.message} (${selfTest.rpcResolution.matchedStrategy}${selfTest.rpcResolution.lineAnchor ? ` · preview anchor L${selfTest.rpcResolution.lineAnchor.resolvedLine}${selfTest.rpcResolution.lineAnchor.sectionHeading ? ` · ${selfTest.rpcResolution.lineAnchor.sectionHeading}` : ""}` : ""})`}
              </Text>
            ) : null}
          </View>
        ) : null}

        {status.receipts.length > 0 ? (
          <View style={{ gap: 2, marginTop: 4 }}>
            {status.receipts.slice(0, 4).map((r, idx) => (
              <Text key={`${r.at}-${idx}`} style={styles.detail}>
                {`${r.ok ? (isZh ? "命中" : "OK") : (isZh ? "未命中" : "MISS")} · ${r.strategy} · ${r.rawLink} -> ${r.resolvedTarget}`}
              </Text>
            ))}
          </View>
        ) : null}
      </View>
    </SettingsSection>
  );
}
