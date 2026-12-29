import "./upgrade.css";
import { panel } from "./telemetry";
import { useThemePreference } from "./theme";
import { MauMark } from "./mau-mark";
import { UpdateAction } from "./settings/updates";
import { connectPreferences } from "./settings/preferences";
import { Activity, useEffect, useState, useSyncExternalStore } from "react";
import { AlarmClock } from "lucide-react";
import { ScheduledTasks } from "./screens/scheduled-tasks";
import { focusManager, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, PartnerAvatar, PartnerAvatarAppearanceProvider, useCompactLayout, useToast } from "@olorinm/agent-ui/app";
import { useAvatarAppearance } from "./avatar";
import { mauApi } from "./api/client";
import { MiniAppScreen } from "./screens/mini-app";
import { AppLauncher, AppMark, maxPinned, openApp, usePinnedApps } from "./screens/apps";
import {
  bootSession,
  logout,
  reloadForAccess,
  type Boot,
  type Session,
} from "./api/session";
import { probeAccount } from "./api/http";
import { authBlocked, recovery } from "./api/recovery";
import { errorMessage, useI18n } from "./i18n";
import { MessagesScreen } from "./screens/messages";
import { SettingsModal } from "./settings/settings-modal";
import { openSettings, takeSettingsReturn, useSettingsRoute } from "./settings/route";
import {
  AppShell,
  FrontendProvider,
  frontendLabels,
  type FrontendLabelKey,
} from "@olorinm/agent-ui/pages";
import { ProductIcon } from "@olorinm/agent-ui/app";

export function App() {
  const { t, language } = useI18n();
  const [theme] = useThemePreference();
  const [avatarAppearance] = useAvatarAppearance();
  const { toast } = useToast();
  const queries = useQueryClient();
  const [boot, setBoot] = useState<Boot>();
  const [session, setSession] = useState<Session | null>(null);
  useEffect(() => session ? connectPreferences(session.token, () => toast({kind:"error",title: language === "zh-CN" ? "偏好保存失败，请重试" : "Could not save preferences. Try again."})) : undefined, [session?.owner, session?.token]);
  const phase = useSyncExternalStore(recovery.subscribe, recovery.snapshot);
  const paused = authBlocked(phase);
  useEffect(() => {
    if (!paused) return;
    // Pause existing Query intervals without enqueuing mutations as offline work.
    focusManager.setFocused(false);
    return () => focusManager.setFocused(undefined);
  }, [paused]);
  useEffect(() => {
    let active = true, stop: (() => void) | undefined;
    void bootSession().then((result) => {
      if (!active) return;
      setBoot(result);
      if (result.mode !== "edge" && result.mode !== "local") return;
      stop = recovery.start(result.session, probeAccount, () => {
        // A query with cached data can still report its old error while its read resumes.
        void queries.refetchQueries({ type: "active", predicate: q => q.state.status === "error" }, { cancelRefetch: false });
        globalThis.dispatchEvent(new Event("mau:session-restored"));
      });
      setSession(result.session);
    });
    return () => { active = false; stop?.(); };
  }, [queries]);
  const settingsRoute = useSettingsRoute();
  // Landing parameters (the OAuth callback's ?view=connectors&oauth=…) apply once: they reopen the settings page the
  // owner started from, and are removed so a reload does not repeat them.
  useEffect(() => {
    const url = new URL(location.href), oauth = url.searchParams.get("oauth");
    if (!url.searchParams.has("view") && !oauth) return;
    const connectors = url.searchParams.get("view") === "connectors" || !!oauth;
    url.searchParams.delete("view");
    url.searchParams.delete("oauth");
    history.replaceState(history.state, "", url.pathname + url.search + url.hash);
    if (connectors) openSettings(takeSettingsReturn(), { replace: true });
    if (oauth === "connected") toast({ kind: "success", title: t("connectors.oauthConnected") });
    else if (oauth === "failed") toast({ kind: "error", title: t("connectors.oauthFailed") });
    else if (oauth === "cancelled") toast({ kind: "info", title: t("connectors.oauthCancelled") });
  }, [t, toast]);
  // The owner's apps, from the deployment's app service when it has one; some of them stand among the destinations.
  const appId = new URLSearchParams(location.search).get("app");
  const apps = useQuery({ queryKey: ["apps", session?.owner], enabled: !!session && !appId, retry: false, staleTime: 15_000, refetchInterval: 30_000,
    queryFn: () => mauApi(session!.token).apps() });
  const appList = apps.data?.configured ? apps.data.data : [];
  const pins = usePinnedApps(appList);
  const [schedules, setSchedules] = useState(false);
  const [topic, setTopic] = useState<string>();
  useEffect(() => {
    if (!topic || schedules) return;
    window.dispatchEvent(new CustomEvent("mau:show-topic", { detail: topic }));
    setTopic(undefined);
  }, [topic, schedules]);
  const [launcher, setLauncher] = useState(false);
  const [dropping, setDropping] = useState(false);
  // Whether the destinations are put away behind the left edge; remembered on this device.
  const [railAway, setRailAway] = useState(() => { try { return localStorage.getItem("mau.rail") === "away"; } catch { return false; } });
  const compact = useCompactLayout();
  useEffect(() => panel(settingsRoute ? "settings" : launcher ? "apps" : undefined), [settingsRoute, launcher]);
  useEffect(() => { window.dispatchEvent(new Event("mau:layout")); }, [railAway, session]);
  // `?agent=<id>` opens the conversation with that partner.
  const [conversationTarget, setConversationTarget] = useState<string | undefined>(() => new URLSearchParams(location.search).get("agent") ?? undefined);
  const signOut = () => {
    if (!session) return;
    logout(session);
    queries.clear();
    setSession(null);
  };
  if (!boot) return null;
  if (boot.mode === "edge-failed" && boot.code === "local_token_required")
    return <main className="mau-access-page" role="status">
      <MauMark size={72} />
      <p>{language === "zh-CN" ? "请从 Mau 桌面应用重新打开这个页面。" : "Reopen this page from the Mau desktop app."}</p>
      <p className="mau-muted">{t("error.local_token_required")}</p>
    </main>;
  if (boot.mode === "edge-denied" || boot.mode === "edge-failed")
    return (
      <main className="mau-access-page" role="alert">
        <MauMark size={72} />
        <h1>{boot.mode === "edge-denied" ? t("access.notConfigured", { email: boot.email ?? "" }) : t("access.failed")}</h1>
        <p className="mau-muted">{boot.mode === "edge-denied" ? t("access.notConfiguredHint") : errorMessage(t, boot.code)}</p>
        {boot.mode === "edge-denied"
          ? <Button variant="primary" onClick={() => location.assign(boot.logoutUrl)}>{t("access.switchAccount")}</Button>
          : <Button variant="primary" onClick={() => location.reload()}>{t("common.retry")}</Button>}
      </main>
    );
  if (!session) return null;
  const zh = language === "zh-CN";
  if (appId) return <MiniAppScreen session={session} id={appId} zh={zh} />;
  const labels: Partial<Record<FrontendLabelKey, string>> = {
    back: "返回",
    loading: "加载中…",
    search: "搜索",
    clearSearch: "清空搜索",
    create: "新建",
    send: "发送",
    attachments: "附件",
    mention: "提及",
    close: "关闭",
    connected: "已连接",
    unavailable: "尚未接入",
    download: "下载",
    preview: "预览",
    edit: "编辑",
    open: "打开",
    empty: "暂无内容",
  };
  // Where the owner can go: the conversations, the apps they pinned, all of their apps, and their own settings.
  const destinations = [
    { id: "messages", label: zh ? "对话" : "Conversations", icon: <ProductIcon name="rooms" /> },
    { id: "schedules", label: zh ? "定时任务" : "Scheduled tasks", icon: <AlarmClock size={22} strokeWidth={1.7} /> },
    ...pins.pinned.map((app) => ({ id: "app:" + app.id, label: app.name, icon: <AppMark app={app} size={22} /> })),
    ...(appList.length ? [{ id: "apps", label: zh ? "应用" : "Apps", icon: <ProductIcon name="store" /> }] : []),
    { id: "me", label: zh ? "我" : "Me", icon: <PartnerAvatar seed={session.owner} fallbackName={session.owner} size={24} appearance="illustrated" /> },
  ];
  return (
    <FrontendProvider
      theme={theme}
      language={language}
      translate={(key) =>
        zh ? (labels[key] ?? frontendLabels[key]) : frontendLabels[key]
      }
    >
      <PartnerAvatarAppearanceProvider appearance={avatarAppearance}>
      <div className="mau-window">
      {session.edge && phase === "edge-auth" ? (
        <div className="mau-access-banner" role="status" aria-live="polite">
          <span>{t("access.expired")}</span>
          <button type="button" onClick={reloadForAccess}>{t("access.relogin")}</button>
        </div>
      ) : null}
      <AppShell
        logo={<MauMark weight={26} />}
        label={zh ? "主导航" : "Navigation"}
        destinations={destinations}
        action={!session.edge && <UpdateAction session={session} />}
        selectedId={schedules ? "schedules" : "messages"}
        {...(launcher ? { expandedId: "apps" } : {})}
        dropTarget={dropping}
        collapsed={railAway}
        collapseLabel={railAway ? (zh ? "展开导航" : "Show navigation") : (zh ? "收起导航" : "Hide navigation")}
        onCollapse={(away) => {
          setRailAway(away);
          if (away) setLauncher(false);
          try { localStorage.setItem("mau.rail", away ? "away" : "shown"); } catch { /* Kept for this page only. */ }
        }}
        onSelect={(id) => {
          const app = id.startsWith("app:") ? appList.find((item) => item.id === id.slice(4)) : undefined;
          if (id === "messages" || id === "schedules") {
            setLauncher(false);
            setSchedules(id === "schedules");
          } else if (app) openApp(app);
          else if (id === "apps") setLauncher((open) => !open);
          else if (id === "me") openSettings({ section: matchMedia("(max-width: 640px)").matches ? null : "general" });
        }}
      >
        <Activity mode={schedules ? "hidden" : "visible"}>
          <MessagesScreen session={session} initialAgentId={conversationTarget} onStartHandled={() => setConversationTarget(undefined)} />
        </Activity>
        {schedules && <ScheduledTasks session={session} onOpen={(agentId, threadId) => {
          if (threadId) setTopic(threadId);
          else setConversationTarget(agentId);
          setSchedules(false);
        }} />}
        {settingsRoute ? <SettingsModal session={session} route={settingsRoute} onSignOut={signOut} /> : null}
        {launcher && appList.length ? <AppLauncher apps={appList} pins={pins} compact={compact} onClose={() => setLauncher(false)}
          onDropping={setDropping}
          labels={{ title: zh ? "应用" : "Apps", pin: zh ? "固定" : "Pin", unpin: zh ? "取消固定" : "Unpin",
            pinned: (count) => zh ? `已固定 ${count}/${maxPinned}` : `${count}/${maxPinned} pinned`,
            hint: zh ? "左右滑动 · 按住拖到底栏固定" : "Swipe to turn · hold and drag to the bar to pin" }} /> : null}
      </AppShell>
      </div>
      </PartnerAvatarAppearanceProvider>
    </FrontendProvider>
  );
}
