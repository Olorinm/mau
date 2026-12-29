import { useRef, useState } from "react";
import { Modal, ModalActions, SelectMenu } from "@olorinm/agent-ui/app";
import { mauApi, type ConnectorAccount } from "../api/client";
import type { Session } from "../api/session";
import { useI18n } from "../i18n";
import { ApiError } from "../api/http";
import { AppMark } from "./app-marks";

export function RemoteForm({ session, account, onClose, onSaved }: {
  session: Session; account: ConnectorAccount | undefined; onClose(): void; onSaved(id: string): Promise<void>;
}) {
  const zh = useI18n().language === "zh-CN", current = account?.remote;
  const form = useRef<HTMLFormElement>(null);
  const [auth, setAuth] = useState(current?.auth ?? "oauth"), [pending, setPending] = useState(false), [error, setError] = useState("");
  const save = async () => {
    if (pending || !form.current?.reportValidity()) return;
    const data = new FormData(form.current);
    const secret = form.current.querySelector<HTMLInputElement>('[name="token"]');
    if (secret) secret.value = "";
    const field = (name: string) => String(data.get(name) ?? "").trim();
    const items = (name: string) => field(name).split(/[,\s]+/).filter(Boolean);
    setError("");
    setPending(true);
    try {
      const { id } = await mauApi(session.token).addServer({ label: field("label"), endpoint: field("endpoint"), auth,
        ...(account && { replace: account.id }), readOnlyTools: items("reads"),
        ...(auth === "bearer" ? { token: field("token") } : {
          ...(field("issuer") && { authorizationOrigin: field("issuer") }), ...(field("scopes") && { scopes: items("scopes") }) }) });
      await onSaved(id);
    } catch (failure) {
      const code = failure instanceof ApiError ? failure.code : "";
      if (["remote_credentials_invalid","authorization_required","upstream_access_denied"].includes(code))
        setError(zh ? "授权失败，请检查令牌和访问权限。" : "Check the token and its permissions.");
      else if (["connection_verification_failed","upstream_unavailable"].includes(code))
        setError(zh ? "无法验证 MCP 服务，请检查网络和服务地址。" : "Cannot reach the MCP service. Check the endpoint and network.");
      else if (code === "connection_busy") setError(zh ? "此服务正在使用，请稍后重试。" : "The server is in use. Try again shortly.");
      else if (code === "connection_limit") setError(zh ? "连接数已达上限，请先移除不再使用的连接。" : "Remove an unused connection first.");
      else if (code === "public_host_required") setError(zh ? "此部署需要公网 HTTPS 地址。" : "This deployment requires a public HTTPS endpoint.");
      else setError(zh ? "请检查 HTTPS 地址、授权配置和工具名。" : "Check the HTTPS endpoint, authorization settings and tool names.");
    }
    finally { setPending(false); }
  };
  return <Modal open onOpenChange={open => { if (!open && !pending) onClose(); }} closeLabel={zh ? "关闭" : "Close"}
    title={current ? zh ? "编辑服务器" : "Edit server" : zh ? "添加远程 MCP" : "Add remote MCP"}
    icon={<AppMark id="remote" size="card" />}
    description={zh ? "使用 HTTPS 地址。凭据由连接器服务加密保存。" : "Use an HTTPS endpoint. The connector service encrypts credentials."}
    actions={<ModalActions pending={pending} confirmLabel={zh ? "保存" : "Save"} cancelLabel={zh ? "取消" : "Cancel"}
      onCancel={() => { if (!pending) onClose(); }} onConfirm={() => void save()} />}>
    <form ref={form} className="mau-mail-form" method="post" autoComplete="off" onSubmit={event => { event.preventDefault(); void save(); }}>
      <label>{zh ? "名称" : "Name"}<input className="agent-field" name="label" required maxLength={80} defaultValue={account?.label} readOnly={pending} /></label>
      <label>{zh ? "服务地址" : "Endpoint"}<input className="agent-field" name="endpoint" type="url" required pattern="https://.+" placeholder="https://example.com/mcp"
        defaultValue={current?.endpoint} readOnly={pending || !!account} /></label>
      <div className="mau-mail-choice"><span>{zh ? "授权方式" : "Authorization"}</span>
        <SelectMenu className="agent-field" align="start" disabled={pending} label={zh ? "授权方式" : "Authorization"} value={auth}
          options={[{ value: "oauth", label: "OAuth" }, { value: "bearer", label: "Bearer Token" }]}
          onChange={value => setAuth(value)} />
      </div>
      {auth === "bearer" ? <label>Bearer Token<input className="agent-field" type="password" name="token" minLength={8} maxLength={8192}
        autoComplete="new-password" required readOnly={pending} /></label> : <>
        <label>{zh ? "授权服务器域名（可选）" : "Authorization origin (optional)"}<input className="agent-field" type="url" name="issuer" pattern="https://.+"
          placeholder="https://auth.example.com" defaultValue={current?.authorizationOrigin} readOnly={pending} /></label>
        <label>{zh ? "授权范围（可选）" : "Scopes (optional)"}<input className="agent-field" name="scopes" defaultValue={current?.scopes?.join(" ")} readOnly={pending} /></label>
      </>}
      <label>{zh ? "只读工具（可选）" : "Read-only tools (optional)"}<input className="agent-field" name="reads" placeholder="list_items, get_item"
        defaultValue={current?.readOnlyTools.join(", ")} readOnly={pending} /></label>
      <p className="mau-settings-note">{zh ? "用逗号分隔完整工具名。其余工具按写操作处理，默认逐次审批。" : "Enter exact names separated by commas. Other tools are writes and require approval by default."}</p>
      {error ? <p role="alert" className="mau-error">{error}</p> : null}
      <button type="submit" hidden disabled={pending} />
    </form>
  </Modal>;
}
