import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueries, useQueryClient } from "@tanstack/react-query";
import { AgentInteraction, answerForm, processTimeline, projectHostMessage, projectHostInteraction, placeHostInteraction, type HostInteractionAnswer } from "@olorinm/agent-ui/agent-host";
import { SharedChatProvider, useInteractionDock, RunMessage, type ChatResourceAction, type ChatResourceRef, type PartnerLinkResolver, type RunIncoming } from "@olorinm/agent-ui/pages";
import type { AnswerSegment } from "../api/ledger";
import type { ToolPart } from "@olorinm/agent-ui";
import { Button, useOptionalToast } from "@olorinm/agent-ui/app";
import { normalizeFileMarkdownLinks, normalizePartFileLinks, openChatResource } from "./resource-open";
import { mauApi } from "../api/client";
import { answerInteraction, describeInteraction, type Interaction as HostRequest, type InteractionAnswer, type NativeRequest } from "@olorinm/agent-host/interactions";
import { blockBuildReload } from "../build-version";
import { ApiError } from "../api/http";
import { RunPoll } from "../api/run-poll";
import { runApi, type RunSnapshot, type RunDetail } from "../api/runs";
import { cardErrorMessage, errorMessage, errorSentence, localizeApprovalChoices, useI18n } from "../i18n";
import {OpenWorkspace} from "./workspace";
import { InlineError } from "./inline-error";
import { formatRunDuration } from "./run-duration";
import { runDiagnostics } from "./run-diagnostics";

function sameNativeAnswer(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  const a = left as Record<string, unknown>, b = right as Record<string, unknown>;
  return Object.keys(a).length === Object.keys(b).length && Object.keys(a).every(key => Object.hasOwn(b, key) && sameNativeAnswer(a[key], b[key]));
}

/**
 * Optional owner controls of a run surface. The ledger console (ADR 0005 16.7) answers through the card endpoint and
 * cancels and steers through the turn endpoints; without them the run API is used.
 */
export interface RunControls {
  canAnswer?(callId: string): boolean;
  answer?(callId: string, request: HostRequest, answer: InteractionAnswer): Promise<unknown>;
  cancel?(): Promise<unknown>;
  cancelRequestedAt?: number;
}
function useStopping(at?: number) {
  const [expired, setExpired] = useState(0);
  useEffect(() => {
    if (!at) return;
    const timer = setTimeout(() => setExpired(at), Math.max(0, at + 10_000 - Date.now()));
    return () => clearTimeout(timer);
  }, [at]);
  return !!at && expired !== at && Date.now() < at + 10_000;
}
const sendAnswer = (api: ReturnType<typeof runApi>, controls: RunControls | undefined, claimId: string, callId: string, request: HostRequest, answer: InteractionAnswer) =>
  controls?.answer ? controls.answer(callId, request, answer) : api.answer(claimId, callId, answerInteraction(request, answer));

const interactionLabels = ["expired", "invalidForm", "details", "schema", "native", "json", "multiple", "unsupportedUrl", "completed",
  "submit", "decline", "cancel", "objectRequired"] as const;

function Interaction({ call, request, claimId, api, onAnswered, controls }: {
  call: RunDetail["calls"][number]; claimId: string; api: ReturnType<typeof runApi>; request: HostRequest; onAnswered(): Promise<unknown>; controls?: RunControls | undefined;
}) {
  const { t } = useI18n();
  const dock = useInteractionDock("call:" + call.id);
  const labels = Object.fromEntries(interactionLabels.map(key => [key, t(`interaction.${key}`)]));
  const card = <div className="mau-interaction" data-call-id={call.id}>
    <SharedChatProvider>
      <AgentInteraction requestId={call.id} request={request}
        labels={labels}
        onReply={async (answer: HostInteractionAnswer) => {
          try { await sendAnswer(api, controls, claimId, call.id, request, answer as InteractionAnswer); }
          finally { await onAnswered(); }
        }} />
    </SharedChatProvider>
  </div>;
  return dock ? dock(card) : card;
}

/** The fields a run surface reads; a Router task or a ledger turn (TurnDetail) both provide them. */
export interface TaskLike {
  native?: boolean;
  /** Read-only view from the sending thread. Empty after the result has arrived. */
  delegatedAt?: string | undefined;
  id: string; status: string; cancelRequested?: boolean; error?: string | undefined;
  runs: ReadonlyArray<{ claimId: string; runId: string | null; phase: string; error?: string | null; toolCount?: number; summary?: {durationMs?:number;plan?:{done:number;total:number};rejected?:boolean;externalFailed?:boolean} }>;
}

function turnSummary(runs: TaskLike["runs"]) {
  if (runs.length < 2) return runs[0]?.summary;
  const plans = runs.flatMap(run => run.summary?.plan ?? []);
  return {
    ...(runs.every(run => run.summary?.durationMs != null)
      ? { durationMs: runs.reduce((n, run) => n + run.summary!.durationMs!, 0) } : {}),
    ...(plans.length ? { plan: plans.reduce((a, b) => ({ done: a.done + b.done, total: a.total + b.total })) } : {}),
    toolCount: runs.reduce((n, run) => n + (run.toolCount ?? 0), 0),
    rejected: runs.some(run => run.summary?.rejected),
  };
}

function useElapsed(since: number | undefined, delay: number) {
  const [elapsed, setElapsed] = useState<number>();
  useEffect(() => {
    if (since === undefined) return;
    const timer = setTimeout(() => setElapsed(since), Math.max(0, since + delay - Date.now()));
    return () => clearTimeout(timer);
  }, [since, delay]);
  return since !== undefined && elapsed === since;
}

function progressError(error: unknown, zh: boolean) {
  if (error instanceof ApiError) {
    if (error.code.endsWith("_scope_mismatch")) return zh ? "执行记录与当前会话不匹配" : "Execution does not match this session";
    if (error.status === 401 || error.code === "access_session_expired") return zh ? "请重新登录后查看执行进度" : "Sign in again to view progress";
    if (error.status === 403) return zh ? "无权查看此执行进度" : "Access to this execution is denied";
    if (error.status === 404) return zh ? "找不到此执行记录" : "Execution record not found";
    if (error.code === "invalid_response") return zh ? "执行进度数据异常" : "Invalid execution data";
    if (error.status === 413) return zh ? "执行详情过大，无法加载" : "Execution details are too large to load";
  }
  return zh ? "暂时无法读取执行详情" : "Execution details unavailable";
}

function RunSurface({ task, run, token, agentId, fallback, segments, controls, partnerLink, incoming, waiting, steps }: { task: TaskLike; run?: TaskLike["runs"][number] | undefined; waiting?: string | undefined; token: string; agentId: string; fallback: string; segments?: AnswerSegment[] | undefined; controls?: RunControls | undefined;
  partnerLink?: PartnerLinkResolver | undefined; incoming?: RunIncoming[] | undefined; steps?: ToolPart[] | undefined }) {
  const { t, language } = useI18n(), zh = language === "zh-CN";
  const toastContext = useOptionalToast();
  const openWorkspace=useContext(OpenWorkspace);
  const handleOpenResource = (resource: ChatResourceRef, action?: ChatResourceAction) => {
    const runId = run?.runId;
    openChatResource(resource, action, {
      ...(runId && openWorkspace ? {
        preview: (path: string) => openWorkspace({ kind: "workspace", agentId, runId, path }),
      } : {}),
      notify: (title) => toastContext?.toast({ kind: "info", title }),
      zh,
    });
  };
  const queries = useQueryClient();
  const api = useMemo(() => runApi(token, agentId), [token, agentId]);
  const claimId = run?.claimId ?? task.id;
  const poll = useMemo(() => new RunPoll(api, claimId, run?.runId), [api, claimId, run?.runId]);
  const delegated = task.delegatedAt !== undefined;
  const canRead = Boolean(run?.runId);
  const uncertain = run?.phase === "unknown" || task.status === "unknown";
  const terminal = uncertain || ["completed", "failed", "canceled", "rejected"].includes(task.status);
  const key = ["run", token, agentId, claimId, run?.runId];
  const [opened, setOpened] = useState(false);
  // The ledger already has the delivered reply. Fetch a finished process
  // only on expansion, or finish draining a stream we are already following.
  const query = useQuery<RunSnapshot>({ queryKey: key,
    enabled: q => canRead && (!terminal || opened || (!delegated && (q.state.data?.detail.run.status === "running" || !!q.state.data?.more))),
    retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false,
    // A thread switch unmounts the surface. Resume the last committed cursor,
    // including its source, rather than replacing cached progress with page one.
    queryFn: ({ signal, queryKey }) =>
      poll.read(queries.getQueryData<RunSnapshot>(queryKey), signal),
    gcTime: 30 * 60_000,
    staleTime: terminal ? Infinity : 0,
    refetchInterval: ({state: {data, error, fetchStatus}}) =>
      fetchStatus === "idle" ? poll.interval(error, data, terminal) : false });
  // A retry may allocate another claim for the same turn. Only the current claim
  // drives live controls. Earlier calls belong to the same, lazily opened history.
  const earlier = task.runs.slice(0, -1).filter(item => item.runId);
  const history = useQueries({ queries: earlier.map(item => ({
    queryKey: ["run", token, agentId, item.claimId, item.runId],
    enabled: opened,
    staleTime: Infinity, retry: false,
    queryFn: async ({ signal, queryKey }) => {
      const reader = new RunPoll(api, item.claimId, item.runId);
      let previous = queries.getQueryData<RunSnapshot>(queryKey);
      do { previous = await reader.read(previous, signal); } while (previous.more);
      return previous;
    },
  })) });
  const stopping = useStopping(controls?.cancelRequestedAt);
  const cancel = useMutation({ mutationFn: () => controls?.cancel ? controls.cancel() : api.cancel(task.id),
    onSuccess: () => queries.invalidateQueries({ queryKey: ["run-tasks", token, agentId] }) });
  // The ledger can finish before the last Host poll. Keep draining the process, but never
  // let a stale running snapshot hide the delivered reply or keep interactions active.
  const data = canRead ? query.data : undefined;
  const staleRun = terminal && data?.detail.run.status === "running";
  const failure = query.error ?? (query.isFetching ? poll.failure?.error : undefined);
  const interrupted = !!failure && !(failure instanceof Error && failure.name === "AbortError")
    && !poll.canRetry(failure, data, terminal);
  const blocked = interrupted && !terminal;
  const since = failure && !interrupted ? poll.failure?.since : undefined;
  const reconnecting = useElapsed(since, 4000);
  const manual = useElapsed(since, 30000);
  const active = !terminal && !blocked && data?.detail.run.status === "running";
  const calls = data?.detail.calls.filter((call) => call.kind === "interaction") ?? [];
  const pending = active && calls.some((call) => call.status === "pending" && (call.deadlineAt == null || Date.parse(call.deadlineAt) > Date.now()));
  useEffect(() => blockBuildReload(active), [active]);
  const terminalStatus = task.status === "canceled" ? "cancelled" : task.status;
  const status = terminal && (!data || staleRun) ? terminalStatus : data?.detail.run.status;
  // A finished task already has its delivered reply, so it never shows a loading state.
  const errorCode = data?.detail.run.outcome?.error ?? run?.error ?? task.error;
  const reason = errorCode === "run_deadline_exceeded" || errorCode === "execution_deadline_exceeded"
    ? zh ? "已到任务截止时间" : "Task deadline reached"
    : errorCode === "host_shutdown" ? zh ? "执行服务已关闭" : "Execution host shut down"
    : errorCode === "session_storage_changed" ? zh ? "会话存储位置已更改" : "Session storage changed"
    : errorCode && /^[a-z][a-z0-9_]{1,79}$/.test(errorCode) && errorCode !== "cancelled" ? errorCode : undefined;
  const login = errorCode === "native_login_required:opencode"
    ? (zh ? "需要登录 OpenCode。在伙伴所在机器的终端运行 opencode auth login；云端由环境管理员操作。登录完成后重新发送。" : "In the partner’s runtime terminal, run opencode auth login, then resend.")
    : errorCode === "native_login_required:kimi" ? (zh ? "需要登录 Kimi。在伙伴所在机器的终端启动 kimi，输入 /login；云端由环境管理员操作。登录完成后重新发送。" : "In the partner’s runtime terminal, start kimi and enter /login, then resend.") : undefined;
  const label = login ?? (uncertain ? zh ? "执行中断，等待确认" : "Interrupted, awaiting confirmation"
    : (controls ? stopping : task.cancelRequested) && !terminal ? zh ? "正在停止…" : "Stopping…"
    : !canRead && !terminal ? waiting ?? (zh ? "正在执行" : "Running")
    : blocked ? progressError(failure, zh)
    : !data && !terminal ? zh ? "正在读取执行过程…" : "Loading execution…"
    : active ? pending ? zh ? "等待你的回应" : "Waiting for your response" : zh ? "正在执行" : "Running"
    : errorCode === "model_refusal" ? zh ? "模型拒绝了这次请求" : "Model refused the request"
    : reason && (status === "failed" || status === "rejected") ? reason
    : status === "completed" ? zh ? "已完成" : "Completed" : status === "cancelled" ? zh ? task.cancelRequested ? "已由你停止" : "已停止" : "Stopped" : zh ? "执行未完成" : "Execution failed");
  // A sleeping partner is woken only by an explicit expansion.
  const sleeping = !delegated && !data && terminal && query.error instanceof ApiError && query.error.code === "environment_not_ready";
  // Until a finished run's process arrives, hold its place with the same collapsed row.
  const placeholder = (canRead && !data && terminal) || (earlier.length > 0 && !history.some(q => q.data));
  const currentPlan = useMemo(()=>processTimeline(data?.view.events??[]).steps,[data?.view.events]);
  const plan = earlier.length ? [...history.flatMap((q, i) => processTimeline(q.data?.view.events ?? []).steps.map(step => ({
    ...step, stepId: earlier[i]!.claimId + ":" + step.stepId,
  }))), ...currentPlan] : currentPlan;
  const saved = turnSummary(task.runs);
  const duration = saved?.durationMs ?? (data ? Date.parse(String(data.detail.run.finishedAt))-Date.parse(String(data.detail.run.createdAt)):NaN);
  const delegatedSince = !terminal && task.delegatedAt ? Date.parse(task.delegatedAt) : undefined;
  const [now, tick] = useState(Date.now);
  useEffect(() => {
    if (delegatedSince === undefined) return;
    const timer = window.setInterval(() => tick(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [delegatedSince]);
  const durationLabel = delegatedSince === undefined
    ? formatRunDuration(duration, zh, "completed")
    : formatRunDuration(now - delegatedSince, zh, "live");
  const wake = useMutation({
    mutationFn: async () => {
      const api = mauApi(token);
      // An environment that is already awake (or waking) needs no resume request.
      await api.environmentAction(agentId, "resume").catch(() => undefined);
      for (let attempt = 0; attempt < 60; attempt++) {
        const environment = await api.environment(agentId);
        if (environment.state === "ready" && !environment.busy) break;
        await new Promise((resolve) => setTimeout(resolve, 1500));
      }
      await query.refetch();
    },
  });
  const requestedWake = useRef(false);
  const wakeRun = wake.mutate;
  useEffect(() => {
    if (!opened) requestedWake.current = false;
    else if (sleeping && !requestedWake.current) {
      requestedWake.current = true;
      wakeRun();
    }
  }, [opened, sleeping, wakeRun]);
  const stoppingNow = !terminal && (cancel.isPending || (controls ? stopping : task.cancelRequested));
  const notice = stoppingNow ? (zh ? "正在停止…" : "Stopping…")
    : terminal || pending ? undefined
    : blocked ? progressError(failure, zh)
    : reconnecting ? (zh ? "进度更新暂时中断，正在重连…" : "Progress updates paused. Reconnecting…") : undefined;
  const refresh = <Button disabled={query.isFetching} onClick={() => void query.refetch()}>{zh ? "立即刷新" : "Refresh now"}</Button>;
  const historyError = terminal && opened && !sleeping && interrupted;
  const historyNotice = historyError ? <p className="mau-muted">{progressError(failure, zh)} {refresh}</p> : null;
  const diagnosticLabels: Record<string, string> = zh
    ? { mcp: "MCP 工具", plugin: "插件", auth: "登录或凭据", runtime: "内核运行" }
    : { mcp: "MCP tools", plugin: "Plugin", auth: "Login or credentials", runtime: "Runtime" };
  const diagnostics = useMemo(() => runDiagnostics(data?.view.events ?? []), [data?.view.events]);
  const readable:Record<string,string> = zh
    ? {hook_failed:"钩子执行失败",tool_search_failed:"工具检索失败",retry:"正在重试",rate_limit:"已达到使用上限",runtime_error:"内核运行错误"}
    : {hook_failed:"Hook failed",tool_search_failed:"Tool lookup failed",retry:"Retrying",rate_limit:"Rate limit reached",runtime_error:"Runtime error"};
  const notes = diagnostics.details.map(({category, trace}) =>
    <p key={category + trace} className="mau-muted">{[zh ? "内核诊断" : "Kernel diagnostic", diagnosticLabels[category], readable[trace] ?? trace].filter(Boolean).join(" · ")}</p>);
  const answer = active ? data?.view.text : data?.detail.run.answer || data?.view.text || fallback;
  const interactions = calls.map(call => ({call, request: describeInteraction({method: call.name, params: call.input} as NativeRequest)}));
  // A refused call of a product tool says why in words; the partners tool always does, whatever its code.
  const projected = data ? normalizePartFileLinks(projectHostMessage(data.view.events, {active, answer: answer ?? "", detailsLabel: t("run.detailsLabel"),
    describeError: (code, tool) => errorSentence(t, code) ?? (/(^|\.)partners$/.test(tool) ? errorMessage(t, code) : undefined)})) : [];
  // Replace partial native text with the delivered message while retaining the process rows.
  const delivered = segments?.length && (terminal || !data || !projected.some(p => p.type === "text"));
  const parts = delivered || (staleRun && fallback) ? projected.filter(part => part.type !== "text") : projected;
  if (delivered) parts.push(...segmentParts(segments));
  if (earlier.length) parts.unshift(...history.flatMap((q, i) => {
    const prefix = earlier[i]!.claimId + ":";
    return projectHostMessage(q.data?.view.events ?? []).filter(part => part.type !== "text").map(part => ({
      ...part, id: prefix + part.id, ...(part.type === "tool" && part.callId ? { callId: prefix + part.callId } : {}),
    }));
  }));
  for (const step of steps ?? []) placeHostInteraction(parts, step);
  const unprojected: typeof interactions = [];
  for (const {call, request} of delegated ? [] : interactions) {
    const available = active && call.status === "pending" && (call.deadlineAt == null || Date.parse(call.deadlineAt) > Date.now());
    // Host polling may precede the ledger event. Only the matching pending card can receive an answer.
    if (available && controls?.canAnswer && !controls.canAnswer(call.id)) continue;
    const chosen = request.choices?.find(choice => sameNativeAnswer(answerInteraction(request, {choice: choice.id}), call.result));
    const interactionStatus = call.status === "completed" ? request.kind === "approval" ? chosen ? chosen.allows ? "approved" : "rejected" : "completed" : "answered" : available ? "pending" : "canceled";
    const part = projectHostInteraction(call.id, request, {status: interactionStatus, result: call.result,
      multipleLabel: t("interaction.multiple"),
      ...(available ? {} : {disabledReason: t("run.requestClosed")})});
    if (part) {
      if (part.phase === "approval" && part.interaction?.choices?.length) {
        part.interaction = { ...part.interaction, choices: localizeApprovalChoices(t, part.interaction.choices) };
      }
      placeHostInteraction(parts, part);
    } else if (available) unprojected.push({ call, request });
  }
  // One answer to "is it still running" for the status and the stop control: a finished run never offers Stop.
  const running = !terminal && (!data || active || blocked);
  const reply = async (id: string, action: string, response?: unknown) => {
    if (delegated) return;
    const entry = interactions.find(entry => entry.call.id === id);
    if (!entry) throw new Error(t("run.requestMissing"));
    let answer: InteractionAnswer = action === "answer" || action === "approve"
      ? response as InteractionAnswer : { action: action === "reject" ? "decline" : action } as InteractionAnswer;
    if (entry.request.kind === "form" && "answers" in answer) {
      answer = answerForm(entry.request, answer.answers, t("run.checkAnswer"));
    }
    try { await sendAnswer(api, controls, claimId, id, entry.request, answer); }
    catch (error) { throw new Error(cardErrorMessage(t, error instanceof ApiError ? error.code : undefined)); }
    finally { await query.refetch(); }
  };
  return <section className="mau-run" data-density="compact" data-run-id={run?.claimId} aria-label={notice ?? label}>
    {cancel.error && !terminal ? <InlineError message={t("run.stopFailed")} retryLabel={t("run.retryStop")} onRetry={() => cancel.mutate()} /> : null}
    {unprojected.map(({call, request}) =>
      <Interaction key={call.id} call={call} request={request} claimId={claimId} api={api} onAnswered={() => query.refetch()} controls={controls} />)}
    <RunMessage plan={plan} processSummary={saved ?? (run?.toolCount ? {toolCount: run.toolCount} : {})} duration={durationLabel} id={claimId} parts={parts} fallbackText={!data || staleRun ? normalizeFileMarkdownLinks(fallback) : ""}
      {...(notice ? {progressNotice: {label: notice, stopped: blocked, action: !stoppingNow && (blocked || manual) ? refresh : null}} : {})}
      onProcessToggle={setOpened}
      {...(placeholder || notes.length || historyError || (delegated && !terminal && !parts.length) ? {placeholder: {
        ...(wake.isPending ? {label: zh ? "正在唤醒伙伴…" : "Waking the partner…"} : {}),
        content: historyNotice ?? (notes.length ? notes : delegated && !terminal && !parts.length ? <p className="mau-muted">{label}</p> : sleeping ? <p className="mau-muted">{wake.isPending ? zh ? "伙伴醒来后会自动加载执行过程。" : "The process loads once the partner is awake."
          : <InlineError message={t(wake.error ? "run.wakeFailed" : "run.partnerUnavailable")} retryLabel={t("run.retryWake")} onRetry={() => wake.mutate()} />}</p>
          : opened && query.isFetching ? <p className="mau-muted">{zh ? "正在加载步骤…" : "Loading steps…"}</p> : null),
      }} : {})}
      status={uncertain ? "interrupted" : running ? "running" : status === "completed" ? "done" : status === "cancelled" ? "interrupted" : "failed"}
      {...(uncertain || status === "cancelled" || status === "failed" || status === "rejected" ? {statusText: label} : {})}
      {...(active || (!data && !terminal && !blocked) ? {agentPresentation: {state: pending || (!canRead && waiting) ? "listening" as const : "working" as const, label: active || !canRead || stoppingNow ? label : zh ? "正在执行" : "Running"}} : {})}
      {...(!delegated && running && (controls ? !!controls.cancel : data?.detail.run.status === "running") ? {cancel: {pending: cancel.isPending || (controls ? stopping : !!task.cancelRequested), onCancel: () => cancel.mutate()}} : {})}
      {...(partnerLink ? {partnerLink} : {})} {...(incoming ? {incoming} : {})}
      onOpenResource={handleOpenResource}
      {...(task.native && run?.runId && openWorkspace ? { resourceContext: { allowParentTextLinks: true } } : {})}
      onResolveApproval={reply} onResolveQuestion={reply} />
    {diagnostics.startupFailures.map(server => <p key={"startup:" + server} role="alert">
      {[zh ? "MCP 服务启动失败" : "MCP server failed to start", server].filter(Boolean).join(" · ")}
    </p>)}
    {diagnostics.callFailures.map(server => <p key={"call:" + server} role="alert">
      {[zh ? "MCP 工具调用失败" : "MCP tool call failed", server].filter(Boolean).join(" · ")}
    </p>)}
    {data?.truncated || history.some(q => q.error || q.data?.truncated) ? <p className="mau-muted">{zh ? "部分执行过程未能保留。" : "Part of the execution process was not retained."}</p> : null}

  </section>;
}

/**
 * Queued or starting: the same "working" line a running reply shows, in the same place. `waiting` says what a turn
 * that cannot start yet waits for: the computer of a partner that runs on one.
 */
function segmentParts(segments: AnswerSegment[] = []) {
  return segments.filter(s => s.text.trim()).map(s => ({ type: "text" as const, id: "answer:" + s.id, text: normalizeFileMarkdownLinks(s.text) }));
}
export function WorkingSurface({ fallback = "", segments, waiting, controls }: { fallback?: string; segments?: AnswerSegment[] | undefined; waiting?: string | undefined; controls?: RunControls | undefined }) {
  const { language } = useI18n(), zh = language === "zh-CN";
  const toastContext = useOptionalToast();
  const [canceling, setCanceling] = useState(false);
  const stopping = useStopping(controls?.cancelRequestedAt);
  const cancelControl = controls?.cancel ? {
    pending: canceling || stopping,
    onCancel: () => {
      if (canceling || stopping) return;
      setCanceling(true);
      void controls.cancel!().catch(() => undefined).finally(() => setCanceling(false));
    },
  } : undefined;
  return <RunMessage id="working" parts={segmentParts(segments)} fallbackText={normalizeFileMarkdownLinks(fallback)} status="running"
    agentPresentation={waiting ? { state: "listening", label: waiting } : { state: "working", label: zh ? "正在执行" : "Running" }}
    {...(cancelControl ? { cancel: cancelControl } : {})}
    onOpenResource={(resource, action) => openChatResource(resource, action, {
      notify: (title) => toastContext?.toast({ kind: "info", title }),
      zh,
    })}
    onResolveApproval={() => undefined} onResolveQuestion={() => undefined} />;
}

export function TaskSurface({ task, token, agentId, fallback, segments, controls, partnerLink, waiting, incoming, steps }: { task: TaskLike; token: string; agentId: string; fallback: string; segments?: AnswerSegment[] | undefined; controls?: RunControls | undefined;
  waiting?: string | undefined;
  /** What opens a partner that an activity row of the run names. */
  partnerLink?: PartnerLinkResolver | undefined;
  /** What another partner sent that this reply answers: the first rows of its first run. */
  incoming?: RunIncoming[] | undefined;
  /** Decisions taken in the conversation about this turn (partner and connector approvals): steps of its last run. */
  steps?: ToolPart[] | undefined }) {
  return <RunSurface task={task} run={task.runs.at(-1)} token={token} agentId={agentId} segments={segments}
    fallback={fallback} waiting={waiting} controls={controls} partnerLink={partnerLink} incoming={incoming} steps={steps} />;
}
