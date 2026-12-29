import { useRef, useState } from "react";
import { Modal, ModalActions } from "@olorinm/agent-ui/app";
import { mauApi, type ConnectorAccount } from "../api/client";
import type { Session } from "../api/session";
import { useI18n } from "../i18n";
import { AppMark } from "./app-marks";

export function RemoteForm({ session, account, onClose, onSaved }: {
  session: Session; account: ConnectorAccount | undefined; onClose(): void; onSaved(id: string): Promise<void>;
}) {
  const zh = useI18n().language === "zh-CN", current = account?.remote;
  const form = useRef<HTMLFormElement>(null);
  const [auth, setAuth] = useState(current?.auth ?? "oauth"), [pending, setPending] = useState(false), [error, setError] = useState(false);
  const save = async () => {
    if (pending || !form.current?.reportValidity()) return;
    const data = new FormData(form.current);
    const secret = form.current.querySelector<HTMLInputElement>('[name="token"]');
    if (secret) secret.value = "";
    const field = (name: string) => String(data.get(name) ?? "").trim();
    const items = (name: string) => field(name).split(/[,\s]+/).filter(Boolean);
    setError(false);
    setPending(true);
    try {
      const { id } = await mauApi(session.token).addServer({ label: field("label"), endpoint: field("endpoint"), auth,
        ...(account && { replace: account.id }), readOnlyTools: items("reads"),
        ...(auth === "bearer" ? { token: field("token") } : {
          ...(field("issuer") && { authorizationOrigin: field("issuer") }), ...(field("scopes") && { scopes: items("scopes") }) }) });
      await onSaved(id);
    } catch { setError(true); }
    finally { setPending(false); }
  };
  return <Modal open onOpenChange={open => { if (!open && !pending) onClose(); }} closeLabel={zh ? "关闭" : "Close"}
    title={current ? zh ? "编辑服务器" : "Edit server" : zh ? "添加远程 MCP" : "Add remote MCP"}
    icon={<AppMark id="remote" size="card" />}
    description={zh ? "使用公网 HTTPS 地址。凭据由连接器服务加密保存。" : "Use a public HTTPS endpoint. The connector service encrypts credentials."}
    actions={<ModalActions pending={pending} confirmLabel={zh ? "保存" : "Save"} cancelLabel={zh ? "取消" : "Cancel"}
      onCancel={() => { if (!pending) onClose(); }} onConfirm={() => void save()} />}>
    <form ref={form} className="mau-mail-form" method="post" autoComplete="off" onSubmit={event => { event.preventDefault(); void save(); }}>
      <label>{zh ? "名称" : "Name"}<input name="label" required maxLength={80} defaultValue={account?.label} readOnly={pending} /></label>
      <label>{zh ? "服务地址" : "Endpoint"}<input name="endpoint" type="url" required pattern="https://.+" placeholder="https://example.com/mcp"
        defaultValue={current?.endpoint} readOnly={pending || !!account} /></label>
      <label>{zh ? "授权方式" : "Authorization"}<select name="auth" disabled={pending} value={auth}
        onChange={e => setAuth(e.target.value === "oauth" ? "oauth" : "bearer")}>
        <option value="oauth">OAuth</option><option value="bearer">Bearer Token</option></select></label>
      {auth === "bearer" ? <label>Bearer Token<input type="password" name="token" minLength={8} maxLength={8192}
        autoComplete="new-password" required readOnly={pending} /></label> : <>
        <label>{zh ? "授权服务器域名（可选）" : "Authorization origin (optional)"}<input type="url" name="issuer" pattern="https://.+"
          placeholder="https://auth.example.com" defaultValue={current?.authorizationOrigin} readOnly={pending} /></label>
        <label>{zh ? "授权范围（可选）" : "Scopes (optional)"}<input name="scopes" defaultValue={current?.scopes?.join(" ")} readOnly={pending} /></label>
      </>}
      <label>{zh ? "只读工具（可选）" : "Read-only tools (optional)"}<input name="reads" placeholder="list_items, get_item"
        defaultValue={current?.readOnlyTools.join(", ")} readOnly={pending} /></label>
      <p className="mau-settings-note">{zh ? "用逗号分隔完整工具名。其余工具按写操作处理，默认逐次审批。" : "Enter exact names separated by commas. Other tools are writes and require approval by default."}</p>
      {error ? <p role="alert" className="mau-error">{zh ? "保存失败，请核对公网地址、授权方式和工具名。" : "Check the public endpoint, authorization and tool names."}</p> : null}
      <button type="submit" hidden disabled={pending} />
    </form>
  </Modal>;
}
