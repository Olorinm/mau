import { useMutation, useQuery } from "@tanstack/react-query";
import { ListRow, ProductIcon, SettingsSection, Tooltip, useToast } from "@olorinm/agent-ui/app";
import { request } from "../api/http";
import type { Session } from "../api/session";
import { useI18n } from "../i18n";
import { setPreference, usePreference } from "./preferences";

type Update = { status: string; currentVersion?: string; targetVersion?: string; pid?: number };

function useUpdate(session: Session) {
  return useQuery({
    queryKey: ["local-update", session.owner],
    queryFn: ({ signal }) => request<Update>("/_mau/v1/local/update", { token: session.token, signal }),
    refetchInterval: 60_000,
    staleTime: 15_000,
  }).data;
}

export function UpdateAction({ session }: { session: Session }) {
  const update = useUpdate(session);
  const { toast } = useToast();
  const { language, t } = useI18n(), zh = language === "zh-CN";
  const restart = useMutation({
    mutationFn: (pid: number) => request<{ status: string }>("/_mau/v1/local/restart", {
      token: session.token, body: { pid, fromHost: false },
    }),
    onSuccess: ({ status }) => toast({ kind: "info", title: status === "scheduled"
      ? (zh ? "任务结束后将自动重启更新" : "Mau will restart after active tasks finish")
      : (zh ? "正在重启更新" : "Restarting to update") }),
    onError: () => toast({ kind: "error", title: t("common.retry") }),
  });
  if (update?.status !== "ready" || !update.pid) return null;
  const { pid, targetVersion } = update;
  const label = zh ? `v${targetVersion} 已就绪，点击重启更新` : `v${targetVersion} is ready. Restart to update`;
  return <Tooltip side="right" content={label}>
    <button className="app-switch-item" data-id="update" type="button" aria-label={label}
      disabled={restart.isPending} onClick={() => restart.mutate(pid)}>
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
