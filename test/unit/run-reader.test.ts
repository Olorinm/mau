import { expect, it } from "vitest";
import { RunReader, type RunDetail, type runApi } from "../../web/src/api/runs.js";

it("resumes after the last committed event following a disconnect without duplicated text", async () => {
  let fail = true;
  const cursors: number[] = [];
  const detail = { run: { id: "run", status: "running" }, calls: [] } as unknown as RunDetail;
  const api = {
    run: async () => detail,
    events: async (_claim: string, after: number) => {
      cursors.push(after);
      if (after === 1 && fail) { fail = false; throw new Error("disconnected"); }
      return after === 0 ? { events: [{ sequence: 1, event: { type: "assistant.delta", runId: "run", text: "first" } }], cursor: 1, hasMore: true, historyTruncated: false }
        : { events: [{ sequence: 2, event: { type: "assistant.delta", runId: "run", text: " second" } }], cursor: 2, hasMore: false, historyTruncated: false };
    },
  } as unknown as ReturnType<typeof runApi>;
  const reader = new RunReader(api, "claim");
  const first = await reader.refresh();
  expect(first.view.text).toBe("first"); expect(first.more).toBe(true);
  expect(cursors).toEqual([0]);
  await expect(reader.refresh()).rejects.toThrow("disconnected");
  const result = await reader.refresh();
  expect(result.view.text).toBe("first second"); expect(cursors).toEqual([0, 1, 1]);
});
it("marks retained-history gaps and refuses cross-run events", async () => {
  const detail = { run: { id: "run", status: "completed", answer: "complete answer" }, calls: [] } as unknown as RunDetail;
  const api = { run: async () => detail, events: async () => ({ events: [{ sequence: 20, event: { type: "assistant.delta", runId: "run", text: "tail" } }], cursor: 20, hasMore: false, historyTruncated: true }) } as unknown as ReturnType<typeof runApi>;
  const result = await new RunReader(api, "claim").refresh(); expect(result.truncated).toBe(true); expect(result.detail.run.answer).toBe("complete answer");
  api.events = async () => ({ events: [{ sequence: 21, event: { type: "assistant.delta", runId: "other", text: "private" } }], cursor: 21, hasMore: false, historyTruncated: false });
  await expect(new RunReader(api, "claim").refresh()).rejects.toMatchObject({ code: "invalid_response" });
});

it("starts event reads alongside metadata and drains completion events after a terminal status race", async () => {
  let finishDetail!: (detail: RunDetail) => void;
  const pendingDetail = new Promise<RunDetail>((resolve) => { finishDetail = resolve; });
  const cursors: number[] = [];
  let details = 0;
  const api = {
    run: () => { details++; return pendingDetail; },
    events: async (_claim: string, after: number) => {
      cursors.push(after);
      return { events: [{ sequence: after + 1, event: { type: "assistant.delta", runId: "run", text: after ? " final" : "first" } }], cursor: after + 1, hasMore: false, historyTruncated: false };
    },
  } as unknown as ReturnType<typeof runApi>;
  const reader = new RunReader(api, "claim"), pending = reader.refresh();
  expect(cursors).toEqual([0]);
  finishDetail({ run: { id: "run", status: "completed" }, calls: [] } as unknown as RunDetail);
  const first = await pending;
  expect(first.view.text).toBe("first"); expect(first.more).toBe(true);
  const final = await reader.refresh();
  expect(final.view.text).toBe("first final"); expect(final.more).toBe(false);
  expect(details).toBe(1); expect(cursors).toEqual([0, 1]);
});

it.each([13, 200, 400, 613])("retains all %i archived events when each page is marked truncated", async length => {
  const seen: Array<[number, string | undefined]> = [];
  const reader = new RunReader({
    run: async () => ({ run: { id: "run", status: "completed", answer: "delivered" }, calls: [] }),
    events: async (_: string, after: number, _signal: AbortSignal | undefined, source?: string) => {
      seen.push([after, source]);
      const cursor = Math.min(length, after + 200);
      return { events: Array.from({ length: cursor - after }, (_, i) => ({
        sequence: after + i + 1, event: { type: "assistant.delta", runId: "run", text: "." },
      })), cursor, hasMore: cursor < length, historySource: "archive", historyTruncated: true };
    },
  } as unknown as ReturnType<typeof runApi>, "claim");
  let page;
  do { page = await reader.refresh(); } while (page.more);
  expect(page.view.events).toHaveLength(length);
  expect(page.view.text).toBe(".".repeat(length));
  expect(page.truncated).toBe(true);
  expect(seen[0]).toEqual([0, undefined]);
  expect(seen.slice(1).every(([, source]) => source === "archive")).toBe(true);
});

it("refuses to mix a Host cursor with a legacy archive cursor", async () => {
  const reader = new RunReader({
    run: async () => ({ run: { id: "r", status: "completed" }, calls: [] }),
    events: async (_: string, after: number) => ({ events: [{ sequence: after + 1, event: { type: "turn.finished", runId: "r" } }],
      cursor: after + 1, hasMore: true, historySource: after ? "archive" : "host", historyTruncated: false }),
  } as unknown as ReturnType<typeof runApi>, "c");
  await reader.refresh();
  await expect(reader.refresh()).rejects.toMatchObject({ code: "invalid_response" });
});

it("rejects a repeated page that would keep a history read running forever", async () => {
  const reader = new RunReader({
    run: async () => ({ run: { id: "r", status: "completed" }, calls: [] }),
    events: async () => ({ events: [{ sequence: 1, event: { type: "assistant.delta", runId: "r", text: "once" } }],
      cursor: 1, hasMore: true, historyTruncated: false }),
  } as unknown as ReturnType<typeof runApi>, "c");
  expect((await reader.refresh()).view.text).toBe("once");
  await expect(reader.refresh()).rejects.toMatchObject({ code: "invalid_response" });
});

it("rebuilds the live projection once at completion, dropping only superseded fragments", async () => {
  let completed = false;
  const reader = new RunReader({
    run: async () => ({ run: { id: "r", status: completed ? "completed" : "running" }, calls: [] }),
    events: async (_: string, after: number) => {
      const entry = completed
        ? { sequence: 4, event: { type: "model.response", runId: "r", text: "final" } }
        : { sequence: 2, event: { type: "assistant.delta", runId: "r", text: "draft" } };
      return { events: entry.sequence > after ? [entry] : [], cursor: entry.sequence, hasMore: false,
        historyTruncated: false, liveGap: completed, historySource: completed ? "host" : undefined };
    },
  } as unknown as ReturnType<typeof runApi>, "c");
  const live = await reader.refresh();
  completed = true;
  expect((await reader.refresh()).more).toBe(true);
  const final = await reader.refresh();
  expect(final.view.events).toHaveLength(1);
  expect(final.view.text).toBe("final");
  expect(final.truncated).toBe(false);
  expect(live.view.text).toBe("draft");
});

it("restores the committed live cursor, source and gap across surface remounts", async () => {
  const reads: Array<[number, string | undefined]> = [];
  let details = 0;
  const api = {
    run: async () => { details++; return {run: {id: "r", status: "running"}, calls: []}; },
    events: async (_: string, after: number, signal?: AbortSignal, source?: string) => {
      reads.push([after, source]);
      return {events:[{sequence: after+1, event:{runId:"r", type:"assistant.delta",text:String(after)}}],
        cursor:after+1, historySource:"host", hasMore:after<3, historyTruncated:after===0};
    }
  } as unknown as ReturnType<typeof runApi>;
  const cached = await new RunReader(api, "c").catchUp();
  expect(cached.view.text).toBe("0123");
  expect(details).toBe(1);
  const resumed = await new RunReader(api, "c", cached).catchUp();
  expect(resumed.view.text).toBe("01234");
  expect(resumed.truncated).toBe(true);
  expect(reads).toEqual([[0,undefined],[1,"host"],[2,"host"],[3,"host"],[4,"host"]]);
  expect(cached.view.events).toHaveLength(4);
  expect(details).toBe(2);
});

it("does not publish partial progress on abort or issue more requests after cancellation",async()=>{
  const controller=new AbortController(), reads:number[]=[];
  const api={
    run:async()=>({run:{id:"r",status:"running"},calls:[]}),
    events:async (_:string,after:number,signal?:AbortSignal)=>{
      reads.push(after);
      expect(signal).toBe(controller.signal);
      if(after===2)controller.abort();
      return {events:[],cursor:after+1,hasMore:after>0};
    }
  } as unknown as ReturnType<typeof runApi>;
  const cached=await new RunReader(api,"c").catchUp(controller.signal);
  await expect(new RunReader(api,"c",cached).catchUp(controller.signal)).rejects.toMatchObject({name:"AbortError"});
  expect(cached.view.sequence).toBe(1);
  await expect(new RunReader(api,"c",cached).catchUp(controller.signal)).rejects.toMatchObject({name:"AbortError"});
  expect(reads).toEqual([0,1,2]);
});

it("bounds a continuously growing history and continues from the last batch",async()=>{
  const api={
    run:async()=>({run:{id:"r",status:"running"},calls:[]}),
    events:async (_:string,after:number)=>({events:[],cursor:after+1,hasMore:after<128})
  } as unknown as ReturnType<typeof runApi>;
  const first=await new RunReader(api,"c").catchUp();
  expect(first.more).toBe(true);
  expect(first.view.sequence).toBe(128);
  const next=await new RunReader(api,"c",first).catchUp();
  expect(next.more).toBe(false);
  expect(next.view.sequence).toBe(129);
});
