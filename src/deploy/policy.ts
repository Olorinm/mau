import { DeployError } from "./source.js";

export interface PolicyOptions {
  mode?: string;
  idleMinutes?: string;
  backupPolicy?: string;
  feishuAppId?: string;
  feishuCredentialsFile?: string;
}
export interface DeploymentPolicy {
  mode: "always-on" | "on-demand";
  idleMinutes: number;
  backupPolicy: "daily" | "rolling";
  backupHour?: string;
  feishuAppId?: string;
  feishuCredentialsFile?: string;
}

// An old deployment may have been tuned directly in Wrangler before these flags existed.
// Import only recognized, non-secret settings. Explicit flags survive retries and upgrades.
export function deploymentPolicy(input: PolicyOptions, saved?: DeploymentPolicy,
  live: Record<string, string> = {}, gateway: Record<string, string> = {}): DeploymentPolicy {
  const mode = input.mode ?? saved?.mode ?? (live.IDLE_MINUTES ? "on-demand" : "always-on");
  if (mode !== "always-on" && mode !== "on-demand") throw new DeployError("invalid_mode", "Use always-on or on-demand.");
  if (input.idleMinutes !== undefined && mode !== "on-demand") throw new DeployError("idle_minutes_requires_on_demand");
  const idle = input.idleMinutes ?? saved?.idleMinutes?.toString() ?? live.IDLE_MINUTES ?? "10";
  if (!/^[1-9]\d*$/.test(idle) || Number(idle) > 1440) throw new DeployError("invalid_idle_minutes", "Use 1 to 1440 minutes.");
  const backupPolicy = input.backupPolicy ?? saved?.backupPolicy ?? live.BACKUP_POLICY ?? gateway.BACKUP_POLICY ?? "daily";
  if (backupPolicy !== "daily" && backupPolicy !== "rolling") throw new DeployError("invalid_backup_policy", "Use daily or rolling.");
  const backupHour = live.BACKUP_HOUR_UTC ?? saved?.backupHour;
  if (backupHour !== undefined && !/^(?:[01]?\d|2[0-3])$/.test(backupHour)) throw new DeployError("invalid_backup_hour");
  const feishuAppId = input.feishuAppId ?? live.FEISHU_APP_ID ?? saved?.feishuAppId;
  const feishuCredentialsFile = input.feishuCredentialsFile ?? live.FEISHU_CREDENTIALS_FILE ?? saved?.feishuCredentialsFile;
  if (input.feishuAppId !== undefined || input.feishuCredentialsFile !== undefined) {
    if (mode !== "on-demand" || !input.feishuAppId || !input.feishuCredentialsFile) throw new DeployError("feishu_receiver_requires_pair_and_on_demand");
  }
  if (feishuCredentialsFile && (!feishuAppId || !/^files\/[a-zA-Z0-9._@:/-]+\/credentials\.json$/.test(feishuCredentialsFile) || feishuCredentialsFile.includes("..")))
    throw new DeployError("invalid_feishu_credentials_path");
  return { mode, idleMinutes: Number(idle), backupPolicy,
    ...(backupHour ? { backupHour } : {}), ...(feishuAppId ? { feishuAppId } : {}),
    ...(feishuCredentialsFile ? { feishuCredentialsFile } : {}) };
}

export function workerPolicyVars(policy: DeploymentPolicy | undefined): Record<string,string> {
  const vars: Record<string,string> = {};
  if (policy?.mode === "on-demand") {
    vars.IDLE_MINUTES = String(policy.idleMinutes);
    if (policy.feishuAppId) vars.FEISHU_APP_ID = policy.feishuAppId;
    if (policy.feishuCredentialsFile) vars.FEISHU_CREDENTIALS_FILE = policy.feishuCredentialsFile;
  }
  if (policy?.backupPolicy === "rolling") vars.BACKUP_POLICY = "rolling";
  return vars;
}

// Absence matters when reverting either option to its default.
export function settingsMatch(actual: Record<string,string>, wanted: Record<string,string>, gateway = false) {
  const optional = gateway ? ["BACKUP_POLICY"] : ["BACKUP_POLICY","BACKUP_HOUR_UTC","IDLE_MINUTES","FEISHU_APP_ID","FEISHU_CREDENTIALS_FILE"];
  return [...Object.keys(wanted), ...optional].every(key => actual[key] === wanted[key]);
}
