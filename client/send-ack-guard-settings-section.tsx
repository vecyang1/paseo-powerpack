import { useRpc } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsSection, SettingsSwitch, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  DEFAULT_SEND_TIMEOUT_MS,
  SEND_ACK_GUARD_EVENT,
  type SendAckGuardPrefs,
  verifySendReceiptRpc,
} from "../shared/send-ack-guard-contracts";
import {
  type SendAckGuardSelfTestResult,
  type SendAckGuardStatus,
  getSendAckGuardHandle,
} from "./send-ack-guard-web";
import { getWebWindow } from "./web";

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

const TIMEOUT_PRESETS_MS = [90_000, 150_000, 240_000] as const;

export function SendAckGuardSettingsSection({
  isZh,
  styles,
}: {
  isZh: boolean;
  styles: Styles;
}) {
  const toast = useToast();
  const callVerifyReceipt = useRpc(verifySendReceiptRpc);
  const [status, setStatus] = useState<SendAckGuardStatus | null>(() =>
    getSendAckGuardHandle(getWebWindow())?.getStatus() ?? null,
  );
  const [receiptCount, setReceiptCount] = useState<number | null>(null);
  const [testResult, setTestResult] = useState<SendAckGuardSelfTestResult | null>(null);
  const [busy, setBusy] = useState(false);

  const refreshStatus = () => {
    const h = getSendAckGuardHandle(getWebWindow());
    setStatus(h?.getStatus() ?? null);
  };

  useEffect(() => {
    refreshStatus();
    let alive = true;
    void callVerifyReceipt({ action: "status" })
      .then((res) => {
        if (alive && res.ok) setReceiptCount(res.recentReceiptCount);
      })
      .catch(() => {});

    const win = getWebWindow();
    const onUpdated = () => refreshStatus();
    win?.addEventListener?.(SEND_ACK_GUARD_EVENT, onUpdated);
    return () => {
      alive = false;
      win?.removeEventListener?.(SEND_ACK_GUARD_EVENT, onUpdated);
    };
  }, [callVerifyReceipt]);

  const updatePrefs = (partial: Partial<SendAckGuardPrefs>) => {
    const h = getSendAckGuardHandle(getWebWindow());
    if (!h) return;
    h.setPrefs(partial);
    refreshStatus();
  };

  const handleReset = () => {
    const h = getSendAckGuardHandle(getWebWindow());
    if (!h) return;
    h.resetPrefs();
    refreshStatus();
    toast.show(isZh ? "已恢复默认发送防超时参数" : "Restored default send guard settings");
  };

  const handleRunTest = () => {
    const h = getSendAckGuardHandle(getWebWindow());
    if (!h || busy) return;
    setBusy(true);
    void h
      .runSelfTest()
      .then((res) => {
        setTestResult(res);
        refreshStatus();
        return callVerifyReceipt({ action: "status" }).then((st) => {
          if (st.ok) setReceiptCount(st.recentReceiptCount);
        });
      })
      .then(() => {
        toast.show(isZh ? "发送确认守护自检完成" : "Send acknowledgement self-test completed");
      })
      .catch((err: unknown) => {
        toast.show(err instanceof Error ? err.message : String(err), { variant: "error" });
      })
      .finally(() => {
        setBusy(false);
      });
  };

  const prefs = status?.prefs;
  const currentTimeoutMs = prefs?.sendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS;

  return (
    <SettingsSection
      title={isZh ? "消息发送防超时与防重复回填" : "Message Send Timeout & Duplicate Guard"}
    >
      <SettingsCard>
        <SettingsSwitch
          label={isZh ? "启用发送确认守护" : "Enable send acknowledgement guard"}
          hint={
            isZh
              ? "在流式回显或守护进程回执已确认送达时抑制误报超时，避免已发送内容被重新填回输入框。"
              : "Reconciles timed-out sends against live stream echoes and daemon receipts so delivered prompts are not copied back into the composer."
          }
          value={prefs?.enabled ?? true}
          onValueChange={(next) => updatePrefs({ enabled: next })}
        />
        <SettingsSwitch
          label={isZh ? "同步延长控制请求超时" : "Extend control request timeouts"}
          hint={
            isZh
              ? "将订阅释放与模型快照请求的等待窗口从 60 秒提升至 120 秒，减少高频工作区更新导致的断连。"
              : "Raises subscription release and provider snapshot timeouts from 60s to 120s to avoid reconnect storms during workspace update bursts."
          }
          value={prefs?.extendControlRpcTimeout ?? true}
          onValueChange={(next) => updatePrefs({ extendControlRpcTimeout: next })}
        />
        <SettingsSwitch
          label={isZh ? "超时后核对守护进程回执" : "Verify daemon receipt on timeout"}
          hint={
            isZh
              ? "发生超时或断连时自动查询本地消息回执与会话时间线，确认已入队后直接标记发送成功。"
              : "Checks daemon MessageReceipts and agent persistence on timeout or disconnect before treating a send as failed."
          }
          value={prefs?.verifyServerReceiptOnTimeout ?? true}
          onValueChange={(next) => updatePrefs({ verifyServerReceiptOnTimeout: next })}
        />
        <SettingsSwitch
          label={isZh ? "重试时复用同一消息编号" : "Preserve message ID across retries"}
          hint={
            isZh
              ? "真正需要重试同一段草稿时复用原消息编号，确保守护进程幂等去重而不重复执行。"
              : "Reuses the original clientMessageId when retrying an unconfirmed draft so daemon receipts deduplicate instead of double-sending."
          }
          value={prefs?.preserveRetryMessageId ?? true}
          onValueChange={(next) => updatePrefs({ preserveRetryMessageId: next })}
        />
      </SettingsCard>

      <View style={styles.diagBox} testID="send-ack-guard-settings-card">
        <Text style={styles.label}>
          {isZh ? "发送等待超时阈值" : "Send request timeout window"}
        </Text>
        <View style={styles.row}>
          {TIMEOUT_PRESETS_MS.map((ms) => {
            const active = currentTimeoutMs === ms;
            const sec = Math.round(ms / 1000);
            return (
              <Pressable
                key={ms}
                testID={`send-ack-guard-timeout-${sec}s`}
                accessibilityRole="button"
                onPress={() => updatePrefs({ sendTimeoutMs: ms })}
                style={active ? styles.btn : styles.secondaryBtn}
              >
                <Text style={active ? styles.btnText : styles.secondaryBtnText}>
                  {isZh ? `${sec} 秒` : `${sec}s`}
                </Text>
              </Pressable>
            );
          })}
        </View>

        <Text style={styles.detail}>
          {isZh
            ? `挂载状态：发送调度 ${status?.hookedDispatch ? "已挂载" : "未挂载"} · 客户端通道 ${status?.hookedDaemonClientProto ? "已挂载" : "等待中"} · 守护回执目录 ${receiptCount ?? "读取中"} 条`
            : `Hooks: composer dispatch ${status?.hookedDispatch ? "attached" : "pending"} · client transport ${status?.hookedDaemonClientProto ? "attached" : "pending"} · daemon receipts ${receiptCount ?? "loading"}`}
        </Text>

        <Text style={styles.detail}>
          {isZh
            ? `运行统计：放宽发送超时 ${status?.stats.extendedSendRequests ?? 0} 次 · 提前流确认 ${status?.stats.earlyCanonicalAcks ?? 0} 次 · 拦截误报回填 ${status?.stats.reconciledDeliveries ?? 0} 次 · 复用重试编号 ${status?.stats.reusedRetryIds ?? 0} 次`
            : `Counters: extended sends ${status?.stats.extendedSendRequests ?? 0} · early stream acks ${status?.stats.earlyCanonicalAcks ?? 0} · reconciled timeouts ${status?.stats.reconciledDeliveries ?? 0} · reused retry IDs ${status?.stats.reusedRetryIds ?? 0}`}
        </Text>

        {testResult ? (
          <Text style={styles.detail}>
            {testResult.checks
              .map((c) => {
                const labelMap: Record<string, string> = isZh
                  ? {
                      metro_hooks: "前端挂载",
                      timeout_policy: "超时策略",
                      error_classifier: "错误识别",
                      daemon_receipt_store: "回执目录",
                    }
                  : {
                      metro_hooks: "Client hooks",
                      timeout_policy: "Timeout policy",
                      error_classifier: "Error classifier",
                      daemon_receipt_store: "Receipt store",
                    };
                const label = labelMap[c.name] ?? c.name;
                const badge = isZh ? (c.pass ? "通过" : "异常") : c.pass ? "OK" : "FAIL";
                return `${label}: ${badge}`;
              })
              .join(" · ")}
          </Text>
        ) : null}

        <View style={styles.row}>
          <Pressable
            testID="send-ack-guard-self-test-btn"
            accessibilityRole="button"
            disabled={busy}
            onPress={handleRunTest}
            style={styles.btn}
          >
            <Text style={styles.btnText}>
              {isZh ? "运行实测自检" : "Run Self-Test"}
            </Text>
          </Pressable>
          <Pressable
            testID="send-ack-guard-reset-btn"
            accessibilityRole="button"
            disabled={busy}
            onPress={handleReset}
            style={styles.secondaryBtn}
          >
            <Text style={styles.secondaryBtnText}>
              {isZh ? "恢复默认" : "Reset Defaults"}
            </Text>
          </Pressable>
        </View>
      </View>
    </SettingsSection>
  );
}
