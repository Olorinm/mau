import type { HostEvent } from "./agent-host";
import type { ToolPart } from "./message-parts";

type Row = Record<string, unknown>;
const obj = (x: unknown): Row => (x && typeof x === "object" ? (x as Row) : {});
const line = (x: unknown) => (typeof x === "string" ? x.replace(/\s+/g, " ").trim().slice(0, 240) : "");
export type Step = { stepId: string; title: string; status: string; activeForm: string };
export function timeline(events: readonly HostEvent[]) {
  let steps: Step[] = [];
  const summaries = new Map<string, string>(),
    plans = new Set<string>();
  const root = line(obj(events.find((e) => e.type === "session.bound")).threadId);
  const children = new Set<string>();
  const visible = events.filter((event) => {
    const e = obj(event),
      params = obj(obj(e.notification).params),
      item = obj(params.item);
    const child = !!(
      e.parentCallId ||
      params.parent_tool_use_id ||
      (root && (params.threadId || e.threadId) && root !== (params.threadId || e.threadId))
    );
    if (child && item.id) children.add(String(item.id));
    if (child && params.parent_tool_use_id) {
      const content = obj(params.message).content;
      if (Array.isArray(content))
        for (const block of content) children.add(String(obj(block).id ?? obj(block).tool_use_id));
    }
    return !child && !(event.type === "native.tool" && children.has(String(e.callId)));
  });
  const apply = (rows: unknown) => {
    if (!Array.isArray(rows)) return;
    const next = rows.slice(0, 500).map((x, index) => {
      const r = obj(x),
        status = line(r.status);
      return {
        stepId: line(r.stepId ?? r.id) || String(index),
        title: line(r.title ?? r.content ?? r.step),
        activeForm: line(r.activeForm),
        status: status === "done" ? "completed" : status === "inProgress" ? "in_progress" : status,
      };
    });
    if (next.every((x) => x.title)) steps = next;
  };
  const selected = visible.some((e) => e.type === "plan");
  const calls = new Map<string, Row>();
  for (const event of visible) {
    const e = obj(event),
      n = obj(e.native),
      p = obj(obj(e.notification).params),
      update = obj(p.update);
    const id = line(e.callId);
    if (event.type === "plan") {
      apply(e.steps);
      if (id) plans.add(id);
    }
    if (event.type === "tool.summary" && Array.isArray(e.callIds))
      for (const key of e.callIds) summaries.set(String(key), line(e.summary));
    if (p.type === "tool_use_summary" && Array.isArray(p.preceding_tool_use_ids))
      for (const key of p.preceding_tool_use_ids) summaries.set(String(key), line(p.summary));
    if (!selected && obj(e.notification).method === "turn/plan/updated") apply(p.plan);
    if (!selected && update.sessionUpdate === "plan") apply(update.entries);
    if (event.type !== "native.tool" || !id) continue;
    if (e.phase === "started") calls.set(id, n);
    const call = calls.get(id) ?? n,
      name = line(call.name ?? call.title ?? e.tool);
    if (!/^(?:Run )?(?:update_steps|TodoWrite|TaskCreate|TaskUpdate)$/.test(name)) continue;
    if (e.phase !== "finished") {
      plans.add(id);
      continue;
    }
    if (n.is_error || n.isError || n.status === "failed") {
      plans.delete(id);
      continue;
    }
    plans.add(id);
    if (selected) continue;
    const input = obj(call.rawInput ?? call.input ?? call.args);
    if (name.startsWith("Task")) {
      const receipt = Array.isArray(n.content) ? obj(n.content[0]).text : n.content;
      const key = line(input.taskId) || /Task #(\d+) created/i.exec(line(receipt))?.[1];
      if (!key) continue;
      const old = steps.find((s) => s.stepId === key);
      const title = line(input.subject) || old?.title;
      if (input.status === "deleted") steps = steps.filter((s) => s !== old);
      else if (title) {
        const step = {
          stepId: key,
          title,
          status: line(input.status) || old?.status || "pending",
          activeForm: line(input.activeForm) || old?.activeForm || "",
        };
        if (old) Object.assign(old, step);
        else steps.push(step);
      }
    } else apply(input.steps ?? input.todos);
  }
  return { visible, steps, summaries, plans, root };
}

export function mergeBackground(parts: Map<string, import("./message-parts").MessagePart>) {
  const jobs = new Map<string, ToolPart>();
  for (const part of parts.values()) {
    if (part.type !== "tool" || part.phase !== "result") continue;
    const input = obj(part.input),
      result = obj(part.result);
    const blocks = Array.isArray(part.result) ? part.result : [];
    const receipt = line(obj(blocks[0]).text ?? part.result);
    const id =
      line(input.task_id ?? input.shell_id ?? input.TaskId ?? result.task_id ?? result.backgroundTaskId) ||
      /(?:background with ID:|task id:?)\s*([\w-]+)/i.exec(receipt)?.[1];
    if (!id) continue;
    if (input.run_in_background) jobs.set(id, part);
    const job = jobs.get(id);
    if (!job || job === part || !/^(?:TaskOutput|TaskStop|BashOutput|KillShell|Run manage_task)$/.test(part.toolId))
      continue;
    job.result = part.result;
    job.status = part.status;
    job.error = part.error;
    parts.delete(part.id);
    parts.delete(part.callId + ":call");
  }
}
