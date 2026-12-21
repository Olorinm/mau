import { useEffect, useState, useSyncExternalStore } from "react";
import { desktop, recovery } from "../api/recovery";
import { useI18n } from "../i18n";

export function ConnectionNotice({ floating = false }: { floating?: boolean }) {
  const zh = useI18n().language === "zh-CN";
  const phase = useSyncExternalStore(recovery.subscribe, recovery.snapshot);
  const [last, setLast] = useState(phase);
  useEffect(() => {
    if (phase !== "online") { setLast(phase); return; }
    if (last === "online") return;
    const timer = setTimeout(() => setLast("online"), 150);
    return () => clearTimeout(timer);
  }, [phase, last]);
  const visible = phase === "online" ? last : phase;
  if (visible === "edge-auth" || visible === "online" || visible === "waiting") return null;
  const native = recovery.local && desktop();
  const slow = visible === "retrying";
  const down = visible === "offline";
  const message = slow ? (zh ? "正在重新连接…" : "Reconnecting…")
    : down ? recovery.local ? (zh ? "连不上本机的 Mau，正在继续重试。" : "Cannot reach Mau on this computer. Still trying.")
      : (zh ? "连不上 Mau，正在继续重试。" : "Cannot reach Mau. Still trying.")
    : native ? (zh ? "需要重新连接这台电脑上的 Mau。对话和数据都还在。" : "Reconnect to Mau on this computer. Your chats and data are safe.")
    : (zh ? "请从 Mau 桌面应用重新打开这个页面。" : "Reopen this page from the Mau desktop app.");
  const action = down ? native ? (zh ? "重启 Mau 服务" : "Restart Mau service") : (zh ? "立即重试" : "Retry now")
    : !slow && native ? (zh ? "重新连接" : "Reconnect") : null;
  return <div className="mau-connection" role="status" aria-live="polite" data-floating={floating}
    data-leaving={phase === "online"} data-phase={visible}>
    <span className="mau-connection-mark" aria-hidden="true" />
    <span>{message}
      {(slow || down) && !floating && (zh ? " 暂时无法发送。" : " Sending is unavailable.")}
      {visible === "local-help" ? <small>{zh ? "还是连不上？退出并重新打开 Mau 试试。" : "Still stuck? Quit and reopen Mau."}</small> : null}
      {!slow && !down && !native ? <small>{zh ? "如果通过命令行启动，请使用启动时显示的控制台地址。" : "Or use the console link printed at startup."}</small> : null}
    </span>
    {action ? <button type="button" onClick={recovery.retryNow}>{action}</button> : null}
  </div>;
}
