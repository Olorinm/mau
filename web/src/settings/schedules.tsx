import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { ListRow, SettingsSection, TextButton } from "@olorinm/agent-ui/app";
import { ApiError, request } from "../api/http";
import type { Session } from "../api/session";
import { useI18n } from "../i18n";

type Rule = { id: string; name: string; version: number; status: string; timeZone: string; used: number;
  maxRunsPerDay: number; resumeAt?: string; execution?: string; delivery?: string };
const endpoint = "/_mau/v1/proactive";
const states: Record<string, string> = { active: "已启用", paused: "已暂停", authorization_required: "需重新授权",
  web: "已写入对话", queued: "排队中", checking: "检查中", submitting: "提交中", submitted: "已提交", running: "执行中",
  completed: "已完成", uncertain: "结果待确认", cancelled: "已取消", failed: "失败", sent: "已送达" };

function Schedule({ rule, session, refresh }: { rule: Rule; session: Session; refresh: () => void }) {
  const { language } = useI18n(), zh = language === "zh-CN";
  const [draft, setDraft] = useState<{ value: string; version: number }>();
  const value = draft?.value ?? String(rule.maxRunsPerDay);
  const save = useMutation({
    mutationFn: () => request(endpoint + "/" + encodeURIComponent(rule.id) + "/limit", { token: session.token,
      body: { expectedVersion: draft?.version, maxRunsPerDay: Number(value) } }),
    onSuccess: () => { setDraft(undefined); refresh(); },
  });
  const label = (s: string) => zh ? states[s] ?? s : s.replaceAll("_", " ");
  const running = save.error instanceof ApiError && save.error.code === "proactive_rule_has_active_run";
  const at = rule.resumeAt && new Date(rule.resumeAt).toLocaleString(language, { timeZone: rule.timeZone, dateStyle: "short", timeStyle: "short" });
  return <ListRow title={rule.name} subtitle={<>
    {label(rule.status)} · {zh ? "今日" : "Today"} {rule.used}/{rule.maxRunsPerDay}
    {at && <><br />{zh ? "今日已达上限" : "Daily limit reached"}{rule.status === "active" && (zh ? "，恢复时间 " : ", resumes ") + at + " " + rule.timeZone}</>}
    <br />{zh ? "最近执行 " : "Last run "}{rule.execution ? label(rule.execution) : "—"} · <span style={rule.delivery === "failed" ? {color:"var(--c-error)"} : undefined}>{zh ? "通知 " : "Notification "}{rule.delivery ? label(rule.delivery) : "—"}</span>
  </>} trailing={<div style={{display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap"}}><label>{zh ? "每日上限 " : "Daily limit "}<input type="number" min={1} max={288} required style={{width: "5em", color: "inherit", background: "transparent", border: "1px solid currentColor", borderRadius: 6, padding: 4}}
      value={value} disabled={save.isPending} onChange={e => setDraft({ version: draft?.version ?? rule.version, value: e.target.value })} /></label>
    <TextButton disabled={!draft || !Number.isInteger(+value) || +value < 1 || +value > 288 || save.isPending} onClick={() => save.mutate()}>{zh ? "保存" : "Save"}</TextButton>
    {save.isError && <span role="alert">{running ? (zh ? "任务执行中，请结束后重试" : "Try again after this run") : (zh ? "保存失败，请重新加载" : "Save failed. Reload")}
      <TextButton onClick={() => { save.reset(); setDraft(undefined); refresh(); }}>{zh ? "重新加载" : "Reload"}</TextButton></span>}
  </div>} />;
}
export function Schedules({ session }: { session: Session }) {
  const { language } = useI18n(), zh = language === "zh-CN";
  const rules = useQuery({ queryKey: ["schedules", session.owner], retry: false, refetchInterval: 15000,
    queryFn: ({signal}) => request<{data: Rule[]}>(endpoint + "?summary=1", { token: session.token, signal }) });
  const refresh = () => void rules.refetch();
  return <SettingsSection title={zh ? "定时任务 · 每日 1–288 次，默认 24 次" : "Schedules · 1–288 runs per day, default 24"}>
    {rules.isError ? <ListRow title={zh ? "定时任务读取失败" : "Could not load schedules"} trailing={<TextButton onClick={refresh}>{zh ? "重试" : "Retry"}</TextButton>} />
      : rules.data?.data.length ? rules.data.data.map(rule => <Schedule key={rule.id} {...{session,rule,refresh}} />)
      : <ListRow title={rules.isPending ? "…" : zh ? "暂无定时任务" : "No schedules"} />}
  </SettingsSection>;
}
