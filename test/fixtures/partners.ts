// Fixture for partners working together: Mau with the partner tools on, Router's ledger web channel for the owner's
// messages, and a Host whose runs follow a script, so a turn can call tools and end when the test says so.
import { createHash } from "node:crypto";
import { join } from "node:path";
import { expect } from "vitest";
import { ledgerApi, newIdempotencyKey, type ChatEvent } from "../../web/src/api/ledger";
import { DurableStore } from "../../src/store.js";
import type { PartnerMessage } from "../../src/partners.js";
import { mauFixture } from "./mau.js";

/** One run as the fixture's Host sees it. */
export interface Turn {
  runId: string; agentId: string;
  /** The Host request as Mau sent it. */
  body: any;
  /** What the turn was given: the owner's text, or what a delivery (tool output or text) carried as JSON. */
  text: string;
  /** The object of a delivery: `from` and what the product delivered beside it. Absent for the owner's own turn. */
  delivered?: { from: unknown; message?: string; results?: any[]; [member: string]: unknown };
  /** What Mau told the turn beside its input. */
  told: Record<string, unknown>;
  /** Call a tool of the run and wait for Mau's answer. */
  call(name: string, input: unknown): Promise<any>;
}
type Script = (turn: Turn) => Promise<string> | string;
interface Run { record: Record<string, unknown>; calls: Array<Record<string, unknown>>; answers: Map<string, (value: unknown) => void>; requestKey?: string;
  /** What the run did, as a Host reports it: a tool call when it starts and when its answer has arrived. */
  events: Array<Record<string, unknown>> }

export function scriptedHost() {
  let version = 0;
  const background: Array<{ sequence: number; event: Record<string, unknown> }> = [];
  const waiting = new Set<() => void>();
  const changes = { drop: false, requests: 0, get pending() { return waiting.size; } };
  const notify = () => {
    if (changes.drop) return;
    version++;
    for (const finish of waiting) finish();
  };
  const runs = new Map<string, Run>(), turns: Turn[] = [], discoveries: Record<string, unknown> = {};
  let script: Script = turn => `answer to ${turn.text}`, deadlineMs = 90_000, expired: (call: { name: string; input: any }) => boolean = () => false;
  // A Host is not told which agent a run belongs to: that is Router's and Mau's record, not model input.
  let identify: (body: { runtimeId: string; requestKey?: string }) => string | undefined = () => undefined;
  const json = (value: unknown, status = 200) => Response.json(value, { status });
  const forks: Array<{ sessionId: string; targetSessionId: string }> = [], steers: Array<{ runId: string; input: string }> = [];
  const native: { forkError?: string; steerError?: string; rejectSession?: string; onFork?: (request: any) => Promise<Response> } = {};
  const host = (url: URL, init?: RequestInit): Response | Promise<Response> => {
    const method = init?.method ?? "GET", path = url.pathname.replace(/^\/[^/]+/, "");
    if (path === "/v1/changes") {
      changes.requests++;
      return new Promise(resolve => {
        const finish = () => {
          waiting.delete(finish);
          init?.signal?.removeEventListener("abort", finish);
          clearTimeout(timer);
          resolve(json({ epoch: "script", version, nativeVersion: background.length }));
        };
        const timer = setTimeout(finish, Number(url.searchParams.get("waitMs"))).unref();
        if (init?.signal?.aborted || url.searchParams.get("epoch") !== "script" || Number(url.searchParams.get("after")) !== version) return finish();
        waiting.add(finish);
        init?.signal?.addEventListener("abort", finish, { once: true });
      });
    }
    if (path.endsWith("/native-events")) {
      const after = Number(url.searchParams.get("after") ?? 0);
      const events = background.slice(after, after + Number(url.searchParams.get("limit") ?? 200));
      const cursor = events.at(-1)?.sequence ?? after;
      return json({ epoch: "native", events, cursor, hasMore: cursor < background.length });
    }
    if (path === "/v1/native-sessions" && method === "POST") {
      const req = JSON.parse(String(init?.body));
      if (req.action === "fork") {
        forks.push(req);
        if (native.onFork) return native.onFork(req);
        if (native.forkError) return json({ error: native.forkError }, 409);
        if ([...runs.values()].some(run => run.record.sessionId === req.sessionId && run.record.status === "running"))
          return json({ error: "session_busy" }, 409);
        return json({ sessionId: req.targetSessionId, nativeSessionId: "child-" + forks.length });
      }
    }
    if (path === "/v1/attachments" && method === "PUT") {
      return new Response(init!.body).arrayBuffer().then(bytes =>
        json({ ok: true, sha256: createHash("sha256").update(new Uint8Array(bytes)).digest("hex") }));
    }
    if (path === "/v1/runs" && method === "POST") {
      const body = JSON.parse(String(init?.body));
      const prior = [...runs.values()].find(run => body.requestKey && run.requestKey === body.requestKey);
      if (prior) return json(prior.record);
      if (native.rejectSession && native.rejectSession === body.sessionId) return json({ error: "session_storage_changed" }, 409);
      const id = `run-${runs.size + 1}`, run: Run = { record: { id, sessionId: body.sessionId, runtimeId: body.runtimeId, status: "running", answer: "" },
        calls: [], answers: new Map(), events: [], ...(body.requestKey ? { requestKey: body.requestKey } : {}) };
      runs.set(id, run);
      // What the model is told beside its input: the per-turn context itself. Routing facts stay on the run.
      const context = typeof body.context === "object" && body.context ? body.context : {};
      const raw: string = body.toolOutput ? body.toolOutput.output : body.input;
      const delivered = body.toolOutput || raw.startsWith('{"from":') ? JSON.parse(raw) : undefined;
      const turn: Turn = { runId: id, agentId: identify(body) ?? "", body, text: raw, ...(delivered ? { delivered } : {}), told: context,
        call: (name, input) => new Promise(resolve => {
          const callId = `${id}-call-${run.calls.length + 1}`;
          run.events.push({ type: "tool.started", runId: id, callId, tool: name, input });
          run.answers.set(callId, value => { run.events.push({ type: "tool.finished", runId: id, callId, tool: name, result: value }); resolve(JSON.parse((value as any).contentItems[0].text)); });
          run.calls.push({ id: callId, runId: id, kind: "tool", name, input, status: "pending", deadlineAt: new Date(Date.now() + deadlineMs).toISOString() });
          notify();
        }) };
      turns.push(turn);
      void Promise.resolve().then(() => script(turn)).then(
        answer => { if (run.record.status === "running") Object.assign(run.record, { status: "completed", answer }); },
        // A script that throws fails its run; an error marked `outcomeUnknown` leaves the run's outcome unknown.
        (error: unknown) => { if (run.record.status === "running") Object.assign(run.record, { status: "failed", outcome: { status: "failed", error: error instanceof Error ? error.message : "failed",
          ...((error as { outcomeUnknown?: boolean }).outcomeUnknown ? { outcomeUnknown: true } : {}) } }); }).then(notify);
      return json(run.record);
    }
    if (path === "/v1/runs/by-request") return json({ run: [...runs.values()].find(run => run.requestKey === url.searchParams.get("requestKey"))?.record ?? null });
    if (path === "/v1/runtimes/discover" && discoveries[String(JSON.parse(String(init?.body)).runtimeId)]) return json(discoveries[String(JSON.parse(String(init?.body)).runtimeId)]);
    // The fixture's own runtime; a Host does not know any other that was not described to it.
    if (path === "/v1/runtimes/discover" && JSON.parse(String(init?.body)).runtimeId !== "personal") return json({ error: "runtime_not_found" }, 404);
    if (path === "/v1/runtimes/discover") return json({ id: "personal", kernel: "codex", model: "large",
      effortSetting: "effort", modelCatalog: ["large", "small"],
      modelOptions: [{ id: "large", displayName: "Large", efforts: ["low", "high"] }, { id: "small", displayName: "Small", efforts: ["low"] }] });
    const match = /^\/v1\/runs\/(run-\d+)(?:\/(events|calls|cancel|steer)|\/calls\/([^/]+)\/result)?$/.exec(path), run = match && runs.get(match[1]!);
    if (!match || !run) return json({ error: "fixture_unknown_path" }, 404);
    if (match[2] === "events") {
      const after = Number(url.searchParams.get("after") ?? 0);
      return json({ events: run.events.map((event, index) => ({ sequence: index + 1, event })).filter(item => item.sequence > after), cursor: run.events.length, hasMore: false, historyTruncated: false, liveGap: false });
    }
    if (match[2] === "steer") {
      if (native.steerError) return json({ error: native.steerError }, ["turn_not_running", "native_steering_unsupported"].includes(native.steerError) ? 409 : 500);
      steers.push({ runId: match[1]!, input: JSON.parse(String(init?.body)).input });
      return json({ ok: true });
    }
    if (match[2] === "calls") return json({ calls: run.calls });
    if (match[2] === "cancel") { if (run.record.status === "running") Object.assign(run.record, { status: "cancelled" }); notify(); return json({}); }
    if (match[3]) {
      const call = run.calls.find(item => item.id === decodeURIComponent(match[3]!));
      if (!call || call.status !== "pending") return json({ error: "call_not_pending" }, 409);
      // The call's deadline passed at the Host while its tool ran: the run got a timeout, and the answer is refused.
      if (expired(call as { name: string; input: any })) { call.status = "expired"; run.answers.get(String(call.id))!({ contentItems: [{ text: JSON.stringify({ isError: true, error: "tool_call_timed_out" }) }] }); return json({ error: "call_not_pending" }, 409); }
      call.status = "completed"; notify(); run.answers.get(String(call.id))!(JSON.parse(String(init?.body)).result); return json({});
    }
    return json(run.record);
  };
  return { host, turns, runs, changes, native, forks, steers,
    background(event: Record<string, unknown>) {
      background.push({ sequence: background.length + 1, event });
      notify();
    },
    /** What the Host's discovery of another runtime than the fixture's own returns. */
    discovery(runtimeId: string, value: unknown) { discoveries[runtimeId] = value; },
    /** How the fixture learns whose run a request is, from the product's own records. */
    identify(next: typeof identify) { identify = next; },
    /** What every following run does. Throwing fails the run. */
    respond(next: Script) { script = next; },
    /** How long a tool call of a following run may wait for its answer. */
    callDeadline(ms: number) { deadlineMs = ms; },
    /** Calls whose answer arrives after their deadline at the Host. */
    expire(which: (call: { name: string; input: any }) => boolean) { expired = which; } };
}

/** Mau with the partner tools on and the fixture's partner ("helper") in a ready environment of its own. */
export async function partnersFixture(cleanup: Array<() => unknown>, options: { streamFiles?: boolean; fallbackMs?: number; oldHost?: boolean; guardConfig?: unknown; runtime?: Record<string, unknown>; mau?: Record<string, unknown>;
  /** Other runtimes of the Host and what the environment profile says about them (`mauFixture`). */
  runtimes?: Record<string, Record<string, unknown>>; profile?: Record<string, unknown>; hostConfigRuntimes?: unknown[];
  /** The built console, served by the fixture's Mau for browser tests. */
  webRoot?: string } = {}) {
  const scripted = scriptedHost();
  const f = await mauFixture(cleanup, { guardConfig: options.guardConfig, host: scripted.host, start: true, backgroundMs: options.fallbackMs, hostCapabilities: { runIdempotency: true, ...(options.streamFiles && { streamFiles: true, steerReceipts: true }), ...(!options.oldHost && { changeWait: 1 }) }, ...(options.runtime ? { runtime: options.runtime } : {}),
    ...(options.runtimes ? { runtimes: options.runtimes } : {}), ...(options.profile ? { profile: options.profile } : {}),
    ...(options.hostConfigRuntimes ? { hostConfigRuntimes: options.hostConfigRuntimes } : {}),
    ...(options.webRoot ? { webRoot: options.webRoot } : {}) },
    { nativeWork: { partnerTools: true }, ...options.mau }, {}, options.fallbackMs ? { channelIntervals: { dispatchMs: options.fallbackMs, workerMs: options.fallbackMs } } : {});
  // Mau records each run request under its agent before it reaches the Host.
  scripted.identify(body => {
    const store = new DurableStore(join(f.directory, "business-tools.sqlite"), "example.test");
    try { return store.entries("business_run_requests").find(entry => entry.id.endsWith(`:${body.runtimeId}:${body.requestKey}`))?.id.split(":")[0]; }
    finally { store.close(); }
  });
  expect((await f.api(f.path, { profileId: "cloud" })).status).toBe(202);
  expect((await f.settled()).state).toBe("ready");
  const web = () => ledgerApi("alice", f.base + "/_agent-router/v1/web");
  const chat = (agentId: string) => `dm:${agentId}`;
  /** Observe only. The real background consumers must make progress without a test driver. */
  const until = async <T>(read: () => T | undefined | false | null | Promise<T | undefined | false | null>, label: string, attempts = 800): Promise<T> => {
    for (let n = 0; n < attempts; n++) {
      const value = await read();
      if (value) return value;
      await new Promise(r => setTimeout(r, 15));
    }
    throw new Error("timeout_" + label);
  };
  const events = async (agentId: string) => (await web().events(chat(agentId), { limit: 200 })).events;
  /** What stands in one of a partner's task sessions, which the console reads as a chat of its own. */
  const thread = async (agentId: string, sessionId: string) => (await web().events(`obs:${agentId}:${sessionId}`, { limit: 200 })).events;
  const workChat = (agent: string, session: string) => "/chats/" + encodeURIComponent("obs:" + agent + ":" + session);
  const workApi = (path: string, body: unknown, owner = "alice") => f.api(path, body, owner, "/_agent-router/v1/web");
  const reply = (agent: string, session: string, text: string, key: string, owner = "alice") =>
    workApi(workChat(agent, session) + "/messages", { text, idempotencyKey: "thread-message--" + key }, owner);
  return { ...f, workApi, workChat, reply, get mau() { return f.mau; }, get service() { return f.service; }, get base() { return f.base; }, ...scripted, until, events, thread, web, chat,
    /** The owner writes to a partner in the web chat. */
    say: async (agentId: string, text: string) => { await web().openDm(agentId); return web().send(chat(agentId), { idempotencyKey: newIdempotencyKey(), text }); },
    name: (agentId: string) => f.service.agent(agentId).name,
    partner: (name: string) => f.service.agents("@alice:example.test").find(agent => agent.name === name)!,
    /** The turn number `index` (from 0) of a partner, once the Host has it. */
    turnOf: (agentId: string, index = 0) => until(() => scripted.turns.filter(turn => turn.agentId === agentId)[index], `turn ${index} of ${agentId}`),
    /** A partner's final answers in its conversation with the owner, oldest first. */
    answers: async (agentId: string) => (await events(agentId)).filter((event): event is Extract<ChatEvent, { kind: "message" }> => event.kind === "message" && event.role === "assistant").map(event => event.text),
    /** Mau's own records, read through a second handle on its store. */
    store: <T>(read: (store: DurableStore) => T): T => {
      const store = new DurableStore(join(f.directory, "business-tools.sqlite"), "example.test");
      try { return read(store); } finally { store.close(); }
    },
    messages: () => f.mau.partners.messages("@alice:example.test"),
    /** An answer as the turn that hands results over carries it. */
    answer: (_messageId: string, text: string) => `"answer":${JSON.stringify(text)}`,
    /** The admission Router gave the owner's turn the Host is running, for calling the partners tool as that turn. */
    admission: async (turn: Turn) => {
      const sessions = (await f.service.runtime(turn.agentId)).extension!.sessions!;
      const run = await until(() => sessions.list().flatMap(session => session.runs).find(item => item.runId === turn.runId), "Router run claim");
      return { kind: "owner" as const, owner: "@alice:example.test", agentId: turn.agentId, reference: run.taskId };
    },
    /** Following runs stay open until the test ends them. */
    hold: () => {
      const open = new Map<string, (answer: string) => void>();
      scripted.respond(turn => new Promise<string>(resolve => { open.set(turn.runId, resolve); }));
      return (turn: Turn, answer = "done") => open.get(turn.runId)!(answer);
    },
    /**
     * A connected-app write of the partner that handles `message` waits for the owner: the approval's record, and its
     * card where the message was sent from, opened through the partner's own desk as the connector approval does.
     * The connector service that would make the request is not part of this fixture.
     */
    approval: async (message: PartnerMessage, card: { id: string; summary: string; connection: string; arguments: unknown; deadlineAt?: string }) => {
      const turn = { kind: "delegation" as const, owner: "@alice:example.test", agentId: message.to.agentId, reference: message.id, toolGrants: { connectedApps: { connections: [] } } };
      const desk = f.mau.partners.authority(turn)!.approvals!, id = `partner-approval-${card.id}`;
      const write = (status: string) => { const store = new DurableStore(join(f.directory, "business-tools.sqlite"), "example.test");
        try { store.set("connector_approvals", `fixture:${id}`, { status, agentId: message.to.agentId, desk: id, summary: card.summary }); } finally { store.close(); } };
      write("pending");
      await desk.open({ id, summary: card.summary, connection: card.connection, arguments: card.arguments, deadlineAt: card.deadlineAt ?? new Date(Date.now() + 120_000).toISOString() });
      return { id, status: () => desk.status(id), withdraw: () => desk.withdraw(id),
        /** The approval is decided, as it is once the answer on the card has been read. */
        settle: () => write("settled") };
    },
    record: (id: string) => { const store = new DurableStore(join(f.directory, "business-tools.sqlite"), "example.test"); try { return store.get<PartnerMessage>("partner_messages", id)!; } finally { store.close(); } },
  };
}
export type PartnersFixture = Awaited<ReturnType<typeof partnersFixture>>;
