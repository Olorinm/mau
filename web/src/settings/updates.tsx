import { useEffect } from "react";
import { desktopBridge } from "../api/recovery";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ListRow, ProductIcon, SettingsSection, Tooltip, useToast } from "@olorinm/agent-ui/app";
import { request } from "../api/http";
import type { Session } from "../api/session";
import { useI18n } from "../i18n";
import { setPreference, usePreference } from "./preferences";

type Update = { status: string; currentVersion?: string; targetVersion?: string; pid?: number; restarting?: boolean };

function useUpdate(session: Session) {
  return useQuery({
    queryKey: ["local-update", session.owner],
    queryFn: ({ signal }) => request<Update>("/_mau/v1/local/update", { token: session.token, signal }),
    refetchInterval: query => query.state.data?.restarting ? 5_000 : 60_000,
    staleTime: 15_000,
  }).data;
}

export function UpdateAction({ session }: { session: Session }) {
  const update = useUpdate(session);
  const { toast } = useToast();
  const queries = useQueryClient();
  const shell = desktopBridge();
  const { language, t } = useI18n(), zh = language === "zh-CN";
  const restart = useMutation({
    mutationFn: (pid: number) => request<{ status: string }>("/_mau/v1/local/restart", {
      token: session.token, body: { pid, fromHost: false },
    }),
    onSuccess: ({ status }, pid) => {
      queries.setQueryData<Update>(["local-update", session.owner], state =>
        state?.pid === pid ? { ...state, restarting: true } : state);
      toast({ kind: "info", title: status === "scheduled"
        ? (zh ? "任务结束后将自动重启更新" : "Mau will restart after active tasks finish")
        : (zh ? "正在重启更新" : "Restarting to update") });
    },
    onError: () => toast({ kind: "error", title: t("common.retry") }),
  });
  const { mutate } = restart;
  const pid = update?.status === "ready" ? update.pid : undefined;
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
  const update = useUpdate(session);
  const { language } = useI18n(), zh = language === "zh-CN";
  const enabled = usePreference("updates.auto");
  if (!update?.currentVersion) return null;
  const label = zh ? "自动下载更新" : "Automatically download updates";
  const source = update.status === "source_install";
  return <SettingsSection>
    <ListRow title={source ? "Mau" : label}
      subtitle={(zh ? "当前版本 " : "Current version ") + "v" + update.currentVersion +
        (source ? (zh ? " · 源码安装" : " · Source installation") : "")}
      trailing={!source && <button className="mau-update-switch" type="button" role="switch" aria-label={label}
        aria-checked={enabled} onClick={() => setPreference("updates.auto", !enabled)} />} />
  </SettingsSection>;
}
