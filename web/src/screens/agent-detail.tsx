import { PartnerSchedules } from "./scheduled-tasks";
import { KernelLoginDialog } from "../onboarding/kernel-login-dialog";
import { starterKernels, type KernelInfo, type KernelId } from "../onboarding/starter-team";
import { backgroundRead } from "../api/read-retry";
import { normalizeAgentName, validAgentName } from "@agent-router/server/agent-name";
import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { MotionMenu, MotionMenuItem } from "@olorinm/agent-ui/pages";
import {
  DetailHero,
  PartnerAvatar,
  PixelAvatar,
  PIXEL_AVATAR_FIGURES,
  choosePixelAvatar,
  pixelAvatarFor,
  usePartnerAvatarAppearance,
  ListRow,
  ProductIcon,
  SegmentedControl,
  SelectMenu,
  SettingsSection,
  StatusLine,
  TextButton,
  useConfirm,
  useToast,
  type ProductStatusTone,
} from "@olorinm/agent-ui/app";
import {
  mauApi,
  routerApi,
  type AgentSummary,
  type ConnectionJob,
  type MemoryMutation,
  type ModelSettings,
  type ConnectorAccount,
  type EnvironmentAction,
  type PartnerView,
  type PartnerFileChange,
  type PermissionMode,
} from "../api/client";
import { permissionOptions, permissionLabel } from "./permission-mode";
import { ApiError } from "../api/http";
import type { Session } from "../api/session";
import { errorMessage, failureMessage, useI18n } from "../i18n";
import { availableActions, canDestroy, stateTone } from "../status";
import { ConnectChannelDialog } from "./connect-channel";
import { DeviceSection } from "./device";
import { AppMark, productFor, productIdFor } from "../settings/app-marks";
import { openSettings } from "../settings/route";
import { partnerDocuments, isMemory, type PartnerDocument } from "./side-views";

const actionLabel = {
  pause: "env.pause",
  resume: "env.resume",
  reconcile: "env.reconcile",
  destroy: "env.destroy",
} as const;
type LineTone = "success" | "danger" | "warning" | "neutral";
const lineTone: Record<ProductStatusTone, LineTone> = { success: "success", error: "danger", warning: "warning", neutral: "neutral", running: "neutral" };
const checkTone: Record<string, LineTone> = {
  verified: "success",
  needs_action: "warning",
  not_verified: "neutral",
};
const channels = [
  "feishu",
  "weixin",
  "telegram",
  "grove-mail",
] as const;
const isChannel = (kind: string): kind is (typeof channels)[number] =>
  (channels as readonly string[]).includes(kind);
type Tab = "status" | "channels" | "abilities" | "documents" | "config";
const effortNames: Record<string, string> = { none: "关闭", minimal: "极低", low: "低", medium: "中", high: "高", xhigh: "极高", max: "最高" };
const speedNames: Record<string, [string, string]> = {
  standard: ["标准", "Standard"], fast: ["快速", "Fast"], ultrafast: ["超快", "Ultrafast"],
  auto: ["自动", "Auto"], cold: ["Cold", "Cold"],
};
const effortLabel = (value: string, zh: boolean) => (zh ? effortNames[value] : undefined) ?? value;

const images = [".png", ".jpg", ".jpeg", ".webp", ".gif"];
const media = [...images, ".mp4", ".mov", ".webm", ".mp3", ".wav"];
const formats: Record<string, string[]> = { text: [], images, media, pdf: [".pdf"], common: [...media, ".pdf", ".zip"] };

function FileTransferSection({ session, agentId, onError }: {
  session: Session; agentId: string; onError(error: unknown): void;
}) {
  const { language } = useI18n(), zh = language === "zh-CN";
  const api = mauApi(session.token), queries = useQueryClient(), confirm = useConfirm(), { toast } = useToast();
  const queryKey = ["partner-files", session.owner, agentId];
  const settings = useQuery({ queryKey, queryFn: () => api.partnerFiles(agentId), refetchOnWindowFocus: true });
  const update = useMutation({
    mutationFn: (change: PartnerFileChange) => api.changePartnerFiles(agentId, change),
    onMutate: () => queries.cancelQueries({ queryKey }),
    onSuccess: (saved) => {
      queries.setQueryData(queryKey, saved);
      toast({ kind: "success", title: zh ? "文件收发设置已更新" : "File transfer settings updated" });
    },
    onError: (error) => { onError(error); void settings.refetch(); },
  });
  const title = zh ? "文件收发" : "File transfers";
  if (settings.isError) return <SettingsSection title={title}>
    <ListRow tone="action" title={zh ? "无法读取设置，点击重试" : "Could not load settings. Try again"} onClick={() => void settings.refetch()} />
  </SettingsSection>;
  const data = settings.data;
  if (!data) return <SettingsSection title={title}><ListRow muted title={zh ? "正在读取…" : "Loading…"} /></SettingsSection>;
  const receive = zh ? "接收文件" : "Receive files", send = zh ? "发送文件" : "Send files";
  const off = { value: "off", label: zh ? "关闭" : "Off" };
  const selected = !data.send ? "off" : Object.keys(formats).find(key => {
    const list = formats[key]!;
    return data.binary.length === list.length && list.every(ext => data.binary.includes(ext));
  }) ?? "custom";
  const options = [
    off,
    { value: "text", label: zh ? "仅文本文件" : "Text only", description: zh ? "包括网页、代码和 Markdown" : "Includes HTML, code and Markdown" },
    { value: "images", label: zh ? "文本与图片" : "Text and images" },
    { value: "media", label: zh ? "文本与媒体" : "Text and media", description: zh ? "包括图片、音频和视频" : "Includes images, audio and video" },
    { value: "pdf", label: zh ? "文本与 PDF" : "Text and PDF" },
    { value: "common", label: zh ? "常用文件" : "Common files", description: zh ? "文本、图片、音视频、PDF 和 ZIP" : "Text, images, audio, video, PDF and ZIP" },
    ...(selected === "custom" ? [{ value: "custom", label: zh ? "自定义格式" : "Custom formats", description: data.binary.join(", ") }] : []),
  ];
  const choose = async (value: string) => {
    if (value === "off") return update.mutate({ send: false });
    const binary = formats[value];
    if (!binary) return;
    if (data.guarded && binary.some(ext => !data.binary.includes(ext))) {
      const result = await confirm({
        title: zh ? "允许发送这些文件？" : "Allow these file types?",
        body: zh ? "外发文本仍会自动扫描。以下格式的内容不做脱敏检查。" + "\n" + binary.join("、")
          : "Outgoing text will still be scanned. These formats are sent without a content check.\n" + binary.join(", "),
        confirmLabel: zh ? "允许发送" : "Allow",
      });
      if (result !== "primary") return;
    }
    update.mutate({ send: true, binary });
  };
  const busy = update.isPending || settings.isFetching;
  return <SettingsSection title={title} note={<StatusLine tone={data.guarded ? "success" : "neutral"}>
    {data.guarded ? (zh ? "已启用脱敏检查（外发文本自动扫描）" : "Outgoing text is scanned for sensitive data")
      : (zh ? "未启用脱敏检查" : "Sensitive data checks are off")}
  </StatusLine>}>
    <ListRow title={receive} subtitle={zh ? "允许对方回传文件到本机" : "Allow this partner to return files to this device"}
      trailing={<SelectMenu label={receive} disabled={busy} value={data.receive ? "on" : "off"}
        options={[off, { value: "on", label: zh ? "开启" : "On" }]} onChange={value => update.mutate({ receive: value === "on" })} />} />
    <ListRow title={send} subtitle={selected === "custom" ? data.binary.join(", ") : zh ? "允许本机伙伴向对方发送文件" : "Files local partners can send"}
      trailing={<SelectMenu label={send} disabled={busy} value={selected} options={options} onChange={value => void choose(value)} />} />
  </SettingsSection>;
}

/** One partner, in the people panel: what state it is in, how it is reached, what it can use, and its settings. */
export function AgentDetail(props: {
  session: Session;
  summary: AgentSummary;
  /** The owner's partners, to name the ones this partner shares an environment with or was recruited by. */
  partners: readonly AgentSummary[];
  /** The partner as it works with the others: who recruited it. */
  partner?: PartnerView | undefined;
  /** Opens another partner's profile in place of this one. */
  onPartner(agentId: string): void;
  /** The document open beside the conversation, and opening another (or closing the open one). */
  document?: PartnerDocument | undefined;
  onDocument?(name: PartnerDocument | undefined): void;
}) {
  const { t, language } = useI18n();
  const { toast } = useToast();
  const confirm = useConfirm();
  const queries = useQueryClient();
  const { agent, environment, duty, kernel, connections } = props.summary;
  // A partner on the owner's computer has a device in place of an environment, and no connectors, documents or model of Mau's.
  const external = props.summary.kind === "external";
  const named = (ids: readonly string[]) => props.partners.flatMap(({ agent: { id, name } }) => ids.includes(id) ? [{ id, name }] : []);
  // In a shared environment the partner only reads its state; `host` is the partner that has it and operates it.
  const host = environment?.sharedFrom ? named([environment.sharedFrom])[0] ?? { id: environment.sharedFrom, name: "…" } : undefined;
  const sharers = named(environment?.sharedBy ?? []);
  const mau = mauApi(props.session.token),
    router = routerApi(props.session.token);
  const [connecting, setConnecting] = useState<{ job?: ConnectionJob } | null>(
    null,
  );
  const [tab, setTab] = useState<Tab>("status");
  const zh = language === "zh-CN";
  // The connector accounts this partner may use; the same query as the settings page, read when the tab opens.
  const accounts = useQuery({
    ...backgroundRead,
    queryKey: ["connector-accounts", props.session.owner],
    queryFn: mau.connectorAccounts,
    enabled: tab === "abilities" && !external,
    staleTime: 30_000,
  });
  const memory = useQuery({ queryKey: ["agent-memory", agent.id], queryFn: () => mau.agentMemory(agent.id), enabled: tab === "documents" && !external });
  // Changes of the memory that were not the owner's. The ones that are new when the list opens stay listed while it is open.
  const mutations = useQuery({ queryKey: ["agent-memory-mutations", agent.id], queryFn: () => mau.agentMemoryMutations(agent.id), enabled: tab === "documents" && !external });
  const [fresh, setFresh] = useState<readonly string[]>([]), [older, setOlder] = useState(false), [expanded, setExpanded] = useState<string>();
  useEffect(() => {
    const unseen = (mutations.data ?? []).filter((mutation) => mutation.unseen);
    if (!unseen.length) return;
    setFresh((ids) => [...new Set([...ids, ...unseen.map((mutation) => mutation.id)])]);
    void mau.seenAgentMemoryMutations(agent.id, Math.max(...unseen.map((mutation) => mutation.seq))).catch(() => undefined);
  }, [mutations.data, agent.id]);
  const models = useQuery({ ...backgroundRead, queryKey: ["model-settings", agent.id], queryFn: () => mau.modelSettings(agent.id), enabled: tab === "config" && !external });
  const usable = (accounts.data?.data ?? []).filter((account) => account.assignedAgents?.includes(agent.id));
  const accountStatus = (account: ConnectorAccount) =>
    account.state === "connected" ? <StatusLine tone="success">{zh ? "可用" : "Available"}</StatusLine>
      : ["expired", "authorization_required", "needs_attention", "needs_setup"].includes(account.state) ? <StatusLine tone="warning">{zh ? "需要处理" : "Needs attention"}</StatusLine>
      : account.state === "authorization_pending" ? <StatusLine tone="warning">{zh ? "等待授权" : "Waiting"}</StatusLine>
      : <StatusLine>{zh ? "未连接" : "Not connected"}</StatusLine>;
  const options = useQuery({
    ...backgroundRead,
    queryKey: ["options", props.session.owner],
    queryFn: mau.options,
  });
  const jobs = useQuery({
    queryKey: ["jobs", agent.id],
    queryFn: () => router.jobs(agent.id),
  });
  const refresh = () => Promise.all([
    queries.invalidateQueries({ queryKey: ["agents", props.session.owner] }),
    queries.invalidateQueries({ queryKey: ["partners", props.session.owner] }),
  ]);
  // A 401 already returns to sign-in with its own notice.
  const failed = (error: unknown) => {
    if (error instanceof ApiError && error.status === 401) return;
    toast({ kind: "error", title: failureMessage(t, error) });
  };
  const [draft, setDraft] = useState<{ name?: string; duty?: string } | null>(null);
  const nameText = draft?.name ?? agent.name, dutyText = draft?.duty ?? duty ?? "";
  const normalizedName = normalizeAgentName(nameText), validName = validAgentName(nameText);
  const canSave = validName && (normalizedName !== agent.name || dutyText.trim() !== (duty ?? ""));
  const edit = useMutation({
    mutationFn: () => mau.editAgent(agent.id, {
      ...(normalizedName !== agent.name ? { name: normalizedName } : {}),
      ...(dutyText.trim() !== (duty ?? "") ? { duty: dutyText.trim() || null } : {}),
    }),
    onSuccess: async () => {
      await Promise.all([refresh(), queries.invalidateQueries({ queryKey: ["ledger-chats", props.session.token] })]);
      setDraft(null);
    },
    onError: failed,
  });
  const undo = useMutation({
    mutationFn: (mutation: MemoryMutation) => mau.undoAgentMemoryMutation(agent.id, mutation.id),
    onSettled: () => Promise.all([queries.invalidateQueries({ queryKey: ["agent-memory", agent.id] }), queries.invalidateQueries({ queryKey: ["agent-memory-mutations", agent.id] })]),
    onError: failed,
  });
  const lifecycle = useMutation({
    mutationFn: (action: EnvironmentAction) =>
      mau.environmentAction(agent.id, action),
    onSuccess: refresh,
    onError: failed,
  });
  const configure = useMutation({
    mutationFn: (profileId: string) =>
      mau.createEnvironment(agent.id, profileId),
    onSuccess: refresh,
    onError: failed,
  });
  const remove = useMutation({
    mutationFn: () => mau.deleteAgent(agent.id),
    onSuccess: () => {
      toast({ kind: "success", title: t("agents.deleted", { name: agent.name }) });
      return Promise.all([refresh(), queries.invalidateQueries({ queryKey: ["ledger-chats", props.session.token] })]);
    },
    onError: failed,
  });
  // Dismissing puts the partner away with everything it has; restoring brings it back to the list.
  const dismissed = !!props.summary.dismissed;
  const archive = useMutation({
    mutationFn: (action: "dismiss" | "restore") => action === "dismiss" ? mau.dismissAgent(agent.id) : mau.restoreAgent(agent.id),
    onSuccess: (_summary, action) => {
      toast({ kind: "success", title: t(action === "dismiss" ? "partners.dismissed" : "partners.restored", { name: agent.name }),
        ...(action === "dismiss" ? { action: { label: t("common.undo"), onClick: () => archive.mutate("restore") } } : {}) });
      return refresh();
    },
    onError: failed,
  });
  const selectModel = useMutation({
    mutationFn: (change: ModelSettings["selection"]) => mau.selectModelSettings(agent.id, change),
    onSuccess: (view) => queries.setQueryData(["model-settings", agent.id], view),
    onError: failed,
  });
  const liveModes = useQuery({
    ...backgroundRead,
    queryKey: ["permission-modes", agent.id], queryFn: () => mau.permissionModes(agent.id), enabled: tab === "config" && !external,
  });
  const availableModes = liveModes.data?.[kernel ?? ""] ?? [];
  const permissionMode: PermissionMode = props.summary.permissionMode ?? props.partner?.permissionMode ?? "default";
  // The figure is shown at once and kept with the partner; a choice that was not kept goes back to the one before.
  const chooseFigure = useMutation({
    mutationFn: (figure: string) => { choosePixelAvatar(agent.id, figure); return mau.editAgent(agent.id, { figure }); },
    onSuccess: (_updated, figure) => { queries.setQueryData<AgentSummary[]>(["agents", props.session.owner], (list) =>
      list?.map((item) => item.agent.id === agent.id ? { ...item, figure } : item)); },
    onError: (error) => { choosePixelAvatar(agent.id, props.summary.figure ?? undefined); failed(error); },
  });
  const setPermission = useMutation({
    mutationFn: (mode: PermissionMode) => mau.editAgent(agent.id, { permissionMode: mode }),
    onSuccess: (updated, mode) => {
      if (!updated) return;
      queries.setQueryData<AgentSummary[]>(["agents", props.session.owner], (list) =>
        list?.map((item) => item.agent.id === agent.id ? { ...item, permissionMode: mode } : item));
      queries.setQueryData<PartnerView[]>(["partners", props.session.owner], (list) =>
        list?.map((item) => item.id === agent.id ? { ...item, permissionMode: mode } : item));
      toast({ kind: "success", title: t("permission.updated", { mode: permissionLabel(t, mode, kernel) }) });
      void refresh();
    },
    onError: failed,
  });
  const local = !external && environment?.execution === "native";
  const [login, setLogin] = useState<KernelInfo>();
  const recheckKernels = useRef(true);
  const availableKernels = useQuery({
    queryKey: ["agent-kernels", agent.id], enabled: tab === "config" && local,
    queryFn: () => {
      const refresh = recheckKernels.current;
      recheckKernels.current = false;
      return mau.kernels(agent.id, refresh);
    },
    refetchInterval: q => q.state.data?.kernels.some(k => k.auth === "checking") ? 3000 : false,
  });
  const changeKernel = useMutation({
    mutationFn: (target:string) => mau.switchKernel(agent.id,target),
    onSuccess: async result => {
      toast({ kind:"success", title: result.permissionReset
        ? (zh ? "已切换内核，权限已回落到默认（按需询问）" : "Kernel changed. Permissions reset to Ask when needed.")
        : (zh ? "已切换内核" : "Kernel changed") });
      await Promise.all([refresh(), ...["model-settings","permission-modes","agent-kernels","onboarding"].map(key =>
        queries.invalidateQueries({queryKey:[key]}))]);
    },
    onError: error => {
      if (error instanceof ApiError && error.code === "kernel_switch_busy")
        toast({kind:"error", title:zh ? "伙伴还有任务或待处理的请求，请空闲后再切换" : "Finish pending work and requests before switching."});
      else failed(error);
      void availableKernels.refetch();
    },
  });
  const confirmKernel = async (target:string) => {
    if (target === kernel) return;
    const result = await confirm({
      title: zh ? "切换到 " + target + "？" : "Switch to " + target + "?",
      body: zh ? "聊天记录保留，主对话和已有话题下次发言将以新内核开启新上下文。模型恢复默认值。若新内核不支持当前权限，将恢复按需询问。" :
        "Chat history stays. Your next message in the main chat or an existing thread starts a new context with the new kernel. The model resets to its default. Unsupported permissions reset to Ask when needed.",
      confirmLabel: zh ? "确认切换" : "Switch kernel",
    });
    if (result === "primary") changeKernel.mutate(target);
  };
  const { refetch: refetchKernels, isEnabled: kernelsEnabled } = availableKernels;
  useEffect(() => {
    if (!kernelsEnabled) return;
    const resume = () => {
      recheckKernels.current = true;
      void refetchKernels();
    };
    window.addEventListener("focus", resume);
    return () => window.removeEventListener("focus", resume);
  }, [kernelsEnabled, refetchKernels]);
  const kernelOptions = (availableKernels.data?.kernels ?? []).map(item => {
    const option = { value: item.kernel, label: item.kernel };
    const checking = item.auth === "checking";
    if (item.installed && (item.auth === "authenticated" || (checking && item.kernel === kernel)))
      return option;
    const info = starterKernels[item.kernel as KernelId];
    if (checking || !info || (!item.installed && !item.installCommand))
      return { ...option, disabled: true, trailing: checking ? (zh ? "检测中" : "Checking") :
        item.installed ? (zh ? "无法验证" : "Unverified") : (zh ? "未安装" : "Not installed") };
    return { ...option, trailing: item.installed ? (zh ? "去登录 ↗" : "Sign in ↗") : (zh ? "去安装 ↗" : "Install ↗"),
      onAction: () => setLogin({ ...info, status: !item.installed ? "missing" : item.auth === "unauthenticated" ? "signedOut" :
        item.auth === "timeout" ? "timeout" : "unknown", ...(item.installCommand ? { installCommand: item.installCommand } : {}) }) };
  });
  const ready = kernelOptions.filter(option => !("trailing" in option));
  const pendingKernels = kernelOptions.filter(option => "trailing" in option);
  const groupedKernels = [...ready, ...pendingKernels.map((option, i) => ({ ...option, divided: i === 0 && ready.length > 0 }))];
  const checks = useMutation({
    mutationFn: () => router.check(agent.id),
    onError: failed,
  });
  // Model, effort and speed apply to the partner's following turns. They are the kernel's own menu; without one they are read-only.
  const modelRows = () => {
    const view = models.data, modelTitle = zh ? "模型" : "Model", effortTitle = zh ? "思考强度" : "Reasoning effort";
    if (!view?.models.length) return <ListRow title={modelTitle} subtitle={models.isPending ? "…" : zh ? "无法读取可选模型" : "Model list unavailable"} trailing={<span className="mau-profile-value">{view?.defaultModel ?? "—"}</span>} />;
    const chosen = view.models.find((option) => option.id === (view.selection.model ?? view.defaultModel));
    const efforts = chosen?.efforts ?? view.efforts, standard = zh ? "默认" : "Default";
    const speedTitle = zh ? "生成速度" : "Generation speed";
    const pick = (model: string) => selectModel.mutate({ model });
    return <>
      <ListRow title={modelTitle} subtitle={view.unavailable ? (zh ? "已保存的选项当前不可用，请重新选择 " : "Saved options unavailable. Choose again ") + Object.values(view.unavailable).join(" · ") : undefined} trailing={<SelectMenu label={modelTitle} disabled={selectModel.isPending || changeKernel.isPending} value={view.selection.model ?? null}
        placeholder={view.defaultModel ? view.models.find(option => option.id === view.defaultModel)?.label ?? view.defaultModel : standard}
        options={view.models.map(option => ({ value: option.id, label: option.label }))}
        onChange={pick} />} />
      {efforts.length ? <ListRow title={effortTitle} trailing={<SelectMenu label={effortTitle} disabled={selectModel.isPending || changeKernel.isPending} value={view.selection.effort ?? null} placeholder={standard}
        options={efforts.map(value => ({ value, label: effortLabel(value, zh) }))}
        onChange={value => selectModel.mutate({ effort: value })} />} /> : null}
      {chosen?.speeds?.length ? <ListRow title={speedTitle} trailing={<SelectMenu label={speedTitle} disabled={selectModel.isPending || changeKernel.isPending}
        value={view.selection.speed ?? chosen.defaultSpeed ?? null} placeholder={standard}
        options={chosen.speeds.map(({ id }) => ({ value: id, label: speedNames[id]?.[zh ? 0 : 1] ?? id,
          description: id === "fast" || id === "ultrafast" ? (zh ? "可能消耗更多额度" : "May use more quota") : undefined }))}
        onChange={speed => selectModel.mutate({ speed })} />} /> : null}
    </>;
  };
  const profiles = options.data?.environments ?? [];
  const profile = profiles.find((p) => p.id === environment?.profileId);
  const state = environment?.state ?? "unconfigured";
  const busy =
    !!environment?.busy || lifecycle.isPending || configure.isPending;
  const latest = (jobs.data ?? []).filter(
    (job, index, all) =>
      !all.slice(index + 1).some((next) => next.kind === job.kind),
  );
  const pending = latest.filter(
    (job) =>
      !connections.some((connection) => connection.kind === job.kind) &&
      ((job.state === "failed" && job.recovery) ||
        (!["ready", "failed"].includes(job.state) &&
          Date.parse(job.expiresAt) > Date.now())),
  );

  // An environment other partners run in stays, and so does its partner: say who they are instead of asking to confirm.
  const sharedRefusal = () => failed(new ApiError("environment_shared_by_partners", 409, { partners: sharers }));
  const destroy = async () => {
    if (sharers.length) return sharedRefusal();
    const result = await confirm({
      title: t("env.destroyTitle", { name: agent.name }),
      body: t(environment?.execution === "native" ? "env.destroyNativeBody" : "env.destroyBody"),
      confirmLabel: t("env.destroy"),
      danger: true,
    });
    if (result === "primary") lifecycle.mutate("destroy");
  };
  const deleteAgent = async () => {
    if (sharers.length) return sharedRefusal();
    const result = await confirm({
      title: t("agents.deleteTitle", { name: agent.name }),
      body: t(host ? "agents.deleteSharedBody" : environment?.execution === "native" ? "agents.deleteNativeBody" : "agents.deleteBody"),
      confirmLabel: t("agents.delete"),
      danger: true,
    });
    if (result === "primary") remove.mutate();
  };

  const dismiss = async () => {
    const result = await confirm({
      title: t("partners.dismissTitle", { name: agent.name }),
      body: t("partners.dismissBody"),
      confirmLabel: t("partners.dismissConfirm"),
    });
    if (result === "primary") archive.mutate("dismiss");
  };

  const icon = (name: "ops" | "chat" | "extensions" | "copy" | "settings") => <ProductIcon name={name} size={18} />;
  // Another partner named on the profile: its figure and name, which open its profile. One that is no longer there is text.
  const partnerValue = (name: string, id: string | undefined) => id
    ? <TextButton tone="neutral" className="mau-profile-partner" onClick={() => props.onPartner(id)}>
        <PartnerAvatar seed={id} fallbackName={name} size={20} animated={false} />{name}
      </TextButton>
    : <span className="mau-profile-value">{name}</span>;
  const others = (mutations.data ?? []).filter((mutation) => mutation.origin !== "owner");
  const recent = others.filter((mutation) => mutation.unseen || fresh.includes(mutation.id));
  const source = (mutation: MemoryMutation) => mutation.source?.partners.length ? t(`memory.source.${mutation.source.kind}`, { names: mutation.source.partners.map(({ name }) => name).join(t("list.separator")) })
    : t("memory.source.delegation");
  const mutationRow = (mutation: MemoryMutation) => <ListRow key={mutation.id} className="mau-memory-change" ariaLabel={source(mutation)}
    onClick={() => setExpanded(expanded === mutation.id ? undefined : mutation.id)}
    title={<span className="mau-memory-change-text" data-expanded={expanded === mutation.id}>{mutation.changes.flatMap((change) => change.action === "replace"
      ? [["remove", change.before], ["add", change.after]] as const : [[change.action, change.text]] as const)
      .map(([action, text], index) => <span key={index} data-action={action}>{action === "add" ? "+ " : "− "}{text}</span>)}</span>}
    subtitle={`${source(mutation)} · ${new Date(mutation.at).toLocaleString(language, { dateStyle: "short", timeStyle: "short" })}`}
    trailing={mutation.undoneAt ? <StatusLine>{t("memory.undone")}</StatusLine>
      : <TextButton disabled={undo.isPending} onClick={() => undo.mutate(mutation)}>{t("common.undo")}</TextButton>} />;
  const sharedRow = host ? <ListRow title={t("env.shared")} trailing={partnerValue(host.name, host.id)} /> : null;
  const recruiter = props.partner?.recruitedBy;
  const recruitedRow = recruiter
    ? <ListRow title={t("partners.recruitedBy")} trailing={partnerValue(recruiter.name, named([recruiter.id])[0]?.id)} />
    : null;
  return (
    <>
      <div className="mau-profile">
        <DetailHero icon={<FigureChoice id={agent.id} name={agent.name} dismissed={dismissed} label={zh ? "换头像" : "Change figure"} onChoose={(figure) => chooseFigure.mutate(figure)} />}
          title={agent.name} subtitle={duty} expandable={{ expand: t("duty.expand"), collapse: t("duty.collapse") }} />
        {dismissed ? <div className="mau-profile-state"><StatusLine>{t("partners.dismissedState")}</StatusLine></div> : null}
        <SegmentedControl<Tab> display="icon" className="mau-profile-tabs" label={zh ? "伙伴资料分类" : "Profile sections"} value={tab} onChange={setTab}
          options={[
            { value: "status", label: zh ? "状态" : "Status", icon: icon("ops") },
            { value: "channels", label: t("channels.title"), icon: icon("chat") },
            ...(external ? [] : [{ value: "abilities" as const, label: zh ? "能力" : "Capabilities", icon: icon("extensions") },
              { value: "documents" as const, label: zh ? "文档" : "Documents", icon: icon("copy") }]),
            { value: "config", label: zh ? "配置" : "Configuration", icon: icon("settings"), divided: true },
          ]} />
        {tab === "status" ? (
          <>
            {external ? <DeviceSection session={props.session} summary={props.summary} onChanged={refresh} onFailed={failed} /> : <SettingsSection title={t("env.title")}>
              <ListRow
                title={t("env.state")}
                {...(state === "sleeping" ? { subtitle: t("env.sleepingHint") } : state === "paused" ? { subtitle: t("env.pausedHint") } : {})}
                trailing={<StatusLine tone={lineTone[stateTone(environment)]}>{t(`state.${state}`)}</StatusLine>}
              />
              {environment?.error ? <ListRow muted title={errorMessage(t, environment.error)} /> : null}
              {sharedRow}
              {recruitedRow}
              {availableActions(environment).map((action) => (
                <ListRow key={action} tone="action" disabled={busy} title={t(actionLabel[action])} onClick={() => lifecycle.mutate(action)} />
              ))}
              {state === "unconfigured" ? profiles.map((p) => (
                <ListRow key={p.id} tone="action" disabled={busy} title={`${t("env.configure")} · ${p.label}`} onClick={() => configure.mutate(p.id)} />
              )) : null}
            </SettingsSection>}
            {sharers.length ? (
              <SettingsSection title={t("env.sharedBy")}>
                {sharers.map(({ id, name }) => (
                  <ListRow key={id} icon={<PartnerAvatar seed={id} fallbackName={name} size={32} />} title={name} onClick={() => props.onPartner(id)} />
                ))}
              </SettingsSection>
            ) : null}
            {!external && <PartnerSchedules session={props.session} agentId={agent.id} />}
            <SettingsSection title={t("check.title")}
              action={<TextButton disabled={checks.isPending} onClick={() => checks.mutate()}>{t("check.run")}</TextButton>}>
              {checks.data ? checks.data.map((check, index) => (
                <ListRow
                  key={`${check.kind}:${check.connectionId ?? index}`}
                  title={check.kind === "host" ? t("check.host") : check.kind === "connections" ? t("channels.title") : isChannel(check.kind) ? t(`channel.${check.kind}`) : check.kind}
                  {...(check.detail ? { subtitle: check.detail } : {})}
                  trailing={<StatusLine tone={checkTone[check.status] ?? "neutral"}>{t(`check.${check.status}`)}</StatusLine>}
                />
              )) : <ListRow muted title={zh ? "还没有运行过自检" : "No checks run yet"} />}
            </SettingsSection>
          </>
        ) : tab === "channels" ? (
          <SettingsSection title={t("channels.title")} action={<TextButton onClick={() => setConnecting({})}>{t("channels.connect")}</TextButton>}>
            {connections.length || pending.length ? null : <ListRow muted title={t("channels.empty")} />}
            {connections.map((connection) => (
              <ListRow key={connection.id} icon={<AppMark id={connection.kind} />} title={t(`channel.${connection.kind}`)}
                trailing={<StatusLine tone="success">{zh ? "已连接" : "Connected"}</StatusLine>} />
            ))}
            {pending.map((job) => (
              <ListRow key={job.id} icon={<AppMark id={job.kind} />} title={t(`channel.${job.kind}`)} subtitle={t(`job.${job.state}`)}
                trailing={<TextButton onClick={() => setConnecting({ job })}>{t("channels.resume")}</TextButton>} />
            ))}
          </SettingsSection>
        ) : tab === "abilities" ? (
          <SettingsSection title={zh ? "连接器" : "Connectors"}
            action={<TextButton onClick={() => openSettings({ section: "connectors" })}>{zh ? "管理" : "Manage"}</TextButton>}>
            {!accounts.data ? <ListRow muted title="…" />
              : usable.length ? usable.map((account) => {
                const product = productFor(productIdFor(account), usable);
                return <ListRow key={account.id} icon={<AppMark id={productIdFor(account)} />}
                  title={product ? (zh ? product.name : product.en ?? product.name) : account.label}
                  subtitle={account.account?.email ?? (account.kind === "gmail" || account.kind === "netease" ? account.label : undefined)}
                  trailing={accountStatus(account)} />;
              })
              : <ListRow muted title={zh ? "还没有可用的连接器" : "No connectors yet"} />}
          </SettingsSection>
        ) : tab === "documents" ? (
          <>
          <SettingsSection title={zh ? "文档" : "Documents"}>
            {partnerDocuments.map((name) => {
              const file = isMemory(name) ? memory.data : undefined;
              return <ListRow key={name} icon={<span className="mau-settings-glyph">{icon("copy")}</span>} title={name} ariaLabel={name}
                onClick={() => props.onDocument?.(props.document === name ? undefined : name)}
                trailing={<span className="mau-profile-value">{!isMemory(name) ? (zh ? "只读" : "Read-only") : file ? `${file.usage.used} / ${file.usage.limit}` : ""}</span>} />;
            })}
          </SettingsSection>
          {others.length ? <SettingsSection title={t("memory.changes.title")}
            action={others.length > recent.length ? <TextButton onClick={() => setOlder(!older)}>{t(older ? "memory.changes.collapse" : "memory.changes.older")}</TextButton> : undefined}>
            {(older ? others : recent).map(mutationRow)}
            {older || recent.length ? null : <ListRow muted title={t("memory.changes.none")} />}
          </SettingsSection> : null}
          </>
        ) : (
          <>
            <SettingsSection title={zh ? "伙伴资料" : "Partner profile"}>
              {draft ? <form className="mau-profile-edit" onSubmit={event => { event.preventDefault(); if (canSave && !edit.isPending) edit.mutate(); }}>
                <label>{zh ? "名称" : "Name"}<input autoFocus required aria-invalid={!validName} value={nameText} disabled={edit.isPending}
                  onChange={event => setDraft({ ...draft, name: event.target.value })} />
                  {!validName && <small>{t("create.nameHint")}</small>}</label>
                <label>{zh ? "描述" : "Description"}<input maxLength={200} value={dutyText} disabled={edit.isPending}
                  onChange={event => setDraft({ ...draft, duty: event.target.value })} /></label>
                <div><button type="submit" disabled={edit.isPending || !canSave}>{zh ? "保存" : "Save"}</button>
                  <button type="button" disabled={edit.isPending} onClick={() => setDraft(null)}>{zh ? "取消" : "Cancel"}</button></div>
              </form> : <ListRow tone="action" title={zh ? "编辑名称和描述" : "Edit name and description"} onClick={() => setDraft({})} />}
            </SettingsSection>
            <SettingsSection title={zh ? "运行方式" : "Runtime"}>
              <ListRow title={zh ? "内核" : "Kernel"}
                trailing={local ? <SelectMenu label={zh ? "内核" : "Kernel"} value={kernel ?? null}
                  disabled={!kernelOptions.length || changeKernel.isPending || setPermission.isPending || selectModel.isPending}
                  singleLine options={groupedKernels} placeholder={kernel ?? "—"} onChange={value => void confirmKernel(value)} />
                  : <span className="mau-profile-value">{kernel ?? "—"}</span>} />
              {local && <KernelLoginDialog kernel={login}
                onRun={login && availableKernels.data?.canOpenTerminal
                  ? () => mau.openKernelTerminal(login.id, login.status === "missing") : undefined}
                onClose={() => { setLogin(undefined); recheckKernels.current = true; void refetchKernels(); }} />}
              {external ? null : modelRows()}
              {external ? null : (
                <ListRow
                  title={t("permission.title")}
                  trailing={
                    <SelectMenu
                      label={t("permission.title")}
                      disabled={changeKernel.isPending || setPermission.isPending || !liveModes.isSuccess || liveModes.fetchStatus !== "idle"}
                      value={availableModes.some(mode => mode === permissionMode) ? permissionMode : null}
                      placeholder={!liveModes.data ? "…" : permissionMode !== "default" && !availableModes.includes(permissionMode) ? t("permission.unavailable") : permissionLabel(t, permissionMode, kernel)}
                      readOnly={!availableModes.length && permissionMode === "default"}
                      options={permissionOptions(t, availableModes.length ? availableModes : ["default"], kernel)}
                      onChange={(value) => {
                        const mode = value as PermissionMode;
                        if (liveModes.isSuccess && liveModes.fetchStatus === "idle" && mode !== permissionMode && !setPermission.isPending) setPermission.mutate(mode);
                      }}
                    />
                  }
                />
              )}
              {external ? null : sharedRow ?? <ListRow title={t("env.profile")} trailing={<span className="mau-profile-value">{profile?.label ?? "—"}</span>} />}
            </SettingsSection>
            {external && <FileTransferSection key={agent.id} session={props.session} agentId={agent.id} onError={failed} />}
            <SettingsSection>
              {dismissed
                ? <ListRow tone="action" disabled={archive.isPending} title={t("partners.restore")} onClick={() => archive.mutate("restore")} />
                : <ListRow tone="action" disabled={archive.isPending} title={t("partners.dismiss")} onClick={() => void dismiss()} />}
              {canDestroy(environment) ? <ListRow tone="danger" disabled={busy} title={t("env.destroy")} onClick={() => void destroy()} /> : null}
              <ListRow tone="danger" disabled={busy || remove.isPending} title={remove.isPending ? t("agents.deleting") : t("agents.delete")} onClick={() => void deleteAgent()} />
            </SettingsSection>
          </>
        )}
      </div>
      {connecting ? (
        <ConnectChannelDialog
          session={props.session}
          summary={props.summary}
          {...(connecting.job ? { job: connecting.job } : {})}
          onClose={() => {
            setConnecting(null);
            void jobs.refetch();
          }}
          onConnected={() => {
            void jobs.refetch();
            void refresh();
          }}
        />
      ) : null}
    </>
  );
}

/**
 * A partner's figure at the head of its profile. A press on it opens the figures there are, and the one chosen is
 * the partner's from then on, wherever it is drawn.
 */
function FigureChoice({ id, name, dismissed, label, onChoose }: { id: string; name: string; dismissed: boolean; label: string; onChoose(figure: string): void }) {
  const [open, setOpen] = useState(false), pixel = usePartnerAvatarAppearance() === "pixel";
  const figure = <PartnerAvatar seed={id} fallbackName={name} size={72} {...(dismissed ? { state: "offline" as const } : {})} />;
  if (!pixel || dismissed) return figure;
  const current = pixelAvatarFor(id).id;
  return (
    <MotionMenu open={open} onOpenChange={setOpen} side="bottom" align="center" ariaLabel={label}
      trigger={<button type="button" className="mau-figure-button" data-figure-choice aria-label={label} title={label}>{figure}</button>}>
      <div className="mau-figures">
        {PIXEL_AVATAR_FIGURES.map((item) => (
          <MotionMenuItem key={item.id} className="mau-figure" aria-current={item.id === current ? "true" : undefined}
            onClick={() => onChoose(item.id)}>
            <PixelAvatar seed={id} figure={item.id} size={36} animated={false} />
          </MotionMenuItem>
        ))}
      </div>
    </MotionMenu>
  );
}
