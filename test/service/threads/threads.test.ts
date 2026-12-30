import { afterEach, expect, it, vi } from "vitest";
import { HOT_MS, type PartnerSession } from "../../../src/partner-sessions.js";
import { THREAD_OPENED } from "../../../src/partner-text.js";
import { partnersFixture, type Turn } from "../../fixtures/partners.js";

// Threads: sessions of a partner beside its conversation with the owner, which the owner opens, the partner opens for
// itself, or a partner's message opens. Through real Router runtimes and a scripted Host, like `partner-sessions.test.ts`.
const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.unstubAllGlobals(); vi.restoreAllMocks();
});
const duty = "Pulls numbers out of the warehouse";
it("scopes interrupted thread decisions to an owned session and closes the turn exactly once", async () => {
  const f = await partnersFixture(cleanup), path = `/agents/${f.agent.id}/sessions`;
  f.respond(async () => { throw Object.assign(new Error("disconnected"), { outcomeUnknown: true }); });
  const opened = (await f.api(path, { key: "interrupted", text: "Start once" })).data;
  const card = await f.until(async () => {
    const item = (await f.thread(f.agent.id, opened.id)).find(event => event.kind === "card");
    return item?.kind === "card" && item.card;
  }, "interrupted card");
  const next = f.hold(), other = (await f.api(path, { key: "other", text: "Separate" })).data;
  const answer = (id: string) => `${f.workChat(f.agent.id, id)}/cards/${card.cardId}/answer`;
  const body = { idempotencyKey: "interrupted-turn-1", choiceId: "1" };
  expect((await f.workApi(answer(opened.id), body, "bob")).status).toBe(404);
  expect((await f.workApi(answer(other.id), body)).status).toBe(404);
  expect(card.canRetry).toBe(true);
  const original = (await f.thread(f.agent.id, opened.id)).find(event => event.kind === "message" && event.turnId === opened.turnId)!;
  await f.web().redact(opened.chatId, original.eventId, "withdraw-original-turn");
  expect((await f.workApi(answer(opened.id), { ...body, choiceId: "0" })).status).toBe(422);
  expect((await f.workApi(answer(opened.id), { ...body, text: "skip" })).status).toBe(400);
  expect((await f.workApi(answer(opened.id), { ...body, result: {}, choiceId: undefined })).status).toBe(422);
  await f.reply(f.agent.id, opened.id, "Continue once", "after");
  const reply = await f.web().answerCard(opened.chatId, card.cardId, body);
  expect(reply).toMatchObject({ status: "accepted", card: { status: "answered" } });
  expect((await f.web().answerCard(opened.chatId, card.cardId, body)).status).toBe("duplicate");
  expect((await f.workApi(answer(opened.id), { ...body, idempotencyKey: "interrupted-turn-2" })).data.status).toBe("stale");
  await f.until(() => f.turns.length === 3, "queued turn starts");
  expect(f.turns.filter(turn => turn.text === "Continue once")).toHaveLength(1);
  for (const turn of f.turns.slice(1)) next(turn);
}, 45_000);

const messages = (events: Array<{ kind: string }>) => events.filter(event => event.kind === "message") as Array<{ kind: "message"; role: string; text: string; display?: any }>;

it("the owner opens a thread with a partner, which names it, sends work out of it and gets the result back there", async () => {
  const f = await partnersFixture(cleanup), end = f.hold();
  const path = `/agents/${f.agent.id}/sessions`;
  const opened = await f.api(path, { text: "Pull last week's signups.\nBy channel.", key: "k1", quote: { by: "helper", text: "Signups fell 4% last week." } });
  expect(opened).toMatchObject({ status: 202, data: { id: expect.stringMatching(/^ps-[0-9a-f]{32}$/), title: "Pull last week's signups.", eventId: expect.stringMatching(/^po-/), turnId: expect.any(String) } });
  const id = opened.data.id as string, first = await f.turnOf(f.agent.id, 0);
  // The first turn is told where the thread came from, what it was opened on, and the owner's words. It is the owner's own turn.
  expect(first.delivered).toBeUndefined();
  expect(first.text).toContain(`This is the first turn of the thread "Pull last week's signups.", which the owner opened from session `);
  expect(first.text).toContain("This title was auto-generated; rename it with threads(rename=...) once the topic is clear.");
  expect(first.text).toContain(`helper: "Signups fell 4% last week."`);
  expect(first.text.endsWith("The owner asked:\nPull last week's signups.\nBy channel.")).toBe(true);
  // The same key is the same thread and the same turn.
  expect((await f.api(path, { text: "Pull last week's signups.\nBy channel.", key: "k1", quote: { by: "helper", text: "Signups fell 4% last week." } })).data).toEqual(opened.data);
  // It is in sight under the partner at once, with the owner's words to find it by.
  const listed = async () => (await f.api(path)).data as { data: any[]; active: any[] };
  expect((await listed()).active).toMatchObject([{ id, chatId: `obs:${f.agent.id}:${id}`, title: "Pull last week's signups.", startedBy: { id: "", name: "" }, hot: true, ownerLast: "Pull last week's signups." }]);
  // The partner names it, and sends work out of it: the roster is shown there as in its conversation.
  expect(first.body.context).toBeUndefined();
  expect(await first.call("threads", { rename: "  Signups by channel " })).toEqual({ status: "renamed", session: id, title: "Signups by channel" });
  expect(await first.call("threads", { open: { title: "Nested" } })).toMatchObject({ isError: true, error: "partner_thread_not_available" });
  expect(await first.call("partners", { recruit: { name: "data", duty } })).toMatchObject({ status: "recruited", partner: { name: "data" } });
  const sent = await first.call("partners", { message: { to: "data", title: "Signup query", text: "Count last week's signups by channel." } });
  expect(sent).toMatchObject({ status: "sent", title: "Signup query" });
  // Session history is available on demand.
  expect((await first.call("partners", { roster: {} })).partners[0]).not.toHaveProperty("recentSessions");
  // Unified owner permissions: configure and dismiss work inside owner threads too.
  expect(await first.call("partners", { configure: { name: "data", permissionMode: "default" } })).toMatchObject({ status: "configured", partner: { name: "data", permissionMode: "default" } });
  const data = f.partner("data"), query = await f.turnOf(data.id, 0);
  end(first, "Asked data; waiting."); end(query, "Search 412, referral 96.");
  // The result is a turn of the thread, not of the conversation with the owner.
  const back = await f.turnOf(f.agent.id, 1);
  expect(back.body.sessionId).toBe(first.body.sessionId);
  expect(back.delivered?.results).toMatchObject([{ to: "data", status: "completed", answer: "Search 412, referral 96." }]);
  expect(await back.call("threads", { rename: "Signups by channel, last week" })).toMatchObject({ status: "renamed" });
  end(back, "Search 412, referral 96.");
  await f.until(async () => messages(await f.thread(f.agent.id, id)).length === 4 || undefined, "the thread's four messages");
  const shown = messages(await f.thread(f.agent.id, id));
  expect(shown[0]).toMatchObject({ role: "user", display: { threadOpening: { asked: "Pull last week's signups.\nBy channel.", quotes: [{ by: "helper", text: "Signups fell 4% last week." }] } } });
  expect(shown.map(event => event.role)).toEqual(["user", "assistant", "user", "assistant"]);
  expect(messages(await f.events(f.agent.id))).toEqual([]);
  // Either thread names the other.
  const mine = (await listed()).active[0], theirs = ((await f.api(`/agents/${data.id}/sessions`)).data as { data: any[] }).data[0];
  expect(mine).toMatchObject({ title: "Signups by channel, last week", delegated: [{ title: "Signup query", agentId: data.id, sessionId: sent.session, chatId: `obs:${data.id}:${sent.session}` }] });
  expect(theirs).toMatchObject({ id: sent.session, parent: { title: "Signups by channel, last week", agentId: f.agent.id, sessionId: id, chatId: `obs:${f.agent.id}:${id}` } });
  // The owner goes on in it, with a text as long as a message may be; two hours after the owner's last words it is out of sight.
  const long = "Now by week. " + "x".repeat(20_000);
  expect((await f.reply(f.agent.id, id, long, "k2")).status).toBe(200);
  const more = await f.turnOf(f.agent.id, 2);
  expect(more.text).toBe(long); end(more, "Done.");
  await f.until(async () => messages(await f.thread(f.agent.id, id)).length === 6 || undefined, "the answer");
  f.store(store => { const session = store.get<PartnerSession>("partner_sessions", id)!; store.set("partner_sessions", id, { ...session, ownerLast: { ...session.ownerLast!, at: new Date(Date.now() - HOT_MS - 1000).toISOString() } }); });
  expect((await listed()).data.find(thread => thread.id === id)).toMatchObject({ id, hot: false });
  expect((await f.api(path, { text: " ", key: "k3" })).status).toBe(400);
  expect((await f.api(path, { text: "Hello", key: "k4" }, "bob")).status).toBe(404);
}, 90_000);

it("a partner takes work out of its conversation into a thread of its own, with the owner's words and the rounds it asks for", async () => {
  const f = await partnersFixture(cleanup), end = f.hold(), me = f.name(f.agent.id);
  await f.say(f.agent.id, "Signups look low this week.");
  const chat = await f.turnOf(f.agent.id, 0); end(chat, "They fell 4%: 508 against 529.");
  await f.until(async () => (await f.answers(f.agent.id)).length === 1 || undefined, "first answer");
  await f.until(async () => { await f.mau.completedTurns.tick(); return !f.store(store => store.entriesByStatus("employee_completed_turns", ["queued"]).length); }, "recorded");
  await f.say(f.agent.id, "Find out which channel dropped, and why.");
  const asked = await f.turnOf(f.agent.id, 1);
  // The partner writes none of the thread's first turn.
  for (const bad of [{}, { open: {} }, { open: { title: "A" }, status: "other" },
    ...["to", "text", "session"].map(key => ({ open: { title: "A", [key]: "unexpected" } }))])
    expect(await asked.call("threads", bad)).toMatchObject({ isError: true, error: "threads_invalid_input" });
  expect(await asked.call("partners", { action: "thread", title: "Wrong tool" })).toMatchObject({ error: "partners_invalid_input" });
  expect(await asked.call("partners", { message: { to: me, text: "Self" } })).toMatchObject({ isError: true, error: "partner_is_self" });
  const opened = await asked.call("threads", { open: { title: "Channel drop", quote: 1 } });
  expect(opened).toEqual({ status: "opened", session: expect.stringMatching(/^ps-[0-9a-f]{32}$/), title: "Channel drop", quotedRounds: 1, next: THREAD_OPENED });
  // One turn opens one thread.
  expect(await asked.call("threads", { open: { title: "Again" } })).toMatchObject({ session: opened.session, title: "Channel drop" });
  expect(f.forks).toHaveLength(0);
  end(asked, "On it, in the thread Channel drop.");
  const work = await f.turnOf(f.agent.id, 2);
  expect(work.body.sessionId).not.toBe(asked.body.sessionId); expect(work.delivered).toBeUndefined();
  expect(f.forks).toHaveLength(0);
  expect(work.text).toContain("Find out which channel dropped, and why.");
  expect(work.text).toContain("508 against 529");
  expect(work.text).toContain('first turn of the thread "Channel drop"');
  expect(work.body.context).toBeUndefined();
  // In the thread it works as in a turn of the owner's: it can send work to partners, and name the thread.
  expect(await work.call("threads", { rename: "Referral drop" })).toMatchObject({ status: "renamed", title: "Referral drop" });
  expect((await work.call("partners", { roster: {} })).isError).toBeUndefined();
  end(work, "Referral dropped: a partner's link broke on Tuesday.");
  await f.until(async () => messages(await f.thread(f.agent.id, opened.session)).length === 2 || undefined, "the thread's answer");
  const shown = messages(await f.thread(f.agent.id, opened.session));
  expect(shown[0]).toMatchObject({ role: "user", display: { threadOpening: { by: { id: f.agent.id, name: me }, asked: "Find out which channel dropped, and why.",
    quotes: [{ by: "owner", text: "Signups look low this week." }, { by: "you", text: "They fell 4%: 508 against 529." }] } } });
  expect(shown[1]).toMatchObject({ role: "assistant", text: "Referral dropped: a partner's link broke on Tuesday." });
  // Nothing returns to the conversation: its two turns, and no more.
  expect(f.turns.filter(turn => turn.agentId === f.agent.id)).toHaveLength(3);
  expect(await f.answers(f.agent.id)).toEqual(["They fell 4%: 508 against 529.", "On it, in the thread Channel drop."]);
  const listed = (await f.api(`/agents/${f.agent.id}/sessions`)).data as { active: any[] };
  expect(listed.active).toMatchObject([{ id: opened.session, title: "Referral drop", startedBy: { id: f.agent.id }, hot: true, ownerLast: "Find out which channel dropped, and why." }]);
}, 90_000);

it("a partner reads what was said in another partner's sessions, in a turn of the owner's alone", async () => {
  const f = await partnersFixture(cleanup);
  f.respond(async (turn: Turn) => {
    if (f.name(turn.agentId) === "data") return "The warehouse table is signups_daily.";
    if (turn.delivered?.results) return "Noted.";
    if (turn.text.startsWith("Ask")) {
      await turn.call("partners", { recruit: { name: "data", duty } });
      await turn.call("partners", { message: { to: "data", title: "Table name", text: "Which table holds signups?" } });
      return "Asked.";
    }
    return "Ready.";
  });
  await f.say(f.agent.id, "Ask data which table holds signups");
  const record = await f.until(() => f.messages().find(message => message.status === "returned"), "returned");
  const data = f.partner("data"), session = f.record(record.id).sessionId!;
  await f.until(async () => { await f.mau.completedTurns.tick(); return (await f.api(`/agents/${data.id}/sessions`)).data.active?.[0]?.turns === 1 || undefined; }, "counted");
  const end = f.hold();
  await f.say(f.agent.id, "Check");
  const turn = await f.until(() => f.turns.filter(item => item.agentId === f.agent.id).at(-1)?.text === "Check" && f.turns.filter(item => item.agentId === f.agent.id).at(-1), "the check turn");
  const path = `/agents/${data.id}/sessions/${session}/archive`;
  expect((await f.api(path, { archived: true })).status).toBe(200);
  expect((await f.api("/threads?q=tAbLe")).data).toEqual({data:[{id:session, agentId:data.id, title:"Table name", archived:true}], earlier:null});
  expect(await turn.call("session_search", {action:"list", partner:"data"})).toMatchObject({sessions:[{id:session, archived:true}]});
  expect(await turn.call("session_search", {action:"read", sessionId:session})).toMatchObject({session:{archived:true}});
  expect(await turn.call("session_search", {action:"search", query:"signups_daily", partner:"data"})).toMatchObject({places:[{archived:true}]});
  const before = f.turns.length;
  expect(await turn.call("threads", {show:session+".w2"})).toMatchObject({status:"shown",session});
  expect(await turn.call("threads", {steer:session})).toMatchObject({isError:true});
  expect((await f.api("/threads?id="+session)).data.data).toEqual([{id:session, agentId:data.id, title:"Table name"}]);
  expect(f.turns).toHaveLength(before);
  const found = await turn.call("session_search", { action: "search", query: "signups_daily", partner: "data" });
  expect(found).toMatchObject({ partner: "data", places: [{ session, title: "Table name", turn: 1, by: "you" }] });
  const read = await turn.call("session_search", { action: "read", sessionId: session });
  expect(read).toMatchObject({ partner: "data", session: { title: "Table name" }, turns: [{ turn: 1, by: "owner", asked: "Ask data which table holds signups", noteBy: f.name(f.agent.id), note: "Which table holds signups?", answered: "The warehouse table is signups_daily." }] });
  expect(await turn.call("session_search", { action: "search", query: "signups_daily" })).toMatchObject({ places: [{ title: expect.any(String) }] });
  expect(await turn.call("session_search", { action: "search", query: "x", partner: "nobody" })).toMatchObject({ isError: true, error: "partner_not_found" });
  end(turn, "Checked.");
}, 90_000);

it("forwards the owner's words and sourceSession automatically so text is optional and the recipient can read prior context", async () => {
  const f = await partnersFixture(cleanup), end = f.hold();
  // Round 1 in the leader's main conversation establishes background context.
  await f.say(f.agent.id, "The target release branch is release/2.4 and we only fix P0 bugs.");
  const bg = await f.turnOf(f.agent.id, 0);
  await bg.call("partners", { recruit: { name: "dev", duty: "Fixes bugs and runs tests" } });
  end(bg, "Got it: release/2.4, P0 only.");
  await f.until(async () => (await f.answers(f.agent.id)).length === 1 || undefined, "round 1 recorded");
  await f.until(async () => { await f.mau.completedTurns.tick(); return !f.store(store => store.entriesByStatus("employee_completed_turns", ["queued"]).length); }, "round 1 indexed");

  // Round 2: leader forwards the owner's request with NO text — server attaches ownerAsked + sourceSession.
  await f.say(f.agent.id, "Fix the login timeout retry bug and run unit tests.");
  const fwd = await f.turnOf(f.agent.id, 1);
  const sent = await fwd.call("partners", { message: { to: "dev" } });
  expect(sent).toMatchObject({ status: "sent", to: "dev", title: "Fix the login timeout retry bug and run unit tests." });
  const dev = f.partner("dev"), work = await f.turnOf(dev.id, 0);
  expect(work.delivered).toMatchObject({ from: { partner: "helper" }, ownerAsked: "Fix the login timeout retry bug and run unit tests.", sourceSession: expect.any(String) });
  expect(work.delivered).not.toHaveProperty("message");

  // Recipient can read the leader's owner_main history directly using sourceSession (no partner argument needed).
  const prior = await work.call("session_search", { action: "read", sessionId: work.delivered!.sourceSession });
  expect(prior).toMatchObject({ partner: "helper", showing: { fromTurn: 1, toTurn: 1, of: 1 },
    turns: [{ turn: 1, by: "owner", asked: "The target release branch is release/2.4 and we only fix P0 bugs.", answered: "Got it: release/2.4, P0 only." }] });

  end(fwd, "Forwarded to dev.");
  end(work, "Fixed login timeout retry on release/2.4 and tests pass.");

  // Return turn (no new owner message): omitting text is refused; passing text sends sourceSession without ownerAsked.
  const back = await f.turnOf(f.agent.id, 2);
  expect(await back.call("partners", { message: { to: "dev" } })).toMatchObject({ isError: true, error: "partner_message_empty" });
  const follow = await back.call("partners", { message: { to: "dev", session: sent.session, text: "Also check the refresh token path." } });
  expect(follow).toMatchObject({ status: "sent", session: sent.session });
  const work2 = await f.turnOf(dev.id, 1);
  expect(work2.delivered).toMatchObject({ from: { partner: "helper" }, sourceSession: work.delivered!.sourceSession, message: "Also check the refresh token path." });
  expect(work2.delivered).not.toHaveProperty("ownerAsked");
  end(work2, "Checked refresh token path too.");
  end(back, "Done.");

  // From inside an owner-opened thread, ownerAsked carries the owner's verbatim words (not the threadOpening wrapper),
  // and dismiss also works inside owner threads.
  const opened = await f.api(`/agents/${f.agent.id}/sessions`, { text: "Audit auth error logs.", key: "t-auth" });
  const threadTurn = await f.turnOf(f.agent.id, 3);
  expect(threadTurn.told.partners).toContain("dev");
  expect(threadTurn.text).toMatch(/^\nThis is the first turn of the thread/);
  const fromThread = await threadTurn.call("partners", { message: { to: "dev", text: "Focus on 502 spikes." } });
  expect(fromThread).toMatchObject({ status: "sent" });
  const work3 = await f.turnOf(dev.id, 2);
  expect(work3.delivered).toMatchObject({ from: { partner: "helper" }, sourceSession: work.delivered!.sourceSession, sourceTurn: expect.any(Number), ownerAsked: "Audit auth error logs.", note: "Focus on 502 spikes." });
  const parent = await work3.call("session_search", { action: "read", sessionId: opened.data.id });
  expect(parent).toMatchObject({ session: { parent: { sessionId: work.delivered!.sourceSession, toTurn: work3.delivered!.sourceTurn } }, showing: { of: 0 } });
  end(work3, "Audited 502 spikes.");
  expect(await threadTurn.call("partners", { dismiss: { name: "dev" } })).toEqual({ status: "dismissed", name: "dev" });
  end(threadTurn, "Asked dev and dismissed.");
}, 90_000);

it("lets a new recipient resolve a short selection from the prior reply in the sender's thread", async () => {
  const f = await partnersFixture(cleanup), end = f.hold();
  const path = `/agents/${f.agent.id}/sessions`;
  const { id } = (await f.api(path, { text: "导出报表有哪些方案？", key: "options" })).data;
  const first = await f.turnOf(f.agent.id, 0);
  await first.call("partners", { recruit: { name: "dev", duty: "Engineering" } });
  const plan = "方案 1：导出带列名的 CSV 文件。方案 2：生成可打印的 PDF。";
  end(first, plan);
  await f.until(async () => {
    await f.mau.completedTurns.tick();
    return (await f.api(path)).data.active?.find((t: PartnerSession) => t.id === id)?.turns === 1;
  }, "source turn indexed");

  const choice = "选方案 1。";
  await f.reply(f.agent.id, id, choice, "choice");
  const lead = await f.turnOf(f.agent.id, 1);
  const sent = await lead.call("partners", { message: { to: "dev" } });
  expect(sent.status).toBe("sent");
  const work = await f.turnOf(f.partner("dev").id);
  expect(work.delivered).toMatchObject({ ownerAsked: choice, sourceSession: id });
  expect(work.delivered).not.toHaveProperty("message");
  const history = await work.call("session_search", { action: "read", sessionId: work.delivered!.sourceSession });
  expect(history.turns).toContainEqual(expect.objectContaining({ answered: plan }));
  end(lead, "Sent.");
  end(work, "Understood.");
}, 30000);

it("opens one thread for a full-sized owner message and reads the whole question and answer", async () => {
  const f = await partnersFixture(cleanup), end = f.hold();
  const asked = "问".repeat(3999) + "🌱" + "文".repeat(3985);
  const answered = "答".repeat(3999) + "🌳" + "完".repeat(4200);
  await f.say(f.agent.id, asked);
  const owner = await f.turnOf(f.agent.id);
  const open = () => owner.call("threads", { open: { title: "长消息" } });
  const thread = await open();
  expect(thread.status).toBe("opened");
  expect(await open()).toMatchObject({ session: thread.session });
  expect((await f.api(`/agents/${f.agent.id}/sessions`)).data.data).toEqual([]);
  end(owner);
  const first = await f.turnOf(f.agent.id, 1);
  expect(first.text).toContain("The owner asked:\n" + asked);
  expect(f.forks).toHaveLength(0);
  end(first, answered);
  await f.until(async () => { await f.mau.completedTurns.tick(); return (await f.api(`/agents/${f.agent.id}/sessions`)).data.active[0]?.turns === 1; }, "indexed");
  await f.reply(f.agent.id, thread.session, "Read it", "read");
  const next = await f.turnOf(f.agent.id, 2);
  for (const [part, original] of [["asked", asked], ["answered", answered]] as const) {
    let cursor = 0, text = "";
    do {
      const page = await next.call("session_search", { action: "read", sessionId: thread.session, fromTurn: 1, toTurn: 1, part, textOffset: cursor });
      const row = page.turns[0];
      text += row[part];
      cursor = row.nextOffset?.[part];
    } while (cursor);
    expect(text).toBe(original);
  }
  end(next);
}, 60_000);

it("pages literal single-character title matches by owner and gives an explicitly shown delegated thread a full day", async () => {
  const f = await partnersFixture(cleanup), owner = "@alice:example.test", agentId = f.agent.id;
  const sessions = f.mau.partners.sessions;
  const key = (i: number) => "ps-" + i.toString(16).padStart(32, "0");
  for (let i = 0; i <= 61; i++) sessions.open({
    id: key(i), agentId, title: i === 0 ? "书 ABC%_" : "书 ABC", owner: i === 61 ? "@bob:example.test" : owner,
    startedBy: {agentId:"delegator", name:"Sender"},
  }, Date.now() - 2 * HOT_MS);
  const page = async (query: string) => (await f.api("/threads?" + query)).data;
  const first = await page("q=书");
  expect(first.data).toHaveLength(20);
  expect(first.data[0]).toEqual({id:key(60), agentId, title:"书 ABC", hidden:true});
  expect((await page("q=aBc&limit=1&before=" + first.earlier)).data[0].id).toBe(key(40));
  expect((await page("q=%25_")).data.map((hit: {id:string}) => hit.id)).toEqual([key(0)]);
  expect((await page("id=" + key(61))).data).toEqual([]);
  expect((await page("q=书&before=" + key(61))).data).toEqual([]);
  const end = f.hold();
  await f.say(agentId, "Show a thread");
  const turn = await f.turnOf(agentId);
  expect((await turn.call("session_search", { action: "list" })).sessions.some((s: any) => s.id === key(60) && s.hidden === true)).toBe(true);
  expect(await turn.call("threads", {show:key(61)})).toMatchObject({isError:true});
  expect(await turn.call("threads", {show:key(0)+".w9"})).toMatchObject({status:"shown",session:key(0)});
  expect((await page("id=" + key(0))).data[0]).not.toHaveProperty("hidden");
  expect(f.mau.partners.threads(owner,agentId).active?.some(t => t.id === key(0) && t.hot)).toBe(true);
  sessions.setArchived(key(0), false, undefined, Date.now() - HOT_MS + 60_000, true);
  expect((await page("id=" + key(0))).data[0]).not.toHaveProperty("hidden");
  sessions.setArchived(key(0), false, undefined, Date.now() - HOT_MS - 100, true);
  expect((await page("id=" + key(0))).data[0].hidden).toBe(true);
  end(turn, "Done");
}, 30_000);
