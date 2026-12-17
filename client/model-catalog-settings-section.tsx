import { useRpc } from "@getpaseo/plugin/client";
import { SettingsSection, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { RpcOutput } from "@getpaseo/plugin";
import { manageHarnessCatalogsRpc } from "../shared/contracts";

type CatalogSnapshot = RpcOutput<typeof manageHarnessCatalogsRpc>;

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

export function ModelCatalogSettingsSection({ isZh, styles }: { isZh: boolean; styles: Styles }) {
  const toast = useToast();
  const callCatalog = useRpc(manageHarnessCatalogsRpc);
  const [snap, setSnap] = useState<CatalogSnapshot | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    void callCatalog({ action: "status" })
      .then((res) => {
        if (alive) setSnap(res);
      })
      .catch(() => {
        // Ignore silent background initial read errors
      });
    return () => {
      alive = false;
    };
  }, [callCatalog]);

  const runAction = (action: "status" | "sync" | "refresh" | "enable_paid_routes") => {
    if (busy) return;
    setBusy(true);
    void callCatalog({ action })
      .then((res) => {
        setSnap(res);
        toast.show(res.message);
      })
      .catch((err: unknown) => {
        toast.show(err instanceof Error ? err.message : String(err), { variant: "error" });
      })
      .finally(() => {
        setBusy(false);
      });
  };

  const paidDisabled = snap?.paidProxyDisabledAccounts ?? [];
  const formatSource = (raw?: string): string => {
    const src = (raw || "").trim();
    const ver = snap?.agyCliVersion ? ` ${snap.agyCliVersion}` : "";
    if (src === "agy_cli_native_codeassist") {
      return isZh ? `原生 agy${ver} (CodeAssist)` : `Native agy${ver} (CodeAssist)`;
    }
    if (src === "cloudcode_fetch_available_models") {
      return isZh ? "Cloud Code 上游目录" : "Cloud Code upstream";
    }
    if (src === "antigravity_app_ls") {
      return isZh ? "Antigravity 应用服务" : "Antigravity desktop service";
    }
    if (src === "proxy_v1_models") {
      return isZh ? "本地代理池" : "Local proxy pool";
    }
    return isZh ? "读取中" : "Loading";
  };
  const formatReason = (raw: string): string => {
    const trimmed = raw.trim();
    if (isZh) {
      if (trimmed === "manual" || trimmed === "manual_cli") return "手动禁用";
      return trimmed || "手动禁用";
    }
    if (trimmed === "批量禁用") return "bulk disabled";
    if (trimmed === "手动禁用") return "manual";
    return trimmed || "manual";
  };

  return (
    <SettingsSection
      title={isZh ? "全端模型目录自动发现与零重启同步" : "Multi-Harness Model Catalog Auto-Sync"}
    >
      <View style={styles.diagBox} testID="model-catalog-settings-card">
        <Text style={styles.label}>
          {isZh
            ? "以原生 agy 目录为准自动同步各端模型名称、顺序与配额状态，更新后无需重启宿主。"
            : "Syncs model names, order, and pool availability from native agy across active harnesses without restarting the host."}
        </Text>

        <Text style={styles.detail} testID="model-catalog-live-summary">
          {isZh
            ? `对账状态：${snap ? (snap.ok ? "已全部对齐" : "存在待同步项") : "读取中"} · 目录真源：${formatSource(snap?.catalogSource)} · 目录指纹：${snap?.catalogSignature || "读取中"} · 活跃池模型：${snap?.antigravityTotal ?? 0}（可用 ${snap?.readyModelCount ?? snap?.antigravityTotal ?? 0} · 用尽 ${snap?.exhaustedModelCount ?? 0}） · 原生档位 ${snap?.nativeEffortCount ?? 0} · 动态桥接 ${snap?.bridgeCount ?? 0}`
            : `Status: ${snap ? (snap.ok ? "All synced" : "Drift detected") : "Loading"} · Source: ${formatSource(snap?.catalogSource)} · Signature: ${snap?.catalogSignature || "loading"} · Pool models: ${snap?.antigravityTotal ?? 0} (ready ${snap?.readyModelCount ?? snap?.antigravityTotal ?? 0}, exhausted ${snap?.exhaustedModelCount ?? 0}) · Native ${snap?.nativeEffortCount ?? 0} · Bridged ${snap?.bridgeCount ?? 0}`}
        </Text>

        {paidDisabled.length > 0 ? (
          <Text style={styles.detail} testID="model-catalog-paid-disabled-summary">
            {isZh
              ? `付费号反代已禁用（${paidDisabled.length}）：${paidDisabled.map((p) => `${p.email} · ${p.tier} · Gemini ${p.geminiPct}% · Claude ${p.claudePct}% · 原因：${formatReason(p.reason)}`).join("；")}`
              : `Paid pool accounts with proxy disabled (${paidDisabled.length}): ${paidDisabled.map((p) => `${p.email} · ${p.tier} · Gemini ${p.geminiPct}% · Claude ${p.claudePct}% · reason: ${formatReason(p.reason)}`).join("; ")}`}
          </Text>
        ) : null}

        {snap?.harnesses?.map((h) => {
          const driftCount = h.labelDrift?.length ?? 0;
          const statusPart = h.inSync
            ? isZh
              ? "已同步"
              : "Synced"
            : [
                h.missingInPaseo.length > 0
                  ? isZh
                    ? `缺失 ${h.missingInPaseo.length} 项`
                    : `${h.missingInPaseo.length} missing`
                  : "",
                driftCount > 0
                  ? isZh
                    ? `名称漂移 ${driftCount} 项`
                    : `${driftCount} stale names`
                  : "",
                h.orderDrift
                  ? isZh
                    ? "顺序待对齐"
                    : "order drift"
                  : "",
              ]
                .filter(Boolean)
                .join("，") || (isZh ? "待同步" : "Drift");
          return (
            <View key={h.provider}>
              <Text style={styles.detail}>
                {isZh
                  ? `${h.provider}：在库 ${h.paseoModelCount}${h.upstreamCount !== null ? ` / 上游 ${h.upstreamCount}` : ""} · ${statusPart} · 置顶：${h.topModels.slice(0, 3).join("、") || "无"}`
                  : `${h.provider}: active ${h.paseoModelCount}${h.upstreamCount !== null ? ` / upstream ${h.upstreamCount}` : ""} · ${statusPart} · Top: ${h.topModels.slice(0, 3).join(", ") || "none"}`}
              </Text>
              {driftCount > 0 ? (
                <Text style={styles.detail} testID={`model-catalog-label-drift-${h.provider}`}>
                  {isZh
                    ? `名称差异：${(h.labelDrift ?? []).slice(0, 3).map((d) => `${d.paseo} -> ${d.desired}`).join("；")}`
                    : `Name changes: ${(h.labelDrift ?? []).slice(0, 3).map((d) => `${d.paseo} -> ${d.desired}`).join("; ")}`}
                </Text>
              ) : null}
            </View>
          );
        })}

        <View style={styles.row}>
          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={() => runAction("status")}
            style={styles.secondaryBtn}
            testID="model-catalog-check-btn"
          >
            <Text style={styles.secondaryBtnText}>
              {isZh ? "检查目录漂移" : "Check Drift"}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={() => runAction("sync")}
            style={styles.btn}
            testID="model-catalog-sync-btn"
          >
            <Text style={styles.btnText}>
              {isZh ? "同步最新模型" : "Sync Latest Models"}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={() => runAction("refresh")}
            style={styles.secondaryBtn}
            testID="model-catalog-refresh-btn"
          >
            <Text style={styles.secondaryBtnText}>
              {isZh ? "强制刷新全端快照" : "Refresh All Snapshots"}
            </Text>
          </Pressable>
          {paidDisabled.length > 0 ? (
            <Pressable
              accessibilityRole="button"
              disabled={busy}
              onPress={() => runAction("enable_paid_routes")}
              style={styles.secondaryBtn}
              testID="model-catalog-enable-paid-btn"
            >
              <Text style={styles.secondaryBtnText}>
                {isZh ? "启用付费号反代路由" : "Enable Paid Pool Routing"}
              </Text>
            </Pressable>
          ) : null}
        </View>
      </View>
    </SettingsSection>
  );
}
