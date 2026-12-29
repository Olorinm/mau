import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError } from "../../web/src/api/http";
import {
  AttachmentDrafts, LedgerClient, attachmentKind, attachmentLimits, attachmentUrl, cardAnswerBody, foldEvents, formatBytes, ledgerApi,
  type AnswerRequest, type AnswerResponse, type AttachmentRef, type Card, type ChatEvent, type ChatEventBody, type ChatSummary, type EventPage, type HistoryQuery,
  type LedgerCommands, type LedgerSocket, type LedgerTransport, type RedactResponse, type SendRequest, type SendResponse, type UploadOptions,
} from "../../web/src/api/ledger";

// A fake Router web channel implementing the ADR 0005 §8 shapes: history paging, socket replay and idempotent send.
const owner = { type: "person" as const, id: "prs_owner", name: "Owner" };
const agent = { type: "agent" as const, id: "agent-1", name: "helper" };
const chatId = "dm:agent-1";

class FakeSocket implements LedgerSocket {
  onopen: LedgerSocket["onopen"] = null;
  onmessage: LedgerSocket["onmessage"] = null;
  onclose: LedgerSocket["onclose"] = null;
  onerror: LedgerSocket["onerror"] = null;
  readonly sent: string[] = [];
  readonly subscriptions = new Set<string>();
  closed = false;
  constructor(private server: FakeLedger, readonly url: string) {
    const ticket = new URL(url).searchParams.get("ticket") ?? "";
    // Tickets are single use.
    const valid = server.tickets.delete(ticket);
    setTimeout(() => valid ? this.push({ type: "event", event: "hello", data: { socketId: "so_1", epoch: server.epoch, heartbeatMs: 30_000, limits: { maxSubscriptions: 200, maxReplayEvents: 500 } } })
      : this.serverClose(4401), 0);
  }
  push(frame: unknown) { if (!this.closed) this.onmessage?.({ data: typeof frame === "string" ? frame : JSON.stringify(frame) }); }
  send(data: string) {
    if (this.closed) throw new Error("socket_closed");
    this.sent.push(data);
    if (data === "ping") return this.push("pong");
    const req = JSON.parse(data) as { id: string; method: string; params: { chats?: Array<{ chatId: string; afterSeq: number; generation: number }>; chatIds?: string[] } };
    if (req.method === "unsubscribe") { for (const id of req.params.chatIds ?? []) this.subscriptions.delete(id); return this.push({ type: "res", id: req.id, ok: true, result: {} }); }
    const replay: unknown[] = [], result: unknown[] = [], errors: unknown[] = [];
    for (const want of req.params.chats ?? []) {
      if (this.server.missing.has(want.chatId)) { errors.push({ chatId: want.chatId, code: "chat_not_found" }); continue; }
      const chat = this.server.chat(want.chatId);
      this.subscriptions.add(want.chatId);
      const missed = chat.events.filter((event) => event.seq > want.afterSeq);
      const reset = want.generation !== chat.generation || missed.length > 500;
      if (reset)
        replay.push({ type: "event", event: "snapshot_required", data: { chatId: want.chatId, reason: want.generation !== chat.generation ? "generation_changed" : "gap_too_large" } });
      else replay.push(...missed.map((event) => ({ type: "event", event: "chat.event", data: event })));
      result.push({ chatId: want.chatId, mode: reset ? "reset" : "delta", lastSeq: chat.lastSeq, generation: chat.generation });
    }
    this.push({ type: "res", id: req.id, ok: true, result: { chats: result, errors } });
    for (const frame of replay) this.push(frame);
  }
  close() { this.closed = true; }
  serverClose(code: number) { if (this.closed) return; this.closed = true; this.onclose?.({ code }); }
}

class FakeLedger implements LedgerTransport {
  epoch = "ep_1";
  pageLimit = 3;
  tickets = new Set<string>();
  /** Chats the socket reports in `result.errors` (deleted agent, foreign chat). */
  missing = new Set<string>();
  issued = 0;
  sockets: FakeSocket[] = [];
  history: HistoryQuery[] = [];
  sends: SendRequest[] = [];
  redacts: Array<{ eventId: string; idempotencyKey: string }> = [];
  /** Fail the next N sends before the server stores anything (connection refused). */
  failSends = 0;
  reads: number[] = [];
  /** Store the message, then fail the response, as a dropped connection would. */
  loseNextSendResponse = false;
  private readonly store = new Map<string, { generation: number; lastSeq: number; events: ChatEvent[]; readSeq: number }>();
  private readonly keys = new Map<string, { text: string; event: ChatEvent }>();
  private readonly redactKeys = new Map<string, { target: string; event: ChatEvent }>();
  chat(id: string) {
    let chat = this.store.get(id);
    if (!chat) { chat = { generation: 1, lastSeq: 0, events: [], readSeq: 0 }; this.store.set(id, chat); }
    return chat;
  }
  /** Append a durable event. `publish: false` simulates a frame lost on the way to this socket. */
  append(body: ChatEventBody, extra: Partial<ChatEvent> = {}, publish = true): ChatEvent {
    const chat = this.chat(extra.chatId ?? chatId);
    const event = { chatId, seq: ++chat.lastSeq, generation: chat.generation, eventId: "ev_" + chat.lastSeq + "_" + chat.generation,
      at: new Date(0).toISOString(), sender: agent, ...extra, ...body } as ChatEvent;
    chat.events.push(event);
    if (publish) this.publish(event);
    return event;
  }
  publish(event: ChatEvent) {
    for (const socket of this.sockets) if (socket.subscriptions.has(event.chatId)) socket.push({ type: "event", event: "chat.event", data: event });
  }
  /** Rewrite history (backfill or purge): generation bumps and seq starts over. */
  rewrite(texts: string[]) {
    const chat = this.chat(chatId);
    chat.generation++; chat.lastSeq = 0; chat.events = [];
    for (const text of texts) this.append({ kind: "message", role: "assistant", text }, {}, false);
  }
  socket = (url: string) => { const socket = new FakeSocket(this, url); this.sockets.push(socket); return socket; };
  get live() { return this.sockets.at(-1)!; }

  async socketTicket() { const ticket = "tk_" + ++this.issued; this.tickets.add(ticket); return { ticket, expiresAt: new Date(60_000).toISOString() }; }
  async chats(): Promise<{ data: ChatSummary[]; next: string | null }> {
    const chat = this.chat(chatId);
    return { data: [{ chatId, kind: "dm", title: "helper", agentIds: ["agent-1"], readOnly: false, lastSeq: chat.lastSeq, generation: chat.generation,
      readSeq: chat.readSeq, unread: 0, lastEvent: null, activeTurns: 0, pendingCards: 0, updatedAt: new Date(0).toISOString() }], next: null };
  }
  async events(id: string, query: HistoryQuery = {}): Promise<EventPage> {
    this.history.push(query);
    const chat = this.chat(id), limit = query.limit ?? this.pageLimit;
    const base = { chatId: id, generation: chat.generation, lastSeq: chat.lastSeq, inflight: [] };
    if (query.after !== undefined) {
      if (query.generation !== chat.generation || chat.lastSeq - query.after > 1000)
        return { ...base, mode: "reset", reset: { reason: query.generation !== chat.generation ? "generation_changed" : "gap_too_large" }, events: [], olderCursor: null, newerCursor: null };
      const after = chat.events.filter((event) => event.seq > query.after!), events = after.slice(0, limit);
      return { ...base, mode: "delta", events, olderCursor: null, newerCursor: after.length > limit ? events.at(-1)!.seq : null };
    }
    const older = query.before === undefined ? chat.events : chat.events.filter((event) => event.seq < query.before!);
    const events = older.slice(-limit), first = events[0]?.seq ?? 1;
    return { ...base, mode: "page", events, olderCursor: first > 1 ? first : null, newerCursor: null };
  }
  async send(id: string, body: SendRequest): Promise<SendResponse> {
    this.sends.push(body);
    if (this.failSends > 0) { this.failSends--; throw new ApiError("network_error", 0); }
    const known = this.keys.get(body.idempotencyKey);
    if (known) {
      if (known.text !== body.text) throw new ApiError("idempotency_key_reused", 409);
      return { status: "duplicate", event: known.event, addressed: [] };
    }
    const event = this.append({ kind: "message", role: "user", text: body.text }, { chatId: id, sender: owner, idempotencyKey: body.idempotencyKey });
    this.keys.set(body.idempotencyKey, { text: body.text, event });
    if (this.loseNextSendResponse) { this.loseNextSendResponse = false; throw new ApiError("network_error", 0); }
    return { status: "accepted", event, addressed: [{ agentId: "agent-1", state: "queued" }] };
  }
  /** Owners withdraw only their own web messages; the stored redaction event is the answer. */
  async redact(id: string, eventId: string, idempotencyKey: string): Promise<RedactResponse> {
    this.redacts.push({ eventId, idempotencyKey });
    if (this.failSends > 0) { this.failSends--; throw new ApiError("network_error", 0); }
    const known = this.redactKeys.get(idempotencyKey);
    if (known) {
      if (known.target !== eventId) throw new ApiError("idempotency_key_reused", 409);
      return { status: "duplicate", event: known.event };
    }
    const target = this.chat(id).events.find((event) => event.eventId === eventId);
    if (!target) throw new ApiError("event_not_found", 404);
    if (target.sender.id !== owner.id || !target.idempotencyKey) throw new ApiError("redaction_not_allowed", 403);
    const event = this.append({ kind: "redaction", targetEventId: eventId }, { chatId: id, sender: owner });
    this.redactKeys.set(idempotencyKey, { target: eventId, event });
    return { status: "accepted", event };
  }
  async read(id: string, seq: number) {
    this.reads.push(seq);
    const chat = this.chat(id);
    chat.readSeq = Math.max(chat.readSeq, seq);
    return { readSeq: chat.readSeq, unread: 0 };
  }
}

const say = (text: string, role: "user" | "assistant" = "assistant") => ({ kind: "message" as const, role, text });
const texts = (client: LedgerClient) => client.view(chatId).events.flatMap((event) => event.kind === "message" ? [event.text] : []);
const seqs = (client: LedgerClient) => client.view(chatId).events.map((event) => event.seq);
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
let keyCounter = 0;
function setup(server = new FakeLedger()) {
  const client = new LedgerClient(server, {
    socket: server.socket, socketUrl: (ticket) => "wss://console.test/_agent-router/v1/web/socket?ticket=" + ticket,
    clock: { now: () => Date.now(), random: () => 0, setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (handle) => clearTimeout(handle as never) },
    idempotencyKey: () => "key_" + String(++keyCounter).padStart(16, "0"),
  });
  return { server, client };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it("loads the latest page, subscribes after its seq, pages older history and applies live events once", async () => {
  const { server, client } = setup();
  for (const text of ["a", "b", "c", "d", "e"]) server.append(say(text), {}, false);
  await client.openChat(chatId);
  expect(texts(client)).toEqual(["c", "d", "e"]);
  expect(client.view(chatId).hasOlder).toBe(true);
  client.connect();
  await tick();
  expect(client.connection.state).toBe("open");
  expect(JSON.parse(server.live.sent[0]!)).toMatchObject({ type: "req", method: "subscribe", params: { chats: [{ chatId, afterSeq: 5, generation: 1 }], index: true } });
  const live = server.append(say("f"));
  server.publish(live);           // at-least-once: the same frame twice
  expect(texts(client)).toEqual(["c", "d", "e", "f"]);
  await client.loadOlder(chatId);
  expect(seqs(client)).toEqual([1, 2, 3, 4, 5, 6]);
  expect(client.view(chatId).hasOlder).toBe(false);
});

it("reads a chat without following it, and follows it from there once it is opened", async () => {
  const { server, client } = setup();
  for (const text of ["a", "b", "c", "d", "e"]) server.append(say(text), {}, false);
  client.connect();
  await tick();
  // Read: its latest page and, asked for, its earlier ones. It takes none of the subscriptions a connection is allowed.
  await client.readChat(chatId);
  await client.loadOlder(chatId);
  expect(texts(client)).toEqual(["a", "b", "c", "d", "e"]);
  expect(server.live.subscriptions.has(chatId)).toBe(false);
  expect(server.live.sent.filter(frame => frame !== "ping")).toEqual([]);
  // What happens in it afterwards is not shown, and reading it again asks for nothing.
  server.publish(server.append(say("f")));
  await client.readChat(chatId);
  expect(texts(client)).toEqual(["a", "b", "c", "d", "e"]);
  // Opened, it is followed from where the reading left it.
  await client.openChat(chatId);
  await tick();
  expect(server.live.subscriptions.has(chatId)).toBe(true);
  expect(texts(client)).toEqual(["a", "b", "c", "d", "e", "f"]);
});

it("fetches oversized WebSocket body references over authenticated history", async () => {
  const { server, client } = setup();
  server.append(say("first"), {}, false);
  await client.openChat(chatId);
  client.connect(); await tick();
  const text = "全".repeat(400000);
  const { eventId, seq, generation } = server.append(say(text), {}, false);
  server.live.push({ type: "event", event: "chat.event", data: { chatId, eventId, seq, generation, bodyRef: eventId } });
  await tick();
  expect(texts(client)[1]?.length).toBe(text.length);
  expect(server.history.at(-1)).toMatchObject({ after: 1, generation });
});

it("repairs a seq gap from history and drops the frames it already has", async () => {
  const { server, client } = setup();
  server.append(say("one"), {}, false);
  await client.openChat(chatId);
  client.connect(); await tick();
  for (const text of ["two", "three", "four", "five"]) server.append(say(text), {}, false);   // lost frames
  server.append(say("six"));                                                                   // seq 6 arrives after a gap
  server.append(say("seven"));                                                                 // arrives while catching up
  await tick();
  expect(seqs(client)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  expect(texts(client)).toEqual(["one", "two", "three", "four", "five", "six", "seven"]);
  // after=1 then the next delta page from its newerCursor
  expect(server.history.filter((query) => query.after !== undefined)).toEqual([{ after: 1, generation: 1 }, { after: 4, generation: 1 }]);
});

it("reloads the latest page on snapshot_required, a changed generation and a reset catch-up page", async () => {
  const { server, client } = setup();
  server.append(say("old"), {}, false);
  await client.openChat(chatId);
  client.connect(); await tick();
  // A live frame from a new generation.
  server.rewrite(["new 1", "new 2"]);
  server.publish(server.append(say("new 3"), {}, false));
  await tick();
  expect(client.view(chatId).generation).toBe(2);
  expect(texts(client)).toEqual(["new 1", "new 2", "new 3"]);
  // snapshot_required from the server.
  server.rewrite(["again"]);
  server.live.push({ type: "event", event: "snapshot_required", data: { chatId, reason: "generation_changed" } });
  await tick();
  expect(texts(client)).toEqual(["again"]);
  // A gap whose catch-up answers mode:"reset" (history rewritten in between).
  const stale = { ...server.append(say("x"), {}, false), seq: 9 };
  server.rewrite(["final"]);
  server.live.push({ type: "event", event: "chat.event", data: { ...stale, generation: 3 } });
  await tick();
  expect(client.view(chatId).generation).toBe(4);
  expect(texts(client)).toEqual(["final"]);
});

it("dedupes an optimistic send by idempotencyKey across a lost response, retry and socket echo", async () => {
  const { server, client } = setup();
  await client.openChat(chatId);
  client.connect(); await tick();
  server.loseNextSendResponse = true;
  // The socket delivered the stored event before the response was lost, so the send counts as done.
  await expect(client.send(chatId, { text: "hello" })).resolves.toBeUndefined();
  expect(client.view(chatId).pending).toEqual([]);
  expect(texts(client)).toEqual(["hello"]);
  // A failure before the server stored anything keeps the bubble and its key for retry.
  server.loseNextSendResponse = false;
  const send = server.send.bind(server);
  server.send = async () => { throw new ApiError("network_error", 0); };
  await expect(client.send(chatId, { text: "second" })).rejects.toBeInstanceOf(ApiError);
  const [pending] = client.view(chatId).pending;
  expect(pending).toMatchObject({ text: "second", state: "failed" });
  server.send = send;
  const response = await client.retry(pending!.idempotencyKey);
  expect(response?.status).toBe("accepted");
  // Retrying again answers duplicate with the original event; nothing is added.
  client["pending"].set(pending!.idempotencyKey, { ...pending!, state: "failed" });
  expect((await client.retry(pending!.idempotencyKey))?.status).toBe("duplicate");
  expect(texts(client)).toEqual(["hello", "second"]);
  expect(client.view(chatId).pending).toEqual([]);
  expect(server.sends.map((body) => body.idempotencyKey)).toEqual(["key_0000000000000001", "key_0000000000000002", "key_0000000000000002"]);
  // 4xx is final: the bubble is rejected, not retried.
  server.send = async () => { throw new ApiError("message_too_large", 413); };
  await expect(client.send(chatId, { text: "big" })).rejects.toMatchObject({ status: 413 });
  expect(client.view(chatId).pending[0]).toMatchObject({ state: "rejected", error: "message_too_large" });
});

it("shows the send response before the socket echo and replaces it without duplication", async () => {
  const { server, client } = setup();
  await client.openChat(chatId);         // not connected: the HTTP response is the only source
  await client.send(chatId, { text: "offline socket" });
  expect(texts(client)).toEqual(["offline socket"]);
  expect(client.view(chatId).pending).toEqual([]);
  client.connect(); await tick();        // subscribe afterSeq=1 replays nothing new
  server.publish(server.chat(chatId).events[0]!);
  expect(texts(client)).toEqual(["offline socket"]);
});

it("reconnects with jittered backoff, a fresh ticket and replay after the last seq; stops on 4401", async () => {
  const { server, client } = setup();
  server.append(say("before"), {}, false);
  await client.openChat(chatId);
  client.connect(); await tick();
  server.live.serverClose(1006);
  expect(client.connection.state).toBe("reconnecting");
  server.append(say("while away"), {}, false);
  await tick(499);
  expect(server.sockets).toHaveLength(1);
  await tick(1); await tick(1);  // attempt 0: 1 s ceiling, jitter floor 500 ms
  expect(server.sockets).toHaveLength(2);
  expect(server.live.url).toContain("ticket=tk_2");
  expect(client.connection).toMatchObject({ state: "open", attempt: 0 });
  expect(texts(client)).toEqual(["before", "while away"]);
  // Backpressure close reconnects and catches up the same way.
  server.live.serverClose(4408);
  server.append(say("after backpressure"), {}, false);
  await tick(500); await tick(1);
  expect(texts(client)).toEqual(["before", "while away", "after backpressure"]);
  // 4401 asks for a new ticket once (an edge JWT renewed by Access continues); a second 4401 within a minute is final.
  server.live.serverClose(4401);
  expect(client.connection.state).toBe("reconnecting");
  await tick(1); await tick(1);
  expect(server.sockets).toHaveLength(4);
  expect(client.connection.state).toBe("open");
  server.live.serverClose(4401);
  await tick(120_000);
  expect(client.connection).toMatchObject({ state: "closed", error: "unauthorized" });
  expect(server.sockets).toHaveLength(4);
});

it("stops with access_session_expired when the re-ticket after 4401 meets an expired Access session", async () => {
  const { server, client } = setup();
  await client.openChat(chatId);
  client.connect(); await tick();
  server.socketTicket = async () => { throw new ApiError("access_session_expired", 0); };
  server.live.serverClose(4401);
  await tick(1); await tick(120_000);
  expect(client.connection).toMatchObject({ state: "closed", error: "access_session_expired" });
  expect(server.sockets).toHaveLength(1);
});

it.each([401, 403])("restores the console socket and replays missed events after ticket refusal %i", async status => {
  const server = new FakeLedger();
  const attempts: number[] = [];
  const client = new LedgerClient(server, {
    socket: server.socket, socketUrl: ticket => "wss://console.test/socket?ticket=" + ticket,
    onReconnectAttempt: attempt => attempts.push(attempt),
  });
  await client.openChat(chatId);
  client.connect(); await tick();
  const issue = server.socketTicket.bind(server);
  server.socketTicket = async () => { throw new ApiError("refused", status); };
  server.live.serverClose(4401);
  await tick(1);
  expect(client.connection.state).toBe("reconnecting");
  server.append(say("missed"), {}, false);
  server.socketTicket = issue;
  client.reconnect(); client.reconnect();
  await tick(1);
  expect(server.sockets).toHaveLength(2);
  expect(texts(client)).toEqual(["missed"]);
  expect(attempts).toEqual([0, 1, 0]);
  client.disconnect();
});

it("backs off exponentially while the socket cannot be opened", async () => {
  const { server, client } = setup();
  server.socketTicket = async () => { throw new ApiError("network_error", 0); };
  client.connect(); await tick();
  const delays: number[] = [];
  for (let attempt = 0; attempt < 6; attempt++) {
    const start = Date.now(), before = client.connection.attempt;
    while (client.connection.attempt === before) await tick(100);
    delays.push(Date.now() - start);
  }
  expect(delays).toEqual([500, 1000, 2000, 4000, 8000, 15000]);   // ceiling/2 with random=0, capped at 30 s
  client.disconnect();
});

it("sends heartbeats and treats a silent socket as dead", async () => {
  const { server, client } = setup();
  await client.openChat(chatId);
  client.connect(); await tick();
  await tick(30_000);
  expect(server.live.sent.at(-1)).toBe("ping");
  const silent = server.live;
  silent.send = (data) => { silent.sent.push(data); };     // no more pong
  await tick(91_000);
  expect(silent.sent.filter((data) => data === "ping").length).toBeGreaterThan(1);
  expect(server.sockets.length).toBeGreaterThan(1);
});

it("restores in-flight text from streams and clears it with the final message", async () => {
  const { server, client } = setup();
  await client.openChat(chatId);
  client.connect(); await tick();
  server.live.push({ type: "event", event: "chat.stream", data: { chatId, turnId: "t1", agentId: "agent-1", state: "delta", text: "Hel", afterSeq: 0 } });
  server.live.push({ type: "event", event: "chat.stream", data: { chatId, turnId: "t1", agentId: "agent-1", state: "delta", text: "Hello", afterSeq: 0 } });
  expect(client.view(chatId).inflight).toMatchObject([{ turnId: "t1", text: "Hello" }]);
  server.append({ ...say("Hello world"), final: true }, { turnId: "t1" });
  expect(client.view(chatId).inflight).toEqual([]);
});

it("notifies on openDm and preserves newer DMs and live updates across an older index response", async () => {
  const { server, client } = setup();
  const [original] = await client.loadChats();
  const notify = vi.fn();
  client.subscribe(notify);
  const pending = client.loadChats();
  const opened = { ...original!, chatId: "dm:new", agentIds: ["new"] };
  client.updateSummary(opened);
  expect(notify).toHaveBeenCalledTimes(1);
  client.updateSummary({ ...original!, activeTurns: 1 });
  await pending;
  expect(client.chats.get(opened.chatId)).toEqual(opened);
  expect(client.chats.get(chatId)?.activeTurns).toBe(1);
  // A fresh, complete snapshot can still remove an archived chat.
  await client.loadChats();
  expect(client.chats.has(opened.chatId)).toBe(false);
  const page = await server.chats();
  const older = Promise.withResolvers<typeof page>();
  vi.spyOn(server, "chats").mockReturnValueOnce(older.promise);
  const slow = client.loadChats();
  await client.loadChats();
  older.resolve({ data: [], next: null });
  await slow;
  expect(client.chats.has(chatId)).toBe(true);
});

it("uses the linked unread count past a non-message tail, ignoring stale receipts", async () => {
  const { server, client } = setup();
  const [source] = await client.loadChats();
  const thread = { ...source!, chatId: "obs:other:thread", lastSeq: 6, unread: 2 };
  client.updateSummary(thread);
  client.connect();
  await tick();
  const receipt = { chatId: thread.chatId, readSeq: 5, lastSeq: 6, generation: thread.generation, unread: 0 };
  const push = () => server.live.push({ type: "event", event: "chat.read", data: receipt });
  push();
  expect(client.chats.get(thread.chatId)).toMatchObject({ readSeq: 5, unread: 0 });
  client.updateSummary({ ...thread, lastSeq: 7, readSeq: 5, unread: 1 });
  push();
  expect(client.chats.get(thread.chatId)?.unread).toBe(1);
  client.updateSummary({ ...thread, generation: thread.generation + 1 });
  push();
  expect(client.chats.get(thread.chatId)?.readSeq).toBe(0);
});

it("applies linked receipts without a socket or another read request", async () => {
  const { server, client } = setup();
  server.append(say("report"), {}, false);
  const [source] = await client.loadChats();
  const thread = { ...source!, chatId: "obs:other:thread", lastSeq: 6, unread: 2 };
  client.updateSummary(thread);
  const read = vi.spyOn(server, "read").mockResolvedValue({ readSeq: 1, unread: 0, linked: [
    { chatId: thread.chatId, readSeq: 5, lastSeq: 6, generation: thread.generation, unread: 0 },
  ] });
  await client.markRead(chatId, 1);
  expect(read).toHaveBeenCalledTimes(1);
  expect(client.chats.get(thread.chatId)).toMatchObject({ readSeq: 5, unread: 0 });
});

it("keeps read markers monotonic", async () => {
  const { server, client } = setup();
  for (const text of ["a", "b", "c"]) server.append(say(text), {}, false);
  await client.loadChats();
  await client.openChat(chatId);
  await client.markRead(chatId, 3);
  await client.markRead(chatId, 2);
  await client.markRead(chatId, 3);
  expect(server.reads).toEqual([3]);
  expect(client.view(chatId).readSeq).toBe(3);
});

it("treats a stop request as progress on its turn, preserving unrelated notices and messages", () => {
  const event = (seq: number, turnId: string, body: ChatEventBody): ChatEvent => ({
    chatId, seq, generation: 1, eventId: "ev_" + seq, at: "", turnId, sender: { type: "system", id: "router", name: "Router" }, ...body,
  });
  const turn = (state: "running" | "queued" | "canceled") => ({ kind: "turn" as const, agentId: agent.id, state, inputEventIds: [] });
  const stop = event(3, "first", { kind: "notice", text: "正在停止当前任务。", level: "info" });
  const receipt = "Cancellation requested; waiting for the worker to stop and acknowledge.";
  const wait = { ...event(2, "first", { kind: "notice", level: "info", text: receipt }), sender: agent };
  const paired = foldEvents([wait, stop, event(4, "first", turn("canceled"))]);
  expect(paired.items).toEqual([]);
  expect(paired.turns.get("first")?.stoppedByOwner).toBe(true);
  expect(foldEvents([wait]).items.map(item => item.text)).toEqual([receipt]);
  expect(foldEvents([stop, { ...wait, turnId: "second" }]).items.map(item => item.text)).toEqual([receipt]);
  const pending = [event(1, "first", turn("running")), event(2, "second", turn("queued")), stop];
  const live = foldEvents(pending);
  expect(live.items).toEqual([]);
  expect(live.turns.get("first")?.cancelRequested).toBe(true);
  expect(live.turns.get("second")?.cancelRequested).toBeUndefined();
  const final = foldEvents([...pending, event(4, "first", turn("canceled")), event(5, "second", turn("running")),
    event(6, "first", { kind: "notice", level: "info", text: "保留的通知" }),
    { ...event(7, "second", say("正在停止当前任务。", "user")), sender: owner }]);
  expect(final.turns.get("first")?.cancelRequested).toBeUndefined();
  expect(final.items.map(item => item.text)).toEqual(["保留的通知", "正在停止当前任务。"]);
  expect(foldEvents([stop, event(4, "first", turn("canceled"))]).items).toEqual([]);
});

it("positions a native renewal before its input without reclassifying a real answer or a quote", () => {
  const event = (seq: number, body: ChatEventBody, extra: Partial<ChatEvent> = {}) =>
    ({ chatId, seq, generation: 1, eventId: "ev_" + seq, at: "", sender: agent, ...extra, ...body }) as ChatEvent;
  const text = "已开启新的内核会话，聊天记录已保留。";
  const input = event(1, say(text, "user"), { sender: owner });
  const starting = event(2, { kind: "turn", agentId: agent.id, phase: "starting", state: "queued", inputEventIds: ["ev_1"] }, { turnId: "t1" });
  const answer = event(4, { ...say(text), final: true }, { turnId: "t1" });
  for (const marker of [event(3, say(text)), event(3, { kind: "window", window: 2, reason: "migration" }, { turnId: "t1" })]) {
    const { items } = foldEvents([input, starting, marker, answer]);
    expect(items).toMatchObject([{ kind: "window", role: "system", eventId: "ev_3" },
      { kind: "message", role: "user", text }, { kind: "message", role: "assistant", text }]);
  }
});

it("folds edits, redactions, reactions, card updates, deliveries and turns into bubbles", () => {
  const event = (seq: number, body: ChatEventBody, extra: Partial<ChatEvent> = {}) =>
    ({ chatId, seq, generation: 1, eventId: "ev_" + seq, at: "", sender: agent, ...extra, ...body }) as ChatEvent;
  const card = { cardId: "cd_1", agentId: "agent-1", turnId: "t1", claimId: "c1", callId: "call", kind: "approval" as const, text: "Allow?",
    choices: [], freeText: false, deadlineAt: null, status: "pending" as const };
  const fold = foldEvents([
    event(1, say("hi", "user"), { sender: owner }),
    event(2, { kind: "turn", agentId: "agent-1", state: "running", inputEventIds: ["ev_1"] }, { turnId: "t1" }),
    event(3, { kind: "card", card }, { turnId: "t1" }),
    event(4, { kind: "card.update", cardId: "cd_1", status: "approved" }),
    event(5, { ...say("draft"), final: true }, { turnId: "t1" }),
    event(6, { kind: "edit", targetEventId: "ev_5", text: "edited" }),
    event(7, { kind: "edit", targetEventId: "ev_5", text: "not the author" }, { sender: owner }),
    event(8, { kind: "reaction", targetEventId: "ev_5", key: "👍", removed: false }, { sender: owner }),
    event(9, { kind: "delivery", targetEventId: "ev_5", delivery: { deliveryId: "d1", channel: { kind: "feishu" }, status: "queued" } }),
    event(10, { kind: "delivery", targetEventId: "ev_5", delivery: { deliveryId: "d1", channel: { kind: "feishu" }, status: "sent" } }),
    event(11, say("oops")),
    event(12, { kind: "redaction", targetEventId: "ev_11" }),
    event(13, { kind: "turn", agentId: "agent-1", state: "completed", inputEventIds: [] }, { turnId: "t1" }),
  ]);
  // A redacted message stays as a placeholder (rendered as 撤回), with its text cleared.
  expect(fold.items.map((item) => [item.kind, item.text, !!item.redacted])).toEqual([["message", "hi", false], ["card", "Allow?", false], ["message", "edited", false], ["message", "", true]]);
  expect(fold.items[2]).toMatchObject({ edited: true, reactions: [{ key: "👍", senders: ["prs_owner"] }], deliveries: [{ deliveryId: "d1", status: "sent" }] });
  expect(fold.cards.get("cd_1")?.status).toBe("approved");
  // Router stores the redacted target as `redacted: true`: a page without the redaction event folds it the same way.
  expect(foldEvents([event(20, { ...say("gone", "user"), text: "", redacted: true }, { sender: owner })]).items[0]).toMatchObject({ redacted: true, text: "" });
  expect(fold.turns.get("t1")).toMatchObject({ state: "completed", inputEventIds: ["ev_1"], seq: 2 });
});

it("calls the web API with encoded chat ids, cursors, idempotency keys and raw attachment uploads", async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  });
  const api = ledgerApi("token");
  await api.events("room:rm/1", { after: 4, generation: 2, limit: 10 });
  await api.events(chatId);
  await api.send(chatId, { idempotencyKey: "0123456789abcdef", text: "hi" });
  expect(() => api.send(chatId, { idempotencyKey: "short", text: "hi" })).toThrow("invalid_idempotency_key");
  await api.redact(chatId, "ev_1:x", "0123456789abcdef");
  expect(() => api.redact(chatId, "ev_1", "bad key")).toThrow("invalid_idempotency_key");
  await api.updateGroup("rm_1", { title: "t" });
  await api.uploadAttachment(new Blob(["abc"], { type: "text/plain" }), "笔记 1.txt");
  expect(calls.map(({ url, init }) => [init.method, url])).toEqual([
    ["GET", "/_agent-router/v1/web/chats/room%3Arm%2F1/events?after=4&generation=2&limit=10"],
    ["GET", "/_agent-router/v1/web/chats/dm%3Aagent-1/events"],
    ["POST", "/_agent-router/v1/web/chats/dm%3Aagent-1/messages"],
    ["POST", "/_agent-router/v1/web/chats/dm%3Aagent-1/events/ev_1%3Ax/redact"],
    ["PATCH", "/_agent-router/v1/web/groups/rm_1"],
    ["POST", "/_agent-router/v1/web/attachments"],
  ]);
  expect(JSON.parse(calls[2]!.init.body as string)).toEqual({ idempotencyKey: "0123456789abcdef", text: "hi" });
  expect(JSON.parse(calls[3]!.init.body as string)).toEqual({ idempotencyKey: "0123456789abcdef" });
  expect(calls.map(({ init }) => init.credentials)).toEqual(["same-origin", "same-origin", "same-origin", "same-origin", "same-origin", "same-origin"]);
  expect(calls[5]!.init.headers).toMatchObject({
    Authorization: "Bearer token", "Content-Type": "text/plain", "X-File-Name": "UTF-8''%E7%AC%94%E8%AE%B0%201.txt",
    "X-Sha256": "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  });
});

it("calls the identity routes (ADR 0005 phase 6) and reads the identity feature", async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    if (init.method === "DELETE") return new Response(null, { status: 204 });
    if (url.endsWith("/pairing-codes") && init.method === "POST") return Response.json({ error: "pairing_codes_pending_limit" }, { status: 429 });
    return Response.json({ data: [] });
  });
  const api = ledgerApi("token");
  await api.identities();
  await expect(api.revokeIdentity("idn_1/x")).resolves.toBeNull();
  await api.pairingCodes();
  await expect(api.createPairingCode()).rejects.toMatchObject({ code: "pairing_codes_pending_limit", status: 429 });
  await api.cancelPairingCode("pc_1");
  expect(calls.map(({ url, init }) => [init.method, url])).toEqual([
    ["GET", "/_agent-router/v1/web/identities"],
    ["DELETE", "/_agent-router/v1/web/identities/idn_1%2Fx"],
    ["GET", "/_agent-router/v1/web/identities/pairing-codes"],
    ["POST", "/_agent-router/v1/web/identities/pairing-codes"],
    ["DELETE", "/_agent-router/v1/web/identities/pairing-codes/pc_1"],
  ]);
  expect(JSON.parse(calls[3]!.init.body as string)).toEqual({});
});

it("retries a send whose response was lost with the same key and shows one message", async () => {
  const { server, client } = setup();
  await client.openChat(chatId);           // no socket: nothing echoes the stored event
  server.loseNextSendResponse = true;
  await expect(client.send(chatId, { text: "once" })).rejects.toMatchObject({ code: "network_error" });
  expect(client.view(chatId).pending).toMatchObject([{ text: "once", state: "failed" }]);
  const response = await client.retry(client.view(chatId).pending[0]!.idempotencyKey);
  expect(response?.status).toBe("duplicate");
  expect(texts(client)).toEqual(["once"]);
  expect(client.view(chatId).pending).toEqual([]);
  expect(server.chat(chatId).events).toHaveLength(1);
});

it("keeps the committed cursor when a reply streams across a reconnect and replay overlaps the live tail", async () => {
  const { server, client } = setup();
  await client.openChat(chatId);
  client.connect();
  await tick();
  const first = server.append(say("first segment"));
  const previous = server.live;
  previous.serverClose(1012);
  const second = server.append(say("second segment"), {}, false);
  expect(texts(client)).toEqual(["first segment"]);
  await tick(2000);
  expect(server.live).not.toBe(previous);
  expect(JSON.parse(server.live.sent[0]!)).toMatchObject({ params: { chats: [{ chatId, afterSeq: first.seq }] } });
  server.publish(second);
  server.append(say("final"));
  expect(seqs(client)).toEqual([1, 2, 3]);
  expect(texts(client)).toEqual(["first segment", "second segment", "final"]);
});

it("marks only the chats a subscribe reports in errors, and reloads a reset chat once", async () => {
  const { server, client } = setup();
  server.append(say("one"), {}, false);
  await client.openChat(chatId);
  await client.openChat("dm:gone");
  server.missing.add("dm:gone");
  client.connect(); await tick();
  expect(client.view(chatId).error).toBeUndefined();
  expect(client.view("dm:gone").error).toBe("chat_not_found");
  // Reconnect after a rewrite: the result says mode "reset" and a snapshot_required frame follows; one reload.
  server.rewrite(["new"]);
  const loads = server.history.filter((query) => query.after === undefined && query.before === undefined).length;
  server.live.serverClose(1012);
  await tick(2000);
  expect(texts(client)).toEqual(["new"]);
  expect(server.history.filter((query) => query.after === undefined && query.before === undefined).length - loads).toBe(1);
});

it("resends automatically after network failures with the same key, then waits for a manual retry", async () => {
  const { server, client } = setup();
  await client.openChat(chatId);
  client.connect(); await tick();
  server.failSends = 2;
  await expect(client.send(chatId, { text: "flaky" })).rejects.toMatchObject({ code: "network_error" });
  expect(client.view(chatId).pending).toMatchObject([{ text: "flaky", state: "failed", attempts: 1, retryAt: expect.any(Number) }]);
  await tick(1000);                 // second attempt fails too; the next waits 2 s
  expect(client.view(chatId).pending).toMatchObject([{ state: "failed", attempts: 2 }]);
  await tick(1999);
  expect(server.sends).toHaveLength(2);
  await tick(1);                    // third attempt is stored and echoed once
  expect(client.view(chatId).pending).toEqual([]);
  expect(texts(client)).toEqual(["flaky"]);
  expect(new Set(server.sends.map((body) => body.idempotencyKey)).size).toBe(1);

  // Retries are bounded; afterwards the bubble stays failed with a manual retry and no timer.
  server.failSends = 10;
  await expect(client.send(chatId, { text: "offline" })).rejects.toMatchObject({ code: "network_error" });
  await tick(1000); await tick(2000); await tick(4000);
  const [stuck] = client.view(chatId).pending;
  expect(stuck).toMatchObject({ state: "failed", attempts: 4 });
  expect(stuck!.retryAt).toBeUndefined();
  await tick(60_000);
  expect(server.sends.filter((body) => body.text === "offline")).toHaveLength(4);
  server.failSends = 0;
  expect((await client.retry(stuck!.idempotencyKey))?.status).toBe("accepted");
  expect(texts(client)).toEqual(["flaky", "offline"]);
  // A dismissed bubble cancels its scheduled resend.
  server.failSends = 1;
  await expect(client.send(chatId, { text: "dropped" })).rejects.toBeInstanceOf(ApiError);
  client.discard(client.view(chatId).pending[0]!.idempotencyKey);
  await tick(5000);
  expect(server.sends.filter((body) => body.text === "dropped")).toHaveLength(1);
});

it("rejects an idempotency conflict (409) without retrying", async () => {
  const { server, client } = setup();
  await client.openChat(chatId);
  await client.send(chatId, { text: "first" });
  // A second intent that reuses the key with a different body (for example a restored draft) is a conflict.
  const reused = server.sends[0]!.idempotencyKey;
  const conflicting = new LedgerClient(server, { socket: server.socket, idempotencyKey: () => reused,
    clock: { now: () => Date.now(), random: () => 0, setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (handle) => clearTimeout(handle as never) } });
  await conflicting.openChat(chatId);
  await expect(conflicting.send(chatId, { text: "different" })).rejects.toMatchObject({ status: 409, code: "idempotency_key_reused" });
  expect(conflicting.view(chatId).pending).toMatchObject([{ state: "rejected", error: "idempotency_key_reused" }]);
  expect(conflicting.view(chatId).pending[0]!.retryAt).toBeUndefined();
  await tick(10_000);
  expect(server.sends).toHaveLength(2);
  expect(texts(conflicting)).toEqual(["first"]);
});

it("redacts an own web message once, retrying with the same key, and folds it into a placeholder", async () => {
  const { server, client } = setup();
  await client.openChat(chatId);
  client.connect(); await tick();
  await client.send(chatId, { text: "take this back" });
  const target = client.view(chatId).events.find((event) => event.kind === "message")!;
  server.failSends = 1;
  await expect(client.redact(chatId, target.eventId)).rejects.toMatchObject({ code: "network_error" });
  expect(client.view(chatId).redactions).toMatchObject([{ eventId: target.eventId, state: "failed" }]);
  expect((await client.redact(chatId, target.eventId))?.status).toBe("accepted");
  expect(client.view(chatId).redactions).toEqual([]);
  expect(server.redacts.map((item) => item.idempotencyKey)).toEqual([server.redacts[0]!.idempotencyKey, server.redacts[0]!.idempotencyKey]);
  // The socket echo of the redaction is applied once.
  expect(client.view(chatId).events.filter((event) => event.kind === "redaction")).toHaveLength(1);
  const fold = foldEvents(client.view(chatId).events);
  expect(fold.items).toMatchObject([{ eventId: target.eventId, redacted: true, text: "" }]);
  // Agent messages and other channels cannot be withdrawn: the server refuses and nothing is retried.
  const reply = server.append(say("agent reply"));
  await expect(client.redact(chatId, reply.eventId)).rejects.toMatchObject({ status: 403 });
  expect(client.view(chatId).redactions).toMatchObject([{ eventId: reply.eventId, state: "rejected", error: "redaction_not_allowed" }]);
  client.dismissRedaction(chatId, reply.eventId);
  expect(client.view(chatId).redactions).toEqual([]);
});

it("keeps the origin channel of merged owner messages for badges", () => {
  const event = (seq: number, channel: ChatEvent["channel"]) =>
    ({ chatId, seq, generation: 1, eventId: "ev_" + seq, at: "", sender: owner, ...(channel ? { channel } : {}), ...say("hi " + seq, "user") }) as ChatEvent;
  const fold = foldEvents([event(1, { kind: "feishu" }), event(2, { kind: "grove-mail", label: "work mail" }), event(3, { kind: "web" }), event(4, undefined)]);
  expect(fold.items.map((item) => item.channel)).toEqual([{ kind: "feishu" }, { kind: "grove-mail", label: "work mail" }, { kind: "web" }, undefined]);
});

// ---- Phase 4: cards and control (ADR 0005 section 16) ----
const card = (patch: Partial<Card> = {}): Card => ({ cardId: "cd_1", agentId: "agent-1", turnId: "t1", claimId: "c1", callId: "q1", kind: "question",
  source: "host", text: "继续吗？", choices: [], freeText: true, deadlineAt: null, status: "pending", ...patch });
/** Router's card and control routes over the fake: first answer wins, idempotency keys, reset windows, purge generations. */
class ControlLedger extends FakeLedger implements LedgerCommands {
  answers: AnswerRequest[] = [];
  failAnswers = 0;
  busy = false;
  window = 1;
  steers: Array<{ turnId: string; text: string; idempotencyKey: string }> = [];
  steerSupported = true;
  private readonly answerKeys = new Map<string, AnswerResponse>();
  private answeredBy: string | undefined;
  async answerCard(id: string, cardId: string, answer: AnswerRequest): Promise<AnswerResponse> {
    this.answers.push(answer);
    if (this.failAnswers > 0) { this.failAnswers--; throw new ApiError("network_error", 0); }
    const known = this.answerKeys.get(answer.idempotencyKey);
    if (known) return { ...known, status: "duplicate" };
    if (this.answeredBy) return { status: "stale", card: card({ cardId, status: "answered" }) };
    this.answeredBy = answer.idempotencyKey;
    this.append({ kind: "card.update", cardId, status: "answered", summary: "继续" }, { chatId: id, sender: { type: "system", id: "router", name: "Router" } });
    const response: AnswerResponse = { status: "accepted", card: card({ cardId, status: "answered" }) };
    this.answerKeys.set(answer.idempotencyKey, response);
    return response;
  }
  async reset(id: string, _key: string, cancelActive = false) {
    if (this.busy && !cancelActive) throw new ApiError("session_busy", 409);
    this.busy = false;
    const event = this.append({ kind: "window", window: ++this.window, reason: "reset" }, { chatId: id, sender: { type: "system", id: "router", name: "Router" } });
    return { window: this.window, event };
  }
  async purge(id: string, confirm: string) {
    if (confirm !== id) throw new ApiError("purge_confirmation_required", 422);
    const purgedEvents = this.chat(id).lastSeq;
    this.rewrite([]);
    this.append({ kind: "window", window: ++this.window, reason: "reset" }, { chatId: id, sender: { type: "system", id: "router", name: "Router" } }, false);
    return { generation: this.chat(id).generation, purgedEvents, window: this.window };
  }
  async steer(id: string, turnId: string, text: string, idempotencyKey: string) {
    this.steers.push({ turnId, text, idempotencyKey });
    if (!this.steerSupported) return { status: "unsupported" as const };
    const event = this.append({ kind: "message", role: "user", text, steer: true }, { chatId: id, sender: owner, turnId, idempotencyKey });
    return { status: "accepted" as const, event };
  }
  async cancelTurn() { return { status: "accepted" as const }; }
}

it("answers a card once: a network retry reuses the key, a later answer from another surface is stale", async () => {
  const server = new ControlLedger(), { client } = setup(server);
  await client.openChat(chatId);
  client.connect(); await tick();
  server.failAnswers = 1;
  await expect(client.answerCard(chatId, "cd_1", { choiceId: "0" })).rejects.toMatchObject({ code: "network_error" });
  expect(client.view(chatId).answers).toMatchObject([{ cardId: "cd_1", state: "failed" }]);
  expect((await client.answerCard(chatId, "cd_1", { choiceId: "0" }))?.status).toBe("accepted");
  expect(server.answers.map((item) => item.idempotencyKey)).toEqual([server.answers[0]!.idempotencyKey, server.answers[0]!.idempotencyKey]);
  expect(client.view(chatId).answers).toEqual([]);
  // The card.update folds into the card.
  const fold = foldEvents([{ chatId, seq: 0, generation: 1, eventId: "ev_card", at: "", sender: agent, turnId: "t1", kind: "card", card: card() } as ChatEvent,
    ...client.view(chatId).events]);
  expect(fold.cards.get("cd_1")?.status).toBe("answered");
  // A second answer (another tab, chat or run view answered first) is stale and not retried.
  expect((await client.answerCard(chatId, "cd_1", { text: "也许" }))?.status).toBe("stale");
  expect(client.view(chatId).answers).toEqual([]);
  expect(server.answers).toHaveLength(3);
});

it("resets with a window event, asks first while a turn runs, and reloads a purged chat in its new generation", async () => {
  const server = new ControlLedger(), { client } = setup(server);
  server.append(say("旧消息"), {}, false);
  await client.openChat(chatId);
  client.connect(); await tick();
  server.busy = true;
  await expect(client.reset(chatId)).rejects.toMatchObject({ status: 409, code: "session_busy" });
  expect((await client.reset(chatId, true)).window).toBe(2);
  expect(client.view(chatId).events.at(-1)).toMatchObject({ kind: "window", window: 2, reason: "reset" });
  expect(client.view(chatId).events.filter((event) => event.kind === "window")).toHaveLength(1);
  await expect(client.purge(chatId, "dm:other")).rejects.toMatchObject({ code: "purge_confirmation_required" });
  expect(await client.purge(chatId, chatId)).toMatchObject({ generation: 2, window: 3 });
  expect(client.view(chatId)).toMatchObject({ generation: 2, lastSeq: 1 });
  expect(client.view(chatId).events.map((event) => event.kind)).toEqual(["window"]);
});

it("steers a running turn into its run surface, and reports unsupported kernels", async () => {
  const server = new ControlLedger(), { client } = setup(server);
  await client.openChat(chatId);
  client.connect(); await tick();
  expect((await client.steer(chatId, "t1", "顺便写成表格")).status).toBe("accepted");
  const fold = foldEvents(client.view(chatId).events);
  expect(fold.items).toMatchObject([{ kind: "message", role: "user", text: "顺便写成表格", steer: true, turnId: "t1" }]);
  server.steerSupported = false;
  expect(await client.steer(chatId, "t1", "再补充")).toEqual({ status: "unsupported" });
  expect(client.view(chatId).events).toHaveLength(1);
  expect(new Set(server.steers.map((item) => item.idempotencyKey)).size).toBe(2);
  expect(await client.cancelTurn(chatId, "t1")).toEqual({ status: "accepted" });
  // A transport without the phase 4 commands refuses instead of falling back to another API.
  const { client: bare } = setup(new FakeLedger());
  await expect(bare.reset(chatId)).rejects.toMatchObject({ code: "feature_unavailable" });
});

it("maps run-surface answers to card answers: approvals by choice, handoff and Router cards by text, questions by native result", () => {
  expect(cardAnswerBody(card({ kind: "connector_approval", source: "mau-approval" }), { choice: "once" }, true)).toEqual({ choiceId: "0" });
  expect(cardAnswerBody(card({ kind: "connector_approval", source: "mau-approval" }), { choice: "deny" }, false)).toEqual({ choiceId: "1" });
  expect(cardAnswerBody(card({ kind: "approval" }), { decision: "accept" }, true)).toEqual({ choiceId: "0" });
  expect(cardAnswerBody(card({ kind: "approval" }), { decision: "decline" }, false)).toEqual({ choiceId: "1" });
  const codexApproval = card({
    kind: "approval",
    native: { method: "item/commandExecution/requestApproval", params: { command: "rm -rf build" } },
    choices: [
      { choiceId: "0", label: "允许" },
      { choiceId: "session", label: "本次会话允许" },
      { choiceId: "1", label: "拒绝" },
      { choiceId: "cancel", label: "取消" },
    ],
  });
  expect(cardAnswerBody(codexApproval, { decision: "accept" }, true)).toEqual({ choiceId: "0" });
  expect(cardAnswerBody(codexApproval, { decision: "acceptForSession" }, true)).toEqual({ choiceId: "session" });
  expect(cardAnswerBody(codexApproval, { decision: "decline" }, false)).toEqual({ choiceId: "1" });
  expect(cardAnswerBody(codexApproval, { decision: "cancel" }, false)).toEqual({ choiceId: "cancel" });
  const oldCard = { ...codexApproval, choices: codexApproval.choices.filter(choice => ["0", "1"].includes(choice.choiceId)) };
  expect(() => cardAnswerBody(oldCard, { decision: "acceptForSession" }, true)).toThrow("choice_not_found");
  const permission = card({ kind: "approval", native: { method: "session/request_permission", params: { options: [{ optionId: "ok" }, { optionId: "always" }, { optionId: "no" }] } } });
  expect(cardAnswerBody(permission, { outcome: { outcome: "selected", optionId: "no" } }, false)).toEqual({ choiceId: "2" });
  const handoff = card({ source: "mau-handoff", choices: [{ choiceId: "0", label: "取消接管" }] });
  expect(cardAnswerBody(handoff, { answers: { handoff: { answers: ["取消接管"] } } }, undefined)).toEqual({ choiceId: "0" });
  expect(cardAnswerBody(handoff, { answers: { handoff: { answers: ["登录好了"] } } }, undefined)).toEqual({ text: "登录好了" });
  expect(cardAnswerBody(card(), { answers: { env: { answers: ["staging"] } } }, undefined)).toEqual({ result: { answers: { env: { answers: ["staging"] } } } });
  expect(() => cardAnswerBody(card({ kind: "sensitive" }), {}, undefined)).toThrow("sensitive_input_requires_native_entry");
});

it("calls the phase 4 routes with encoded ids, idempotency keys and typed confirmations", async () => {
  const calls: Array<{ url: string; body: unknown }> = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return new Response(JSON.stringify({ status: "accepted", card: card(), window: 2, event: {}, generation: 2, purgedEvents: 3 }), { status: 200, headers: { "Content-Type": "application/json" } });
  }));
  const api = ledgerApi("token");
  await api.answerCard("dm:a", "cd_1", { idempotencyKey: "k".repeat(16), choiceId: "0" });
  await api.card("dm:a", "cd_1");
  await api.reset("dm:a", "r".repeat(16), true);
  await api.purge("dm:a", "dm:a", "p".repeat(16));
  await api.steer("dm:a", "t/1", "补充", "s".repeat(16));
  await api.cancelTurn("dm:a", "t/1");
  expect(calls).toEqual([
    { url: "/_agent-router/v1/web/chats/dm%3Aa/cards/cd_1/answer", body: { idempotencyKey: "k".repeat(16), choiceId: "0" } },
    { url: "/_agent-router/v1/web/chats/dm%3Aa/cards/cd_1", body: undefined },
    { url: "/_agent-router/v1/web/chats/dm%3Aa/reset", body: { idempotencyKey: "r".repeat(16), cancelActive: true } },
    { url: "/_agent-router/v1/web/chats/dm%3Aa/purge", body: { idempotencyKey: "p".repeat(16), confirm: "dm:a" } },
    { url: "/_agent-router/v1/web/chats/dm%3Aa/turns/t%2F1/steer", body: { idempotencyKey: "s".repeat(16), text: "补充" } },
    { url: "/_agent-router/v1/web/chats/dm%3Aa/turns/t%2F1/cancel", body: {} },
  ]);
  expect(() => api.answerCard("dm:a", "cd_1", { idempotencyKey: "short", choiceId: "0" })).toThrow("invalid_idempotency_key");
});

// ---- Attachments (ADR 0005 16.5) ----
// Uploads and sha256 digests settle on real I/O callbacks, not on the fake clock.
const realTimers = () => vi.useRealTimers();
/** A browser XMLHttpRequest stand-in: records the request and lets the test drive progress and the response. */
class FakeXhr {
  static last: FakeXhr | undefined;
  method = ""; url = ""; headers: Record<string, string> = {}; body: unknown; status = 0; responseText = ""; aborted = false;
  upload: { onprogress: ((event: { lengthComputable: boolean; loaded: number; total: number }) => void) | null } = { onprogress: null };
  onload: (() => void) | null = null; onerror: (() => void) | null = null; onabort: (() => void) | null = null;
  constructor() { FakeXhr.last = this; }
  open(method: string, url: string) { this.method = method; this.url = url; }
  setRequestHeader(name: string, value: string) { this.headers[name] = value; }
  send(body: unknown) { this.body = body; }
  abort() { this.aborted = true; this.onabort?.(); }
  respond(status: number, data: unknown) { this.status = status; this.responseText = JSON.stringify(data); this.onload?.(); }
}
const ref = (id: string, name = id, contentType = "image/png", size = 3): AttachmentRef =>
  ({ attachmentId: id, name, contentType, size, sha256: "0".repeat(64), url: `/_agent-router/v1/web/attachments/${id}` });
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
async function until<T>(read: () => T | undefined | null | false): Promise<T> {
  for (let n = 0; n < 200; n++) { const value = read(); if (value) return value; await flush(); }
  throw new Error("timeout");
}

it("uploads a Blob body over XMLHttpRequest with progress, name, type and sha256, and maps 413 codes", async () => {
  realTimers();
  vi.stubGlobal("XMLHttpRequest", FakeXhr);
  const api = ledgerApi("token"), file = new Blob(["abc"], { type: "image/png" }), progress: Array<[number, number]> = [];
  const uploading = api.uploadAttachment(file, "截图 1.png", { onProgress: (loaded, total) => progress.push([loaded, total]) });
  await until(() => FakeXhr.last?.body);
  const xhr = FakeXhr.last!;
  // The Blob itself (never a stream), so the browser sets Content-Length.
  expect([xhr.method, xhr.url, xhr.body]).toEqual(["POST", "/_agent-router/v1/web/attachments", file]);
  expect(xhr.headers).toEqual({ Accept: "application/json", Authorization: "Bearer token", "Content-Type": "image/png",
    "X-File-Name": "UTF-8''%E6%88%AA%E5%9B%BE%201.png", "X-Sha256": "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" });
  xhr.upload.onprogress!({ lengthComputable: true, loaded: 1, total: 3 });
  xhr.respond(201, ref("at_1"));
  expect(await uploading).toEqual(ref("at_1"));
  expect(progress).toEqual([[1, 3], [3, 3]]);

  const quota = api.uploadAttachment(file, "a.png");
  await until(() => FakeXhr.last !== xhr && FakeXhr.last?.body);
  FakeXhr.last!.respond(413, { error: "attachment_quota_exceeded" });
  await expect(quota).rejects.toMatchObject({ code: "attachment_quota_exceeded", status: 413 });
  // Too large for `limits.attachmentBytes`: refused before any request.
  const before = FakeXhr.last;
  await expect(api.uploadAttachment(new Blob(["abcd"]), "big", { maxBytes: 3 })).rejects.toMatchObject({ code: "attachment_too_large", status: 413 });
  expect(FakeXhr.last).toBe(before);
  // Abort ends the request.
  const abort = new AbortController(), canceled = api.uploadAttachment(file, "c.png", { signal: abort.signal });
  await until(() => FakeXhr.last !== before && FakeXhr.last?.body);
  abort.abort();
  await expect(canceled).rejects.toMatchObject({ code: "upload_aborted" });
  expect(FakeXhr.last!.aborted).toBe(true);
});

it("downloads from the same-origin attachment URL built from the id, with the bearer", async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => { calls.push({ url, init }); return new Response("img", { status: 200 }); });
  const api = ledgerApi("token");
  // A forged url never redirects the console elsewhere.
  expect(await (await api.downloadAttachment({ ...ref("at_1"), url: "https://evil.example/x" } as AttachmentRef)).text()).toBe("img");
  expect(calls[0]).toMatchObject({ url: "/_agent-router/v1/web/attachments/at_1", init: { credentials: "same-origin", headers: { Authorization: "Bearer token" } } });
  expect(attachmentUrl("at/2")).toBe("/_agent-router/v1/web/attachments/at%2F2");
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: "attachment_not_found" }), { status: 404 }));
  await expect(api.downloadAttachment("at_x")).rejects.toMatchObject({ code: "attachment_not_found", status: 404 });
});

it("classifies, formats and reads attachment limits", () => {
  expect(["image/png", "image/jpeg", "image/svg+xml", "text/plain", "application/pdf"].map(attachmentKind)).toEqual(["image", "image", "file", "text", "file"]);
  expect([null, 12, 2048, 3 * 1024 * 1024, 30 * 1024 * 1024].map(formatBytes)).toEqual(["", "12 B", "2.0 KB", "3.0 MB", "30 MB"]);
  expect(attachmentLimits({ person: { id: "p", name: "n" }, ownerId: "o", identities: [],
    limits: { attachmentBytes: 100, attachmentsPerMessage: 2, attachmentQuotaBytes: 1000 } })).toEqual({ bytes: 100, perMessage: 2, messageBytes: 512 * 1024 ** 2, quotaBytes: 1000 });
  expect(attachmentLimits(undefined)).toEqual({ bytes: 256 * 1024 * 1024, perMessage: 16, messageBytes: 512 * 1024 ** 2, quotaBytes: null });
});

it("uploads composer files one at a time per chat, with progress, limits, removal, retry and take", async () => {
  realTimers();
  const started: Array<{ name: string; options: UploadOptions; resolve(ref: AttachmentRef): void; reject(error: unknown): void }> = [];
  const revoked: string[] = [];
  let id = 0;
  const drafts = new AttachmentDrafts((file, name, options) => new Promise((resolve, reject) => started.push({ name, options, resolve, reject })), {
    limits: () => ({ bytes: 5, perMessage: 3 }), preview: (file) => file.type.startsWith("image/") ? `blob:${file.name}` : undefined,
    revoke: (url) => revoked.push(url), id: () => `d${++id}`,
  });
  const file = (name: string, size: number, type = "image/png") => new File(["x".repeat(size)], name, { type });
  drafts.add(chatId, [file("a.png", 3), file("b.txt", 2, "text/plain"), file("huge.png", 6), file("c.png", 1), file("d.png", 1)]);
  expect(drafts.list(chatId).map((item) => [item.name, item.kind, item.state, item.error ?? null, item.previewUrl ?? null])).toEqual([
    ["a.png", "image", "uploading", null, "blob:a.png"], ["b.txt", "text", "uploading", null, null],
    ["huge.png", "image", "failed", "attachment_too_large", "blob:huge.png"], ["c.png", "image", "uploading", null, "blob:c.png"],
    ["d.png", "image", "failed", "too_many_attachments", "blob:d.png"]]);
  expect(drafts.busy(chatId)).toBe(true);
  await flush();
  // One at a time: only the first upload has started, with the size bound.
  expect(started.map((item) => item.name)).toEqual(["a.png"]);
  expect(started[0]!.options.maxBytes).toBe(5);
  started[0]!.options.onProgress!(2, 3);
  expect(drafts.list(chatId)[0]!.loaded).toBe(2);
  started[0]!.resolve(ref("at_a", "a.png"));
  await until(() => started.length === 2 || undefined);
  started[1]!.reject(new ApiError("rate_limit_exceeded", 429));
  await until(() => started.length === 3 || undefined);
  // Removing an uploading file aborts it and revokes its preview.
  drafts.remove(chatId, "d4");
  expect(started[2]!.options.signal!.aborted).toBe(true);
  expect(revoked).toEqual(["blob:c.png"]);
  started[2]!.resolve(ref("at_c"));
  await flush();
  expect(drafts.list(chatId).map((item) => [item.name, item.state, item.error ?? null])).toEqual([
    ["a.png", "ready", null], ["b.txt", "failed", "rate_limit_exceeded"], ["huge.png", "failed", "attachment_too_large"], ["d.png", "failed", "too_many_attachments"]]);
  // A failed upload can be retried; files refused by the limits cannot.
  drafts.retry(chatId, "d3");
  drafts.retry(chatId, "d2");
  await until(() => started.length === 4 || undefined);
  expect(started[3]!.name).toBe("b.txt");
  started[3]!.resolve(ref("at_b", "b.txt", "text/plain"));
  await flush();
  expect(drafts.busy(chatId)).toBe(false);
  expect(drafts.ready(chatId).map((item) => item.attachmentId)).toEqual(["at_a", "at_b"]);
  expect(drafts.list("dm:other")).toEqual([]);
  expect(drafts.take(chatId).map((item) => item.attachmentId)).toEqual(["at_a", "at_b"]);
  expect(drafts.list(chatId)).toEqual([]);
  expect(revoked.sort()).toEqual(["blob:a.png", "blob:c.png", "blob:d.png", "blob:huge.png"]);
});

it("sends uploaded attachment ids with the message and keeps the refs on the optimistic bubble", async () => {
  const sent: SendRequest[] = [];
  const api = { send: async (_chatId: string, body: SendRequest) => { sent.push(body); throw new ApiError("network_error", 0); } } as unknown as LedgerTransport;
  const client = new LedgerClient(api, { socket: () => { throw new Error("unused"); }, idempotencyKey: () => "0123456789abcdef", sendRetries: 0 });
  await client.send(chatId, { text: "", attachments: [ref("at_1"), ref("at_2", "b.pdf", "application/pdf")] }).catch(() => undefined);
  expect(sent).toEqual([{ idempotencyKey: "0123456789abcdef", text: "", attachments: ["at_1", "at_2"] }]);
  expect(client.view(chatId).pending[0]!.attachments.map((item) => item.name)).toEqual(["at_1", "b.pdf"]);
  // Folding keeps message attachments and clears them on redaction.
  const message = { chatId, seq: 1, generation: 1, eventId: "ev_1", at: "", sender: owner, kind: "message", role: "user", text: "", attachments: [ref("at_1")] } as ChatEvent;
  expect(foldEvents([message]).items[0]!.attachments).toEqual([ref("at_1")]);
  expect(foldEvents([message, { chatId, seq: 2, generation: 1, eventId: "ev_2", at: "", sender: owner, kind: "redaction", targetEventId: "ev_1" }]).items[0]!.attachments).toEqual([]);
});

it("shares in-flight history on selection and ignores an old page after a socket snapshot", async () => {
  const { server, client } = setup();
  for (const text of ["a", "b", "c", "d", "e"]) server.append(say(text), {}, false);
  const events = vi.spyOn(server, "events");
  await Promise.all([client.readChat(chatId), client.openChat(chatId)]);
  expect(events).toHaveBeenCalledTimes(1);
  client.connect();
  await tick();
  const previous = await server.events(chatId, { before: 3 }), delayed = Promise.withResolvers<EventPage>();
  events.mockClear().mockImplementationOnce(() => delayed.promise);
  const a = client.loadOlder(chatId), b = client.loadOlder(chatId);
  expect(events).toHaveBeenCalledTimes(1);
  server.rewrite(["1", "2", "3", "4", "5"]);
  server.live.push({ type: "event", event: "snapshot_required", data: { chatId, reason: "generation_changed" } });
  await tick();
  const current = Promise.withResolvers<EventPage>();
  events.mockImplementationOnce(() => current.promise);
  const fresh = client.loadOlder(chatId);
  delayed.resolve(previous);
  await Promise.all([a, b]);
  expect(texts(client)).toEqual(["3", "4", "5"]);
  current.resolve(await server.events(chatId, { before: 3 }));
  await fresh;
  expect(texts(client)).toEqual(["1", "2", "3", "4", "5"]);
});

it("keeps an already read prefix when a reconnect snapshot overlaps in the same generation", async () => {
  const { server, client } = setup();
  for (const text of ["a", "b", "c", "d", "e"]) server.append(say(text), {}, false);
  await client.openChat(chatId);
  await client.loadOlder(chatId);
  client.connect(); await tick();
  server.append(say("f"), {}, false);
  server.live.push({ type: "event", event: "snapshot_required", data: { chatId, reason: "gap_too_large" } });
  await tick();
  expect(texts(client)).toEqual(["a", "b", "c", "d", "e", "f"]);
  expect(client.view(chatId).hasOlder).toBe(false);
});

it("checks total attachment size before uploading a composer file", async () => {
  realTimers();
  const upload = vi.fn(async () => ref("at_one"));
  const drafts = new AttachmentDrafts(upload, { limits: () => ({ bytes: 4, messageBytes: 5, perMessage: 3 }) });
  drafts.add(chatId, [new File(["test"], "a.txt"), new File(["42"], "b.txt")]);
  expect(drafts.list(chatId)[1]?.error).toBe("attachments_too_large");
  await flush();
  expect(upload).toHaveBeenCalledTimes(1);
});

it("retries an identical read after the first receipt is lost", async () => {
  const { server, client } = setup();
  const read = vi.spyOn(server, "read").mockRejectedValueOnce(new Error("offline"));
  await expect(client.markRead(chatId, 7)).rejects.toThrow("offline");
  await client.markRead(chatId, 7);
  await client.markRead(chatId, 7);
  expect(read).toHaveBeenCalledTimes(2);
});
it("discards stale tickets and recovers when the server never says hello", async () => {
  const { server, client } = setup();
  const ticket = Promise.withResolvers<{ ticket: string }>();
  vi.spyOn(server, "socketTicket").mockReturnValueOnce(ticket.promise);
  client.connect(); client.disconnect(); client.connect();
  await Promise.resolve(); await Promise.resolve();
  const socket = server.live;
  socket.onmessage = () => {};
  ticket.resolve({ ticket: "stale" });
  await tick(16_000);
  expect(server.sockets).toHaveLength(2);
  expect(server.live).not.toBe(socket);
  client.disconnect();
});
it("subscribes to the newest 200 chats and pulls overflow after reconnect", async () => {
  const { server, client } = setup();
  for (let n = 0; n < 205; n++) await client.openChat("dm:" + n);
  client.connect(); await tick();
  expect(server.live.subscriptions.size).toBe(200);
  expect(server.live.subscriptions.has("dm:204")).toBe(true);
  server.append(say("older"), { chatId: "dm:0" }, false);
  await tick(30_000);
  expect(client.view("dm:0").lastSeq).toBe(1);
  await client.openChat("dm:0");
  expect(server.live.subscriptions.has("dm:0")).toBe(true);
  expect(server.live.subscriptions.size).toBe(200);
  client.disconnect();
});

it("applies sequenced steering updates to a live message without duplicating it or changing channel delivery", () => {
  const message: ChatEvent = { chatId, seq:1, eventId:"input", turnId:"running", at:"", generation:1, sender:owner,
    kind:"message", role:"user", text:"follow-up", steer:true, steerStatus:"sending" };
  const update: ChatEvent = { chatId, seq:2, eventId:"state", at:"", generation:1, sender:agent, kind:"steer.update",
    targetEventId:"input", targetTurnId:"next", steerStatus:"queued", steer:false, possibleDuplicate:true };
  expect(foldEvents([message, update]).items).toMatchObject([{ turnId:"next", steer:false, steerStatus:"queued",
    possibleDuplicate:true, text:"follow-up", deliveries:[] }]);
  expect(foldEvents([message, { ...update, steerStatus:"failed", steerError:"attachment_not_found" }]).items)
    .toMatchObject([{ steerStatus:"failed", steerError:"attachment_not_found" }]);
});
