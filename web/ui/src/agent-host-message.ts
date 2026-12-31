import type { QuestionPage } from "./pending-card.js";
import { formFields, questionPages } from "./elicitation.js";
import { timeline } from "./process-plan";
import type { HostEvent, HostInteraction } from "./agent-host.js";
import type { JsonValue, MessagePart, ToolPart } from "./message-parts.js";

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown) => typeof value === "string" ? value : "";
const json = (value: unknown) => value as JsonValue | undefined;

/** The service adapter translates Host events into display records. UI components
 * consume these records without knowing the Host, transport, or native event stream.
 * Native inputs/results are retained; native call IDs are never replaced by tool names.
 * Only provider-labelled commentary belongs to the process. Visible root items
 * keep their first position, even when another tool starts between two deltas.
 */
/** Codex dynamic tool results: text items, with JSON text read as the value it encodes. */
function contentItems(value: unknown): unknown {
  if (!Array.isArray(value) || !value.length) return undefined;
  const items = value.map((item) => {
    const entry = record(item), body = typeof entry.text === "string" ? entry.text : undefined;
    if (body === undefined) return item;
    try { return JSON.parse(body) as unknown; } catch { return body; }
  });
  return items.length === 1 ? items[0] : items;
}

// Claude's MCP bridge and the Host can assign different IDs to the same invocation.
function callSignature(name: string, input: JsonValue): string {
  return JSON.stringify([name, input], (_, value) => value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
}

export function projectHostMessage(events: readonly HostEvent[], options: { active?: boolean; answer?: string; detailsLabel?: string;
  /** What a refused tool call says: the caller's sentence for the error code its result carries, or nothing to keep the row as it is. */
  describeError?(code: string, toolId: string): string | undefined } = {}): MessagePart[] {
  const {visible,plans,summaries,root} = timeline(events);
  events = visible;
  const parts = new Map<string, MessagePart>();
  const phases = new Map<string, string>();
  const calls = new Map<string, ToolPart>();
  const hostCalls = new Set<string>();
  const bridgeCalls = new Map<string, string>();
  let reasoning = "", reasoningTail = "", anonymous = 0, legacy = "", rootThread = root;
  // Deltas are live-only; a completed reasoning item replaces the fragments streamed for it.
  const showReasoning = () => {
    const value = [reasoning, reasoningTail].filter(Boolean).join("\n\n");
    if (value) parts.set("reasoning", { id: "reasoning", type: "reasoning", reasoningId: "reasoning", kernelId: "",
      kind: "summary", text: "", status: options.active ? "running" : "complete", redacted: true });
  };
  // Codex reports each agent message as a native item with a phase; prefer those over
  // the aggregated text stream so commentary is not repeated inside the answer.
  const nativeMessages = events.some(event => {
    const item = record(record(record((event as unknown as Record<string, unknown>).notification).params).item);
    return event.type === "native.notification" && item.type === "agentMessage";
  });
  const commentary = (key: string, value: string) => parts.set(key, { id: key, type: "note", tone: "diagnostic",
    text: value, data: { kind: "agent_message", phase: "commentary", source: "native" } });
  let snapshot: Array<{ id: string; text: string }> | undefined;
  const acpComments = new Set<string>();
  const projected = new Set(events.filter(x=>x.type==="native.tool").map(x=>text(record(x).callId)));
  for (const event of events) {
    const row = event as unknown as Record<string, unknown>;
    if (!nativeMessages && event.type === "assistant.delta") {
      const id = text(row.itemId);
      if (id) {
        const key = "answer:" + id, previous = parts.get(key);
        parts.set(key, { id: key, type: "text", text: (previous?.type === "text" ? previous.text : "") + (event.text ?? "") });
      } else legacy += event.text ?? "";
    }
    if (event.type === "model.response") {
      legacy = event.text ?? legacy;
      if (Array.isArray(row.segments)) snapshot = row.segments;
    }
    if (event.type === "reasoning.delta") {
      reasoningTail = "redacted";
      showReasoning();
    }
    if (event.type === "native.notification") {
      const notification = record(row.notification), params = record(notification.params), item = record(params.item);
      const thread = text(params.threadId) || text(row.threadId);
      rootThread ||= thread;
      // Subagent threads are summarized by their parent's activity rows.
      if (thread && thread !== rootThread) continue;
      const update = record(params.update), messageId = text(update.messageId);
      if (update.sessionUpdate === "agent_message_chunk" && messageId && !record(update._meta)["opencode/child-session"]
          && notification.method !== "opencode/session/child_update") {
        const label = update.phase ?? record(update._meta).phase;
        if (label === "commentary") acpComments.add(messageId);
        if (acpComments.has(messageId)) {
          const key = "commentary:" + messageId, previous = parts.get(key);
          commentary(key, (previous?.type === "note" ? previous.text : "") + text(record(update.content).text));
        }
      }
      const id = text(item.id) || text(params.itemId);
      if (notification.method === "item/completed" && item.type === "reasoning") {
        const lines = (value: unknown) => Array.isArray(value) ? value.map(text).filter(Boolean).join("\n\n") : "";
        const value = lines(item.summary) || lines(item.content);
        if (value || typeof item.startedAtMs === "number") {
          reasoning = "redacted"; reasoningTail = ""; showReasoning();
          const part = parts.get("reasoning");
          if(part?.type==="reasoning" && typeof item.startedAtMs==="number" && typeof item.completedAtMs==="number")
            part.elapsedMs=(part.elapsedMs??0)+Math.max(0,item.completedAtMs-item.startedAtMs);
        }
      }
      if (id && item.phase) phases.set(id, text(item.phase));
      const phase = text(params.phase) || text(item.phase) || phases.get(id);
      const delta = notification.method === "item/agentMessage/delta";
      const complete = notification.method === "item/completed" && item.type === "agentMessage";
      if (id && (delta || complete)) {
        const key = phase === "commentary" ? `commentary:${id}` : `answer:${id}`, previous = parts.get(key);
        const value = delta ? (previous && previous.type !== "tool" && "text" in previous ? previous.text : "") + text(params.delta) : text(item.text);
        if (phase === "commentary") { parts.delete("answer:" + id); commentary(key, value); }
        else if (value) parts.set(key, { id: key, type: "text", text: value });
      }
      if (id && notification.method === "item/commandExecution/outputDelta") {
        const call = calls.get(id);
        if (call) {
          const input = record(call.input);
          call.input = json({ ...input, aggregatedOutput: text(input.aggregatedOutput) + text(params.delta) });
        }
      }
      // Native multi-agent items only arrive as notifications; show them as activity rows.
      if (id && !projected.has(id) && ["subAgentActivity", "collabAgentToolCall","imageView","imageGeneration","contextCompaction"].includes(text(item.type)) &&
          ["item/started", "item/completed"].includes(text(notification.method))) {
        const finished = notification.method === "item/completed";
        const previous = calls.get(id);
        const call: ToolPart = previous ? { ...previous, input: json(item) } : {
          id: `${id}:call`, type: "tool", phase: "call", toolId: text(item.type), callId: id, title: text(item.type), nativeType:text(item.type),
          input: json(item), status: "running", error: "", approvalId: "", approvalStatus: "", approvalReason: "",
          questionId: "", questionStatus: "", questionPrompt: "" };
        const failed = ["failed","error","interrupted","rejected","canceled","cancelled"].includes(text(item.status)) || Number(item.exitCode ?? item.exit_code ?? 0) !== 0;
        if (finished) call.status = failed ? "error" : "complete";
        calls.set(id, call); parts.set(call.id, call);
        if (finished) parts.set(`${id}:result`, { ...call, id: `${id}:result`, phase: "result", result: json(item) });
      }
    }
    if (!["native.tool", "tool.started", "tool.finished"].includes(event.type)) continue;
    const native = record(row.native);
    const callId = text(row.callId) || text(native.id) || text(native.toolCallId) || text(native.tool_use_id);
    const key = callId || `anonymous:${anonymous++}`;
    if (plans.has(key)) continue;
    const previous = calls.get(key);
    // Codex reports MCP progress on the existing call. A late or orphaned
    // notification must never create a tool or reopen a completed one.
    if (event.type === "native.tool" && row.phase === "updated" && native.itemId === key && typeof native.message === "string") {
      if (options.active && previous?.nativeType === "mcpToolCall" && previous.status === "running")
        previous.progress = text(row.summary).trim();
      continue;
    }
    const finished = row.phase === "finished" || event.type === "tool.finished";
    const result = record(row.result);
    const sources = [row, native, record(native.rawOutput), record(native.result), result, record(row.rawOutput)];
    const codes = sources.flatMap(source => [source.exitCode, source.exit_code])
      .filter(code => typeof code === "number" || (typeof code === "string" && /^-?[0-9]+$/.test(code))).map(Number);
    const exit = codes.find(code => code !== 0) ?? codes[0];
    const duration = row.durationMs ?? native.durationMs ?? native.elapsedMs;
    const states = sources.map(source => text(source.status).toLowerCase()).filter(Boolean);
    const declined = states.some(state => ["blocked", "denied", "rejected", "declined"].includes(state));
    const interrupted = states.some(state => ["interrupted", "cancelled", "canceled", "aborted"].includes(state));
    const failed = (exit != null && exit !== 0) || states.some(state => ["failed", "failure", "error"].includes(state)) ||
      sources.some(source => source.isError === true || source.is_error === true || source.success === false || source.ok === false || !!source.error);
    const uncertain = states.some(state => !["complete", "completed", "succeeded", "success", "finished", "done", "ok"].includes(state));
    const nativeName = text(native.name) || text(native.toolName) || text(native.title) || text(native.type);
    const toolId = text(row.tool) || previous?.toolId || nativeName || "tool";
    if (event.type === "tool.started") hostCalls.add(key);
    if (event.type === "native.tool" && native.type === "tool_use" && toolId.startsWith("mcp__agent_host__")) {
      bridgeCalls.set(key, toolId.slice("mcp__agent_host__".length));
    }
    if(event.type==="native.tool" && native.sessionUpdate && /^(?:Run )?mcp_agent-host_/.test(toolId))
      bridgeCalls.set(key,toolId.replace(/^(?:Run )?mcp_agent-host_/,""));
    // Keep the structured native item so original command/search/edit presenters can
    // show meaningful summaries, diff lines and results instead of an opaque JSON list.
    const input = row.input ?? (
      ["commandExecution", "fileChange", "webSearch","imageView","imageGeneration","contextCompaction","subAgentActivity","collabAgentToolCall"].includes(text(native.type)) ? native :
      native.arguments ?? native.input ?? native.rawInput ?? native.args ?? previous?.input ?? row.native);
    const output = row.result ?? native.result ?? native.output ?? native.rawOutput ?? native.content ?? contentItems(native.contentItems) ?? (finished ? row.native : undefined);
    // A product tool's refusal is a code inside its answer; only the caller knows what to say for it.
    const reported = text(native.error) || text(result.error);
    const code = reported || text(record(contentItems(result.contentItems ?? native.contentItems)).error);
    const error = failed ? (code && options.describeError?.(code, toolId)) || reported : "";
    // An ACP agent says what kind of call this is and which files it is about; a title alone need not name either.
    const paths = text(native.sessionUpdate) && Array.isArray(native.locations) ? native.locations.flatMap(place => text(record(place).path) || []) : [];
    const said = { ...(text(native.sessionUpdate) && text(native.kind) ? { kind: text(native.kind) } : previous?.kind ? { kind: previous.kind } : {}),
      ...(paths.length ? { paths } : previous?.paths ? { paths: previous.paths } : {}) };
    const diffs = row.diffs ?? (Array.isArray(native.content) ? native.content.filter(x=>record(x).type==="diff") : undefined);
    const serverName = text(row.server) || text(native.server) || /^mcp__(.+?)__/.exec(toolId)?.[1] || previous?.server;
    const server = serverName && /^[\w.-]{1,48}$/.test(serverName) ? serverName : serverName ? "MCP" : undefined;
    const base: ToolPart = {
      server, nativeType:text(native.type)||previous?.nativeType, effect:text(row.effect)||previous?.effect,
      stageSummary:summaries.get(key), summary:text(row.summary)||text(record(input).toolSummary)||text(record(input).description)||previous?.summary,
      ...(Array.isArray(diffs)&&diffs.length&&{diffs:diffs as JsonValue[]}),
      ...(typeof exit==="number"&&{exitCode:exit}),...(typeof duration==="number"&&{durationMs:duration}),
      id: `${key}:call`, type: "tool", phase: "call", toolId, callId: key, ...said,
      title: toolId, input: json(input), status: "running", error: "", approvalId: "", approvalStatus: "",
      approvalReason: "", questionId: "", questionStatus: "", questionPrompt: "",
    };
    if (!finished) {
      const call = previous ? { ...previous, ...base, ...said, input: json(input ?? previous.input), toolId, title: toolId } : base;
      if (native.partialResult !== undefined) call.result = json(native.partialResult);
      calls.set(key, call); parts.set(call.id, call);
    } else {
      const status = declined ? "rejected" : interrupted ? "interrupted" : failed ? "error" : uncertain ? "incomplete" : "complete";
      if (previous) {
        previous.status = status;
        delete previous.progress;
      }
      parts.set(`${key}:result`, { ...base, id: `${key}:result`, phase: "result", input: previous?.input ?? json(input),
        result: json(output), status, error });
    }
  }
  if (bridgeCalls.size && hostCalls.size) {
    // Consume one Host record per matching bridge record. A failed delivery without a Host
    // counterpart must survive even if another call used exactly the same arguments.
    const reports = new Map<string, ToolPart[]>();
    for (const id of hostCalls) {
      const call = calls.get(id);
      if (!call || call.input === undefined) continue;
      const key = callSignature(call.toolId, call.input);
      const entries = reports.get(key);
      if (entries) entries.push(call);
      else reports.set(key, [call]);
    }
    for (const [id, name] of bridgeCalls) {
      const call = calls.get(id);
      if (!call || call.input === undefined || hostCalls.has(id)) continue;
      const input = {...record(call.input)};
      if (/^(?:Run )?mcp_agent-host_/.test(call.toolId)) delete input.toolSummary;
      const matches = reports.get(callSignature(name, Array.isArray(call.input)||typeof call.input!=="object"?call.input:input as JsonValue));
      if (!matches?.length) continue;
      let index = matches.findIndex(report => report.status === call.status);
      // A Host answer can reach the console before the bridge finishes the same call.
      if (index < 0 && call.status === "running" && matches.length === 1) index = 0;
      if (index >= 0) {
        matches.splice(index, 1);
        parts.delete(call.id);
        parts.delete(`${id}:result`);
      }
    }
  }
  if (!options.active) for (const part of parts.values()) {
    if (part.type === "tool" && part.status === "running") part.status = "interrupted";
  }
  if (snapshot) {
    for (const part of parts.values()) if (part.type === "text") parts.delete(part.id);
    for (const item of snapshot) if (item.text.trim()) {
      const id = "answer:" + item.id;
      parts.set(id, { id, type: "text", text: item.text });
    }
  } else if (![...parts.values()].some(part => part.type === "text") && !(nativeMessages && options.active)) {
    // Old runs have one stored answer. Never infer phases from their tools.
    const answer = options.answer ?? legacy;
    if (answer) parts.set("answer", { id: "answer", type: "text", text: answer });
  }
  return [...parts.values()];
}

/** Host request semantics remain in Host. These fields only control original UI cards. */
export function projectHostInteraction(id: string, request: HostInteraction, options: {status?: string; disabledReason?: string; result?: unknown; multipleLabel?: string} = {}): ToolPart | undefined {
  let questions: QuestionPage[] | undefined;
  let allowSkip = request.kind === "questions";
  if (request.kind === "form") {
    const fields = formFields(request.schema);
    allowSkip = Boolean(fields?.every(field => !field.required));
    questions = fields && questionPages(fields, options.multipleLabel ?? "Select all that apply");
    if (!questions) return undefined;
  } else if (request.kind === "questions") {
    questions = request.questions?.map(question => ({ ...question, multiSelect: question.multiple,
      options: (question.options ?? []).map(option => ({...option, value: option.label})) }));
  } else if (request.kind !== "approval") return undefined;
  let status = options.status ?? "pending";
  if (request.kind !== "approval" && (status === "answered" || status === "completed")) {
    const action = record(options.result).action;
    status = action === "decline" ? "declined" : action === "cancel" ? "canceled" : "answered";
  }
  // The kernel names the step it asks about: Codex's item, Claude's tool use, ACP's tool call.
  const asked = record(record(request.native).params);
  const step = text(asked.itemId) || text(asked.toolUseID) || text(record(asked.toolCall).toolCallId);
  return {
    id: `interaction:${id}`, type: "tool", phase: request.kind === "approval" ? "approval" : "question",
    toolId: "interaction", ...(step ? { callId: step } : {}), title: request.title, status, error: "",
    input: json(request.native), result: json(options.result),
    approvalId: request.kind === "approval" ? id : "", approvalStatus: status, approvalReason: request.title,
    approvalInput: json(request.permissions ?? request.native),
    questionId: request.kind === "approval" ? "" : id, questionStatus: status, questionPrompt: request.title,
    questionInput: json({questions}),
    interaction: {
      disabledReason: options.disabledReason, allowSkip,
      choices: request.choices?.map(choice => ({id: choice.id, label: choice.label, allows: choice.allows !== false})),
      questions,
    },
  };
}

/**
 * Adds a request's part to a run's parts. A waiting request, and any question, stands after them. An approval
 * that is over belongs to the step it was about, whose row says how it ended; without that step it is a step of
 * its own, before the answer.
 */
export function placeHostInteraction(parts: MessagePart[], part: ToolPart): void {
  if (part.phase !== "approval" || part.approvalStatus === "pending") { parts.push(part); return; }
  const steps = parts.filter((step): step is ToolPart => step.type === "tool" && (step.phase === "call" || step.phase === "result") && !!step.callId && step.callId === part.callId);
  if (steps.length) { for (const step of steps) step.approvalStatus = part.approvalStatus; return; }
  parts.splice(parts.at(-1)?.type === "text" ? parts.length - 1 : parts.length, 0, part);
}
