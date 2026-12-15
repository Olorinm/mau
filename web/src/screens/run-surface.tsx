import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AgentInteraction, processTimeline, projectHostMessage, projectHostInteraction, placeHostInteraction, type HostInteractionAnswer } from "@olorinm/agent-ui/agent-host";
import { RunMessage, type ChatResourceAction, type ChatResourceRef, type PartnerLinkResolver, type RunIncoming } from "@olorinm/agent-ui/pages";
import { Button, useOptionalToast } from "@olorinm/agent-ui/app";
import { normalizeFileMarkdownLinks, normalizePartFileLinks, openChatResource } from "./resource-open";
import { mauApi } from "../api/client";
import { answerInteraction, describeInteraction, type Interaction as HostRequest, type InteractionAnswer, type NativeRequest } from "@olorinm/agent-host/interactions";
import { blockBuildReload } from "../build-version";
import { ApiError } from "../api/http";
import { runApi, RunReader, type RunDetail } from "../api/runs";
import { errorMessage, errorSentence, useI18n } from "../i18n";
import {OpenWorkspace} from "./workspace";
import { runDiagnostics } from "./run-diagnostics";
import { localizeApprovalChoices } from "./approval-dock";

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

function Interaction({ call, claimId, api, active, onAnswered, controls }: {
  call: RunDetail["calls"][number]; claimId: string; api: ReturnType<typeof runApi>; active: boolean; onAnswered(): Promise<unknown>; controls?: RunControls | undefined;
}) {
  const { language } = useI18n(), zh = language === "zh-CN";
  const request = describeInteraction({ method: call.name, params: call.input } as NativeRequest);
  const pending = active && call.status === "pending" && Date.parse(call.deadlineAt) > Date.now();
  return <div className="mau-interaction" data-call-id={call.id}>
    <AgentInteraction requestId={call.id} request={request} disabled={!pending}
      {...(zh ? { labels: { expired: "请求已结束", details: "请求详情", schema: "表单结构", native: "原生请求", json: "JSON 回答", completed: "已完成此步骤", submit: "提交回答", decline: "拒绝", cancel: "取消请求", invalidForm: "请检查标出的字段", objectRequired: "请填写 JSON 对象" } } : {})}
      onReply={async (answer: HostInteractionAnswer) => {
        try { await sendAnswer(api, controls, claimId, call.id, request, answer as InteractionAnswer); }
        finally { await onAnswered(); }
      }} />
    {!pending ? <p className="mau-muted">{call.status === "completed" ? zh ? "已处理" : "Answered" : zh ? "请求已结束或过期" : "Request closed or expired"}</p> : null}
  </div>;
}

/** The fields a run surface reads; a Router task or a ledger turn (TurnDetail) both provide them. */
export interface TaskLike {
  id: string; status: string; cancelRequested?: boolean;
  runs: ReadonlyArray<{ claimId: string; runId: string | null; phase: string; toolCount?: number; summary?: {durationMs?:number;plan?:{done:number;total:number};rejected?:boolean;externalFailed?:boolean} }>;
}

function RunSurface({ task, run, token, agentId, fallback, onInsertPrompt, controls, partnerLink, incoming, waiting }: { task: TaskLike; run?: TaskLike["runs"][number] | undefined; waiting?: string | undefined; token: string; agentId: string; fallback: string; onInsertPrompt(prompt: string): void; controls?: RunControls | undefined;
  partnerLink?: PartnerLinkResolver | undefined; incoming?: RunIncoming[] | undefined }) {
  const { t, language } = useI18n(), zh = language === "zh-CN";
  const toastContext = useOptionalToast();
  const openWorkspace=useContext(OpenWorkspace);
  const handleOpenResource = (resource: ChatResourceRef, action?: ChatResourceAction) => {
    if(resource.path && action==="preview" && run?.runId && openWorkspace) {
      openWorkspace({kind:"workspace",agentId,runId:run.runId,path:resource.path}); return;
    }
    openChatResource(resource, action, {
      notify: (title) => toastContext?.toast({ kind: "info", title }),
      zh,
    });
  };
  const queries = useQueryClient();
  const api = useMemo(() => runApi(token, agentId), [token, agentId]);
  const claimId = run?.claimId ?? task.id;
  const canRead = Boolean(run?.runId);
  const reader = useMemo(() => new RunReader(api, claimId), [api, claimId]);
  const uncertain = run?.phase === "unknown" || task.status === "unknown";
  const terminal = uncertain || ["completed", "failed", "canceled", "rejected"].includes(task.status);
  const key = ["run", token, agentId, claimId];
  const [opened, setOpened] = useState(false);
  // The ledger already has the delivered reply. Fetch a finished process
  // only on expansion, or finish draining a stream we are already following.
  const query = useQuery<Awaited<ReturnType<RunReader["refresh"]>>>({ queryKey: key,
    enabled: q => canRead && (!terminal || opened || q.state.data?.detail.run.status === "running" || !!q.state.data?.more),
    retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false,
    queryFn: async ({ signal }) => {
      let result = await reader.refresh(signal);
      while (terminal && result.more) result = await reader.refresh(signal);
      return result;
    },
    ...(terminal ? { staleTime: Infinity, gcTime: 30 * 60_000 } : {}),
    refetchInterval: (query) => query.state.error ? false : query.state.data?.more ? 100 : !query.state.data || query.state.data.detail.run.status === "running" ? 1000 : false });
  const stopping = useStopping(controls?.cancelRequestedAt);
  const cancel = useMutation({ mutationFn: () => controls?.cancel ? controls.cancel() : api.cancel(task.id),
    onSuccess: () => queries.invalidateQueries({ queryKey: ["run-tasks", token, agentId] }) });
  // The ledger can finish before the last Host poll. Keep draining the process, but never
  // let a stale running snapshot hide the delivered reply or keep interactions active.
  const data = canRead ? query.data : undefined;
  const staleRun = terminal && data?.detail.run.status === "running";
  const active = !terminal && data?.detail.run.status === "running";
  const calls = data?.detail.calls.filter((call) => call.kind === "interaction") ?? [];
  const pending = active && calls.some((call) => call.status === "pending" && Date.parse(call.deadlineAt) > Date.now());
  useEffect(() => blockBuildReload(active), [active]);
  const terminalStatus = task.status === "canceled" ? "cancelled" : task.status;
  const status = terminal && (!data || staleRun) ? terminalStatus : data?.detail.run.status;
  // A finished task already has its delivered reply, so it never shows a loading state.
  const errorCode = data?.detail.run.outcome?.error;
  const login = errorCode === "native_login_required:opencode"
    ? (zh ? "需要登录 OpenCode。在伙伴所在机器的终端运行 opencode auth login；云端由环境管理员操作。登录完成后重新发送。" : "In the partner’s runtime terminal, run opencode auth login, then resend.")
    : errorCode === "native_login_required:kimi" ? (zh ? "需要登录 Kimi。在伙伴所在机器的终端启动 kimi，输入 /login；云端由环境管理员操作。登录完成后重新发送。" : "In the partner’s runtime terminal, start kimi and enter /login, then resend.") : undefined;
  const label = login ?? (uncertain ? zh ? "执行中断，等待确认" : "Interrupted, awaiting confirmation"
    : (controls ? stopping : task.cancelRequested) && !terminal ? zh ? "正在停止…" : "Stopping…"
    : !canRead && !terminal ? waiting ?? (zh ? "正在执行" : "Running")
    : !data && !terminal ? query.error ? zh ? "执行详情暂不可用" : "Execution details unavailable" : zh ? "正在读取执行过程…" : "Loading execution…"
    : active ? pending ? zh ? "等待你的回应" : "Waiting for your response" : zh ? "正在执行" : "Running"
    : data?.detail.run.outcome?.error === "model_refusal" ? zh ? "模型拒绝了这次请求" : "Model refused the request"
    : status === "completed" ? zh ? "已完成" : "Completed" : status === "cancelled" ? zh ? "已取消" : "Cancelled" : zh ? "执行未完成" : "Execution failed");
  // A sleeping partner is woken only by an explicit expansion.
  const sleeping = !data && terminal && query.error instanceof ApiError && query.error.code === "environment_not_ready";
  // Until a finished run's process arrives, hold its place with the same collapsed row.
  const placeholder = canRead && !data && terminal;
  const plan = useMemo(()=>processTimeline(data?.view.events??[]).steps,[data?.view.events]);
  const saved=run?.summary;
  const duration = saved?.durationMs ?? (data ? Date.parse(String(data.detail.run.finishedAt))-Date.parse(String(data.detail.run.createdAt)):NaN);
  const durationLabel = Number.isFinite(duration) ? (zh?"用时 ":"")+Math.max(1,Math.round(duration/1000))+(zh?" 秒":"s") : "";
  const tally=saved?.plan;
  const processLabel = saved ? [zh?"已处理":"Processed",durationLabel,tally?.total ?
    (tally.done===tally.total && status==="completed"?"✓ ":"")+tally.done+"/"+tally.total+(zh?" 步":" steps"):"",
    saved.rejected?(zh?"已拒绝":"Declined"):""].filter(Boolean).join(" · ") : run?.toolCount
    ? (zh ? `执行过程 · ${run.toolCount} 次工具调用` : `Process · ${run.toolCount} tool ${run.toolCount === 1 ? "call" : "calls"}`)
    : zh ? "执行过程" : "Process";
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
  const failure = cancel.error ?? (opened ? wake.error : null) ?? (sleeping || (terminal && !opened) ? null : query.error);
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
  const projected = data ? normalizePartFileLinks(projectHostMessage(data.view.events, {active, answer: answer ?? "", detailsLabel: zh ? "参数与结果" : "Input and output",
    describeError: (code, tool) => errorSentence(t, code) ?? (/(^|\.)partners$/.test(tool) ? errorMessage(t, code) : undefined)})) : [];
  // Replace partial native text with the delivered message while retaining the process rows.
  const parts = staleRun && fallback ? projected.filter(part => part.type !== "text") : projected;
  for (const {call, request} of interactions) {
    const available = active && call.status === "pending" && Date.parse(call.deadlineAt) > Date.now();
    const chosen = request.choices?.find(choice => sameNativeAnswer(answerInteraction(request, {choice: choice.id}), call.result));
    const interactionStatus = call.status === "completed" ? request.kind === "approval" ? chosen ? chosen.allows ? "approved" : "rejected" : "completed" : "answered" : available ? "pending" : "canceled";
    const part = projectHostInteraction(call.id, request, {status: interactionStatus, result: call.result,
      ...(available ? {} : {disabledReason: zh ? "请求已结束或过期" : "Request closed or expired"})});
    if (part) {
      if (part.phase === "approval" && part.interaction?.choices?.length) {
        part.interaction = { ...part.interaction, choices: localizeApprovalChoices(part.interaction.choices, zh) };
      }
      placeHostInteraction(parts, part);
    }
  }
  const reply = async (id: string, action: string, response?: unknown) => {
    const entry = interactions.find(entry => entry.call.id === id);
    if (!entry) throw new Error(zh ? "请求不存在" : "Request unavailable");
    const answer = action === "answer" || action === "approve" ? response as InteractionAnswer : {action: action === "reject" ? "decline" : action} as InteractionAnswer;
    try { await sendAnswer(api, controls, claimId, id, entry.request, answer); }
    finally { await query.refetch(); }
  };
  return <section className="mau-run" data-density="compact" data-run-id={run?.claimId} aria-label={label}>
    {failure ? <p role="alert">{errorMessage(t, failure instanceof ApiError ? failure.code : "request_failed")} <Button onClick={() => void query.refetch()}>{zh ? "重试" : "Retry"}</Button></p> : null}
    {interactions.filter(({request,call}) => active && call.status==="pending" && Date.parse(call.deadlineAt)>Date.now() && request.kind !== "approval" && request.kind !== "questions").map(({call}) =>
      <Interaction key={call.id} call={call} claimId={claimId} api={api} active={active} onAnswered={() => query.refetch()} controls={controls} />)}
    <RunMessage plan={plan} duration={durationLabel} id={claimId} parts={parts} fallbackText={!data || staleRun ? normalizeFileMarkdownLinks(fallback) : ""}
      onProcessToggle={setOpened}
      {...(placeholder || notes.length ? {placeholder: {
        label: wake.isPending ? zh ? "正在唤醒伙伴…" : "Waking the partner…" : processLabel,
        content: notes.length ? notes : sleeping ? <p className="mau-muted">{wake.isPending ? zh ? "伙伴醒来后会自动加载执行过程。" : "The process loads once the partner is awake."
          : <>{zh ? "伙伴暂时不可用。" : "Partner unavailable. "}<Button onClick={() => wake.mutate()}>{zh ? "重试唤醒" : "Retry wake-up"}</Button></>}</p>
          : opened && query.isFetching ? <p className="mau-muted">{zh ? "正在加载步骤…" : "Loading steps…"}</p> : null,
      }} : {})}
      status={uncertain ? "interrupted" : !data && !terminal ? query.error ? "failed" : "running" : active ? "running" : status === "completed" ? "done" : status === "cancelled" ? "interrupted" : "failed"}
      {...((!data && !terminal && query.error) || uncertain || status === "cancelled" || status === "failed" ? {statusText: label} : {})}
      {...(active || (!data && !terminal && !query.error) ? {agentPresentation: {state: pending || (!canRead && waiting) ? "listening" as const : "working" as const, label: active || !canRead ? label : zh ? "正在执行" : "Running"}} : {})}
      {...(!terminal && (controls ? !!controls.cancel : active) ? {cancel: {pending: cancel.isPending || (controls ? stopping : !!task.cancelRequested), onCancel: () => cancel.mutate()}} : {})}
      {...(partnerLink ? {partnerLink} : {})} {...(incoming ? {incoming} : {})}
      onOpenResource={handleOpenResource}
      onResolveApproval={reply} onResolveQuestion={reply} onInsertPrompt={onInsertPrompt} />
    {diagnostics.startupFailures.map(server => <p key={"startup:" + server} role="alert">
      {[zh ? "MCP 服务启动失败" : "MCP server failed to start", server].filter(Boolean).join(" · ")}
    </p>)}
    {diagnostics.callFailures.map(server => <p key={"call:" + server} role="alert">
      {[zh ? "MCP 工具调用失败" : "MCP tool call failed", server].filter(Boolean).join(" · ")}
    </p>)}
    {data?.truncated ? <p className="mau-muted">{zh ? "部分执行过程未能保留。" : "Part of the execution process was not retained."}</p> : null}

  </section>;
}

/**
 * Queued or starting: the same "working" line a running reply shows, in the same place. `waiting` says what a turn
 * that cannot start yet waits for: the computer of a partner that runs on one.
 */
export function WorkingSurface({ fallback = "", waiting, controls }: { fallback?: string; waiting?: string | undefined; controls?: RunControls | undefined }) {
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
  return <RunMessage id="working" parts={[]} fallbackText={normalizeFileMarkdownLinks(fallback)} status="running"
    agentPresentation={waiting ? { state: "listening", label: waiting } : { state: "working", label: zh ? "正在执行" : "Running" }}
    {...(cancelControl ? { cancel: cancelControl } : {})}
    onOpenResource={(resource, action) => openChatResource(resource, action, {
      notify: (title) => toastContext?.toast({ kind: "info", title }),
      zh,
    })}
    onResolveApproval={() => undefined} onResolveQuestion={() => undefined} onInsertPrompt={() => undefined} />;
}

export function TaskSurface({ task, token, agentId, fallback, onInsertPrompt, controls, partnerLink, waiting, incoming }: { task: TaskLike; token: string; agentId: string; fallback: string; onInsertPrompt(prompt: string): void; controls?: RunControls | undefined;
  waiting?: string | undefined;
  /** What opens a partner that an activity row of the run names. */
  partnerLink?: PartnerLinkResolver | undefined;
  /** What another partner sent that this reply answers: the first rows of its first run. */
  incoming?: RunIncoming[] | undefined }) {
  // The first run owns the incoming message, even before its claim or execution history
  // arrives. Keep its component mounted so both the process and the message stay open.
  const runs = task.runs.length ? task.runs : [undefined];
  return <>{runs.map((run, index) => <RunSurface key={index === 0 ? task.id : run?.claimId}
    task={task} run={run} token={token} agentId={agentId} fallback={index === runs.length - 1 ? fallback : ""} waiting={waiting}
    onInsertPrompt={onInsertPrompt} controls={controls} partnerLink={partnerLink} incoming={index === 0 ? incoming : undefined} />)}</>;
}
