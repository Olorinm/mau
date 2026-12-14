import type { RunObservation } from "@agent-router/server";
import { createRunView, appendRunEvent, type HostEvent, type RunView } from "@olorinm/agent-ui/agent-host";
import { ApiError, request } from "./http";

export type RunDetail = Awaited<ReturnType<RunObservation["run"]>>;
type HistorySource = "host" | "archive";
type EventPage = Awaited<ReturnType<RunObservation["events"]>> & { historySource?: HistorySource };
const root = (agentId: string) => `/_agent-router/v1/agents/${encodeURIComponent(agentId)}/communication`;
export function runApi(token: string, agentId: string) {
  const base = root(agentId), run = (claimId: string) => base + "/runs/" + encodeURIComponent(claimId);
  return {
    run: (claimId: string, signal?: AbortSignal) => request<RunDetail>(run(claimId), { token, ...(signal ? { signal } : {}) }),
    events: (claimId: string, after: number, signal?: AbortSignal, source?: HistorySource) => request<EventPage>(run(claimId) + "/events?" + new URLSearchParams({ after: String(after), limit: "200", ...(source ? { source } : {}) }), { token, ...(signal ? { signal } : {}) }),
    answer: (claimId: string, callId: string, result: unknown) => request(run(claimId) + "/calls/" + encodeURIComponent(callId) + "/result", { token, body: { result } }),
    cancel: (taskId: string) => request(base + "/tasks/" + encodeURIComponent(taskId) + "/cancel", { token, body: {} }),
  };
}

/** In-memory cursor cache only; a refresh reconstructs it from the public Host history through Router. */
export class RunReader {
  private view: RunView | undefined;
  private truncated = false;
  private source: HistorySource | undefined;
  private terminalDetail: RunDetail | undefined;
  constructor(private api: ReturnType<typeof runApi>, private claimId: string) {}
  async refresh(signal?: AbortSignal) {
    const terminalBeforeRead = this.terminalDetail;
    let [detail, page] = await Promise.all([
      terminalBeforeRead ?? this.api.run(this.claimId, signal),
      this.api.events(this.claimId, this.view?.sequence ?? 0, signal, this.source),
    ]);
    signal?.throwIfAborted();
    // At completion superseded live fragments disappear. Rebuild once,
    // keeping the Host cursor space separate from legacy archive cursors.
    const rebuild = !terminalBeforeRead && this.view && detail.run.status !== "running";
    if (rebuild) {
      page = await this.api.events(this.claimId, 0, signal);
      signal?.throwIfAborted();
    }
    const previous = rebuild ? undefined : this.view;
    if (previous && (previous.runId !== detail.run.id || (this.source && page.historySource !== this.source)))
      throw new ApiError("invalid_response", 200);
    const base = previous ?? createRunView(detail.run.id);
    // Project only this page, so every event doesn't copy the entire history.
    let batch: RunView = { ...base, events: [] };
    // A legacy archive repeats its truncation flag on every page. Keep all
    // available steps, even when the last read is an empty completion drain.
    const truncated = (!rebuild && this.truncated) || page.historyTruncated === true;
    for (const item of page.events) {
      if (typeof item.event.type !== "string" || item.event.runId !== detail.run.id || !Number.isSafeInteger(item.sequence) || item.sequence <= 0)
        throw new ApiError("invalid_response", 200);
      batch = appendRunEvent(batch, { sequence: item.sequence, event: item.event as unknown as HostEvent });
    }
    if (!Number.isSafeInteger(page.cursor) || page.cursor < batch.sequence || (page.hasMore && page.cursor <= base.sequence))
      throw new ApiError("invalid_response", 200);
    const view = { ...batch, sequence: page.cursor, events: batch.events.length ? base.events.concat(batch.events) : base.events };
    this.view = view;
    this.source = page.historySource;
    this.truncated = truncated;
    if (detail.run.status !== "running") this.terminalDetail = detail;
    // Publish every page immediately. If completion raced the parallel event read,
    // drain once more after observing the terminal status so final events cannot be lost.
    const more = page.hasMore || (!!this.terminalDetail && !terminalBeforeRead);
    return { detail, view, truncated: this.truncated, more };
  }
}
