import { AlarmClock, ChevronRight } from "lucide-react";
import { Disclosure } from "@olorinm/agent-ui";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, Modal, PartnerAvatar, ProductIcon, SegmentedControl, SelectMenu, StatusLine, Switch, useConfirm } from "@olorinm/agent-ui/app";
import { MotionMenu, MotionMenuItem } from "@olorinm/agent-ui/pages";
import { mauApi, type Collaboration, type Rule, type RuleInput, type Schedule, type ScheduleSummary } from "../api/client";
import type { Session } from "../api/session";
import { ApiError } from "../api/http";
import { useI18n } from "../i18n";
import { localMinute, scheduledInstant } from "./schedule-time";
import "./schedule.css";

const weekdays = (zh: boolean) => zh ? [..."一二三四五六日"].map(day => "周" + day) : ["Mon","Tue","Wed","Thu","Fri","Sat","Sun"];
export function scheduleLabel(s: Schedule, zh: boolean, timeZone: string) {
  if (s.type === "once") return (zh ? "仅一次 " : "Once ") + new Date(s.at).toLocaleString(zh ? "zh-CN" : "en", { dateStyle: "medium", timeStyle: "short", timeZone });
  if (s.type === "interval") return zh ? `每 ${s.minutes} 分钟` : `Every ${s.minutes} min`;
  const at = s.at.replace(/^0/, "");
  if (s.type === "monthly") return zh ? `每月 ${s.day} 日 ${at}` : `Day ${s.day} · ${at}`;
  if (s.type === "weekly") return (zh ? "每" : "Every ") + weekdays(zh)[s.weekday - 1] + " " + at;
  return (zh ? "每天 " : "Daily ") + at;
}
export const statusLabel = (rule: Rule, zh: boolean) => rule.status === "paused" ? zh ? "已暂停" : "Paused"
  : rule.status === "completed" ? zh ? "已完成" : "Completed"
  : rule.status === "authorization_required" ? zh ? "需要重新授权" : "Reconnect"
  : rule.activeRun ? zh ? "运行中" : "Running" : zh ? "已开启" : "Active";

export function alarm(rules?: ScheduleSummary[]) {
  return !rules?.length ? undefined : rules.some(r => r.status === "active") ? "active" : "paused";
}
export function ReportDetails({ details }: { details: Collaboration }) {
  const { t, language } = useI18n(), zh = language === "zh-CN";
  const names = [...new Set(details.replies.map(r => r.name))].join(zh ? "、" : ", ");
  return <Disclosure className="mau-report" summary={t("schedule.reportRounds", { names, rounds: details.rounds })}>
    {details.replies.map((r,i) => <p key={i}>{r.round} · {r.name}　{r.summary}</p>)}
  </Disclosure>;
}

export function useRules(session: Session) {
  return useQuery({ queryKey: ["rules", session.owner], queryFn: mauApi(session.token).rules,
    refetchInterval: q => q.state.data?.data.some(r => r.activeRun) ? 3000 : 30_000 });
}

export function useRuleAction(session: Session, done?: (saved?: Rule) => void) {
  const queries = useQueryClient(), confirm = useConfirm(), api = mauApi(session.token);
  const zh = useI18n().language === "zh-CN";
  const action = useMutation({
    mutationFn: async (op: { kind: "save"; input: RuleInput; rule?: Rule | undefined } | { kind: "delete" | "state" | "run"; rule: Rule }) => {
      const { rule } = op;
      if (op.kind === "save") return rule ? api.updateRule(rule.id, rule.version, op.input) : api.createRule(op.input);
      if (op.kind === "delete") await api.deleteRule(op.rule.id);
      if (op.kind === "run") await api.runRule(op.rule.id);
      if (op.kind === "state") await api.ruleState(op.rule.id, op.rule.status === "active" ? "paused" : "active");
      return undefined;
    },
    onSuccess: async saved => {
      await Promise.all(["rules", "rule-status", "rule-runs", "partner-sessions", "partner-threads-hot"].map(key =>
        queries.invalidateQueries({ queryKey: [key, session.owner] })));
      done?.(saved);
    },
  });
  const remove = async (rule: Rule) => {
    if (await confirm({ title: zh ? "删除定时任务？" : "Delete scheduled task?", body: rule.name, danger: true,
      confirmLabel: zh ? "删除" : "Delete" }) === "primary") action.mutate({ kind: "delete", rule });
  };
  const failure = action.isError && <p role="alert">{action.error instanceof ApiError && action.error.code === "proactive_authorization_required"
    ? zh ? "请先重新授权任务使用的连接。" : "Reconnect the task’s sources first."
    : action.error instanceof ApiError && action.error.code === "proactive_daily_budget_exhausted"
    ? zh ? "已达到今天的运行上限。" : "Daily run limit reached."
    : action.error instanceof ApiError && action.error.status === 409
    ? zh ? "任务正在运行或已更新，请稍后重新打开。" : "Task busy or changed. Reopen it later."
    : zh ? "操作失败，请稍后重试。" : "Could not complete this action. Try again."}</p>;
  return { ...action, remove, failure };
}

export function ScheduleCard({ id, session }: { id: string; session: Session }) {
  const [editing, edit] = useState(false);
  const zh = useI18n().language === "zh-CN", api = mauApi(session.token);
  const rules = useRules(session);
  const status = useQuery({ queryKey: ["rule-status", session.owner], queryFn: api.ruleStatus, refetchInterval: 30_000 });
  const rule = rules.data?.data.find(r => r.id === id);
  const latest = status.data?.data.find(r => r.id === id);
  if (!rule) return <span className="mau-rule-note">{rules.isError ? (zh ? "任务加载失败" : "Could not load task")
    : rules.isPending ? "…" : zh ? "定时任务已删除" : "Task deleted"}</span>;
  const state = rule.status === "paused" ? (zh ? "已暂停" : "Paused")
    : rule.status === "authorization_required" ? (zh ? "需要重新授权" : "Reconnect")
    : ["failed", "uncertain"].includes(latest?.execution ?? "") || latest?.delivery === "failed" ? (zh ? "上次运行失败" : "Last run failed")
    : rule.activeRun || latest?.execution === "running" ? (zh ? "运行中" : "Running") : (zh ? "已创建" : "Created");
  return <div className="mau-schedule-card">
    <AlarmClock size={17} />
    <div><strong>{rule.name}</strong><span>{state} · {scheduleLabel(rule.schedule, zh, rule.timeZone)}</span></div>
    <Button size="sm" onClick={() => edit(true)}>{zh ? "打开" : "Open"}</Button>
    {editing && <Editor rule={rule} session={session} close={() => edit(false)} />}
  </div>;
}

const runLabels: Record<string, [string, string]> = {
  queued: ["排队中", "Queued"], checking: ["检查中", "Checking"], submitting: ["提交中", "Submitting"],
  running: ["运行中", "Running"], completed: ["已完成", "Completed"], failed: ["运行失败", "Failed"],
  uncertain: ["结果待确认", "Outcome unknown"], cancelled: ["已取消", "Cancelled"],
};

function RunSummary({ rule, session }: { rule: Rule; session: Session }) {
  const { language } = useI18n(), zh = language === "zh-CN", api = mauApi(session.token);
  const runs = useQuery({ queryKey: ["rule-runs", session.owner, rule.id, rule.activeRun],
    queryFn: () => api.ruleRuns(rule.id), refetchInterval: rule.activeRun ? 3000 : 30_000 });
  const last = runs.data?.data[0];
  const notice = last && runs.data?.notifications.find(n => n.runId === last.id);
  const summary = last?.result?.summary || notice?.text;
  const format = (iso: string) => new Date(iso).toLocaleString(language, {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", timeZone: rule.timeZone,
  });
  return <div className="mau-editor-runs">
    <div className="mau-editor-run-meta">
      <span>{zh ? "下次运行：" : "Next run: "}{rule.status === "active" ? format(rule.nextAt) : "—"}</span>
      <span>{zh ? "最近运行：" : "Last run: "}
        {last ? <>{runLabels[last.status]?.[zh ? 0 : 1] ?? last.status} · {format(last.completedAt ?? last.createdAt)}
          {notice?.status === "failed" && (zh ? " · 通知失败" : " · Delivery failed")}</>
          : runs.isPending ? "…" : runs.isError ? zh ? "加载失败" : "Unavailable" : zh ? "尚未运行" : "None"}
      </span>
    </div>
    {summary && <p className="mau-editor-run-summary">{summary}</p>}
  </div>;
}

function OnceTime({ at, zone, label, change, zh }: {
  at: string; zone: string; label: string; change(at: string): void; zh: boolean;
}) {
  const [invalid, setInvalid] = useState(false);
  return <>
    <input className="agent-field" type="datetime-local" aria-label={label} aria-invalid={invalid}
      defaultValue={at ? localMinute(Date.parse(at), zone) : ""}
      onChange={event => {
        const value = event.target.value, instant = scheduledInstant(value, zone);
        setInvalid(!!value && !instant);
        change(instant);
      }} />
    {invalid && <small role="alert">{zh ? "该时区没有这个时间，请换一个时间。" : "This time does not exist in this time zone."}</small>}
  </>;
}

function editable({ id, version, owner, createdAt, updatedAt, nextAt, activeRun, ...input }: Rule): RuleInput {
  return input;
}

export function Editor({ rule, session, close, initialAgent, onOpen }: {
  onOpen?(agentId: string, threadId?: string): void;
  rule?: Rule; session: Session; close(saved?: Rule): void; initialAgent?: string;
}) {
  const { t, language } = useI18n(), zh = language === "zh-CN", api = mauApi(session.token);
  // Polling can update the run status while the draft still belongs to the original version.
  const [original] = useState(rule);
  const [draft, set] = useState<RuleInput>(() => rule ? editable(rule) : {
    name: "", goal: "", agentId: initialAgent ?? "", targetSessionId: "",
    schedule: { type: "daily", at: "09:00" }, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    execution: { type: "agent" }, session: { type: "rule" }, status: "active",
    notifications: "always", allowPartners: false, allowSessionSearch: false,
  });
  const [more, menu] = useState(false);
  const { schedule: s, execution, allowPartners: access } = draft;
  const peers = useQuery({ queryKey: ["partners", session.owner], queryFn: api.partners });
  const choices = peers.data?.filter(p => !p.dismissedAt && !p.external) ?? [];
  const targets = useQuery({ queryKey: ["partner-threads-hot", session.owner, draft.agentId],
    queryFn: () => api.sessions(draft.agentId), enabled: !rule && !!draft.agentId });
  const targetSessionId = draft.targetSessionId || targets.data?.mainSessionId;
  const goal = execution.type === "direct" ? execution.message : draft.goal;
  const active = rule?.status === "active";
  const partner = peers.data?.find(p => p.id === rule?.agentId)?.name ?? (zh ? "未知伙伴" : "Unknown partner");
  const thread = rule?.targetSessionId.startsWith("ps-") ? rule.targetSessionId : undefined;
  const target = useQuery({ queryKey: ["thread-search", session.owner, "id", thread], enabled: !!thread,
    queryFn: () => api.findThreads({ id: thread! }) });
  const chip = rule && <>
    <PartnerAvatar seed={rule.agentId} fallbackName={partner} size={20} />
    <span>{partner} · {thread ? target.data?.data[0]?.title ?? (zh ? "话题" : "Thread") : zh ? "主对话" : "Main conversation"}</span>
  </>;
  const change = (schedule: Schedule) => set({ ...draft, schedule });
  const action = useRuleAction(session, close);
  const repeat = zh ? "重复" : "Repeat", time = zh ? "时间" : "Time";
  const notifications = zh ? "通知" : "Notify", discuss = zh ? "可以找谁讨论" : "Consult";
  const options = [{ value: "once", label: zh ? "一次" : "Once" }, { value: "daily", label: zh ? "每天" : "Daily" }, { value: "weekly", label: zh ? "每周" : "Weekly" },
    { value: "monthly", label: zh ? "每月" : "Monthly" }];
  const locked = action.isPending;
  return <Modal open onOpenChange={v => { if (!v) close(); }} title={rule ? zh ? "定时任务" : "Scheduled task" : zh ? "新建定时任务" : "New scheduled task"}
    titleAlign="start" closeLabel={zh ? "关闭" : "Close"} className="mau-schedule-editor" actions={<>
      {rule && <MotionMenu open={more} onOpenChange={menu} side="top" align="start" size="compact" ariaLabel={zh ? "更多" : "More"}
        trigger={<Button variant="icon" disabled={locked} aria-label={zh ? "更多" : "More"}><ProductIcon name="more" size={18} /></Button>}>
        <MotionMenuItem disabled={!active || !!rule.activeRun} onClick={() => action.mutate({ kind: "run", rule })}>{zh ? "立即运行" : "Run now"}</MotionMenuItem>
        <MotionMenuItem danger disabled={!!rule.activeRun} onClick={() => void action.remove(rule)}>{zh ? "删除" : "Delete"}</MotionMenuItem>
      </MotionMenu>}
      <span style={{ flex: 1 }} />
      {rule && rule.status !== "completed" ? <Button disabled={locked} onClick={() => action.mutate({ kind: "state", rule })}>{active ? zh ? "暂停" : "Pause" : zh ? "恢复" : "Resume"}</Button>
        : <Button variant="ghost" disabled={locked} onClick={() => close()}>{zh ? "取消" : "Cancel"}</Button>}
      <Button variant="primary" disabled={locked || !targetSessionId || !!rule?.activeRun || !draft.name.trim() || !goal.trim() || rule?.status === "authorization_required" ||
        (s.type === "interval" ? !Number.isInteger(s.minutes) || s.minutes < 5 || s.minutes > 10080 : !s.at || s.type === "once" && !(Date.parse(s.at) > Date.now()))}
        onClick={() => targetSessionId && action.mutate({ kind: "save", rule: original,
          input: { ...draft, targetSessionId, status: rule?.status === "completed" ? "active" : rule?.status ?? draft.status } })}>
        {rule ? zh ? "保存" : "Save" : zh ? "创建并启用" : "Create and enable"}</Button>
    </>}>
    {rule && <div className="mau-editor-meta-bar">
      <StatusLine tone={active ? "success" : "neutral"}>{statusLabel(rule, zh)}</StatusLine>
      {onOpen ? <button type="button" className="mau-task-target" onClick={() => { close(); onOpen(rule.agentId, thread); }}>
        {chip}<ChevronRight size={14} />
      </button> : <span className="mau-task-target">{chip}</span>}
    </div>}
    {!rule && <>
      <div className="mau-rule-line">{zh ? "伙伴" : "Partner"}
        <SelectMenu label={zh ? "伙伴" : "Partner"} value={draft.agentId} options={choices.map(p => ({ value: p.id, label: p.name }))}
          onChange={agentId => set({ ...draft, agentId, targetSessionId: "", allowPartners: Array.isArray(access) ? access.filter(n => n !== choices.find(p => p.id === agentId)?.name) : access ?? false })} />
      </div>
      {targets.isError && <p role="alert">{zh ? "无法加载伙伴对话" : "Could not load conversations"}</p>}
    </>}
    <label>{zh ? "名称" : "Name"}<input className="agent-field" maxLength={100} value={draft.name} onChange={e => set({ ...draft, name: e.target.value })} /></label>
    <label>{execution.type === "direct" ? zh ? "提醒内容" : "Reminder" : zh ? "要做什么" : "Instructions"}<textarea className="agent-field" maxLength={12000} value={goal}
      onChange={e => set(execution.type === "direct" ? { ...draft, execution: { ...execution, message: e.target.value } } : { ...draft, goal: e.target.value })} /></label>
    <div>{repeat}
      <SegmentedControl label={repeat} value={s.type} options={[...options, { value: "interval", label: zh ? "间隔" : "Interval" }]}
        onChange={type => {
          if (type === s.type) return;
          if (type === "once") return change({ type, at: new Date(Math.floor(Date.now() / 60000 + 60) * 60000).toISOString() });
          const at = s.type === "interval" || s.type === "once" ? "09:00" : s.at;
          change(type === "interval" ? { type, minutes: 60 } : type === "weekly" ? { type, at, weekday: 1 } : type === "monthly" ? { type, at, day: 1 } : { type: "daily", at });
        }} />
    </div>
    <div className="mau-rule-line">
      {s.type === "weekly" && <SelectMenu label={repeat} align="start" side="top" value={String(s.weekday)} options={weekdays(zh).map((label,i) => ({ label, value: String(i+1) }))}
        onChange={v => change({ ...s, weekday: Number(v) })} />}
      {s.type === "monthly" && <SelectMenu label={repeat} align="start" side="top" value={String(s.day)} options={Array.from({ length: 31 }, (_,i) => ({ label: String(i+1) + (zh ? " 日" : ""), value: String(i+1) }))}
        onChange={v => change({ ...s, day: Number(v) })} />}
      {s.type === "interval" ? <input className="agent-field" type="number" aria-label={zh ? "分钟" : "Minutes"} min={5} max={10080} value={s.minutes}
        onChange={e => change({ ...s, minutes: Number(e.target.value) })} /> :
        s.type === "once" ? <OnceTime at={s.at} zone={draft.timeZone} label={time} zh={zh}
          change={at => change({ type: "once", at })} /> :
        <input className="agent-field" type="time" aria-label={time} value={s.at} onChange={e => change({ ...s, at: e.target.value })} />}
      <small>{draft.timeZone}</small>
    </div>
    <Disclosure className="mau-schedule-advanced" summary={t("schedule.advanced")}>
      <div className="mau-rule-line">{zh ? "执行方式" : "Execution"}
        <SegmentedControl label={zh ? "执行方式" : "Execution"} value={execution.type}
          options={[{ value: "agent", label: zh ? "交给伙伴" : "Run partner" }, { value: "direct", label: zh ? "直接提醒" : "Fixed reminder" }]}
          onChange={type => set({ ...draft, goal, execution: type === "direct" ? { type, message: goal } : { type: "agent" } })} />
      </div>
      {!rule && targets.data && <div className="mau-rule-line">{zh ? "归属对话" : "Conversation"}
        <SelectMenu label={zh ? "归属对话" : "Conversation"} value={draft.targetSessionId}
          options={[{ value: "", label: zh ? "主对话" : "Main conversation" }, ...targets.data.data.filter(t =>
            !t.archived && (!t.startedBy.id || t.startedBy.id === draft.agentId)).map(t => ({ value: t.id, label: t.title }))]}
          onChange={targetSessionId => set({ ...draft, targetSessionId })} /></div>}
      {execution.type === "agent" && <>
        <label className="mau-rule-line">{zh ? "读取历史会话与埋点" : "Read history and telemetry"}
          <Switch checked={draft.allowSessionSearch ?? false} onCheckedChange={allowSessionSearch => set({ ...draft, allowSessionSearch })} /></label>
        <div className="mau-rule-line">{discuss}
          <SelectMenu label={discuss} value={Array.isArray(access) ? "custom" : access || "none"}
            options={[{ value: "auto", label: zh ? "自动" : "Auto" }, { value: "custom", label: zh ? "指定伙伴" : "Choose" }, { value: "none", label: zh ? "不讨论" : "None" }]}
            onChange={v => set({ ...draft, allowPartners: v === "auto" ? "auto" : v === "custom" ? [] : false })} /></div>
        {Array.isArray(access) && peers.data?.filter(p => p.id !== draft.agentId && !p.dismissedAt && !p.external).map(p =>
          <label key={p.id} className="mau-rule-line">{p.name}<Switch checked={access.includes(p.name)}
            onCheckedChange={on => set({ ...draft, allowPartners: on ? [...access, p.name] : access.filter(n => n !== p.name) })} /></label>)}
      </>}
      <div className="mau-rule-line">{notifications}
        <SelectMenu label={notifications} value={draft.notifications} options={[
          { value: "always", label: zh ? "每次" : "Always" }, { value: "changes", label: zh ? "有变化时" : "On change" }, { value: "none", label: zh ? "不通知" : "Never" }]}
          onChange={v => set({ ...draft, notifications: v as Rule["notifications"] })} /></div>
      <label className="mau-rule-line">{zh ? "每次新开话题" : "New thread each run"}
        <Switch checked={draft.session.type === "fresh"} onCheckedChange={on => set({ ...draft,
          session: on ? { type: "fresh" } : rule?.session.type === "conversation" ? rule.session : { type: "rule" } })} /></label>
    </Disclosure>
    {rule && <RunSummary session={session} rule={rule} />}
    {action.failure}
  </Modal>;
}
