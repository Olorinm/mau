# Native work integration

Mau composes Router's public `WorkSessions` API and Host's native adapters. Codex remains responsible for its threads, turns, compaction, skills, memory pipeline and tool/approval semantics. Public Router work session IDs are routing IDs, not native Codex thread IDs.

## Configuration

The Mau setting `"nativeWork": {"partnerTools": true}` enables stable product tools for admitted owner turns and partner turns: `partners`, `threads`, `memory`, `apps`, `session_search`, and `proactive_work`. This setting defaults to false to avoid silently changing the tool definition fingerprint of existing native sessions. It does not create rules or authorize accounts. Changing a connector account does not change the stable tool definitions.

Mau builds the current tool catalog and instructions for each new request, including requests in existing sessions. A retry reuses its saved request. The session's initial memory snapshot and the run's permissions are independent of the catalog.

Use [host-native-work.json](../examples/cloud/host-native-work.json) as the trusted Host profile for skills/memory management. The runtime `nativeAccess` allowlist is server-owned and defaults closed when omitted. A method being allowed does not mean the installed Codex supports it: memory endpoints are experimental and native errors are retained. This profile does not enable native memory generation. Enable it only after selecting and verifying the runtime's own native home and memory trust boundary. Private owner work and public group work must not share private memory merely because they use different thread IDs.

Host preserves server notifications in its native event stream. `nativeAccess.notifications` permits outbound client notifications; it is not an event subscription and is deliberately absent from this profile.

Skill files can be delivered through the existing environment profile `files` list and persisted with the partner's files. Codex discovers and loads them. The skills management API enables/disables only paths returned by a fresh native `skills/list`; arbitrary local file paths cannot become configuration writes. File updates and root selection remain trusted environment setup.

## Public product operations

All routes below are under `/_mau/v1`, require the signed-in owner, and recheck partner ownership. Native reads do not automatically wake sleeping environments; an explicit environment resume is separate. Router's session/event management routes remain available under its public communication API.

| Route | Behavior |
| --- | --- |
| `POST /agents/:id/native/discover` | Read current Host/runtime discovery. |
| `GET /agents/:id/native/skills` | List actual native skills. |
| `POST /agents/:id/native/skills` | `{path, enabled}` for an already discovered skill. |
| `GET /agents/:id/native/memory` | Native memory status, if the runtime exposes it. |
| `GET /agents/:id/model-settings` | The partner's selection and the available models, reasoning levels and generation speeds. Each model lists the speed IDs that both its kernel and the runtime owner permit. Read from the running kernel; while the environment is not running, the last reading is returned (`source: "saved"`). |
| `PUT /agents/:id/model-settings` | `{model?, effort?, speed?}` accepts listed values such as `speed: "standard"` or `speed: "fast"`. Changes apply to the next turn in every conversation with this partner. A running turn keeps its settings. Switching models drops incompatible choices. |
| `GET /agents/:id/work-sessions/:sessionId/memory` | Read native thread memory through its authenticated Host binding. |
| `POST /agents/:id/work-sessions/:sessionId/memory` | `{mode: "enabled" | "disabled"}` through the authenticated Host binding. |
| `GET/POST /agents/:id/memory` | Read the memory document / execute a bounded memory operation. |
| `POST /agents/:id/memory/search` | SQLite original-history search with explicit index coverage. |
| `POST /agents/:id/memory/history/import` | Import one page from this partner’s native history, using `{sessionId,cursor?}`. |
| `GET /partners` | The owner's partners: `id`, `name`, `duty`, `kernel` (the kernel that partner runs on), `model`, `effort`, `status`, `lastActivityAt`, `waiting: { messages, approvals }`, and where they apply `sharesEnvironmentOf`, `recruitedBy: { id, name }`, `recruitedAt`, `dismissedAt`. |
| `GET /agents/:id/sessions` | The partner's threads: the sessions it works in beside its conversation with the owner. `data`: the 60 that began last, oldest first, or with `?before=<id>` the ones that began before that session (`limit`, at most 200); `earlier` is the id to ask before for the page before this one, or `null`. `active`, without `before`: up to 60 sessions a turn runs in, the owner wrote in within two hours, or something happened in last, however long ago they began. Each has `id`, `chatId` (the chat its events are read from), `title`, `startedBy` (the partner whose message opened it, the partner itself, or an empty `id` and `name` for the owner), `createdAt`, `lastAt`, `turns` (the turns that ended in it, in every context it had), `tokens` (the size of its context after its last turn, when the kernel reports one), `working`, `hot` (a partner's work runs in it, or the owner wrote in it within two hours), `ownerLast` (how the owner's last words in it begin), `parent` (the thread of the sender its work came out of) and `delegated` (the threads of other partners work was sent to from it), each of the last two with `agentId`, `sessionId` and `chatId`. |
| `POST /agents/:id/sessions` | `{ text, key, quote? }`: the owner opens a thread with the partner. `quote` is `{ by, text }`, the message the thread is opened on and who said it. The thread is a new session that begins with one turn of the owner's: where it was opened from, the quoted message, and `text`. It is titled with the first line of `text` until the partner names it. Returns `id`, `chatId`, `title`, `eventId` and `turnId`; the same `key` is the same thread. `404 partner_not_found`, `400 partner_message_empty`, and `400 partner_session_not_available` for an agent on the owner's own computer. |
| `POST /agents/:id/sessions/:sessionId/messages` | `{ text, key }`: the owner writes in one of those sessions. It is a turn of that session with the owner's own authority, and its answer stays in the session; the partner that opened the session is not told. `text` may be as long as Router admits for one input (24,000 bytes). The same `key` is the same turn. `404 partner_session_not_found`. |
| `GET /partners/messages` | Messages between the owner's partners, newest first (`?agentId=` for one partner, `?limit=`, 50 by default and at most 200): `from`, `to`, `intent`, `text`, `status`, `connectionId`, and when known `sentTo` (the kernel, model and effort the turn was submitted with), `result`, `deliveredBy`, `reason`. Messages that ended more than 30 days ago are no longer listed. |
| `POST /agents/:id/dismiss`, `/restore` | `{}`. Archive a partner, or bring it back. `GET /agents` and `/agents/:id` return `dismissed` (a time, or `null`). |
| `GET/POST /proactive` | List/create owner rules. |
| `GET/PUT /proactive/:id` | Read or replace with `{expectedVersion, rule}`. |
| `GET /proactive/:id/runs` | Cached run records and distinct notification receipts, without waking the Host. |
| `POST /proactive/:id/state` | `{status: "active" | "paused"}`. |
| `POST /proactive/:id/run` | `{requestId}` for a stable manual trigger. |
| `POST /proactive/:id/cancel` | Cancel the known active event; pausing alone does not cancel. |

`memory` maintains the partner's one bounded MEMORY.md; it does not edit Codex-generated native memory. Scheduled Agent work receives a fresh screened read-only view per event, saved for identical retries, and cannot invoke memory tools. See [Hermes memory](hermes-memory.md) for snapshots, write approvals and history.

The `proactive_work` tool supports rule creation/update and inspection/pause/resume/manual run. Changes require an owner-admitted turn; a partner turn may only inspect rules and run history, so that a message between partners cannot create persistent background permission. Pausing takes effect at once. Creating a rule, changing what a rule does and enabling one wait for the owner: nothing is saved, the tool answers `awaiting_owner_confirmation`, and the owner gets a card in their conversation with the Agent (Router's owner request, which belongs to no run and only the owner answers) showing the schedule, the whole instruction, the connections it may read and where results go. Confirmed, the rule is saved enabled; a rule that exists keeps its saved version and state until then. Rejected, or unanswered for three days, nothing changes. A newer proposal for the same rule, the owner's own save or a state change withdraws the card, and at most five cards of one Agent wait at a time. Rules saved through the owner API above take effect directly.

## Native progress and history

Kimi can take a text update during a turn when the installed ACP runtime advertises steering. A receipt of `injected` confirms delivery. If the turn no longer accepts input, the normal Router queue handles the message.

For Codex MCP Tasks, the running step shows the latest progress message from the tool. Both Codex and the MCP server must negotiate Tasks. A progress message keeps the original tool call and disappears when the call ends.

Ordinary chat reads use the Mau ledger. The explicit memory import above still reads full turns. To inspect a large Codex session without importing it, use the bound work session with the owner's manage access. Send these requests to `POST /_agent-router/v1/agents/:agentId/communication/sessions/:sessionId/native`.

| Operation | Request body |
| --- | --- |
| Page through turn summaries | `{ "action": "history", "deferImages": true }` |
| List items in one turn | `{ "action": "items", "turnId": "…", "deferImages": true, "deferOutput": { "commandExecution": true, "mcpToolCall": true } }` |
| Fetch stored output for selected items | `{ "action": "items", "turnId": "…", "itemIds": ["…"] }` |
| Fetch an image | `{ "action": "readImage", "imageRef": … }` with the reference returned by Codex |

Pass the returned cursor when paging. An older runtime may still send inline images. Fetch an item again when its entry has `outputDeferred` and its output is needed.

## Partners

A partner is an Agent of the owner: its own Router identity, its own conversation with the owner, its own memory and model settings, and one line saying what it is responsible for (its duty). The `partners` tool lets a partner work with the owner's other partners. It is not a sub-agent mechanism: a kernel's own sub-agents stay helpers inside one turn and are not managed here.

Each `partners` call takes one operation, with its arguments grouped under that name.
Use `{"roster":{}}` to list partners or `{"message":{"to":"Reviewer"}}` to forward the owner's request.
For a discussion, start with `{"discuss":{"participants":["Editor","Reviewer"]}}` and continue with
`{"discuss":{"discussionId":"<id>"}}`. Each operation rejects fields from the others.

| Operation | Behavior |
| --- | --- |
| `roster` | The owner's other partners (name, duty, kernel, model, effort, status, last activity, what waits at each, and up to 3 `recentSessions` opened by the caller at each partner that supports sessions), the caller's messages that wait for replies, and the limits. With `options: true` also what a recruit or `configure` may choose (`kernels`: the kernels of the caller's environment, its own first; `permissionModes`; `models` with their efforts, `efforts` and `yours` for the caller's own kernel; and, where the environment offers other kernels, `otherKernels` with each one's `models`, `efforts` and `default`, and a note). Reading what another kernel offers starts that kernel, so it happens only when `options: true` is passed. `includeDismissed` also lists dismissed partners. In an environment with one kernel the roster has no member about other kernels. |
| `recruit` | `name` and `duty`, optionally `kernel`, `model`, `effort`, `permissionMode` (defaults to `default`). Creates or restores a partner without sending a message (send work separately with `message`). The new partner runs in the recruiter's environment (the one the recruiter shares, when it shares one) and needs no approval. `kernel` accepts any kernel the roster lists: the partner is bound to that kernel's runtime of the same Host, in the same working directory, and keeps it. Left out, it is the recruiter's kernel, and `model` and `effort` left out are the recruiter's own; on another kernel nothing is carried over, and what is left out is that kernel's default. Only values listed under `roster(options=true)` are accepted; anything else is refused with the allowed values (`partner_kernel_not_available`, `partner_model_not_available`, `partner_effort_not_available`), never replaced by a default. A listed kernel whose runtime the environment's Host does not have available is refused with `partner_kernel_not_available` and `reason: kernel_runtime_unavailable` before anything is created. A name that exists is refused (`partner_name_taken`), unless that partner was dismissed: then it is restored, on the kernel it has (`kernelKept` when the recruit named another). |
| `configure` | Select `permissionMode` (`default`, `ask`, `auto` or `bypass`) for the named direct recruit. Both this action and an explicit mode on recruitment require an owner turn in the owner's private conversation or an owner thread. Restoring a recruit keeps its saved mode. If existing kernel sessions need to be reset, the tool returns `awaiting_owner_confirmation`. The owner confirms in the recruiter’s conversation and the result appears there. Chat messages are kept. |
| `message` | Send work to `to`. Reuse `session` for related work. A new session takes its title from `title`, the owner's words, `note`, then the file name, in that order. Managed partners receive the request, accepted updates and the turn's direct and referenced files by default. Include a short `note` only for missing context. For a linked partner, put the sanitized question and necessary context in `note` and choose `attachments` explicitly. `forwardOwner` controls whether the original request goes along. See [outbound guards](outbound-guards.md). The receipt includes the task session and title when available. Replies arrive after the sending turn ends. |
| `discuss` | Use the owner's chosen participants, otherwise choose 2–4 partners by duty. Mau forwards the original question to each participant independently. The host can add first-round paths or links in `materials` and files in `attachments`. Managed-only rounds include the current files once per participant. If any participant is linked, every participant receives only explicitly selected files. The original question still goes through the outbound guard. Participants receive neither the source session nor the host's in-turn commentary. A main-chat handoff stages files during the tool call and releases unused copies if the handoff fails or is cancelled. The grouped result asks for one cross-review by default. Continue with only `discussionId` inside `discuss` to exchange peer replies verbatim. The next result asks the host to summarize unless the owner requested a further round. Each round waits up to five minutes. Mau enforces a three-round limit. |
| `dismiss` | Archives a partner: its Agent, conversation and memory are kept, it leaves the roster, and it is not messaged. Recruiting its name restores it. Only a turn the owner started in the private conversation or an owner thread may dismiss. |

History access lives in `session_search` with explicit actions: `action=list` (recent sessions, or with `partner` the sessions you opened at that partner), `action=search` (keyword search with optional `partner`, `sessionId`, and `start`/`end` ISO 8601 time range, returning enriched excerpts with session title and turn number), and `action=read` (read turns of a `sessionId`, last 3 by default or `fromTurn`/`toTurn`, with optional `concise=true` one-line previews up to 50 turns). A long turn returns a separate `nextOffset` for each unfinished part. Read that turn again with `fromTurn=toTurn`, `part=asked` or `answered`, and the corresponding `textOffset` until its cursor is absent.

**Where a message runs.** A `relay` or `ask` is a turn of a session of the recipient, submitted with the sender as its `sender`: a context of its own, which begins with the recipient's instructions, tools and memory and nothing of its earlier work. One piece of work is one session; the sender continues it by naming it, and sends anything else without. Sessions of one partner run side by side, in the same environment and on the same files. The owner finds the message, marked as sent by the other partner, and the answer in that session, which the console shows as a thread of the recipient's page. For a linked computer, Mau checks the paired runtime's `partnerSessions` flag on connection. An opted-in runtime uses the same task sessions, thread list, new conversation windows and large-and-cold rotation as other partners. An older link receives work in the owner's direct conversation and rejects `title` and `session`. Managed partners receive `ownerAsked`, an optional sender `note` and accepted, visible `supplements`. A standalone task uses `message` when there are no owner words. Linked partners and discussion participants keep their `message` envelope. The console labels the note with the sender's name.

When available, `sourceSession` points to readable history. A first turn can refer to the parent window and its `sourceTurn`, or `sourceAt` when there was no indexed turn at handoff. Use `session_search` with `action=read` and `toTurn` to look up that part of the parent's history. Reading a new thread can return `session.parent` even before a turn completes. Automatic rotation preserves this relationship after the one-time continuation notice. An explicit reset creates no such link. History attributes `asked` to the owner and `note` to `noteBy`, including older deliveries.

**How the reply returns.** When the recipient's turn ends, Mau submits a turn to the conversation the message was sent from, with Router's `reply` on the connection the owner used there, so the sender's answer reaches the owner on the web or the channel the owner wrote on. The turn's input is one JSON object with `results`: for each result the partner (`to`), the original message, the status, the duration, and the answer. The kernel, model and effort the partner's turn was submitted with stay on the message record (`sentTo` in the owner's API), not in what the model reads. That a result that is not completed is final (nothing was retried automatically) is said in the `partners` tool's description.

**Threads.** A thread is a session of a partner beside its conversation with the owner, with a title of its own. All sessions are peers: none is a part of another, and a thread never ends. There are three ways one begins.

- *Another partner's message* opens one at the recipient, as above.
- *The owner* opens one with `POST /agents/:id/sessions`, anywhere or on a message.
- *The partner itself* can hand off work from the main web conversation once the current tool step finishes. Use the existing partner for work that belongs to it, recruit for a continuing responsibility, and keep quick work in the main chat. Native subagents can run parallel subtasks within the selected conversation.

Each `threads` call takes one operation.

| Input | Behavior |
| --- | --- |
| `{"open":{"title":"Review"}}` | Move a task from the main web conversation into a thread. `context` accepts `fresh` (default), `quote` or `fork`. `quote` selects 1–10 earlier rounds and implies quote mode when `context` is omitted. `progress` takes up to 500 characters for a checkpoint or job IDs. |
| `{"status":"<thread id>"}` | Read the state and latest reply of your own thread. |
| `{"steer":"<thread id>"}` | Forward the current request, accepted updates and referenced or directly uploaded files to your own thread. |
| `{"rename":"Review results"}` | Rename the current thread. The main conversation has no title and returns `partner_session_not_available`. |

The first `open` call reserves one thread per main turn. The partner acknowledges it in one line and ends the turn. A cancelled or failed turn does not start a thread. After successful completion and before Router dispatches the next main input, Mau starts the requested thread. For an explicit full fork on a capable kernel, Mau forks the native session with the current turn and submits a short continuation. This preserves native history up to the fork, including tool results. It does not move running processes or guarantee a shared prompt cache. The main session keeps its identity and can answer while the thread works.

After a confirmed full fork, Mau carries over the last roster version sent to the source. The opening message tells the partner it is now in the thread. It receives the roster again only when the roster changes. Each session tracks further changes independently. A fresh session or a fork at an earlier entry still gets its own initial context.

When a kernel explicitly lacks fork support, or Kimi and Hermes share a tool connection across forks, Mau opens an independent thread with the owner's request, in-turn additions, requested quotes and the optional checkpoint. If the opening exceeds Router's 24,000-byte limit, it points back to the source for the complete request. An uncertain fork or submission is reported in the main chat and never automatically repeated. The opening uses the owner's admission. The console still renders `display.threadOpening` with `by`, `source`, `quotes` and `asked`. Answers stay in the thread.

A follow-up in main chat only reaches the thread when the partner calls `steer`. Repeated calls for the same owner input and thread return the recorded outcome. An active turn receives native steering where possible. Idle threads, explicit refusals of steering and kernels without live steering use the next turn of the same thread. An ambiguous response is reported as `unconfirmed` to avoid submitting a correction twice. Live and queued deliveries interpret the original `/discuss` command before adding the main-conversation attribution. The ledger, retries and later delegations retain the original text separately.

A message sent from a thread returns its result to that thread, as a turn of it. An approval the recipient needs is a card in the sender's conversation with the owner, as for a message sent from there: Router places an owner request in the owner conversation only. Router answers the owner on a channel only from the owner conversation, so a result in a thread is recorded on the web and is not pushed; the line that tells the owner about repeated failures is likewise only for the conversation. The recipient's thread records the thread its work came out of, and the sender's thread the ones it sent work to (`parent`, `delegated`). A thread that still waits for results does not go on in a new context.

The owner finds a thread by its title. A partner can use `threads` with `rename` to update that title as the topic changes. Whether a thread is in sight is decided by code alone: `hot` above, and what the console knows of the chat (a reply that runs, a card that waits, something unread).

**Existing tool catalogs.** A schema change alone does not rotate a session. Older catalogs can keep sending `partners.message.text`. Mau normalizes it to `note` before validation, accepts equal values once and rejects conflicting values. Both spellings use the same stored field and count as a single message.

**Sessions that grow large and cold.** Mau counts what each session was used for: its turns, and the size of its context after each run as the kernel reported it (Codex, Claude, ACP and Pi kernels do; Hermes and OpenClaw report none in their events, and a session whose kernel reports none is never judged by its size). After more than 12 hours of inactivity, Mau replaces a context that holds more than 200,000 tokens. This limits the cost of rereading a large context when its cache has expired. Its session goes on in a new context, as a conversation does after the owner's own "new conversation": one transcript with a divider, the same session id for its sender and the same thread for the owner. A turn in the new context is told one line, where the earlier part is (`continues`), until one has completed; what it reads of it, with `session_search`, is its own choice. It does not happen while a turn runs or waits in the session, whoever wrote it, nor, for a conversation, while a reply is on its way to it. The size is that of the session's own thread: what a kernel's sub-agents report in the same run is left out (a thread Codex spawned, a Claude message with `parent_tool_use_id`, an OpenCode child session). A size is recorded only when it is known to be the session's own and its last: a Codex run whose events no longer say which thread the session is bound to, and a run whose events were not read to the end, record none. A context whose last run recorded none has no size until a run records one: the size of the run before is not used. Results that are ready together reach their sender in one turn (at most eight). A result is handed over only when the turn that sent its message has ended and that turn's answer is recorded in the conversation, so the result stands after it.

**Authorization.** A message is not the owner's authorization. The recipient's turn is admitted as a delegation whose grants are what the sending turn could use within the connections assigned to the recipient; whether connected-app writes can ask the owner follows the sending turn. The turn that hands results over acts within what the turns that sent those messages could use. Connections that act as the owner's personal identity are outside all of this: they work only in a turn the owner started in the owner's private conversation with a partner, and are refused in a turn that handles a partner's message and in a turn that hands a result over (`connected_app_owner_private_only`). When one is needed, the owner asks that partner directly in its own conversation. See [connector approvals](connector-accounts.md#approvals-for-a-partners-turn).

**Limits.**

- One layer: a turn that handles a partner's message can read the roster, and cannot recruit, message or dismiss (`partner_layer_limit`).
- A sender may reserve 16 messages per task turn. Further reservations return `partner_message_limit_reached`. Router separately admits 16 ordinary concurrent runs by default. Each session still runs serially.
- A turn that hands results over may send messages again. Four such generations may follow one message of the owner; the next is refused until the owner writes (`partner_chain_limit`).
- Partners are recruited, configured, messaged and dismissed only from the owner's private conversation with the caller or an owner thread, because that is where a reply returns. Other owner turns (a group of the owner and the owner's Agents, work submitted through Router's work-events API) can read the roster; the rest is refused with `partner_owner_conversation_required`.
- Router enforces its input limit on the assembled delivery. Long replies can be shortened in the handover. The full answer remains in the recipient's conversation.

**What a console is given.** The input of a partner turn is text written for a model. Mau submits it with Router's `display`, which the web chat API returns on the event and which is no part of the model's input: `partnerMessage` (`id`, `intent`, `from: { id, name }`, and `text` with the forwarded request and any note) on a message in the recipient's conversation, and `partnerResults` (for each result `messageId`, `partner: { id, name }`, `intent`, `status`, `error`, `answer`, `cut`, `durationMs`) on the turn that hands results over. The answers there share 48,000 bytes; `cut` says how many characters a long one lost, and the whole answer is in that partner's conversation. An approval card of a partner carries `card.display.partnerApproval` (see [connector approvals](connector-accounts.md#approvals-for-a-partners-turn)).

**Delivery.** The record of every message is kept in Mau's store (`partner_messages`) for 30 days after it has ended, with what became of it:

| Status | Meaning |
| --- | --- |
| `queued` | An `inform` that its recipient's next turn will carry. `seen` once a completed turn carried it. |
| `sending`, `running` | Recorded, then in the recipient's work queue until that turn ends. A send interrupted between the two is finished by the delivery loop. |
| `settled` | The result is known and waits for its sender. |
| `returning`, `returned` | Handed over in a turn of the sender, or, for a sender no longer woken, in a notice. |
| `collected` | Read by the sender with `wait`, or refused at once when the message could not be sent. |
| `dropped` | Never handed over. The result stays readable (`wait` with its id, `GET /partners/messages`). |

- The endings of turns are read from Router's settlement feed with a cursor per Agent, so a restart of Mau or of Router loses nothing. Every 15 seconds the open turns are also read from their work events: a turn that ended without an entry in the feed is settled from there, and a turn whose outcome has been unknown for two minutes (Router finds a run again by itself after an interrupted submission) is reported to the sender as `unknown`. Nothing is run again in the partner's place.
- A message whose recipient has not ended its turn after 48 hours fails with `no_answer_after_48_hours`, and that turn is cancelled.
- A hand-over that fails (the turn could not be submitted, or failed) is tried again after 5 s, 15 s, 1 min, 5 min, 15 min, 1 h and 3 h: eight attempts in all, then the result is `dropped`. Waiting for the sending turn to end is not an attempt, and a turn submitted to a busy conversation waits in Router's queue behind the running one. A turn the owner stopped is not repeated.
- A result that could not be handed over for 48 hours is `dropped`, and so is one whose hand-over turn has not ended after 48 hours; that turn is cancelled.
- A sender is woken at most three times in a row for results that all failed. After that a failure leaves a notice in the owner's conversation instead of a turn, until that partner sends a message in a turn the owner started, or a result succeeds.
- A failed or rejected result is final for its message: Mau does not retry the partner's work, run it elsewhere or answer in its place.
- A message in a final state (`returned`, `collected`, `seen`, `dropped`) and a finished hand-over are removed 30 days after they were created; the removal runs once an hour. `wait` with the id of a removed message answers `partner_message_not_found`. What the partners said stays in their conversations.

**The partner's AGENTS.md.** With partner tools enabled, the console shows the default rules in `src/default-agents.md`, the environment profile and the partner's identity and duty for a new session. Mau saves the complete Host instructions, including channel guidance and any nonempty private memory snapshot, when the first request is accepted. Resuming, compacting or forking that session keeps its instructions. Changes take effect in a fresh session. Each call still checks its own permissions.

**What changes between turns.** An ordinary follow-up adds no Mau context. The initial private roster lists up to 30 other partners with their duties and external status. Mau sends subsequent changes once per session, including when the last partner disappears. It skips an initially empty roster. Use `roster` for the full list, status and pending replies. A new window can also receive a pointer to its predecessor. Task-specific data travels with the task.

The partner decides when to request a thread. The tool accepts a request with text or files from the owner's main web conversation. The opening message identifies the thread, and subsequent turns omit location and eligibility flags.

Deleting a partner removes the messages it sent and the finished ones it received. A message another partner still waits on ends as `failed` (`partner_deleted`).

### Partners on another kernel

An environment can offer [more than one kernel](environments.md#more-than-one-kernel-in-an-environment). A partner on a kernel other than Codex is a partner like any other: its own conversation, memory (`memory`, the snapshot in its instructions), the roster and notes beside its input, messages and their results, approvals in the sender's conversation, schedules and model settings from its own runtime. What differs is what the kernel itself offers:

- **Input that no human wrote.** A runtime that takes no native tool output (Agent Host reports `input.nativeItems: unsupported`, as for Claude and Antigravity) is given a partner's message, a hand-over and scheduled work as the text of the same JSON object a Codex partner gets as a tool output: `from`, then `message` or what Mau delivers in its place. Mau records such input as delivered, not as a person's, whichever form it took. This needs Agent Host 0.11.0-alpha.1 or later in the environment: an older Host does not report the capability, and the turn fails with `native_tool_output_unsupported`.
- **What a turn is told.** Host delivers per-turn data through the kernel's context mechanism, such as Codex `additionalContext`, or alongside the input. Router keeps routing metadata on the run.
- **Connected apps.** The connector commands in the shell (`gws`, `lark-cli`, `agent-browser`) and the connectors' official skills are the same for every kernel ([connector accounts](connector-accounts.md#connector-clis-and-guides-in-the-agents-environment)). A kernel other than Codex needs `sessionRelayTools: ["connected_apps"]` in its Host profile for the commands to find its session.
- **Native wake-ups.** Mau's relay of turns that Router did not start (a Codex root woken by its sub-agent) follows Codex runtimes only. A partner on another kernel answers within the turns Router starts.
- **Asking the owner.** A turn that a partner's message started cannot ask the owner, on any kernel. A kernel that asks for permission before running a command needs a non-interactive permission setting in its runtime profile to work in such turns; otherwise the request waits until the Host's deadline and is refused. For Antigravity that setting is the `--dangerously-skip-permissions` argument, not its `auto` mode ([environments](environments.md#an-antigravity-partner)).
- **Native session operations** (history, fork, delete, compaction, steering, skills and native memory management) are what each kernel's adapter in Agent Host supports (Antigravity: resume and history, no compaction, steering, fork or delete); see its [kernel support](https://github.com/Olorinm/agent-kit/blob/main/packages/host/docs/kernel-support.md). The skills and native-memory routes above use Codex's native methods; for a runtime of another kernel the Host refuses them (`native_access_not_enabled`).
- **Background memory review** runs on a restricted Codex runtime, whatever kernel the reviewed partner runs on.
- **Instructions and skills on disk.** Each kernel still loads workspace files and skills according to its own settings. Mau supplies the partner's read-only `AGENTS.md` through Host and leaves workspace files and symlinks alone.

Partners on different kernels share the working directory and nothing of their native context: a session is never moved between kernels, and what one partner knows reaches another as a message.

## Proactive rule contract

A rule names the partner, owner conversation, goal, time zone and schedule. Use an interval (5–10080 minutes), daily time, weekly time and ISO weekday, monthly time and day, or a single instant such as `{"type":"once","at":"2030-01-02T09:00:00+08:00"}`. A one-time rule remains active until its last requested notification is delivered. An explicit daily cap is optional. Only an actual execution consumes a run.

Scheduled work and partner turns use Router's delivery for input that no human wrote: the native standalone tool output for a kernel that takes one (`mau.proactive_work` for a schedule; `mau.partners` for a partner turn in a session that has that tool, Router's `mau.work_sessions` in a session that began before it), and the same JSON object as text for a kernel that does not. It is not a synthetic human instruction, and Mau records it as such whichever form it took. Native tool outputs cannot be combined with `UserInput` skill items: scheduled skill references are validated against native discovery, then supplied by canonical name/path for native on-demand loading. This is not a guarantee of forced skill injection. Explicit user turns can use structured native skill input items through Router.

Daily schedules execute once per local date. A nonexistent DST wall time skips that date; a repeated time uses its first occurrence. Delayed intervals coalesce into one check. A rule has one active trigger, and hitting a budget does not mint replacement triggers. The triggering identity is derived from rule ID, version and scheduled occurrence; manual requests include the caller's stable request ID.

The coordinator lives in Mau's process, with a separate SQLite lease and records. It queues work through Router; Router wakes the configured Environment only for deliverable work. Execution selects a reused per-rule session, a fresh session per occurrence, or an existing conversation. Conversation work can wait for idle execution. Heartbeat is a preset, not another coordinator. A failed or lost submission is reconciled using the same event ID. Unknown execution outcomes remain held and queried, never automatically resubmitted under a new ID.

`execution: {type:"direct",message:"..."}` delivers a fixed reminder through the durable Router outbox without submitting an Agent run. `execution: {type:"agent"}` invokes the native Agent. Neither direct delivery nor a connector precheck needs to wake the Host. Session selection is `{type:"rule"}`, `{type:"fresh"}`, or `{type:"conversation",sessionId:"...",idleOnly:true}`. Notification mode remains independent of execution and session selection.

An optional `precheck` hashes the result of an assigned read. Unchanged results skip execution. A failed check or connector call holds the checkpoint. Expired authorization pauses the rule and alerts the owner. Consecutive identical failures produce one alert until a successful run clears the incident.

The partner receives up to three recently delivered reports. It returns plain text or calls `proactive_work` with `{"action":"quiet"}` when there is nothing to report. Quiet does not consume the tool budget or suppress a failed source. An empty answer alone is an error. The upgrade removes obsolete JSON rules and cursors on the first start. See the [approved clean break](decisions/0001-plain-reports.md) for affected records and rollback. Existing plain reports and fixed reminders remain available.

## Session memory and private apps

The initial memory snapshot stays fixed. A changed memory file supplies a complete screened replacement on the next turn of each other session. After compaction the next turn gets the full current snapshot again. A retry uses the original request's saved snapshot.

Use the `apps` tool with `{"action":"guide"}` to read the one-page guide and a working client for the [MCP Apps message format](https://modelcontextprotocol.github.io/ext-apps/api/). Page code runs in a sandboxed iframe with an opaque origin. Mau owns the versioned records and declared method calls. The existing connector settings govern every call. `apps.sqlite` lives in the state directory, covered by the existing Litestream wildcard on cloud deployments.

## Trusted grants

Router supplies `HostAdmission` through the embedding interface for owner turns, partner turns and scheduled work. Mau consumes it before public Host HTTP submission. Tool names and model text do not establish authorization. Mau validates owner/partner, current rule state, expiry, call budget and connector operation intersection on every call. Each request receives the current catalog and each child's calls use its own run grants. Revoked grants stop actual execution immediately. Persisted run requests restore grants after lost start responses and preserve the exact context on retries. Persisted call receipts prevent duplicate execution after worker recreation; ambiguous calls remain uncertain.

## Trusted read tools

Optional `feishuBotReaders` entries in the server configuration select an exact
`agentId` and `owner` with a Feishu bot identity (`appId`, `appSecretFile`, `domain`,
`directory`), or a Cloudflare read broker (`mode: "cloudflare"`, `endpoint`,
`tokenFile`). Mau exposes `feishu_bot_read` through Host's native dynamic tools,
running the official CLI outside the Agent environment. Only CLI-declared reads
whose dry-run plans are read-only may execute. Shell access, identity overrides and
local file paths are not accepted.

The tool is provided only to conversations admitted by Router's channel policy;
unadmitted runs and other Agents receive no grant. The Feishu bot's permissions
still define which records can be read. This is not a per-person authorization
system. Configure channel access accordingly.

The reader reuses existing credentials from private server files. It does not
deploy an OAuth vault or KMS. Personal Feishu authorization and writes require the
separate ConnectorService flow. Model authentication is also separate from this
reader and may still be present in the sandbox.

## Verification

`npm test`, `npm run typecheck`, and the independent package consumer test cover implementation and protocol fixtures. The partner tests run real Router runtimes against a scripted Host: recruiting, the three intents, the reply's way back, restarts, the delivery limits and the approval card in the sender's conversation. The package consumer runs a recruit, a message read with `wait` and a reply returned as a turn through a real Host process. None of this shows how a model uses the tool, or delivery on an external channel. Proactive tests cover lost submission/restart, source isolation, missing and forged cursor proofs, cursor regression, atomic notifications, daily limits, overlap, cancellation during submission, pause, quiet hours, invalid authorization, and DST. These are distinct from real model, cloud wakeup, account access and provider delivery acceptance, which require separate evidence.

The owner can delete a private app from its header. Partners can use `apps` with `action=delete`, the app ID and its current version. Removing a partner also removes its apps and records. App lists read an index that excludes HTML. Only an open app checks for live record updates.
