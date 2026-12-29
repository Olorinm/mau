import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { AlarmClock, ChevronRight, Ellipsis, Plus } from "lucide-react";
import { Button, ListRow, PartnerAvatar, SearchField, SettingsSection } from "@olorinm/agent-ui/app";
import { MotionMenu, MotionMenuItem } from "@olorinm/agent-ui/pages";
import { mauApi, type Rule } from "../api/client";
import type { Session } from "../api/session";
import { useI18n } from "../i18n";
import { Editor, scheduleLabel, statusLabel, useRuleAction, useRules } from "./schedule";

export function PartnerSchedules({ session, agentId }: { session: Session; agentId: string }) {
  const zh = useI18n().language === "zh-CN";
  const [editing, setEditing] = useState<string>();
  const rules = useRules(session).data?.data.filter(rule => rule.agentId === agentId);
  const current = rules?.find(r => r.id === editing);
  if (!rules?.length) return null;
  return <SettingsSection title={zh ? "定时任务" : "Scheduled tasks"} className="mau-profile-tasks">
    {rules.map(rule => <ListRow key={rule.id} title={rule.name} icon={<AlarmClock size={17} />}
      subtitle={scheduleLabel(rule.schedule, zh, rule.timeZone) + " · " + statusLabel(rule, zh)} onClick={() => setEditing(rule.id)} />)}
    {current && <Editor session={session} rule={current} close={() => setEditing(undefined)} />}
  </SettingsSection>;
}

type Filter = "all" | "active" | "paused" | "completed";

export function ScheduledTasks({ session, onOpen }: {
  session: Session; onOpen(agentId: string, threadId?: string): void;
}) {
  const zh = useI18n().language === "zh-CN";
  const [filter, setFilter] = useState<Filter>("all");
  const [search, setSearch] = useState("");
  const [editing, setEditing] = useState<string>();
  const [creating, create] = useState(false);
  const rules = useRules(session);
  const peers = useQuery({ queryKey: ["partners", session.owner], queryFn: mauApi(session.token).partners });
  const initial = peers.data?.find(p => !p.external && !p.dismissedAt);
  const names = new Map(peers.data?.map(p => [p.id, p.name]));
  const nameOf = (rule: Rule) => names.get(rule.agentId) ?? (zh ? "未知伙伴" : "Unknown partner");
  const all = rules.data?.data ?? [];
  const current = all.find(r => r.id === editing);
  const keyword = search.trim().toLowerCase();
  const matches = all.filter(r => !keyword || [r.name, nameOf(r), scheduleLabel(r.schedule, zh, r.timeZone), statusLabel(r, zh),
    r.execution.type === "direct" ? r.execution.message : r.goal].some(value => value.toLowerCase().includes(keyword)));
  const labels = { all: zh ? "全部" : "All", active: zh ? "已开启" : "Active", paused: zh ? "已暂停" : "Paused", completed: zh ? "已完成" : "Completed" };
  const groups = [
    { key: "active", rows: matches.filter(r => r.status !== "paused" && r.status !== "completed"), empty: zh ? "暂无已开启的任务" : "No active tasks" },
    { key: "paused", rows: matches.filter(r => r.status === "paused"), empty: zh ? "暂无已暂停的任务" : "No paused tasks" },
    { key: "completed", rows: matches.filter(r => r.status === "completed"), empty: zh ? "暂无已完成的任务" : "No completed tasks" },
  ] as const;
  const add = <Button variant="primary" className="mau-tasks-create" disabled={!initial} onClick={() => create(true)}>
    <Plus size={16} />{zh ? "新建" : "New"}</Button>;

  function renderTasks() {
    if (rules.isPending) return <div className="mau-tasks-group-empty">…</div>;
    if (rules.isError) return <div className="mau-tasks-empty-zero" role="alert">
      <strong>{zh ? "无法加载定时任务" : "Could not load scheduled tasks"}</strong>
      <Button onClick={() => void rules.refetch()}>{zh ? "重试" : "Retry"}</Button>
    </div>;
    if (!all.length) return <div className="mau-tasks-empty-zero">
      <span className="mau-tasks-empty-icon"><AlarmClock size={26} strokeWidth={1.6} /></span>
      <strong>{zh ? "暂无定时任务" : "No scheduled tasks"}</strong>
      <p>{zh ? "设定周期后，伙伴会按计划自动执行并同步结果" : "Set a schedule and your partners will run tasks automatically."}</p>
      {initial ? add : !peers.isPending && <small>{zh ? "请先添加可用的伙伴" : "Add a partner first"}</small>}
    </div>;
    if (!matches.length) return <div className="mau-tasks-group-empty" role="status">
      {zh ? `没有找到包含「${search.trim()}」的任务` : `No tasks matching “${search.trim()}”`}
    </div>;
    return groups.map(({ key, rows, empty }) => {
      if (filter !== "all" && filter !== key) return null;
      if (filter === "all" && key !== "active" && !rows.length) return null;
      return <section key={key} className="mau-tasks-section" aria-label={labels[key]}>
        <h2>{filter === "all" ? <button type="button" onClick={() => setFilter(key)}>
          {labels[key]}<ChevronRight size={15} /></button> : labels[key]}</h2>
        {rows.length ? <div className="mau-tasks-grid">
          {rows.map(rule => <TaskItem key={rule.id} session={session} rule={rule} partner={nameOf(rule)}
            onEdit={() => setEditing(rule.id)} />)}
        </div> : <div className="mau-tasks-group-empty">
          {keyword ? zh ? "没有符合条件的任务" : "No matching tasks" : empty}
        </div>}
      </section>;
    });
  }

  return <div className="mau-tasks">
    <div className="mau-tasks-surface">
      <div className="mau-tasks-page" data-empty={!all.length}>
        <header className="mau-tasks-head">
          <div>
            <h1>{zh ? "定时任务" : "Scheduled tasks"}</h1>
            <p>{zh ? "管理伙伴的定时任务" : "Manage scheduled tasks for your partners"}</p>
          </div>
          {all.length > 0 && <div className="mau-tasks-toolbar">
            <SearchField className="mau-tasks-search" value={search} onChange={setSearch} placeholder={zh ? "搜索" : "Search"}
              label={zh ? "搜索定时任务" : "Search scheduled tasks"} clearLabel={zh ? "清空搜索" : "Clear search"} />
            {add}
          </div>}
        </header>
        {all.length > 0 && <nav className="mau-tasks-tabs" aria-label={zh ? "任务筛选" : "Task filter"}>
          {(["all", "active", "paused", "completed"] as const).map(key => <button type="button" key={key}
            aria-pressed={filter === key} onClick={() => setFilter(key)}>{labels[key]}</button>)}
        </nav>}
        {renderTasks()}
      </div>
    </div>
    {current && <Editor key={current.id} session={session} rule={current} onOpen={onOpen} close={() => setEditing(undefined)} />}
    {creating && initial && <Editor session={session} initialAgent={initial.id} close={saved => {
      create(false);
      if (saved) { setFilter("all"); setSearch(""); }
    }} />}
  </div>;
}

function TaskItem({ session, rule, partner, onEdit }: {
  session: Session; rule: Rule; partner: string; onEdit(): void;
}) {
  const zh = useI18n().language === "zh-CN";
  const [open, setOpen] = useState(false);
  const action = useRuleAction(session);
  const active = rule.status === "active";
  return <div className="mau-task-item" data-task-id={rule.id} data-state={rule.status}>
    <button type="button" className="mau-task-card-trigger" onClick={onEdit}>
      <span className="mau-task-tile">
        <PartnerAvatar size={30} seed={rule.agentId} fallbackName={partner} />
        {active && <span className="mau-task-dot" aria-hidden="true" />}
      </span>
      <span className="mau-task-meta"><strong>{rule.name}</strong>
        <small>{[partner, scheduleLabel(rule.schedule, zh, rule.timeZone), statusLabel(rule, zh)].join(" · ")}</small>
      </span>
    </button>
    <MotionMenu open={open} onOpenChange={setOpen} side="bottom" align="end" size="compact" ariaLabel={zh ? "任务操作" : "Task actions"}
      trigger={<button type="button" className="mau-task-more-btn" disabled={action.isPending}
        aria-label={zh ? "更多操作" : "More actions"}><Ellipsis size={17} /></button>}>
      {rule.status !== "completed" && <MotionMenuItem onClick={() => action.mutate({ kind: "state", rule })}>
        {active ? zh ? "暂停" : "Pause" : zh ? "恢复" : "Resume"}</MotionMenuItem>}
      {rule.status !== "completed" && <MotionMenuItem disabled={!active || !!rule.activeRun} onClick={() => action.mutate({ kind: "run", rule })}>
        {zh ? "立即运行" : "Run now"}</MotionMenuItem>}
      <MotionMenuItem danger disabled={!!rule.activeRun} onClick={() => void action.remove(rule)}>{zh ? "删除" : "Delete"}</MotionMenuItem>
    </MotionMenu>
    {action.failure}
  </div>;
}
