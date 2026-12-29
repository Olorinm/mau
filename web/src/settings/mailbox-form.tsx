import { useRef, useState } from "react";
import { Modal, ModalActions, SelectMenu } from "@olorinm/agent-ui/app";
import { mauApi, type ConnectorAccount, type MailProvider } from "../api/client";
import { ApiError } from "../api/http";
import type { Session } from "../api/session";
import { useI18n } from "../i18n";
import { AppMark } from "./app-marks";

function mailError(error: unknown, zh: boolean) {
  switch (error instanceof ApiError ? error.code : "") {
    case "invalid_request": case "mail_domain_invalid": case "mail_address_mismatch":
      return zh ? "请检查邮箱地址和所选服务商。" : "Check the address and selected provider.";
    case "public_host_required": return zh ? "请填写可解析的公网服务器地址。" : "Enter a public server address.";
    case "mail_auth_failed": return zh ? "请检查应用密码和邮箱协议设置。" : "Check your app password and mail settings.";
    case "mail_code_invalid":
      return zh ? "请检查 16 位应用专用密码或授权码，并确认已开启 IMAP 和 SMTP。" : "Check your 16-character app password and enable IMAP and SMTP.";
    case "mail_imap_unavailable": case "mail_smtp_unavailable":
      return zh ? "无法连接收件或发件服务器。请检查网络和邮箱协议设置。" : "Cannot connect to the mail servers. Check your network and IMAP/SMTP settings.";
    case "mail_already_connected":
      return zh ? "此邮箱已添加。要更换授权码，请打开该邮箱。" : "Already added. Open this mailbox to update its app password.";
    case "rate_limited": return zh ? "尝试次数过多，请稍等一分钟再试。" : "Too many attempts. Try again in a minute.";
    case "connection_limit": return zh ? "连接数已达上限，请先移除不再使用的连接。" : "Remove an unused connection before adding another.";
    case "connection_busy": return zh ? "有邮件操作正在执行，请稍后重试。" : "A mail operation is running. Try again shortly.";
    default: return zh ? "无法确认绑定结果，请刷新连接器列表后再试。" : "Could not confirm the result. Refresh the list before trying again.";
  }
}

/** Keep the app password out of query/mutation caches, route state and storage. */
export function MailboxForm({ session, account, onClose, onSaved }: {
  session: Session; account?: ConnectorAccount | undefined; onClose(): void; onSaved(id: string): Promise<void>;
}) {
  const { language } = useI18n(), zh = language === "zh-CN";
  const [email, setEmail] = useState(account?.label ?? "");
  const [choice, choose] = useState<MailProvider | "auto">(account?.mailbox?.provider ?? "auto");
  const domain = email.trim().toLowerCase().split("@")[1] ?? "";
  const inferred = ["gmail.com", "googlemail.com"].includes(domain) ? "gmail"
    : ["qq.com", "foxmail.com"].includes(domain) ? "qq" : ["163.com","126.com","yeah.net"].includes(domain) ? "netease" : "custom";
  const provider = choice === "auto" ? inferred : choice;
  const gmail = provider === "gmail", qq = provider === "qq";
  const options = [{ value: "auto", label: zh ? "自动识别" : "Automatic" }, { value: "gmail", label: "Gmail" },
    { value: "netease", label: zh ? "网易邮箱" : "NetEase" }, { value: "qq", label: zh ? "QQ 邮箱" : "QQ Mail" },
    { value: "custom", label: zh ? "自定义" : "Custom" }] as const;
  const form = useRef<HTMLFormElement>(null);
  const [pending, setPending] = useState(false), [error, setError] = useState("");
  const custom = provider === "custom";
  const showServers = custom && (choice === "custom" || !!domain);
  const code = custom ? zh ? "应用密码" : "App password" : gmail ? zh ? "Google 应用专用密码" : "Google app password" : zh ? "客户端授权码" : "Client authorization code";
  const save = async () => {
    if (!form.current || pending || !form.current.reportValidity()) return;
    const data = new FormData(form.current);
    const password = form.current.elements.namedItem("password") as HTMLInputElement;
    password.value = "";
    setPending(true);
    setError("");
    try {
      const { id } = await mauApi(session.token).bindMailbox({ provider, email: String(data.get("email")).trim(),
        ...(custom && { imap: { host: String(data.get("imap")).trim(), port: Number(data.get("imapPort")) },
          smtp: { host: String(data.get("smtp")).trim(), port: Number(data.get("smtpPort")) } }),
        password: String(data.get("password")), ...(account ? { replace: account.id } : {}) });
      await onSaved(id);
    } catch (failure) { setError(mailError(failure, zh)); }
    finally { setPending(false); }
  };
  return <Modal open onOpenChange={open => { if (!open && !pending) onClose(); }} closeLabel={zh ? "关闭" : "Close"}
    title={account ? zh ? "更新邮箱授权" : "Update authorization" : zh ? "添加邮箱" : "Add mailbox"}
    icon={<AppMark id="mail" size="card" />}
    description={account ? zh ? "保留当前伙伴分配和权限，未处理的审批将失效。" : "Keep assignments and permissions. Pending approvals will expire."
      : zh ? "验证收发权限，不会发送测试邮件。添加后由你分配伙伴。" : "Verify access without sending mail. Assign partners after connecting."}
    actions={<ModalActions pending={pending} confirmLabel={pending ? zh ? "验证中…" : "Verifying…" : zh ? "验证并保存" : "Verify and save"}
      cancelLabel={zh ? "取消" : "Cancel"} onCancel={() => { if (!pending) onClose(); }} onConfirm={() => void save()} />}>
    <form ref={form} className="mau-mail-form" method="post" autoComplete="off" onSubmit={event => { event.preventDefault(); void save(); }}>
      <label>{zh ? "邮箱地址" : "Email address"}
        <input className="agent-field" type="email" autoCapitalize="none" spellCheck={false} name="email" required maxLength={200}
          placeholder="name@example.com" value={email} onChange={event => setEmail(event.target.value)} readOnly={!!account || pending} />
      </label>
      <div className="mau-mail-choice"><span>{zh ? "服务商" : "Provider"}</span>
        <SelectMenu className="agent-field" align="start" disabled={pending} label={zh ? "服务商" : "Provider"} value={choice}
          options={options} onChange={value => choose(value)} />
      </div>
      {showServers ? (["imap","smtp"] as const).map(protocol => <div className="mau-mail-server" key={protocol}>
        <label>{protocol.toUpperCase()} {zh ? "服务器" : "host"}<input className="agent-field" name={protocol} required readOnly={pending} autoCapitalize="none" spellCheck={false}
          defaultValue={account?.mailbox?.[protocol]?.host} placeholder={protocol+".example.com"} /></label>
        <label>{zh ? "端口" : "Port"}<input className="agent-field" type="number" name={protocol + "Port"} min="1" max="65535" required readOnly={pending}
          defaultValue={account?.mailbox?.[protocol]?.port ?? (protocol === "imap" ? 993 : 465)} /></label>
      </div>) : null}
      <label>{code}
        <input className="agent-field" type="password" name="password" autoComplete="new-password" required maxLength={custom ? 512 : 128} readOnly={pending}
          placeholder={custom ? "" : zh ? gmail ? "16 位应用专用密码" : "16 位授权码" : "16 characters"} />
      </label>
      {custom && !showServers ? null : custom ? <p className="mau-settings-note">{zh ? "IMAP 143 和 SMTP 587 强制使用 STARTTLS，其他端口使用直接 TLS。" : "IMAP 143 and SMTP 587 require STARTTLS. Other ports use implicit TLS."}</p> :
      <p className="mau-settings-note">{gmail
        ? zh ? "开启 Google 两步验证后生成应用专用密码。仅支持 gmail.com 和 googlemail.com。" : "Enable Google 2-Step Verification to generate an app password. Supports gmail.com and googlemail.com."
        : qq ? zh ? "在 QQ 邮箱设置中开启 IMAP/SMTP 并生成授权码。" : "Enable IMAP/SMTP and generate an authorization code in QQ Mail settings."
        : zh ? "支持 163、126 和 Yeah。开启 IMAP/SMTP 后新增授权密码。" : "For 163, 126 and Yeah, enable IMAP/SMTP and create an authorization code in mail settings."}
        {" "}<a href={gmail ? "https://myaccount.google.com/apppasswords" : qq ? "https://mail.qq.com/" : "https://email.163.com/"} target="_blank" rel="noopener noreferrer">
          {zh ? "前往设置" : "Open settings"} ↗</a>
      </p>}
      <p className="mau-settings-note">{zh ? "凭据由连接器服务加密保存。" : "The connector service encrypts credentials."}</p>
      {error ? <p role="alert" className="mau-error">{error}</p> : null}
      <button type="submit" hidden disabled={pending} />
    </form>
  </Modal>;
}
