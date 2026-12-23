import { useState } from "react";
import { Button, Dialog, DialogContent, DialogTitle, useToast } from "@olorinm/agent-ui/app";
import { ApiError } from "../api/http";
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
  const hint = kernel.id === "pi"
    ? (zh ? "启动 pi 后输入 /login，选择服务商，再按提示授权或输入 API Key。" : "Start pi and enter /login. Choose a provider, then sign in or enter an API key.")
    : kernel.id === "hermes"
      ? (zh ? "运行 hermes model，选择服务商和模型，按提示授权或输入 API Key。" : "Run hermes model to choose a provider and model. Sign in or enter an API key when prompted.")
      : kernel.id === "opencode"
        ? (zh ? "选择模型服务商，按提示在浏览器登录或输入 API Key。" : "Choose a model provider and follow the prompts to sign in or enter an API key.")
        : undefined;
  const copy = () => void navigator.clipboard?.writeText(command)
    .then(() => toast({ kind: "success", title: zh ? "已复制" : "Copied" }), () => undefined);
  const runInTerminal = async () => {
    if (!onRun || opening) return;
    setOpening(true);
    try {
      await onRun();
      toast({ kind: "success", title: zh ? "已打开终端" : "Terminal opened." });
      onClose();
    } catch (error) {
      if (error instanceof ApiError && error.code === "kernel_installation_changed") {
        toast({ kind: "info", title: zh ? "安装状态已变化，请重新选择内核" : "Installation status changed. Select the kernel again." });
        onClose();
        return;
      }
      toast({ kind: "error", title: zh ? "未能自动打开终端，可点上方命令复制后手动运行" : "Could not open Terminal. Copy the command above to run it manually." });
    } finally {
      setOpening(false);
    }
  };
  return (
    <Dialog open onOpenChange={(open) => { if (!open && !opening) onClose(); }}>
      <DialogContent aria-describedby={undefined} className="mau-onb-login">
        <DialogTitle>{install
          ? (zh ? "安装 " + kernel.product : "Install " + kernel.product)
          : (zh ? "登录 " + kernel.product : "Sign in to " + kernel.product)}</DialogTitle>
        {!install && seat && <p className="mau-muted">{zh ? "「" + seat + "」在等 " + kernel.product : seat + " is waiting for " + kernel.product}</p>}
        {(kernel.status === "timeout" || kernel.status === "unknown") && !seat &&
          <p className="mau-muted">{zh ? "暂时无法确认登录状态。如已登录，可关闭后重新检测。" : "Sign-in could not be verified. Close to check again."}</p>}
        {hint && <p className="mau-muted">{hint}</p>}
        <button type="button" className="mau-onb-command" onClick={copy} title={zh ? "点击复制" : "Click to copy"}>
          <code>{command}</code>
          <span>{zh ? "复制" : "Copy"}</span>
        </button>
        <div className="modal-actions">
          {onRun ? (
            <>
              <Button disabled={opening} onClick={onClose}>{zh ? "关闭" : "Close"}</Button>
              <Button variant="primary" disabled={opening} onClick={() => void runInTerminal()}>
                {opening ? (zh ? "正在打开终端…" : "Opening Terminal…") : install ? (zh ? "打开终端安装" : "Install via Terminal") : (zh ? "打开终端登录" : "Sign in via Terminal")}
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
