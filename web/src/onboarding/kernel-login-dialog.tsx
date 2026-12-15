import { Button, Dialog, DialogContent, DialogTitle, useToast } from "@olorinm/agent-ui/app";
import { useI18n } from "../i18n";
import type { KernelInfo } from "./starter-team";
import "./onboarding.css";

/**
 * How a kernel is signed in: one command, in the owner's own terminal. The console cannot do it for them (it is the
 * provider's sign-in), so it shows the command and what changes afterwards, and nothing else.
 */
export function KernelLoginDialog({ kernel, seat, onClose }: {
  kernel: KernelInfo | undefined;
  /** The seat that waits for it, when the dialog was opened from one. */
  seat?: string | undefined;
  onClose(): void;
}) {
  const { language } = useI18n(), zh = language === "zh-CN";
  const { toast } = useToast();
  if (!kernel) return null;
  const copy = () => void navigator.clipboard?.writeText(kernel.login)
    .then(() => toast({ kind: "success", title: zh ? "已复制" : "Copied" }), () => undefined);
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent aria-describedby={undefined} className="mau-onb-login">
        <DialogTitle>{zh ? `登录 ${kernel.product}` : `Sign in to ${kernel.product}`}</DialogTitle>
        <p className="mau-muted">
          {seat
            ? (zh ? `「${seat}」在等 ${kernel.product}。在终端里运行下面这行，用你自己的账号登录：` : `${seat} is waiting for ${kernel.product}. Run this in a terminal and sign in with your own account:`)
            : (zh ? "在终端里运行下面这行，用你自己的账号登录：" : "Run this in a terminal and sign in with your own account:")}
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
          <Button variant="primary" onClick={onClose}>{zh ? "知道了" : "Got it"}</Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
