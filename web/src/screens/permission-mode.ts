import { type PermissionMode } from "../api/client";
import type { Translate } from "../i18n";

export function permissionLabel(t: Translate, mode: PermissionMode, kernel?: string | null) {
  return t(mode === "bypass" && kernel === "pi" ? "permission.piBypass" : `permission.${mode}`);
}

export function permissionOptions(t: Translate, modes: readonly PermissionMode[], kernel?: string | null) {
  return modes.map(value => ({ value, label: permissionLabel(t, value, kernel) }));
}
