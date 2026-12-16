import { useEffect } from "react";
import { desktopBridge } from "../api/recovery";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ListRow, ProductIcon, SettingsSection, TextButton, Tooltip, useToast } from "@olorinm/agent-ui/app";
import { request } from "../api/http";
import type { Session } from "../api/session";
import { useI18n } from "../i18n";
import { setPreference, usePreference, usePreferenceState } from "./preferences";

type Update = { failure?: "check" | "download"; receipt?: { id: string; status: string; at: string }; status: string; currentVersion?: string; targetVersion?: string; pid?: number; restarting?: boolean };

function useUpdate(session: Session) {
  return useQuery({
    queryKey: ["local-update", session.owner],
    queryFn: ({ signal }) => request<Update>("/_mau/v1/local/update", { token: session.token, signal }),
    refetchInterval: query => query.state.data?.restarting ? 5_000 : 60_000,
    staleTime: 15_000,
  });
}

export function UpdateAction({ session }: { session: Session }) {
  const query = useUpdate(session), update = query.data;
  const { toast } = useToast();
  const queries = useQueryClient();
  const shell = desktopBridge();
  const { language } = useI18n(), zh = language === "zh-CN";
  const restart = useMutation({
    mutationFn: (pid: number) => request<{ status: string; id: string }>("/_mau/v1/local/restart", {
      token: session.token, body: { pid, fromHost: false },
    }),
    onSuccess: ({ status, id }, pid) => {
      queries.setQueryData<Update>(["local-update", session.owner], state =>
        state?.pid === pid ? { ...state, restarting: true, ...(id ? { receipt: { id, status: "waiting", at: new Date().toISOString() } } : {}) } : state);
      toast({ kind: "info", title: status === "scheduled"
        ? (zh ? "任务结束后将自动重启更新" : "Mau will restart after active tasks finish")
        : (zh ? "正在重启更新" : "Restarting to update") });
    },
    onError: () => toast({ kind: "error", title: zh ? "未能确认重启请求，请在设置中检查回执" : "Restart request unconfirmed. Check Settings." }),
  });
  const { mutate } = restart;
  const pid = !query.isError && update?.status === "ready" ? update.pid : undefined;
  const targetVersion = update?.targetVersion;
  const restarting = restart.isPending || !!update?.restarting;
  useEffect(() => {
    if (!shell) return;
    shell.postMessage({
      action: "updateState", ready: !!pid && !!targetVersion,
      targetVersion: targetVersion ? "v" + targetVersion : "", restarting,
    });
    if (!pid || !targetVersion || restarting) return;
    const apply = () => mutate(pid);
    window.addEventListener("mau:apply-update", apply, { once: true });
    return () => window.removeEventListener("mau:apply-update", apply);
  }, [shell, pid, targetVersion, restarting, mutate]);
  useEffect(() => {
    const refresh = () => { void queries.invalidateQueries({ queryKey: ["local-update", session.owner] }); };
    window.addEventListener("mau:session-restored", refresh);
    return () => {
      window.removeEventListener("mau:session-restored", refresh);
      shell?.postMessage({ action: "updateState", ready: false, targetVersion: "", restarting: false });
    };
  }, [queries, session.owner, shell]);
  if (shell || !pid || !targetVersion) return null;
  const label = zh ? `v${targetVersion} 已就绪，点击重启更新` : `v${targetVersion} is ready. Restart to update`;
  return <Tooltip side="right" content={label}>
    <button className="app-switch-item" data-id="update" type="button" aria-label={label}
      disabled={restarting} onClick={() => restart.mutate(pid)}>
      <ProductIcon name="download" />
    </button>
  </Tooltip>;
}

export function UpdateSettings({ session }: { session: Session }) {
  const query = useUpdate(session), update = query.data;
  const { language } = useI18n(), zh = language === "zh-CN";
  const enabled = usePreference("updates.auto");
  const ready = usePreferenceState() === "ready";
  const receipt = update?.receipt;
  const messages: Record<string, string[]> = {
    waiting: ["等待任务结束", "Waiting for active tasks"], stopping: ["正在重启", "Restarting"],
    verified: ["已重启，验证通过", "Restart verified"], timeout: ["等待任务或验证超时，请检查服务状态", "Timed out. Check the service."],
    failed: ["安全重启失败，请检查本机服务", "Restart failed. Check the service."],
    unverified: ["已重新启动，健康状态或版本未确认", "Restarted. Health or version unverified."],
  };
  const failed = query.isError || !update?.currentVersion || update.status === "unavailable";
  const error = failed ? zh ? "无法读取更新状态或版本" : "Update status or version unavailable"
    : update.failure === "download" ? zh ? "更新下载、校验或安装失败" : "Download, verification or installation failed"
    : update.failure === "check" ? zh ? "更新检查失败" : "Update check failed" : undefined;
  const label = zh ? "自动下载更新" : "Automatically download updates";
  const source = update?.status === "source_install";
  return <SettingsSection title={zh ? "软件更新" : "Software updates"}>
    {query.isPending ? <ListRow title="…" /> : error && <ListRow title={error} trailing={
      <TextButton onClick={() => void query.refetch()}>{zh ? "刷新状态" : "Refresh"}</TextButton>} />}
    {update?.currentVersion && <ListRow title={source ? "Mau" : label}
      subtitle={(zh ? "当前版本 " : "Current version ") + "v" + update.currentVersion +
        (source ? (zh ? " · 源码安装" : " · Source installation") : "")}
      trailing={!source && ready && <button className="mau-update-switch" type="button" role="switch" aria-label={label}
        disabled={failed} aria-checked={enabled} onClick={() => setPreference("updates.auto", !enabled)} />} />}
    {receipt && <ListRow title={zh ? "最近重启回执" : "Latest restart receipt"}
      subtitle={<>{messages[receipt.status]?.[zh ? 0 : 1] ?? receipt.status}<br />{new Date(receipt.at).toLocaleString(language)} · {receipt.id}</>}
      trailing={<TextButton onClick={() => void query.refetch()}>{zh ? "刷新" : "Refresh"}</TextButton>} />}
  </SettingsSection>;
}
