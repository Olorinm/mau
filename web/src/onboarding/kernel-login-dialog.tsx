import { useState } from "react";
import { Button, Dialog, DialogContent, DialogTitle, useToast } from "@olorinm/agent-ui/app";
import { useI18n } from "../i18n";
import type { KernelInfo } from "./starter-team";
import "./onboarding.css";

/**
 * How a kernel is signed in: one command, in the owner's own terminal. On local macOS native installs, Mau can also
 * open Terminal.app and run the allowlisted login command directly when the owner clicks the button.
 */
export function KernelLoginDialog({ kernel, seat, onRun, onClose }: {
  kernel: KernelInfo | undefined;
  /** The seat that waits for it, when the dialog was opened from one. */
  seat?: string | undefined;
  /** Available only on local macOS native installs: opens Terminal.app and runs this kernel's sign-in command. */
  onRun?: (() => Promise<void>) | undefined;
  onClose(): void;
}) {
  const { language } = useI18n(), zh = language === "zh-CN";
  const { toast } = useToast();
  const [opening, setOpening] = useState(false);
  if (!kernel) return null;
  const install = kernel.status === "missing" && kernel.installCommand;
  const command = install || kernel.login;
  if (!install && kernel.status && kernel.status !== "signedOut") return <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
    <DialogContent aria-describedby={undefined} className="mau-onb-login">
      <DialogTitle>{kernel.product}</DialogTitle>
      <p className="mau-muted">{kernel.status === "missing"
        ? zh ? "尚未安装。请先安装，再重启 Mau 检查状态。" : "Not installed. Install the tool and restart Mau to check again."
        : kernel.status === "ready" ? zh ? "已就绪" : "Ready"
        : zh ? "无法确认登录状态。请在终端检查后刷新，或从空白开始手动选择内核。" : "Sign-in status unknown. Check in Terminal and refresh, or start from blank."}</p>
      <Button onClick={onClose}>{zh ? "知道了" : "Got it"}</Button>
    </DialogContent>
  </Dialog>;
  const copy = () => void navigator.clipboard?.writeText(command)
    .then(() => toast({ kind: "success", title: zh ? "已复制" : "Copied" }), () => undefined);
  const runInTerminal = async () => {
    if (!onRun || opening) return;
    setOpening(true);
    try {
      await onRun();
      toast({ kind: "success", title: zh ? "已打开终端，登录后请刷新页面" : "Terminal opened. Refresh after signing in." });
      onClose();
    } catch {
      toast({ kind: "error", title: zh ? "未能自动打开终端，可点上方命令复制后手动运行" : "Could not open Terminal. Copy the command above to run it manually." });
    } finally {
      setOpening(false);
    }
  };
  return (
    <Dialog open onOpenChange={(open) => { if (!open && !opening) onClose(); }}>
      <DialogContent aria-describedby={undefined} className="mau-onb-login">
        <DialogTitle>{install
          ? (zh ? "安装并登录 " + kernel.product : "Install and sign in to " + kernel.product)
          : (zh ? "登录 " + kernel.product : "Sign in to " + kernel.product)}</DialogTitle>
        {!install && seat && <p className="mau-muted">{zh ? "「" + seat + "」在等 " + kernel.product : seat + " is waiting for " + kernel.product}</p>}
        <button type="button" className="mau-onb-command" onClick={copy} title={zh ? "点击复制" : "Click to copy"}>
          <code>{command}</code>
          <span>{zh ? "复制" : "Copy"}</span>
        </button>
        <p className="mau-onb-login-note">
          {onRun ? (zh ? "在终端完成登录后，刷新此页。" : "Finish signing in, then refresh this page.")
            : (zh ? "复制命令到终端运行，登录后刷新此页。" : "Run the copied command in a terminal, then refresh this page.")}
        </p>
        <div className="modal-actions">
          {onRun ? (
            <>
              <Button disabled={opening} onClick={onClose}>{zh ? "关闭" : "Close"}</Button>
              <Button variant="primary" disabled={opening} onClick={() => void runInTerminal()}>
                {opening ? (zh ? "正在打开终端…" : "Opening Terminal…") : install ? (zh ? "打开终端安装并登录" : "Install and sign in via Terminal") : (zh ? "打开终端执行" : "Run in Terminal")}
              </Button>
            </>
          ) : (
            <Button variant="primary" onClick={onClose}>{zh ? "知道了" : "Got it"}</Button>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
