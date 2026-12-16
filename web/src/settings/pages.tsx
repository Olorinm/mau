import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ListRow, PartnerAvatar, ProductIcon, SelectMenu, SettingsPage, SettingsSection, TextButton, useConfirm, useToast } from "@olorinm/agent-ui/app";
import { mauApi, type AgentSummary } from "../api/client";
import { ApiError } from "../api/http";
import { ledgerApi, newIdempotencyKey, type ChatSummary } from "../api/ledger";
import type { Session } from "../api/session";
import { errorMessage, failureMessage, useI18n, type Language } from "../i18n";
import { useThemePreference } from "../theme";
import { useAvatarAppearance } from "../avatar";
import { privacyPolicyUrl } from "./connectors";
import { PurgeChatDialog } from "../screens/purge-chat-dialog";

import { UpdateSettings } from "./updates";
import { closeSettings } from "./route";
import { Schedules } from "./schedules";
import { refreshPreferences, usePreferenceState, resetPreferences, setPreference, usePreferences, type Preferences } from "./preferences";

function PreferenceNotice() {
  const {language} = useI18n(), zh = language === "zh-CN";
  const error = usePreferenceState() === "error";
  return <SettingsSection><ListRow title={error ? zh ? "偏好读取失败" : "Could not load preferences" : "…"}
    trailing={error && <TextButton onClick={() => void refreshPreferences()}>{zh ? "重试" : "Retry"}</TextButton>} /></SettingsSection>;
}

/** 通用: language, how the console looks and reads, and the way back into the team introduction. */
export function GeneralPage({ session }: { session: Session }) {
  const { language, setLanguage } = useI18n(), zh = language === "zh-CN";
  const [theme, setTheme] = useThemePreference();
  const [avatar, setAvatar] = useAvatarAppearance();
  const preferences = usePreferences(), ready = usePreferenceState() === "ready";
  return <SettingsPage title={zh ? "通用" : "General"}>
    <SettingsSection>
      <ListRow title={zh ? "语言" : "Language"} trailing={<SelectMenu label={zh ? "语言" : "Language"} value={language}
        options={[{ value: "zh-CN", label: "简体中文" }, { value: "en", label: "English" }]} onChange={(value) => setLanguage(value as Language)} />} />
      <ListRow title={zh ? "外观" : "Appearance"} trailing={<SelectMenu label={zh ? "外观" : "Appearance"} value={theme}
        options={[{ value: "system", label: zh ? "跟随系统" : "System" }, { value: "light", label: zh ? "浅色" : "Light" }, { value: "dark", label: zh ? "深色" : "Dark" }]}
        onChange={setTheme} />} />
      <ListRow title={zh ? "伙伴头像" : "Partner avatars"} trailing={<SelectMenu label={zh ? "伙伴头像" : "Partner avatars"} value={avatar}
        options={[{ value: "pixel", label: zh ? "像素小动物" : "Pixel animals" }, { value: "illustrated", label: zh ? "插画" : "Illustrated" }]}
        onChange={setAvatar} />} />
    </SettingsSection>
    {!ready ? <PreferenceNotice /> : <SettingsSection title={zh ? "阅读" : "Reading"}>
      <ListRow title={zh ? "对话字号" : "Conversation text size"}
        trailing={<SelectMenu label={zh ? "对话字号" : "Conversation text size"} value={preferences["ui.fontSize"]}
          options={[{ value: "small", label: zh ? "小" : "Small" }, { value: "standard", label: zh ? "标准" : "Standard" }, { value: "large", label: zh ? "大" : "Large" }]}
          onChange={(value) => setPreference("ui.fontSize", value)} />} />
      <ListRow title={zh ? "消息宽度" : "Message width"}
        subtitle={zh ? "只改变对话一栏的宽度，会话列表不变。" : "Changes the conversation column only; the list keeps its width."}
        trailing={<SelectMenu label={zh ? "消息宽度" : "Message width"} value={preferences["ui.readingWidth"]}
          options={[{ value: "standard", label: zh ? "标准" : "Standard" }, { value: "wide", label: zh ? "宽屏" : "Wide" }]}
          onChange={(value) => setPreference("ui.readingWidth", value)} />} />
    </SettingsSection>}
    {!session.edge && <UpdateSettings session={session} />}
    <SettingsSection>
      <ListRow title={zh ? "团队引导" : "Team introduction"}
        subtitle={zh ? "回到与 Leader 的第一次对话，再走一遍分工与 /discuss。" : "Back to the first conversation with the Leader: delegation, then /discuss."}
        trailing={<TextButton onClick={() => { closeSettings(); window.dispatchEvent(new Event("mau:replay")); }}>{zh ? "重新体验" : "Replay"}</TextButton>} />
    </SettingsSection>
  </SettingsPage>;
}

/**
 * 对话与协作: the thresholds and defaults the product itself keeps. How a partner should behave (when to open a
 * thread, how to write) is said to the partner, not set here.
 */
export function CollaborationPage({session}: {session: Session}) {
  const agents = useQuery({ queryKey: ["agents", session.owner], queryFn: () => mauApi(session.token).agents(), refetchInterval: 15000 });
  const missing = agents.data?.filter(agent => !agent.dismissed && !agent.contextReported).map(agent => agent.agent.name);
  const { language, t } = useI18n(), zh = language === "zh-CN";
  const preferences = usePreferences(), ready = usePreferenceState() === "ready";
  const confirm = useConfirm();
  const select = <K extends keyof Preferences>(key: K, label: string, options: ReadonlyArray<{ value: Preferences[K] & string; label: string; description?: string }>,
    onChange: (value: Preferences[K] & string) => void = (value) => setPreference(key, value)) =>
    <SelectMenu label={label} value={preferences[key] as Preferences[K] & string} options={options} onChange={onChange} />;
  // Skipping approvals for every partner made from now on is the one choice here that is confirmed: it cannot be made from the command line at all.
  const setPermission = async (mode: Preferences["partners.defaultPermissionMode"]) => {
    if (mode === "bypass") {
      const answer = await confirm({
        title: zh ? "新建的伙伴默认跳过审批？" : "Skip approvals for new partners by default?",
        body: zh ? "之后新建的伙伴执行命令、改动文件时不再询问你。在本机模式下，它们直接使用这台电脑上你的账号和文件。已有伙伴不受影响。"
          : "Partners created from now on run commands and change files without asking. In native mode they act with your accounts and files on this computer. Existing partners are not changed.",
        confirmLabel: zh ? "默认跳过审批" : "Skip by default", danger: true,
      });
      if (answer !== "primary") return;
    }
    setPreference("partners.defaultPermissionMode", mode);
  };
  const autoRotate = zh ? "空闲后自动换用新上下文" : "Fresh context after idle";
  const ownerThreads = zh ? "我参与的话题" : "Threads I take part in";
  const delegatedThreads = zh ? "伙伴之间派单的话题" : "Threads partners hand to each other";
  const permission = zh ? "新建伙伴默认权限" : "Default permission for new partners";
  return <SettingsPage title={zh ? "对话与协作" : "Conversations"}>
    {!ready ? <PreferenceNotice /> : <>
    <SettingsSection title={zh ? "上下文" : "Context"}>
      <ListRow title={autoRotate}
        subtitle={zh ? "对话又长又久未活动时，下一条消息从新的上下文开始；聊天记录和记忆都保留。" : "When a conversation is long and has gone quiet, the next message starts a fresh context. History and memory are kept."}
        trailing={select("session.autoRotate", autoRotate, [
          { value: "saving", label: zh ? "节省" : "Saving", description: zh ? "超过 100K 且空闲 4 小时" : "Over 100K and idle 4 hours" },
          { value: "balanced", label: zh ? "平衡" : "Balanced", description: zh ? "超过 200K 且空闲 12 小时" : "Over 200K and idle 12 hours" },
          { value: "long", label: zh ? "延长" : "Long", description: zh ? "超过 400K 且空闲 24 小时" : "Over 400K and idle 24 hours" },
          { value: "off", label: zh ? "关闭" : "Off", description: zh ? "只在你输入 /new 时更换" : "Only when you send /new" },
        ])} />
      {agents.isError ? <ListRow title={zh ? "上下文状态读取失败" : "Could not load context status"} /> : !!missing?.length && preferences["session.autoRotate"] !== "off" &&
        <ListRow title={zh ? "当前未上报上下文大小，自动换窗暂不触发" : "No context size reported yet. Automatic rotation is inactive."} subtitle={missing.join(" · ")} />}
    </SettingsSection>
    <SettingsSection title={zh ? "侧栏话题" : "Threads in the sidebar"}
      note={zh ? "收起的话题没有删除：在伙伴的对话里随时能翻到，有新回复时会回到侧栏。" : "A thread that is put away is not deleted: it stays in the partner's conversation, and comes back when it has a new reply."}>
      <ListRow title={ownerThreads}
        subtitle={zh ? "你发起或回复过的话题，以及 Leader 为你开的话题。" : "Threads you opened or wrote in, and the ones the Leader opened for you."}
        trailing={select("threads.autoHideOwnerAfter", ownerThreads, [
          { value: "2h", label: zh ? "2 小时后收起" : "After 2 hours" },
          { value: "24h", label: zh ? "24 小时后收起" : "After 24 hours" },
          { value: "7d", label: zh ? "7 天后收起" : "After 7 days" },
        ])} />
      <ListRow title={delegatedThreads}
        subtitle={zh ? "伙伴把子任务交给另一个伙伴时开的话题，你通常只需要看结果。" : "Opened when one partner hands a subtask to another; you usually only need the result."}
        trailing={select("threads.autoHideDelegatedAfter", delegatedThreads, [
          { value: "immediate", label: zh ? "完成后即收起" : "When it is done" },
          { value: "2h", label: zh ? "2 小时后收起" : "After 2 hours" },
          { value: "24h", label: zh ? "24 小时后收起" : "After 24 hours" },
        ])} />
    </SettingsSection>
    <SettingsSection title={zh ? "伙伴" : "Partners"}
      note={preferences["partners.defaultPermissionMode"] === "bypass"
        ? <span className="mau-settings-warning">{zh ? "新建的伙伴将不经询问执行命令和改动文件。只在你信任的环境里这样设置。" : "New partners will run commands and change files without asking. Use this only in an environment you trust."}</span>
        : (zh ? "只影响之后新建的伙伴；每个伙伴的权限仍可在它的资料里单独调整。" : "Applies to partners created from now on; each partner's own mode can still be changed in its profile.")}>
      <ListRow title={permission}
        trailing={select("partners.defaultPermissionMode", permission, [
          { value: "default", label: t("permission.default"), description: zh ? "按运行环境自己的策略询问" : "Asks as the environment's own policy says" },
          { value: "ask", label: t("permission.ask"), description: zh ? "内核按自己的规则决定何时询问，连接器另有权限设置" : "The kernel decides when to ask. Connector permissions are separate." },
          { value: "auto", label: t("permission.auto"), description: zh ? "安全的操作自动放行，其余询问" : "Safe operations pass; the rest ask" },
          { value: "bypass", label: t("permission.bypass"), description: zh ? "跳过受支持的内核审批，连接器权限不变" : "Skip supported kernel approvals. Connector permissions stay the same." },
        ], (mode) => void setPermission(mode))} />
    </SettingsSection>
    <div className="mau-settings-end">
      <TextButton tone="neutral" onClick={() => resetPreferences(["session.autoRotate", "threads.autoHideOwnerAfter", "threads.autoHideDelegatedAfter", "partners.defaultPermissionMode"])}>{zh ? "恢复默认" : "Restore defaults"}</TextButton>
    </div></>}
    <Schedules session={session} />
  </SettingsPage>;
}

export function DismissedPartnersPage({ session }: { session: Session }) {
  const { t, language } = useI18n();
  const { toast } = useToast();
  const queries = useQueryClient();
  const api = mauApi(session.token);
  const queryKey = ["agents", session.owner];
  const agents = useQuery({ queryKey, queryFn: () => api.agents(), retry: false });
  const subtitle = ({ duty, dismissed }: AgentSummary) => {
    const date = dismissed ? new Date(dismissed) : undefined;
    const when = date && Number.isFinite(date.getTime()) ? t("partners.dismissedDate", {
      date: date.toLocaleDateString(language, { month: "short", day: "numeric" }),
    }) : undefined;
    if (!duty && !when) return undefined;
    return <span className="mau-dismissed-detail">
      {duty && <span title={duty}>{duty}</span>}{when && <span>{duty ? " · " : ""}{when}</span>}
    </span>;
  };
  const dismissed = agents.data?.filter(item => item.dismissed);
  const restore = useMutation({
    mutationFn: (id: string) => api.restoreAgent(id),
    onSuccess: (restored) => {
      const { agent } = restored;
      queries.setQueryData<AgentSummary[]>(queryKey, rows => rows?.map(row => row.agent.id === agent.id ? restored : row));
      toast({ kind: "success", title: t("partners.restored", { name: agent.name }) });
      return Promise.all([queries.invalidateQueries({ queryKey }), queries.invalidateQueries({ queryKey: ["partners", session.owner] })]);
    },
    onError: (failed) => { if (!(failed instanceof ApiError && failed.status === 401)) toast({ kind: "error", title: failureMessage(t, failed) }); },
  });
  return <SettingsPage title={t("partners.dismissedTitle")}>
    <p className="agent-settings-section-note">{t("partners.dismissedDescription")}</p>
    <SettingsSection>
      {agents.isPending ? <ListRow muted title={t("common.loading")} />
        : agents.isError ? <ListRow muted title={t("partners.dismissedLoadError")}
          trailing={<TextButton disabled={agents.isFetching} onClick={() => void agents.refetch()}>{t("common.retry")}</TextButton>} />
        : dismissed?.length ? dismissed.map(item => <ListRow key={item.agent.id} title={item.agent.name} subtitle={subtitle(item)}
          icon={<PartnerAvatar seed={item.agent.id} fallbackName={item.agent.name} size={32} state="offline" />}
          trailing={<TextButton disabled={restore.isPending} aria-label={`${t("partners.restoreShort")} · ${item.agent.name}`}
            onClick={() => restore.mutate(item.agent.id)}>{t("partners.restoreShort")}</TextButton>} />)
        : <ListRow muted title={t("partners.dismissedEmpty")} subtitle={t("partners.dismissedEmptyDetail")} />}
    </SettingsSection>
  </SettingsPage>;
}

/** 数据控制: permanently clear a chat's history through Router's ledger purge. There is no export API yet. */
export function DataControlsPage({ session }: { session: Session }) {
  const { language, t } = useI18n(), zh = language === "zh-CN";
  const { toast } = useToast();
  const api = ledgerApi(session.token);
  const chats = useQuery({ queryKey: ["data-control-chats", session.owner], queryFn: ({ signal }) => api.chats(null, signal) });
  const [purging, setPurging] = useState<ChatSummary>();
  const writable = (chats.data?.data ?? []).filter((chat) => !chat.readOnly);
  return <SettingsPage title={zh ? "数据控制" : "Data controls"}>
    <SettingsSection title={zh ? "聊天记录" : "Chat history"}
      note={zh ? "清空会永久删除 Mau 保存的这段对话和搜索记录，并开始新对话。伙伴已经写入的记忆不会被删除。飞书、邮件等外部副本仍会保留。附件引用会移除，无引用的文件满 7 天后可被回收。"
        : "Clear this chat and its search history in Mau permanently and start a new chat. Written memories and copies in other services are kept. Attachment links are removed. Unreferenced files may be collected after seven days."}>
      {chats.isPending ? <ListRow muted title={zh ? "正在读取…" : "Loading…"} />
        : chats.isError ? <ListRow muted title={errorMessage(t, chats.error instanceof ApiError ? chats.error.code : "request_failed")} />
        : writable.length ? writable.map((chat) => <ListRow key={chat.chatId} title={chat.title}
          trailing={<TextButton tone="danger" onClick={() => setPurging(chat)}>{zh ? "清空" : "Clear"}</TextButton>} />)
        : <ListRow muted title={zh ? "还没有聊天记录。" : "No chats yet."} />}
    </SettingsSection>
    <PurgeChatDialog chat={purging} onClose={() => setPurging(undefined)}
      purge={(chatId, cancelActive) => api.purge(chatId, chatId, newIdempotencyKey(), cancelActive)}
      onPurged={(chat) => { toast({ kind: "success", title: zh ? `已清空与 ${chat.title} 的聊天记录` : `Cleared the history with ${chat.title}` }); void chats.refetch(); }} />
  </SettingsPage>;
}

/** 帮助与法律: the public privacy policy and contact. */
export function HelpPage() {
  const { language } = useI18n(), zh = language === "zh-CN";
  const link = (href: string, label: string) => <a className="agent-text-button" href={href} target="_blank" rel="noopener noreferrer">{label}<ProductIcon name="external" size={14} /></a>;
  return <SettingsPage title={zh ? "帮助与法律" : "Help and legal"}>
    <SettingsSection>
      <ListRow title={zh ? "隐私政策" : "Privacy policy"} trailing={link(privacyPolicyUrl, zh ? "查看" : "View")} />
      <ListRow title={zh ? "Mau 网站" : "Mau website"} trailing={link("https://www.openmau.com/", "openmau.com")} />
      <ListRow title={zh ? "联系我们" : "Contact"} trailing={<a className="agent-text-button" href="mailto:hello@openmau.com">hello@openmau.com</a>} />
    </SettingsSection>
  </SettingsPage>;
}
