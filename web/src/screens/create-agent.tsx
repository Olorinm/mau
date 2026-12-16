import { usePreference, usePreferenceState, refreshPreferences } from "../settings/preferences";
import { normalizeAgentName, validAgentName } from "@agent-router/server/agent-name";
import { permissionOptions } from "./permission-mode";
import { useState, type FormEvent } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { ProfileDialog } from "@olorinm/agent-ui/pages";
import { Button, GroupPanel, ListRow, PartnerAvatar, SegmentedControl, SelectMenu, SettingsSection } from "@olorinm/agent-ui/app";
import { canShareEnvironment, mauApi, type AgentSummary, type Pairing, type PermissionMode } from "../api/client";
import type { Session } from "../api/session";
import { failureMessage, useI18n } from "../i18n";
import { DeviceStatus, PairingRows } from "./device";

const dutyLimit = 200;
const lineBreaks = /[\p{Cc}\p{Zl}\p{Zp}]+/gu;
type EnvironmentKind = "own" | "shared" | "external";

export function CreateAgentDialog(props: {
  session: Session;
  /** The owner's partners; a new one can run in the environment of those that have their own. */
  partners: readonly AgentSummary[];
  onClose(): void;
  onCreated(agentId: string): void;
}) {
  const { t, language } = useI18n();
  const zh = language === "zh-CN";
  const preferenceState = usePreferenceState();
  const api = mauApi(props.session.token);
  const options = useQuery({
    queryKey: ["options", props.session.owner],
    queryFn: api.options,
  });
  const [name, setName] = useState("");
  const [duty, setDuty] = useState("");
  const [chosen, setChosen] = useState<string | null>(null);
  const profiles = options.data?.environments ?? [];
  const profileId = chosen ?? (profiles.length === 1 ? profiles[0]!.id : null);
  // An environment of its own unless the owner chooses to share one; sharing is all there is without a profile.
  const hosts = props.partners.filter(canShareEnvironment);
  const [kind, setKind] = useState<EnvironmentKind>();
  // On the owner's computer: no environment of Mau's, only a computer that pairs with the partner.
  const external = kind === "external";
  const shared = !external && hosts.length > 0 && (kind ?? (options.isSuccess && !profiles.length ? "shared" : "own")) === "shared";
  // With several partners to share with, the owner picks one; nothing is preselected.
  const [partner, setPartner] = useState<string | null>(null);
  const shareWith = hosts.some(({ agent }) => agent.id === partner) ? partner : hosts.length === 1 ? hosts[0]!.agent.id : null;
  // The kernels a partner can run on in the chosen partner's environment, its main one first. The main one is the
  // choice until the owner makes another, and is not named in the request.
  const sharedProfile = hosts.find(({ agent }) => agent.id === shareWith)?.environment?.profileId;
  const kernels = profiles.find((profile) => profile.id === sharedProfile)?.kernels ?? [];
  const [picked, setPicked] = useState<string | null>(null);
  const preferred = usePreference("partners.defaultPermissionMode");
  const [override, setPermissionMode] = useState<PermissionMode>();
  const chosenMode = override ?? preferred;
  const kernel = picked !== null && kernels.includes(picked) ? picked : kernels[0] ?? null;
  const permissionKernel = shared ? kernel : profiles.find(profile => profile.id === profileId)?.kernel;
  const liveModes = useQuery({
    queryKey: ["permission-modes", shareWith], queryFn: () => api.permissionModes(shareWith!), enabled: shared && !!shareWith,
  });
  const catalog = shared ? liveModes.data : profiles.find(profile => profile.id === profileId)?.permissionModes;
  const modes = catalog?.[permissionKernel ?? ""] ?? [];
  const ready = preferenceState === "ready" && options.isSuccess && (!shared || (liveModes.isSuccess && !liveModes.isFetching));
  const supported = chosenMode === "default" || modes.includes(chosenMode);
  const permission = { permissionMode: chosenMode };
  const environment = external ? { kind: "external" as const } : shared ? (shareWith ? { shareWith, ...(kernel && kernel !== kernels[0] ? { kernel } : {}), ...permission } : null) : profileId ? { profileId, ...permission } : null;
  const create = useMutation({
    mutationFn: () => api.createAgent(normalizeAgentName(name), environment!, duty.trim()),
    // The pairing code is shown here, once; the dialog closes when the owner has it.
    onSuccess: (summary) => summary.pairing ? setPaired({ agentId: summary.agent.id, pairing: summary.pairing }) : props.onCreated(summary.agent.id),
  });
  const [paired, setPaired] = useState<{ agentId: string; pairing: Pairing }>();
  const validName = validAgentName(name);
  const valid = validName && !!environment && (external || (ready && supported));
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (paired) props.onCreated(paired.agentId);
    else if (valid && !create.isPending) create.mutate();
  };
  if (paired) return (
    <ProfileDialog open onOpenChange={(open) => { if (!open) props.onCreated(paired.agentId); }} title={normalizeAgentName(name)} onSubmit={submit}
      actions={<Button type="submit" variant="primary">{t("device.done")}</Button>}>
      <SettingsSection title={t("device.title")}>
        <ListRow title={t("env.state")} trailing={<DeviceStatus connection="pairing" />} />
        <PairingRows pairing={paired.pairing} />
      </SettingsSection>
    </ProfileDialog>
  );
  return (
    <ProfileDialog
      open
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
      title={t("create.title")}
      onSubmit={submit}
      feedback={
        create.error ? (
          <p className="partner-dialog-submit-error" role="alert">
            {failureMessage(t, create.error)}
          </p>
        ) : null
      }
      actions={
        <>
          <Button onClick={props.onClose}>{t("common.cancel")}</Button>
          <Button
            type="submit"
            variant="primary"
            disabled={!valid || create.isPending}
          >
            {create.isPending ? t("common.loading") : t("create.submit")}
          </Button>
        </>
      }
    >
      <section className="partner-dialog-identity-card">
        <div className="partner-dialog-profile-hero">
          <PartnerAvatar
            seed={name || "new-agent"}
            fallbackName={name || "Partner"}
            size={80}
          />
        </div>
        <label className="partner-dialog-field partner-dialog-profile-name-row">
          <span>{t("create.name")}</span>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            aria-invalid={name !== "" && !validName}
          />
          <small>{t("create.nameHint")}</small>
        </label>
        <label className="partner-dialog-field partner-dialog-profile-name-row">
          <span>{t("create.duty")}</span>
          <input
            value={duty}
            onChange={(e) => setDuty(e.target.value.replace(lineBreaks, " "))}
            autoComplete="off"
            maxLength={dutyLimit}
          />
          <small>{duty.length} / {dutyLimit}</small>
        </label>
      </section>
      <SettingsSection title={t("env.title")} panel={false}>
        <SegmentedControl<EnvironmentKind>
          label={t("create.environment")}
          value={external ? "external" : shared ? "shared" : "own"}
          onChange={setKind}
          options={[
            { value: "own", label: t("create.ownEnvironment") },
            { value: "shared", label: t("create.sharedEnvironment"), disabled: !hosts.length },
            { value: "external", label: t("create.external") },
          ]}
        />
        {external ? null : shared ? (
          <GroupPanel>
            <ListRow
              title={t("create.sharePartner")}
              trailing={
                <SelectMenu
                  label={t("create.sharePartner")}
                  placeholder={t("create.choosePartner")}
                  value={shareWith}
                  onChange={setPartner}
                  options={hosts.map(({ agent }) => ({ value: agent.id, label: agent.name }))}
                />
              }
            />
            {kernels.length > 1 ? (
              <ListRow
                title={t("create.kernel")}
                trailing={
                  <SelectMenu
                    label={t("create.kernel")}
                    value={kernel}
                    onChange={setPicked}
                    options={kernels.map((value) => ({ value, label: value }))}
                  />
                }
              />
            ) : null}
            <ListRow
              title={t("permission.title")}
              trailing={
                <SelectMenu
                  label={t("permission.title")}
                  value={ready && supported ? chosenMode : null}
                  placeholder={ready ? t("permission.unavailable") : (zh ? "待核验" : "Unverified")}
                  readOnly={!ready || (!modes.length && supported)}
                  onChange={(value) => setPermissionMode(value as PermissionMode)}
                  options={permissionOptions(t, ["default", ...modes], permissionKernel)}
                />
              }
            />
          </GroupPanel>
        ) : options.isPending ? (
          <p className="mau-muted">{t("common.loading")}</p>
        ) : options.isSuccess && !profiles.length ? (
          <p className="mau-muted">{t("create.noProfiles")}</p>
        ) : (
          <div className="partner-dialog-kernel-list" role="group" aria-label={t("create.profile")}>
            {profiles.map((profile) => (
              <button
                key={profile.id}
                type="button"
                className="partner-dialog-kernel-option"
                aria-pressed={profileId === profile.id}
                data-active={profileId === profile.id}
                onClick={() => setChosen(profile.id)}
              >
                <strong>{profile.label}</strong>
                <small>{profile.kernel}</small>
              </button>
            ))}
          </div>
        )}
        {!external && environment && !ready && (preferenceState === "error" || liveModes.isError || options.isError) ?
          <Button type="button" onClick={() => { void refreshPreferences(); void options.refetch(); if (shared) void liveModes.refetch(); }}>
            {zh ? "无法核验审批设置，重试" : "Cannot verify approvals. Retry"}
          </Button> : null}
        {!external && environment && ready && !supported ? <p>{zh ? "内核不支持所选审批方式，请另选一项。" : "Choose an approval mode supported by this kernel."}</p> : null}
        {external || shared ? null : (
          <GroupPanel>
            <ListRow
              title={t("permission.title")}
              trailing={
                <SelectMenu
                  label={t("permission.title")}
                  value={ready && supported ? chosenMode : null}
                  placeholder={ready ? t("permission.unavailable") : (zh ? "待核验" : "Unverified")}
                  readOnly={!ready || (!modes.length && supported)}
                  onChange={(value) => setPermissionMode(value as PermissionMode)}
                  options={permissionOptions(t, ["default", ...modes], permissionKernel)}
                />
              }
            />
          </GroupPanel>
        )}
      </SettingsSection>
    </ProfileDialog>
  );
}
