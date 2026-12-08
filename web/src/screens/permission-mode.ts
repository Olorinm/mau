import type { ConfirmFn } from "@olorinm/agent-ui/app";
import { mauApi, type PermissionMode } from "../api/client";
import { ApiError } from "../api/http";
import type { Translate } from "../i18n";

export async function changePermissionMode(api: ReturnType<typeof mauApi>, agentId: string, mode: PermissionMode, confirm: ConfirmFn, t: Translate) {
  try {
    return await api.editAgent(agentId, { permissionMode: mode });
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== "permission_session_restart_required" || !error.details.permissionSession) throw error;
    const answer = await confirm({
      title: t("permission.restartTitle", { mode: t(mode === "bypass" ? "permission.bypass" : "permission.default") }),
      body: t("permission.restartBody"), confirmLabel: t("permission.restartConfirm"), danger: true,
    });
    if (answer !== "primary") return;
    return api.editAgent(agentId, { permissionMode: mode, restartPermissionSession: error.details.permissionSession });
  }
}
