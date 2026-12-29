import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button, useConfirm } from "@olorinm/agent-ui/app";
import { ApiError, request } from "../api/http";
import type { Session } from "../api/session";

type Page = { name: string; id: string; html: string; version: number; revision: number };
type Result = { status?: string; ticket?: string; isError?: boolean };
type Props = { session: Session; id: string; zh: boolean };
const path = (id: string) => "/_mau/v1/apps/" + encodeURIComponent(id);

export function MiniAppScreen({ session, id, zh }: Props) {
  const confirm = useConfirm();
  const [deleting, setDeleting] = useState(false);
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
    if (deleting || await confirm({
      title: zh ? "删除应用？" : "Delete app?",
      body: zh ? `“${page.data!.name}”及其全部数据将永久删除。` : `“${page.data!.name}” and all its data will be permanently deleted.`,
      danger: true, confirmLabel: zh ? "删除" : "Delete",
    }) !== "primary") return;
    setDeleting(true);
    setFailed(false);
    try {
      await request(path(id) + "?version=" + page.data!.version, { method: "DELETE", token: session.token });
      location.replace("/");
    } catch { setFailed(true); setDeleting(false); }
  };
  return <main className="mini-app">
    <header>
      <strong>{page.data.name}</strong>
      {failed && <span role="alert">{zh ? "删除失败，请重试" : "Could not delete the app. Try again."}</span>}
      <Button variant="ghost" disabled={deleting} onClick={() => void remove()}>{zh ? "删除" : "Delete"}</Button>
    </header>
    <AppFrame key={page.data.version} page={page.data} revision={current.revision ?? page.data.revision} token={session.token} />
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
    const theme = () => document.documentElement.dataset.theme === "dark" ? "dark" : "light";
    let lastTheme = theme();
    const updateTheme = () => {
      if (!initialized.current || lastTheme === theme()) return;
      lastTheme = theme();
      reply({ method: "ui/notifications/host-context-changed", params: { theme: lastTheme } });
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
      if (ready && method === "ui/notifications/initialized") { initialized.current = true; updateTheme(); return; }
      if ((typeof id !== "number" && typeof id !== "string") || inflight.has(id)) return;
      if (method === "ui/initialize" && !ready) {
        ready = true;
        lastTheme = theme();
        return reply({ id, result: { protocolVersion: "2026-01-26", hostInfo: { name: "Mau", version: "1" },
          hostCapabilities: { serverTools: {} }, hostContext: { displayMode: "fullscreen", theme: lastTheme } } });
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
    window.addEventListener("mau:layout", updateTheme);
    target.src = "/_mau/app-frame";
    return () => {
      initialized.current = false;
      controller.abort();
      window.removeEventListener("message", receive);
      window.removeEventListener("mau:layout", updateTheme);
    };
  }, [page.id, page.version, page.html, token]);
  useEffect(() => {
    if (initialized.current) frame.current?.contentWindow?.postMessage({ jsonrpc: "2.0", method: "notifications/resources/updated",
      params: { uri: "mau://apps/" + page.id + "/records", _meta: { revision } } }, "*");
  }, [revision, page.id]);
  return <iframe title={page.name} sandbox="allow-scripts" referrerPolicy="no-referrer" ref={frame} />;
}
