import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { AlarmClock, ChevronRight, Trash2 } from "lucide-react";
import { Button, ListRow, PartnerAvatar, ProductIcon, SegmentedControl, SettingsSection, StatusLine, useCompactLayout } from "@olorinm/agent-ui/app";
import { mauApi, type Rule } from "../api/client";
import type { Session } from "../api/session";
import { useI18n } from "../i18n";
import { Editor, scheduleLabel, useRuleAction, useRules } from "./schedule";

const statusLabel = (rule: Rule, zh: boolean) => rule.status === "paused" ? zh ? "已暂停" : "Paused"
  : rule.status === "authorization_required" ? zh ? "需要重新授权" : "Reconnect"
  : rule.activeRun ? zh ? "运行中" : "Running" : zh ? "启用中" : "Active";

export function PartnerSchedules({ session, agentId }: { session: Session; agentId: string }) {
  const zh = useI18n().language === "zh-CN";
  const [editing, setEditing] = useState<Rule>();
  const rules = useRules(session).data?.data.filter(rule => rule.agentId === agentId);
  if (!rules?.length) return null;
  return <SettingsSection title={zh ? "定时任务" : "Scheduled tasks"} className="mau-profile-tasks">
    {rules.map(rule => <ListRow key={rule.id} title={rule.name} icon={<AlarmClock size={17} />}
      subtitle={scheduleLabel(rule.schedule, zh) + " · " + statusLabel(rule, zh)} onClick={() => setEditing(rule)} />)}
    {editing && <Editor session={session} rule={editing} close={() => setEditing(undefined)} />}
  </SettingsSection>;
}

type OpenTarget = (agentId: string, threadId?: string) => void;

export function ScheduledTasks({ session, onOpen }: { session: Session; onOpen: OpenTarget }) {
  const zh = useI18n().language === "zh-CN", compact = useCompactLayout();
  const [filter, setFilter] = useState("all");
  const [selected, select] = useState<string>();
  const [creating, create] = useState(false);
  const rules = useRules(session);
  const peers = useQuery({ queryKey: ["partners", session.owner], queryFn: mauApi(session.token).partners });
  const initial = peers.data?.find(p => !p.external && !p.dismissedAt);
  const names = new Map(peers.data?.map(p => [p.id, p.name]));
  const nameOf = (rule: Rule) => names.get(rule.agentId) ?? (zh ? "未知伙伴" : "Unknown partner");
  const all = rules.data?.data ?? [];
  const shown = all.filter(r => filter === "all" || r.status === filter);
  const current = shown.find(r => r.id === selected) ?? (compact ? undefined : shown[0]);
  const title = zh ? "定时任务" : "Scheduled tasks";
  const add = <Button size="sm" variant="primary" disabled={!initial} onClick={() => create(true)}>
    <ProductIcon name="add" size={15} />{zh ? "新建" : "New"}</Button>;
  const empty = <div className="mau-task-empty">
    <AlarmClock size={32} strokeWidth={1.5} />
    {rules.isPending ? "…" : rules.isError ? <>
      {zh ? "无法加载任务" : "Could not load tasks"}
      <Button onClick={() => void rules.refetch()}>{zh ? "重试" : "Retry"}</Button>
    </> : all.length ? zh ? "没有符合条件的任务" : "No matching tasks" : <>
      {zh ? "暂无定时任务" : "No scheduled tasks"}
      {initial ? add : peers.isPending ? null : <small>{zh ? "请先添加可用的伙伴" : "Add a partner first"}</small>}
    </>}
  </div>;
  return <div className="mau-tasks" data-app-page={compact && current ? "" : undefined}>
    {(!compact || !current) && <aside className="mau-task-list" aria-label={title}>
      <header><h1>{title}</h1>{all.length > 0 && add}</header>
      {all.length > 0 && <>
        <SegmentedControl label={zh ? "任务状态" : "Task status"} value={filter}
          options={[{ value: "all", label: zh ? "全部" : "All" }, { value: "active", label: zh ? "启用中" : "Active" },
            { value: "paused", label: zh ? "已暂停" : "Paused" }]} onChange={value => { setFilter(value); select(undefined); }} />
        <div className="mau-task-rows">
          {shown.map(rule => <button type="button" key={rule.id} data-task-id={rule.id}
            aria-current={rule.id === current?.id ? "true" : undefined} onClick={() => select(rule.id)}>
            <PartnerAvatar size={36} seed={rule.agentId} fallbackName={nameOf(rule)} />
            <span><strong>{rule.name}</strong>
              <small>{[nameOf(rule), scheduleLabel(rule.schedule, zh), statusLabel(rule, zh)].join(" · ")}</small>
            </span>
          </button>)}
        </div>
      </>}
      {compact && !current && !shown.length ? empty : null}
    </aside>}
    {current ? <TaskDetail key={current.id} session={session} rule={current} partner={nameOf(current)}
      onOpen={onOpen} back={compact ? () => select(undefined) : undefined} /> : !compact && empty}
    {creating && initial && <Editor session={session} initialAgent={initial.id} close={saved => {
      create(false);
      if (saved) { setFilter("all"); select(saved.id); }
    }} />}
  </div>;
}

const runLabels: Record<string, [string, string]> = {
  queued: ["排队中", "Queued"], checking: ["检查中", "Checking"], submitting: ["提交中", "Submitting"],
  running: ["运行中", "Running"], completed: ["已完成", "Completed"], failed: ["运行失败", "Failed"],
  uncertain: ["结果待确认", "Outcome unknown"], cancelled: ["已取消", "Cancelled"],
};

function TaskDetail({ session, rule, partner, onOpen, back }: {
  session: Session; rule: Rule; partner: string; onOpen: OpenTarget; back: (() => void) | undefined;
}) {
  const { language } = useI18n(), zh = language === "zh-CN", api = mauApi(session.token);
  const [editing, edit] = useState(false);
  const action = useRuleAction(session);
  const active = rule.status === "active", locked = action.isPending;
  const thread = rule.targetSessionId.startsWith("ps-") ? rule.targetSessionId : undefined;
  const target = useQuery({ queryKey: ["thread-search", session.owner, "id", thread], enabled: !!thread,
    queryFn: () => api.findThreads({ id: thread! }) });
  const runs = useQuery({ queryKey: ["rule-runs", session.owner, rule.id, rule.activeRun],
    queryFn: () => api.ruleRuns(rule.id), refetchInterval: rule.activeRun ? 3000 : 30_000 });
  const last = runs.data?.data[0];
  const notice = last && runs.data?.notifications.find(n => n.runId === last.id);
  const summary = last?.result?.summary || notice?.text;
  const format = (iso: string) => new Date(iso).toLocaleString(language, {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", timeZone: rule.timeZone,
  });
  const removeLabel = zh ? "删除" : "Delete";
  return <section className="mau-task-detail" aria-label={rule.name}>
    <div className="mau-task-body">
      <header>
        {back && <Button variant="icon" aria-label={zh ? "返回" : "Back"} onClick={back}><ProductIcon name="back" /></Button>}
        <StatusLine tone={active ? "success" : "neutral"}>{statusLabel(rule, zh)}</StatusLine>
        <div className="mau-task-actions">
          <Button size="sm" variant="primary" disabled={locked} onClick={() => edit(true)}>{zh ? "编辑" : "Edit"}</Button>
          <Button size="sm" disabled={locked} onClick={() => action.mutate({ kind: "state", rule })}>
            {active ? zh ? "暂停" : "Pause" : zh ? "恢复" : "Resume"}</Button>
          <Button size="sm" variant="ghost" disabled={locked || !active || !!rule.activeRun}
            onClick={() => action.mutate({ kind: "run", rule })}>{zh ? "立即运行" : "Run now"}</Button>
          <Button variant="icon" size="sm" aria-label={removeLabel} title={removeLabel} disabled={locked || !!rule.activeRun}
            onClick={() => void action.remove(rule)}><Trash2 size={16} /></Button>
        </div>
      </header>
      {action.failure}
      <h2>{rule.name}</h2>
      <button type="button" className="mau-task-target" onClick={() => onOpen(rule.agentId, thread)}>
        <PartnerAvatar seed={rule.agentId} fallbackName={partner} size={26} />
        <span>{partner} · {thread ? target.data?.data[0]?.title ?? (zh ? "话题" : "Thread") : zh ? "主对话" : "Main conversation"}</span>
        <ChevronRight size={15} />
      </button>
      <dl>
        <dt>{zh ? "执行周期" : "Schedule"}</dt><dd>{scheduleLabel(rule.schedule, zh)} <small>{rule.timeZone}</small></dd>
        <dt>{zh ? "下次运行" : "Next run"}</dt><dd>{active ? format(rule.nextAt) : "—"}</dd>
      </dl>
      <h3>{zh ? "执行指令" : "Instructions"}</h3>
      <p>{rule.execution.type === "direct" ? rule.execution.message : rule.goal}</p>
      <h3>{zh ? "最近运行" : "Last run"}</h3>
      <div className="mau-task-result">
        {last ? <>{runLabels[last.status]?.[zh ? 0 : 1] ?? last.status} · {format(last.completedAt ?? last.createdAt)}
          {notice?.status === "failed" && (zh ? " · 通知发送失败" : " · Delivery failed")}</>
          : runs.isPending ? "…" : runs.isError ? zh ? "无法加载记录" : "Could not load runs" : zh ? "尚未运行" : "No runs yet"}
      </div>
      {summary && <p>{summary}</p>}
    </div>
    {editing && <Editor session={session} rule={rule} close={() => edit(false)} />}
  </section>;
}
