import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@olorinm/agent-ui/app";
import { RotateCw } from "lucide-react";
import { ApiError, request } from "../api/http";
import type { Session } from "../api/session";

type Page = { name: string; id: string; html: string; version: number; revision: number };
type Result = { status?: string; ticket?: string; isError?: boolean };
type Props = { session: Session; id: string; zh: boolean };
const path = (id: string) => "/_mau/v1/apps/" + encodeURIComponent(id);

export function MiniAppScreen({ session, id, zh }: Props) {
  const [epoch, refresh] = useState(0);
  const [confirm, setConfirm] = useState(false);
  const [failed, setFailed] = useState(false);
  const version = useQuery({ queryKey: ["apps", session.owner], queryFn: () =>
    request<{ data: Array<{ id: string; revision?: number; version?: number }> }>("/_mau/v1/apps", { token: session.token }),
    refetchInterval: 5000, retry: false });
  const current = version.data?.data.find(item => item.id === id);
  const page = useQuery({ queryKey: ["app-page", session.owner, id, current?.version],
    queryFn: () => request<Page>(path(id), { token: session.token }), enabled: !!current, retry: false });
  if (!page.data || !current) return <main role="status">{page.isError || version.isError || version.data && !current
    ? zh ? "应用不可用" : "App unavailable" : "…"}</main>;
  const remove = async () => {
    try {
      await request(path(id) + "?version=" + page.data!.version, { method: "DELETE", token: session.token });
      location.replace("/");
    } catch { setFailed(true); setConfirm(false); }
  };
  return <main className="mini-app">
    <header>
      <strong>{page.data.name}</strong>
      {confirm ? <>
        <span role="alert">{zh ? "永久删除应用及全部数据？" : "Permanently delete this app and all data?"}</span>
        <Button variant="ghost" onClick={() => setConfirm(false)}>{zh ? "取消" : "Cancel"}</Button>
        <Button onClick={() => void remove()}>{zh ? "确认删除" : "Delete permanently"}</Button>
      </> : <Button variant="ghost" onClick={() => { setFailed(false); setConfirm(true); }}>{zh ? "删除" : "Delete"}</Button>}
      {failed && <span role="alert">{zh ? "删除失败，请刷新后重试" : "Refresh and retry deletion"}</span>}
      <Button variant="ghost" onClick={() => { void version.refetch(); refresh(n => n + 1); }}>
        <RotateCw size={16} />{zh ? "刷新" : "Refresh"}
      </Button>
    </header>
    <AppFrame key={page.data.version + "-" + epoch} page={page.data} revision={current.revision ?? page.data.revision} token={session.token} />
  </main>;
}

/** MCP Apps JSON-RPC over postMessage. No bearer, cookies or authority-bearing arguments cross the frame boundary. */
function AppFrame({ page, token, revision }: { page: Page; token: string; revision: number }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const initialized = useRef(false);
  useEffect(() => {
    const target = frame.current!;
    const controller = new AbortController(), signal = controller.signal;
    const inflight = new Set<number | string>();
    let mounted = false, ready = false;
    const reply = (value: object) => {
      if (!signal.aborted) target.contentWindow?.postMessage({ jsonrpc: "2.0", ...value }, "*");
    };
    const receive = async (event: MessageEvent) => {
      if (event.source !== target.contentWindow || event.origin !== "null" || !event.data || typeof event.data !== "object") return;
      const { id, method, params, jsonrpc } = event.data;
      if (!mounted && event.data.type === "mau-frame-ready") {
        mounted = true;
        target.contentWindow!.postMessage({ html: page.html }, "*");
        return;
      }
      if (!mounted || jsonrpc !== "2.0") return;
      if (ready && method === "ui/notifications/initialized") { initialized.current = true; return; }
      if ((typeof id !== "number" && typeof id !== "string") || inflight.has(id)) return;
      if (method === "ui/initialize" && !ready) {
        ready = true;
        return reply({ id, result: { protocolVersion: "2026-01-26", hostInfo: { name: "Mau", version: "1" },
          hostCapabilities: { serverTools: {} }, hostContext: { displayMode: "fullscreen", theme: matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light" } } });
      }
      if (!initialized.current || method !== "tools/call" || typeof params?.name !== "string" ||
          params.name === "approval_status" || inflight.size >= 12)
        return reply({ id, error: { code: -32601, message: "method_unavailable" } });
      inflight.add(id);
      const call = (name: string, args: unknown) => request<Result>(path(page.id) + "/call",
        { token, signal, body: { version: page.version, name, arguments: args }, timeoutMs: 125_000 });
      try {
        let result = await call(params.name, params.arguments ?? {});
        while (!signal.aborted && result?.status === "pending" && result.ticket) {
          await new Promise(resolve => setTimeout(resolve, 1500));
          if (signal.aborted) return;
          result = await call("approval_status", { ticket: result.ticket });
        }
        reply({ id, result: { structuredContent: result, content: [{ type: "text", text: JSON.stringify(result) }],
          isError: result?.isError === true || ["failed", "uncertain", "denied"].includes(result?.status ?? "") } });
      } catch (error) {
        reply({ id, error: { code: -32000, message: error instanceof ApiError ? error.code : "app_call_failed" } });
      } finally { inflight.delete(id); }
    };
    window.addEventListener("message", receive);
    target.src = "/_mau/app-frame";
    return () => { initialized.current = false; controller.abort(); window.removeEventListener("message", receive); };
  }, [page.id, page.version, page.html, token]);
  useEffect(() => {
    if (initialized.current) frame.current?.contentWindow?.postMessage({ jsonrpc: "2.0", method: "notifications/resources/updated",
      params: { uri: "mau://apps/" + page.id + "/records", _meta: { revision } } }, "*");
  }, [revision, page.id]);
  return <iframe title={page.name} sandbox="allow-scripts" referrerPolicy="no-referrer" ref={frame} />;
}
