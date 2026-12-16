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
  if (kernel.status && kernel.status !== "signedOut") return <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
    <DialogContent aria-describedby={undefined} className="mau-onb-login">
      <DialogTitle>{kernel.product}</DialogTitle>
      <p className="mau-muted">{kernel.status === "missing"
        ? zh ? "尚未安装。请先安装，再重启 Mau 检查状态。" : "Not installed. Install the tool and restart Mau to check again."
        : kernel.status === "ready" ? zh ? "已就绪，创建后不会自动切换内核。" : "Ready. Existing partners do not switch automatically."
        : zh ? "无法确认登录状态。请在终端检查后刷新，或从空白开始手动选择内核。" : "Sign-in status unknown. Check in Terminal and refresh, or start from blank."}</p>
      <Button onClick={onClose}>{zh ? "知道了" : "Got it"}</Button>
    </DialogContent>
  </Dialog>;
  const copy = () => void navigator.clipboard?.writeText(kernel.login)
    .then(() => toast({ kind: "success", title: zh ? "已复制" : "Copied" }), () => undefined);
  const runInTerminal = async () => {
    if (!onRun || opening) return;
    setOpening(true);
    try {
      await onRun();
      toast({ kind: "success", title: zh ? `已在终端打开并运行 ${kernel.login}` : `Opened Terminal to run ${kernel.login}` });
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
        <DialogTitle>{zh ? `登录 ${kernel.product}` : `Sign in to ${kernel.product}`}</DialogTitle>
        <p className="mau-muted">
          {seat
            ? (onRun
              ? (zh ? `「${seat}」在等 ${kernel.product}。可以直接打开终端执行登录，或复制下面这行手动运行：` : `${seat} is waiting for ${kernel.product}. Open Terminal to run it now, or copy the command below:`)
              : (zh ? `「${seat}」在等 ${kernel.product}。在终端里运行下面这行，用你自己的账号登录：` : `${seat} is waiting for ${kernel.product}. Run this in a terminal and sign in with your own account:`))
            : (onRun
              ? (zh ? "可以直接打开终端执行登录，或复制下面这行手动运行：" : "Open Terminal to run it now, or copy the command below:")
              : (zh ? "在终端里运行下面这行，用你自己的账号登录：" : "Run this in a terminal and sign in with your own account:"))}
        </p>
        <button type="button" className="mau-onb-command" onClick={copy} title={zh ? "点击复制" : "Click to copy"}>
          <code>{kernel.login}</code>
          <span>{zh ? "复制" : "Copy"}</span>
        </button>
        <p className="mau-onb-login-note">
          {zh ? "登录只发生在你的电脑上，Mau 不会看到密码。登录后刷新此页。如果刚刚安装了新工具，请先重启 Mau。"
            : "The sign-in happens on your computer; Mau never sees the password. Reload this page after signing in. Restart Mau first if you installed a new tool."}
        </p>
        <div className="modal-actions">
          {onRun ? (
            <>
              <Button disabled={opening} onClick={onClose}>{zh ? "关闭" : "Close"}</Button>
              <Button variant="primary" disabled={opening} onClick={() => void runInTerminal()}>
                {opening ? (zh ? "正在打开终端…" : "Opening Terminal…") : (zh ? "打开终端执行" : "Run in Terminal")}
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
