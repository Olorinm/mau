import type { ConfirmFn } from "@olorinm/agent-ui/app";
import { mauApi, type PermissionMode } from "../api/client";
import { ApiError } from "../api/http";
import type { Translate } from "../i18n";

export function permissionLabel(t: Translate, mode: PermissionMode, kernel?: string | null) {
  return t(mode === "bypass" && kernel === "pi" ? "permission.piBypass" : `permission.${mode}`);
}

export function permissionOptions(t: Translate, modes: readonly PermissionMode[], kernel?: string | null) {
  return modes.map(value => ({ value, label: permissionLabel(t, value, kernel) }));
}

export async function changePermissionMode(api: ReturnType<typeof mauApi>, agentId: string, mode: PermissionMode, confirm: ConfirmFn, t: Translate, kernel?: string | null) {
  try {
    return await api.editAgent(agentId, { permissionMode: mode });
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== "permission_session_restart_required" || !error.details.permissionSession) throw error;
    const answer = await confirm({
      title: t("permission.restartTitle", { mode: permissionLabel(t, mode, kernel) }),
      body: t("permission.restartBody"), confirmLabel: t("permission.restartConfirm"), danger: true,
    });
    if (answer !== "primary") return;
    return api.editAgent(agentId, { permissionMode: mode, restartPermissionSession: error.details.permissionSession });
  }
}
