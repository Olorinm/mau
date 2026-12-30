import { toolSchema, invalidInput } from "./tool-schema.js";
import type { PartnerRefusal } from "./refusal-codes.js";
import { WakeLoop } from "./wake.js";
import { fileCapabilities, fileType } from "./partner-files.js";
import { confirmation, ownerDesk, Settlements, transition } from "./owner-questions.js";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { kernelProfile } from "./host-permission-profiles.js";
import { turnEnded, turnStatus, OutboundBlockedError, preflightMessage, agentProfileName, RouterError as WorkError } from "@agent-router/server";
import type { ServiceExtension, WorkEventResult, WorkPendingCard, WorkSessions } from "@agent-router/server";
import type { DurableStore } from "./store.js";
import { proactiveTool } from "./proactive.js";
import { routerAdmission, scheduledTool, type RunAdmission } from "./run-admission.js";
import type { ModelSettingsView } from "./model-settings.js";
import { type ApprovalDesk } from "./connector-approvals.js";
import type { MemorySource } from "./partner-context.js";
import { dutySchema, permissionModeSchema, type PermissionMode } from "./environments.js";
import { DISCUSS_COMMAND, DISCUSSION_LIMIT, EXTERNAL_PARTNERS, PARTNERS_DESCRIPTION, OWNER_APPROVAL, KERNEL_KEPT, NEXT, OTHER_KERNELS, QUOTED_ROUNDS, SESSION_REFUSED, SESSIONS_NOTE, THREAD_OPENED, THREAD_REFUSED, THREADS_DESCRIPTION, DISCUSSION_PARTICIPANTS, discussionQuestion, discussionText, roundView, contextText, continuedText, forwardUpdate, externalIncoming, forwardedText, incoming, noticeText, returned, shortened, threadOpening } from "./partner-text.js";
import { guideTurn, guideResult } from "./onboarding.js";
import { preferences, recruitmentMode } from "./preferences.js";
import { visibleThread, OWNER_STARTED, PartnerSessions, type ParentContext, sessionOf, titleOf, type PartnerSession, type SessionUse } from "./partner-sessions.js";

const TRANSFERS = "partner_thread_transfers", FORWARDS = "partner_thread_forwards";
const reportDisplay = z.object({ partnerResults: z.array(z.object({
  status: z.string(), partner: z.object({ id: z.string() }),
  cover: z.object({ sessionId: z.string(), finalEventId: z.string() }).optional(),
})) });
const NO_FORK = new Set(["native_sessions_unsupported", "host_native_sessions_unsupported", "native_session_fork_unsupported",
  "native_method_unsupported", "native_fork_entry_id_required", "native_session_entry_id_required"]);
interface RoundPlan {
  id: string; sessionId: string; reference: string; title: string; round: number; previous: string[];
  messages: PartnerMessage[]; external: boolean[];
}
interface Transfer {
  intent?: { kind: "task" } | { kind: "discussion"; plan: RoundPlan };
  status: "waiting" | "forking" | "forked" | "quoted";
  parent?: ParentContext;
  source: string; title: string; asked: string; by: { id: string; name: string };
  quotes: Array<{ by: string; text: string }>; progress?: string;
}

const MESSAGES = "partner_messages", RETURNS = "partner_returns", CURSORS = "partner_cursors", RECRUITS = "partner_recruits",
  DISMISSALS = "partner_dismissals", ACTIVITY = "partner_activity", WAKES = "partner_failure_wakes", CARDS = "partner_cards",
  /** The roster text each session was last shown, so a turn repeats it only when it changed. */
  SENT_ROSTER = "partner_sent_roster";
/** How often the contexts that have grown large and cold are looked for. */
const RETIRE_MS = 5 * 60_000;
/** The sessions one call of session_search lists by default, and how many recent sessions roster shows per partner. */
const LISTED_SESSIONS = 20;
/** A partner's threads one page of the owner's list holds, and how many of the ones something happened in last come with the first. */
const THREAD_PAGE = 60, ACTIVE_THREADS = 60;
/** Results handed to a sender in one turn. */
const BATCH = 8;
/** A turn started by a result may message again; this many generations may follow one owner message. */
const CHAIN_LIMIT = 4;
const MESSAGES_PER_TURN = 16;
const SCHEDULE_DISCUSSION_LIMIT = 4;
/** Hand-overs of a result to its sender's conversation before it is dropped; the delays between them, in seconds. */
const RETRY_SECONDS = [5, 15, 60, 300, 900, 3600, 10_800];
const retryAt = (attempt: number) => Date.now() + RETRY_SECONDS[Math.min(attempt - 1, RETRY_SECONDS.length - 1)]! * 1000;
/** A result that could not be handed over for this long is dropped. It stays readable. */
const UNDELIVERED_MS = 48 * 3_600_000;
/** Consecutive turns a sender is woken for failed results only. After that a failure leaves a notice. */
const FAILURE_WAKES = 3;
/**
 * A turn's outcome is reported as unknown when it has been unknown for this long. Router finds a run again on its own
 * after an interrupted submission, which takes a moment.
 */
const UNKNOWN_GRACE_MS = 2 * 60_000;
/** How often a turn that the settlement feed has not reported is read directly. */
const DIRECT_CHECK_MS = 15_000;
/** Environment states in which a partner cannot be woken by a message. */
const UNREACHABLE = ["paused", "pausing", "deleting", "deleted", "needs_action"];
/**
 * Where a partner is found. `state` is `ready` when it can work now, and otherwise what a roster shows. `reachable`:
 * a message can be left for it. `external`: it is an agent on the owner's own computer, which Mau only messages.
 */
export interface Presence { state: string; reachable: boolean; external: boolean; partnerSessions?: boolean }
/** The presence of a partner that runs in an environment of Mau's, from that environment's state. */
export const environmentPresence = (state: string | undefined): Presence | undefined =>
  state === undefined ? undefined : { state, reachable: !UNREACHABLE.includes(state), external: false };
/** A message or a hand-over that reached its end is kept this long, then removed. */
const KEPT_MS = 30 * 24 * 3_600_000;
/** How often the records past that age are removed. */
const CLEANUP_MS = 3_600_000;
const FINAL_MESSAGES: Status[] = ["returned", "collected", "seen", "dropped"], FINAL_RETURNS = ["completed", "failed"];
/** The states of a work event whose turn has ended. */


export const partnerName = agentProfileName;
const nameRule = "Up to 48 characters. Start with a letter, number or emoji. Spaces, underscores and hyphens are also allowed after the first character.";
const missingPartner = "Call roster and check current names and duties. Ask the owner if unclear. Do not recruit a replacement just because a name is missing.";
const recruitIdKey = (owner: string, agentId: string) => JSON.stringify([owner, "id", agentId]);
const setting = z.string().min(1).max(200);
const name = z.string().trim().normalize();
const permissionMode = permissionModeSchema.describe("Approval mode supported by the kernel.");
const topicTitle = z.string().max(200).optional().describe("Short title for a new topic.");
const recruitInput = z.strictObject({
  name: name.describe(nameRule),
  duty: z.string().max(200).describe("One line stating what the partner is responsible for."),
  kernel: setting.optional().describe("Kernel ID. Omit to inherit yours."),
  model: setting.optional().describe("Model ID. Omit to inherit yours or use the chosen kernel's default."),
  effort: setting.optional().describe("Effort level. Omit to inherit yours or use the default."),
  permissionMode: permissionMode.optional(),
});
const fileInput = z.union([
  z.strictObject({ path: z.string().min(1).max(4096).describe("Relative path in your active workspace.") }),
  z.strictObject({ attachmentId: z.string().regex(/^at_[0-9A-Z]{26}$/).describe("A file already available in this conversation.") }),
]);
const messageInput = z.strictObject({
  attachments: z.array(fileInput).min(1).max(16).optional().describe("Files to send. Use one path or attachmentId per entry. The note may be empty. See roster by name for file limits."),
  to: name.min(1).describe("Current partner name from the roster."),
  note: z.string().optional().describe("Usually leave this blank for internal partners. They receive the owner's words and files from this turn automatically and can read this conversation. Add a sentence or two only for facts they cannot get, such as their part of a split task. For external partners, the owner's words are not sent automatically. Write the sanitized question and necessary background here. In either case, do not summarize, expand on the request or prescribe an approach."),
  forwardOwner: z.boolean().optional().describe("Include the owner's exact words. Defaults to true internally and false for external partners."),
  session: z.string().max(160).optional().describe("For related work, reuse the session you opened at the recipient. Omit for a new topic."),
  title: topicTitle,
});
// The public schema advertises only note. Older tool catalogs can still submit message.text.
function normalizeMessage(raw: unknown) {
  if (!raw || typeof raw !== "object" || !("message" in raw)) return raw;
  const value = raw.message;
  if (!value || typeof value !== "object" || !("text" in value)) return raw;
  const { text, ...message } = value;
  if ("note" in message && message.note !== text)
    throw new PartnerError("partners_invalid_input", { instruction: "Supply a single note." });
  return { ...raw, message: { ...message, note: text } };
}
const discussInput = z.union([
  z.strictObject({
    participants: z.array(name.min(1)).min(2).max(DISCUSSION_PARTICIPANTS).describe("Use the partners named by the owner, otherwise choose by duty. Supply 2-4 distinct names, excluding yourself."),
    title: topicTitle,
    attachments: messageInput.shape.attachments.describe("Files to share with all participants. Include files explicitly when any participant is external."),
    materials: z.array(z.string().trim().max(2000)).max(12).optional().describe("File paths or HTTP(S) URLs only. No commentary or questions."),
  }),
  z.strictObject({ discussionId: z.string().min(1).max(160).describe("ID from a completed round.") }),
]);
function oneOperation<T extends z.ZodRawShape>(shape: T) {
  return z.strictObject(shape).refine(input => Object.values(input).filter(value => value !== undefined).length === 1,
    "Choose exactly one operation.").meta({ minProperties: 1, maxProperties: 1 });
}
export const partnersInput = oneOperation({
  roster: z.strictObject({
    name: name.min(1).optional().describe("One partner with settings and file limits."),
    includeDismissed: z.boolean().optional().describe("Also list dismissed partners."),
    options: z.boolean().optional().describe("Include kernel, model, effort and permission mode choices."),
  }).optional().describe("List duties, availability and pending replies."),
  recruit: recruitInput.optional().describe("Create or restore a partner. Check roster with options=true for available settings."),
  configure: z.strictObject({ name: name.min(1), permissionMode }).optional().describe("Change a direct recruit's approval mode."),
  message: messageInput.optional().describe("Send work to one partner."),
  discuss: discussInput.optional().describe("Start with participants or continue with discussionId alone."),
  dismiss: z.strictObject({ name: name.min(1) }).optional().describe("Archive a partner at the owner's request."),
});
const openingInput = z.object({
  title: z.string().trim().min(1).max(200).describe("Short title for the new thread."),
  context: z.enum(["fresh", "quote", "fork"]).optional().describe("Default fresh. Supplying quote implies quote mode unless context is explicit. Use fork only to inherit a full debugging session with tool results."),
  quote: z.number().int().min(1).max(QUOTED_ROUNDS).optional().describe("Earlier rounds to carry verbatim (default one in quote mode, ignored in fresh mode)."),
  progress: z.string().max(500).optional().describe("Essential checkpoint or job IDs only, if needed. No summary required."),
}).strict();
const threadId = z.string().min(1).max(160);
export const threadsInput = oneOperation({
  open: openingInput.optional().describe("Move the current task from the main web chat into a thread."),
  status: threadId.optional().describe("Thread ID to check for progress."),
  show: threadId.optional().describe("Show a thread in the owner's sidebar without sending or opening it. In the owner's private chat or thread this can include another internal partner's thread."),
  steer: threadId.optional().describe("Thread ID to receive the owner's current update."),
  rename: openingInput.shape.title.optional().describe("New title for the thread you are in."),
});

export const collaborationTools = [
  // One tool call can stage a full batch and run file checks with independent deadlines.
  { name: "partners", description: PARTNERS_DESCRIPTION, inputSchema: toolSchema(partnersInput), timeoutMs: 600_000 },
  { name: "threads", description: THREADS_DESCRIPTION, inputSchema: toolSchema(threadsInput), timeoutMs: 30_000 },
];

interface RecruitRecord { owner: string; name: string; by: Party; at: string; agentId?: string; createdId?: string; permissionMode?: PermissionMode }
export type Intent = "relay" | "ask" | "inform";

export interface Party { agentId: string; name: string; duty?: string }
/** What a turn may use, as the product enforces it for that turn. */
export interface Authorization {
  feishu: boolean;
  /** Connected-app writes can ask the owner. */
  write: boolean;
  expiresAt?: string; maxToolCalls?: number;
}
/** The owner conversation a message was sent from: where its reply and its approvals go. */
interface Origin { scheduleId?: string; sessionId: string; connectionId: string; chain: number; taskId: string }
/**
 * `queued`: an inform waiting for its recipient's next turn. `sending`: recorded, not yet in the recipient's work queue.
 * `running`: the recipient's turn has not ended. `settled`: the result is known and waits for its sender.
 * `returning`: handed to the sender in a turn that has not ended. Final: `returned` (a turn or a notice carried it),
 * `collected` (the sender read it with wait, or was told at once that it was not sent), `seen` (an inform its
 * recipient's turn carried), `dropped` (never handed over; the result stays readable).
 */
type Status = "queued" | "sending" | "running" | "settled" | "returning" | "returned" | "collected" | "seen" | "dropped";
export interface PartnerMessage {
  id: string; owner: string; from: Party; to: Party; intent: Intent; text: string; status: Status; createdAt: string;
  origin: Origin;
  delegatedAttachments?: string[];
  /** The sender's execution context id when sent: where the recipient reads earlier turns via `session_search`. */
  sourceSession?: string;
  /** The owner's verbatim words of the turn that sent this message, when sent from an owner turn. */
  ownerAsked?: string;
  supplements?: string[];
  sourceTurn?: number;
  sourceAt?: string;
  /** Both spellings count as one stored message. Keep the old spelling observable during migration. */
  legacyText?: true;
  requestedTitle?: string;
  /** All members are durably reserved together. Only this set can be returned as this round. */
  discussion?: { id: string; round: number; members: string[]; reference: string; background?: string };
  retryAt?: number;
  attempts?: number;
  /**
   * The recipient's session the message runs in (`PartnerSession`). Absent: the recipient's conversation with the
   * owner, where an agent on the owner's computer works and where every message ran before sessions were kept apart.
   */
  sessionId?: string;
  /** What the sending turn could use, and what the recipient's turn may use: connector assignments are resolved on use. */
  sender: Authorization; grants: Authorization;
  /** The kernel, model and effort the recipient's turn was submitted with. What the kernel then used is not read back. */
  sentTo?: { kernel: string | null; model: string | null; effort: string | null };
  result?: { status: "completed" | "failed" | "canceled" | "rejected" | "unknown"; answer: string; outputIds?: string[]; finalEventId?: string; error?: string; settledAt: string; durationMs: number };
  delivery?: { attempts: number; nextAttemptAt: string; batchId?: string; via?: "turn" | "wait" | "notice" | "call"; reason?: string;
    /** The wait call that returned this result to the turn that sent the message. It counts once that call's answer has reached the Host. */
    readBy?: string };
  /** Since when the outcome of the recipient's turn has been unknown. */
  unknownSince?: string;
  /** An inform: the turn whose context carries it, or the message it is sent with to an agent on the owner's computer. */
  offeredTo?: string;
}
interface ReturnBatch {
  id: string; owner: string; agentId: string; messageIds: string[]; status: "submitted" | "completed" | "failed";
  origin: Omit<Origin, "taskId">; authorization: Authorization; attempt: number; createdAt: string;
  reply: { connectionId?: string };
  /** Since when the outcome of the hand-over's turn has been unknown. */
  unknownSince?: string;
}
/**
 * A card the turn that handles a message put in its partner's own conversation with the owner: the partner's kernel
 * asks before it goes on. `desk` is the copy of an approval in the conversation the message was sent from, where the
 * owner is; other cards, and an approval too long to show there, are answered in the partner's conversation only.
 */
interface PartnerCard { status: "open" | "closed"; owner: string; agentId: string; messageId: string; cardId: string; desk?: string; choices: string[]; createdAt: string }
type Turn = { kind: "owner" } | { kind: "schedule" } | { kind: "message"; message: PartnerMessage } | { kind: "return"; batch: ReturnBatch };
type Conversations = Pick<NonNullable<ServiceExtension["communication"]>, "input" | "isOwnerInput" | "ownerPersonId" | "ledger">;

/** A Router without support for work attachments would silently discard the files. */
function threadFiles(work: WorkSessions, attachments?: string[], attachmentSource?: string | string[]) {
  if (!attachments?.length && !attachmentSource) return {};
  if (!("supportsAttachments" in work && work.supportsAttachments)) throw new WorkError("attachments_unsupported", 422);
  return { ...(attachments?.length ? { attachments } : {}), ...(attachmentSource ? { attachmentSource } : {}) };
}
/** A thread opening carries a handoff. Only a new owner reply can invoke a composer command. */
function threadWords(ledger: Conversations["ledger"], sessionId: string, reference: string) {
  const event = ledger.eventByKey(sessionId, "work:" + reference);
  const body = event?.body as { text?: unknown; display?: { threadOpening?: { asked?: unknown } } } | undefined;
  const opening = body?.display?.threadOpening?.asked;
  return {
    opening: typeof opening === "string" ? opening : undefined,
    reply: !body?.display?.threadOpening && typeof body?.text === "string" && body.text.trim() ? body.text : undefined,
  };
}
type OwnerEvent = NonNullable<ReturnType<Conversations["ledger"]["event"]>>;
type Forward = { source: string; supplements: string[] };
function presentation(event?: OwnerEvent) {
  return event?.body.display as { forwarded?: Forward; threadOpening?: { supplements?: string[] } } | undefined;
}

/** Resolve the live input events once. A queue fallback is the next turn's origin, never an update on both. */
function turnFacts(core: Conversations, taskId: string) {
  const { ledger, ownerPersonId } = core;
  const first = ledger.turn(taskId)?.originEventId;
  const origin = first ? ledger.event(first) : undefined;
  const updates = ownerPersonId ? ledger.acceptedSteers(taskId, ownerPersonId) : [];
  const supplements: string[] = [], sources = new Set<string>(), files = new Set<string>();
  const collect = (event: OwnerEvent) => {
    const direct = event.body.attachments;
    if (!Array.isArray(direct)) return;
    for (const file of direct) if (typeof file.attachmentId === "string") {
      sources.add(event.eventId);
      files.add(file.attachmentId);
    }
  };
  for (const event of [origin, ...updates]) {
    if (!event || event.body.redacted) continue;
    const display = presentation(event);
    if (event !== origin && typeof event.body.text === "string" && event.body.text.trim()) supplements.push(event.body.text);
    supplements.push(...(display?.forwarded?.supplements ?? display?.threadOpening?.supplements ?? []));
    collect(event);
    const refs = event.body.attachmentSource;
    for (const ref of Array.isArray(refs) ? refs : [refs]) {
      const parent = typeof ref === "string" ? ledger.event(ref) : undefined;
      if (parent && !parent.body.redacted) collect(parent);
    }
  }
  return { supplements, files: [...files], attachmentSource: sources.size ? [...sources] : undefined };
}

/** Everything the partners feature needs from the rest of the product; nothing here comes from model arguments. */
export interface PartnersPort {
  schedule?(id: string): { goal: string; sessionId: string; admission: RunAdmission } | undefined;
  guards?: import("./outbound-guards.js").OutboundGuards;
  fileCapabilities?(agentId: string): Promise<ReturnType<typeof fileCapabilities>>;
  agents(owner: string): Array<{ id: string; name: string; status: string }>;
  create(owner: string, name: string): Promise<{ id: string; name: string }>;
  sessions(owner: string, agentId: string): Promise<WorkSessions>;
  steerThread?(owner: string, agentId: string, sessionId: string, turnId: string, text: string, key: string, forwarded: Forward, attachmentSource?: string[]): Promise<"accepted" | "queued" | "unsupported" | "busy" | "not-applied">;
  conversations(agentId: string): Promise<Conversations | undefined>;
  threadLedger(owner: string, agentId: string): Conversations["ledger"] | undefined;
  threadActivity?(owner: string, agentId: string, id: string): boolean;
  readThread(owner: string, agentId: string, id: string, seq: number): number;
  /**
   * Whether the turn of a task has ended and its answer is recorded in its conversation (a turn with an unknown
   * outcome has not ended). A result handed over earlier would stand before that answer in the transcript.
   */
  turnEnded(agentId: string, taskId: string): Promise<boolean>;
  duty(agentId: string): string | undefined;
  /** The partner whose environment the agent runs in: itself, or the one it shares. */
  environmentHolder(agentId: string): string;
  /** The kernel the agent runs on. */
  kernel(agentId: string): string | undefined;
  /** The kernels a partner in the agent's environment can run on. */
  kernels(agentId: string): string[];
  /** `undefined`: the partner has neither an environment nor a computer. */
  presence(owner: string, agentId: string): Presence | undefined;
  /** What ends with a dismissal beside the partner's place in the roster: the pairing of a computer. */
  dismissed(owner: string, agentId: string): Promise<void>;
  /** Refuses when another partner cannot run in the holder's environment on that kernel. */
  assertShareable(owner: string, holder: string, kernel: string | undefined, mode?: PermissionMode): Promise<void>;
  share(owner: string, agentId: string, holder: string, duty: string, kernel: string | undefined, mode?: PermissionMode): Promise<unknown>;
  setPermissionMode(owner: string, agentId: string, mode: PermissionMode): Promise<void>;
  /** The partner's current permission mode (`default` or `bypass`). */
  permissionMode?(agentId: string): PermissionMode;
  permissionModes?(owner: string, agentId: string): Promise<Record<string, PermissionMode[]>>;
  models(owner: string, agentId: string): Promise<ModelSettingsView>;
  /** What another kernel of the agent's environment offers; nobody's selection. */
  kernelModels(owner: string, agentId: string, kernel: string): Promise<ModelSettingsView>;
  /** The model a partner's runtime uses when none is selected, as far as it was read. */
  defaultModel(agentId: string): string | undefined;
  /** The name of the default setting that holds a partner's level, as its kernel's Host names it (`effort` when not given). */
  effortSetting?(agentId: string): string;
  /** Answer a card of the partner's own conversation with what the owner chose where the card was copied to. */
  answerCard(owner: string, agentId: string, cardId: string, answer: { key: string; by: string | null; surface: "web" | "channel"; choiceId: string }): Promise<unknown>;
  /** The last turns that ended in a context of a partner, the earliest first, whole: who asked, what, and the answer. */
  rounds?(owner: string, agentId: string, contextId: string, count: number): Array<{ by: string; asked: string; note?: string; noteBy?: string; answered: string }>;
  /** How one context of a partner began, from the record of what was said in it: who asked first, how that begins, and when. */
  opening?(owner: string, agentId: string, contextId: string): { by: string; first: string; at: string; turns: number } | undefined;
  /** Withdraw the owner cards a finished run left open. */
  closeApprovals(agentId: string, runId: string, withdraw: (requestId: string) => Promise<void>): Promise<void>;
}

/** A refusal the model is told as it is: a code and what to do about it. */
export class PartnerError extends Error {
  constructor(code: PartnerRefusal | { upstream: string }, readonly details: Record<string, unknown> = {}) {
    super(typeof code === "string" ? code : code.upstream);
  }
}
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
/**
 * The arguments of an operation as the owner reads them on its approval card: all of them, never shortened. When they
 * do not fit the card, the card is not shown and the operation is refused.
 */
function shownArguments(value: unknown): string {
  const json = JSON.stringify(value);
  return json;
}
const iso = (time = Date.now()) => new Date(time).toISOString();
const expectsReply = (message: PartnerMessage) => message.intent !== "inform";
const failed = (message: PartnerMessage) => message.result?.status !== "completed";
const code = (error: unknown, fallback: string) => error instanceof Error && /^[a-z0-9_]{1,80}$/.test(error.message) ? error.message : fallback;
/** One line for operators about a delivery step that failed: an error code, or the error's name and message. */
const report = (event: string, error: unknown) => console.warn(JSON.stringify({ event,
  ...(code(error, "") ? { error: code(error, "") } : { name: error instanceof Error ? error.name : typeof error, message: error instanceof Error ? error.message : String(error) }) }));

/**
 * The owner's partners as they work together: the roster, recruiting and dismissing, messages between partners, and
 * the way a reply comes back. A message to a partner runs as a turn of a session of that partner: a new one, or one
 * the sender opened earlier and names (`PartnerSession`); a message to an agent on the owner's computer runs in that
 * agent's conversation with the owner. Its result returns to the conversation the message was sent from as a turn of
 * the sender, whose answer goes to the owner there. The record of every message is durable; the endings of turns are read from Router's settlement
 * feed by a cursor per agent, so nothing is lost when either side restarts.
 */
export class Partners {
  private readonly loop = new WakeLoop(() => this.cycle());
  private closed = false;
  /** Runs seen running at each partner's Host, to say who is working without reading Router's records every turn. */
  private readonly active = new Map<string, Set<string>>();
  /** When each agent's open turns were last read directly. */
  private readonly checked = new Map<string, number>();
  private readonly recruiting = new Set<string>();
  private cleanedAt = 0;
  private retiredAt = 0;
  /** The sessions partners work in beside their conversations with the owner, and how much each session was used. */
  readonly sessions: PartnerSessions;
  constructor(private readonly store: DurableStore, private readonly port: PartnersPort) {
    this.sessions = new PartnerSessions(store);
    store.db.exec("CREATE INDEX IF NOT EXISTS schedule_messages ON documents(collection,json_extract(value,'$.origin.scheduleId'))");
  }
  start(intervalMs = 1000) { this.loop.start(intervalMs); }
  wake() { this.loop.wake(); }
  tick() { return this.loop.tick(); }
  async close() { this.closed = true; await this.loop.close(); }

  // ---- What a turn is, and what it may do ----

  /** The turn an admission started, as far as partners are concerned. */
  private turn(admission: RunAdmission): Turn | undefined {
    if (admission.kind === "owner") return { kind: "owner" };
    if (admission.kind === "schedule" && !admission.reference.startsWith("pr-")) return { kind: "schedule" };
    const message = admission.reference.startsWith("pm-") ? this.store.get<PartnerMessage>(MESSAGES, admission.reference) : undefined;
    if (message) return message.owner === admission.owner && message.to.agentId === admission.agentId ? { kind: "message", message } : undefined;
    const batch = admission.reference.startsWith("pr-") ? this.store.get<ReturnBatch>(RETURNS, admission.reference) : undefined;
    return batch && batch.owner === admission.owner && batch.agentId === admission.agentId ? { kind: "return", batch } : undefined;
  }
  scheduleId(admission: RunAdmission) {
    if (admission.kind !== "schedule") return;
    const turn = this.turn(admission);
    if (turn?.kind === "schedule") return admission.reference;
    if (turn?.kind === "return" && turn.batch.status === "submitted") return turn.batch.origin.scheduleId;
  }

  // The persisted outbox is the source of truth, including after a restart.
  collaboration(id: string) {
    const messages = this.store.newest<PartnerMessage>(MESSAGES, [{ members: ["origin.scheduleId"], value: id }], -1)
      .map(row => row.value).reverse().filter(m => m.status !== "collected");
    if (!messages.length) return;
    const replies = messages.flatMap(m => m.result ? [{ name: m.to.name, round: m.origin.chain + 1,
      summary: m.result.answer.trim().slice(0, 500) || m.result.error || m.result.status }] : []);
    const rounds = Math.max(...messages.map(m => m.origin.chain + 1));
    const last = messages.filter(m => m.origin.chain === rounds - 1).at(-1)?.delivery?.batchId;
    return { waiting: messages.some(m => m.status !== "returned"), failed: messages.some(m => m.status === "dropped"),
      ...(last && { eventId: last }), details: { rounds, replies, limited: rounds >= SCHEDULE_DISCUSSION_LIMIT } };
  }
  private permitted(admission: RunAdmission, id: string, name: string) {
    if (admission.kind !== "schedule") return true;
    const access = admission.toolGrants?.allowPartners;
    return !this.external(admission.owner, id) && (access === "auto" || !!access && access.includes(name.normalize()));
  }
  /** Discussion participants get only the material supplied to this round, never a history lookup shortcut. */
  inDiscussion(admission: RunAdmission) {
    const turn = this.turn(admission);
    return turn?.kind === "message" && !!turn.message.discussion;
  }
  /** Whose message a partner turn is handling, for the record of what it writes to its memory. */
  memorySource(admission: RunAdmission): MemorySource | undefined {
    const turn = this.turn(admission), party = ({ agentId, name }: Party) => ({ id: agentId, name });
    if (turn?.kind === "message") return { kind: "message", partners: [party(turn.message.from)] };
    if (turn?.kind !== "return") return undefined;
    const senders = new Map(turn.batch.messageIds.flatMap(id => { const to = this.store.get<PartnerMessage>(MESSAGES, id)?.to; return to ? [[to.agentId, party(to)] as const] : []; }));
    return { kind: "result", partners: [...senders.values()] };
  }
  /** Whether a partner turn's admission still stands. `undefined`: the admission is not a partner turn's. */
  allows(admission: RunAdmission): boolean | undefined {
    if (admission.kind !== "delegation" || !/^p[mr]-/.test(admission.reference)) return undefined;
    const turn = this.turn(admission);
    return turn?.kind === "message" ? ["sending", "running"].includes(turn.message.status) : turn?.kind === "return" ? turn.batch.status === "submitted" : false;
  }
  /**
   * What the product grants a partner turn beyond its tool grants: whether its connected-app writes can ask the
   * owner, and for a turn that handles a message, where the owner is asked. `undefined` for every other turn.
   * Connections that act as the owner's personal identity are not part of it: no partner turn is the owner's own.
   */
  authority(admission: RunAdmission): { write: boolean; approvals?: ApprovalDesk; tool: string } | undefined {
    if (admission.kind === "schedule") return;
    const turn = this.turn(admission);
    if (turn?.kind === "message") return { write: !turn.message.discussion && turn.message.grants.write, approvals: this.desk(turn.message), tool: "partners" };
    if (turn?.kind === "return") {
      const discussion = this.store.get<PartnerMessage>(MESSAGES, turn.batch.messageIds[0]!)?.discussion;
      return { write: turn.batch.authorization.write && !discussion, tool: "partners" };
    }
    return undefined;
  }
  /** Schedules target the same private conversation or owner thread as the requesting turn. */
  async ownerTarget(admission: RunAdmission) {
    return (await this.ownerConversation(admission, true)).origin.sessionId;
  }
  private async ownerConversation(admission: RunAdmission, threads = false) {
    const refused = new PartnerError("partner_owner_conversation_required", { instruction:
      "Partners can be recruited, configured, messaged and dismissed only from the owner's private conversation with you or an owner thread, not where other people take part. Tell the owner to ask there. roster works here." });
    if (admission.kind !== "owner") throw refused;
    const core = await this.port.conversations(admission.agentId), input = core?.input(admission.reference);
    if (!core) throw refused;
    if (input && (input.routed || !core.isOwnerInput(input))) throw refused;
    const work = await this.port.sessions(admission.owner, admission.agentId);
    const { ledger } = core;
    if (input) {
      const { sessionId } = work.openOwnerConversation();
      if (input.conversationId !== sessionId) throw refused;
      const web = input.connectionId === "web", text = input.source.text;
      return { origin: { sessionId, connectionId: input.connectionId, chain: 0, taskId: admission.reference }, core,
        asked: web ? text : undefined, words: web ? discussionQuestion(text) ?? text : text };
    }

    const event = work.lookup(admission.reference);
    if (!event) throw refused;
    const { sessionId, taskId } = event;
    const thread = threads ? this.sessions.get(sessionOf(sessionId)) : undefined;
    const inThread = thread?.owner === admission.owner && thread.agentId === admission.agentId;
    const origin = { sessionId, taskId, connectionId: "web", chain: 0 };
    // Router rebinds the original web message to a new work task when live steering fails.
    // There is no channel input or work:<reference> message for this turn.
    if (admission.reference.startsWith("steer-")) {
      const turn = ledger.turn(taskId), session = ledger.session(sessionId);
      const message = turn?.originEventId ? ledger.event(turn.originEventId) : undefined;
      if (!inThread && (session?.kind !== "owner_main" || sessionId !== work.openOwnerConversation().sessionId)) throw refused;
      if (!message || turn?.sessionKey !== sessionId || turn.admission !== "work" ||
          message.sessionKey !== sessionId || message.window !== session?.window || message.turnId !== taskId ||
          admission.reference !== "steer-" + message.eventId || message.kind !== "message" || message.role !== "user" ||
          message.senderType !== "person" || !core.ownerPersonId || message.senderId !== core.ownerPersonId ||
          message.body.channel !== "web" || message.body.steerStatus !== "queued" || message.body.redacted ||
          typeof message.body.text !== "string") throw refused;
      const text = message.body.text;
      return { origin, core, asked: text, words: discussionQuestion(text) ?? text };
    }
    if (!inThread) throw refused;
    const { opening, reply } = threadWords(ledger, thread.id, admission.reference);
    return { origin: { ...origin, sessionId: thread.id }, core, asked: reply,
      words: opening ?? (reply && (discussionQuestion(reply) ?? reply)) };
  }
  private async origin(admission: RunAdmission, turn: Turn): Promise<{ origin: Origin; words: string | undefined; core?: Conversations }> {
    if (turn.kind === "owner") return this.ownerConversation(admission, true);
    const work = await this.port.sessions(admission.owner, admission.agentId);
    if (turn.kind === "schedule") {
      const schedule = this.port.schedule?.(admission.reference);
      if (!schedule) throw new PartnerError("partner_tool_not_authorized");
      const taskId = work.lookup(admission.reference)?.taskId ?? admission.reference;
      return { origin: { sessionId: schedule.sessionId, connectionId: "web", chain: 0, scheduleId: admission.reference, taskId },
        words: schedule.goal };
    }
    if (turn.kind !== "return") throw new PartnerError("partner_owner_conversation_required");
    const taskId = work.lookup(turn.batch.id)?.taskId;
    if (!taskId) throw new PartnerError("partner_tool_unavailable");
    return { origin: { ...turn.batch.origin, chain: turn.batch.origin.chain + 1, taskId }, words: undefined };
  }
  /** Thread routes still require a main web input. Schedules and result turns have no owner files. */
  private async currentInput(admission: RunAdmission, turn: Turn) {
    const { origin, words, core } = await this.origin(admission, turn);
    const facts = core && turnFacts(core, origin.taskId);
    const context = core?.ledger.contextFor(origin.sessionId) ?? (await this.port.conversations(admission.agentId))?.ledger.contextFor(origin.sessionId);
    return { origin, words, context: context ?? origin.sessionId, files: facts?.files ?? [], supplements: facts?.supplements ?? [] };
  }
  /** What the running turn may use: an owner's turn everything assigned to its partner, a result turn what its messages' turns could. */
  private authorization(admission: RunAdmission, turn: Turn): Authorization {
    if (turn.kind === "return") return turn.batch.authorization;
    return { feishu: !admission.toolGrants || Boolean(admission.toolGrants.feishu),
      write: admission.kind !== "schedule",
      ...(admission.expiresAt ? { expiresAt: admission.expiresAt } : {}), ...(admission.maxToolCalls ? { maxToolCalls: admission.maxToolCalls } : {}) };
  }

  // ---- The tool ----

  async executeThread(admission: RunAdmission, raw: unknown): Promise<unknown> {
    const parsed = threadsInput.safeParse(raw);
    if (!parsed.success) return invalidInput("threads_invalid_input", parsed.error);
    try {
      const turn = this.turn(admission);
      if (!turn) throw new PartnerError("partner_tool_not_authorized");
      const { open, status, steer, rename, show } = parsed.data;
      if (show) {
        if (turn.kind !== "owner") throw new PartnerError("partner_thread_not_available");
        await this.ownerConversation(admission, true);
        const { owner, agentId } = admission;
        const target = this.sessions.get(sessionOf(show));
        if (!target || target.owner !== owner || !this.partners(owner).some(p => p.id === target.agentId)
            || this.dismissed(target.agentId) || this.external(owner, target.agentId) || this.external(owner, agentId))
          throw new PartnerError("partner_session_not_found");
        await this.archiveThread(owner, target.agentId, target.id, false);
        return { status: "shown", session: target.id, title: target.title };
      }
      if (open) return await this.openOwn(admission, turn, open);
      if (rename) return await this.rename(admission, turn, rename);
      if (status) return await this.threadUpdate(admission, turn, "status", status);
      if (steer) return await this.threadUpdate(admission, turn, "steer", steer);
      throw new PartnerError("threads_invalid_input");
    } catch (error) {
      if (error instanceof PartnerError) return { isError: true, error: error.message, ...error.details };
      throw error;
    }
  }

  /** One call of the partners tool. Refusals come back as results the model can act on. */
  async execute(admission: RunAdmission, raw: unknown, callId: string, runId?: string): Promise<unknown> {
    try {
      const normalized = normalizeMessage(raw);
      const { roster, configure, recruit, message, discuss, dismiss } = partnersInput.parse(normalized);
      const turn = this.turn(admission);
      if (!turn) throw new PartnerError("partner_tool_not_authorized");
      if (!scheduledTool(admission, "partners") || admission.kind === "schedule" && !(roster || message || discuss))
        throw new PartnerError("partner_tool_not_authorized");
      if (roster && admission.kind === "schedule") return { partners: this.summary(admission.owner, false)
        .filter(p => p.id !== admission.agentId && (!roster.name || p.name === roster.name) && this.permitted(admission, p.id, p.name)).map(({ name, duty }) => ({ name, duty })) };
      if (roster) return await this.roster(admission, roster.includeDismissed ?? false, roster.options ?? false, roster.name);
      if (turn.kind === "message") throw new PartnerError("partner_layer_limit", { instruction:
        "This turn handles a partner's message. Only roster is available. If another partner is needed, say so in your answer." });
      if ((configure || recruit?.permissionMode !== undefined) && turn.kind !== "owner")
        throw new PartnerError("partner_owner_conversation_required");
      if (configure) {
        await this.ownerConversation(admission, true);
        const target = this.recipient(admission, configure.name);
        return await this.configure(admission, target, configure.permissionMode);
      }
      if (recruit) {
        const key = JSON.stringify([admission.owner, recruit.name.toLowerCase()]);
        if (this.recruiting.has(key)) throw new PartnerError("partner_name_taken", { instruction: "A recruit with this name is in progress. Check the roster after it finishes." });
        this.recruiting.add(key);
        try { return await this.recruit(admission, turn, recruit); }
        finally { this.recruiting.delete(key); }
      }
      if (message) return await this.message(admission, turn, message, callId, normalized !== raw, runId);
      if (discuss) return await this.discuss(admission, turn, discuss, runId);
      if (dismiss) return await this.dismiss(admission, turn, dismiss.name);
      throw new PartnerError("partners_invalid_input");
    } catch (error) {
      if (error instanceof PartnerError) return { isError: true, error: error.message, ...error.details };
      if (error instanceof z.ZodError) {
        const [operation, field] = error.issues[0]?.path ?? [];
        if (operation === "recruit" && (field === "name" || field === "duty"))
          return invalidInput("partner_" + field + "_invalid", error);
        return invalidInput("partners_invalid_input", error);
      }
      throw error;
    }
  }
  private partners(owner: string) { return this.port.agents(owner).filter(agent => agent.status !== "deleting"); }
  private party(agent: { id: string; name: string }): Party {
    const duty = this.port.duty(agent.id);
    return { agentId: agent.id, name: agent.name, ...(duty ? { duty } : {}) };
  }
  private self(admission: RunAdmission): Party {
    const agent = this.partners(admission.owner).find(item => item.id === admission.agentId);
    if (!agent) throw new PartnerError("partner_tool_not_authorized");
    return this.party(agent);
  }
  private dismissed(agentId: string) { return this.store.get<{ at: string }>(DISMISSALS, agentId); }
  /** When a partner was dismissed, for the owner's list. */
  dismissedAt(agentId: string) { return this.dismissed(agentId)?.at; }
  /** Another partner of the owner by its name, as a message's recipient. */
  private recipient(admission: RunAdmission, name: string | undefined): Party {
    const partners = this.partners(admission.owner), found = partners.find(agent => agent.name.normalize() === name);
    if (!name || !found) throw new PartnerError("partner_not_found", { partners: partners.filter(agent => agent.id !== admission.agentId && !this.dismissed(agent.id) && this.permitted(admission, agent.id, agent.name)).map(agent => agent.name),
      instruction: missingPartner });
    if (!this.permitted(admission, found.id, found.name)) throw new PartnerError("partner_tool_not_authorized");
    if (found.id === admission.agentId) throw new PartnerError("partner_is_self", { instruction: "That is you. Do the work yourself." });
    if (this.dismissed(found.id)) throw new PartnerError("partner_dismissed", { instruction: "This partner was dismissed. Recruit the same name to bring it back, then send the message." });
    return this.party(found);
  }
  private outstanding(owner: string, statuses: Status[]) {
    return this.store.entriesByStatus<PartnerMessage>(MESSAGES, statuses).map(entry => entry.value).filter(message => message.owner === owner);
  }
  busyForKernelChange(owner: string, agentId: string) {
    return !!this.active.get(agentId)?.size ||
      this.outstanding(owner, ["queued","sending","running","settled","returning"]).some(message =>
        message.from.agentId === agentId || message.to.agentId === agentId) ||
      this.openCards(owner).some(card => card.agentId === agentId || card.desk === agentId) ||
      this.store.entriesByStatus<{agentId:string}>("connector_approvals",["pending"]).some(row => row.value.agentId === agentId);
  }
  private state(owner: string, agentId: string) {
    if (this.dismissed(agentId)) return "dismissed";
    const presence = this.port.presence(owner, agentId);
    if (!presence) return "no_environment";
    // A computer that is not connected is not working, whatever waits for it.
    if (presence.external && presence.state !== "ready") return presence.state;
    if (this.active.get(agentId)?.size || this.outstanding(owner, ["sending", "running"]).some(message => message.to.agentId === agentId)) return "working";
    return presence.state === "ready" ? "idle" : presence.state;
  }
  /** Name, duty and state of the owner's partners: what every turn in the owner conversation is shown. */
  summary(owner: string, includeDismissed: boolean) {
    return this.partners(owner).filter(agent => includeDismissed || !this.dismissed(agent.id))
      .map(agent => ({ id: agent.id, name: agent.name, duty: this.port.duty(agent.id) ?? null, status: this.state(owner, agent.id),
        ...(this.port.guards ? { guardFiles: this.port.guards.describe(agent.id, this.external(owner, agent.id)) } : {}),
        ...(this.external(owner, agent.id) ? { external: true } : {}) }));
  }
  private singleConversation(owner: string, agentId: string) {
    const presence = this.port.presence(owner, agentId);
    return presence?.external === true && !presence.partnerSessions;
  }
  private external(owner: string, agentId: string) { return this.port.presence(owner, agentId)?.external === true; }
  /** The owner's partners with their settings, activity and what waits at each: the roster, and the owner's list. */
  async list(owner: string, includeDismissed = true, only?: string) {
    const waiting = this.outstanding(owner, ["sending", "running"]);
    const approvals = this.store.entriesByStatus<{ agentId: string; desk?: unknown }>("connector_approvals", ["pending"]).map(entry => entry.value).filter(record => record.desk);
    const cards = this.openCards(owner);
    const recruits = new Map(this.store.entries<{ owner: string; agentId?: string; by: Party; at: string }>(RECRUITS)
      .map(entry => entry.value).filter(record => record.owner === owner && record.agentId).map(record => [record.agentId, record]));
    const names = new Map(this.partners(owner).map(agent => [agent.id, agent.name]));
    return Promise.all(this.summary(owner, includeDismissed).filter(p => !only || only === p.name).map(async partner => {
      const work = await this.port.sessions(owner, partner.id).catch(() => undefined);
      const settings = work?.defaultSettings() ?? {} as Record<string, unknown>;
      // Router runs the turns of an agent on the owner's computer without Mau's Host, so its open runs are read from Router.
      const busy = partner.external && partner.status === "idle" && work?.hasActiveRuns();
      const holder = this.port.environmentHolder(partner.id), recruit = recruits.get(partner.id);
      const dismissal = this.dismissed(partner.id);
      return { ...partner, ...(busy ? { status: "working" } : {}), kernel: this.port.kernel(partner.id) ?? null,
        permissionMode: partner.external ? null : this.port.permissionMode?.(partner.id) ?? "default",
        model: typeof settings.model === "string" ? settings.model : null, effort: this.level(partner.id, settings) ?? null,
        lastActivityAt: this.store.get<{ at: string }>(ACTIVITY, partner.id)?.at ?? null,
        waiting: { messages: waiting.filter(message => message.to.agentId === partner.id).length,
          approvals: approvals.filter(record => record.agentId === partner.id).length + cards.filter(card => card.agentId === partner.id).length },
        ...(holder !== partner.id ? { sharesEnvironmentOf: holder } : {}),
        ...(recruit ? { recruitedBy: { id: recruit.by.agentId, name: names.get(recruit.by.agentId) ?? recruit.by.name }, recruitedAt: recruit.at } : {}), ...(dismissal ? { dismissedAt: dismissal.at } : {}) };
    }));
  }
  /** Who the partners are, how each one is doing and what waits; with `options`, also available kernels, models, efforts and permissionModes. */
  private async roster(admission: RunAdmission, includeDismissed: boolean, options: boolean, name?: string) {
    const self = this.self(admission), owner = admission.owner, holder = this.port.environmentHolder(self.agentId);
    const outstanding = this.outstanding(owner, ["sending", "running", "settled", "returning"]);
    const mine = outstanding.filter(message => message.from.agentId === self.agentId);
    const cards = this.openCards(owner), asked = new Set(cards.map(card => card.messageId));
    const approvals = this.store.entriesByStatus<{ agentId: string; desk?: unknown }>("connector_approvals", ["pending"])
      .map(entry => entry.value).filter(record => record.desk);
    const detail = name && (await this.list(owner, includeDismissed, name))[0];
    const rows = this.summary(owner, includeDismissed).filter(p => p.id !== self.agentId && (!name || p.name === name));
    const partners = await Promise.all(rows.map(async ({ id, ...partner }) => {
      const files = partner.external && (await this.port.fileCapabilities?.(id) ?? fileCapabilities());
      const busy = !detail && partner.external && partner.status === "idle" &&
        (await this.port.sessions(owner, id).catch(() => undefined))?.hasActiveRuns();
      const messages = outstanding.filter(m => m.to.agentId === id && ["sending", "running"].includes(m.status)).length;
      const count = approvals.filter(a => a.agentId === id).length + cards.filter(c => c.agentId === id).length;
      return { ...partner, ...(busy && { status: "working" }), ...(detail && { status: detail.status, kernel: detail.kernel,
        model: detail.model, effort: detail.effort, permissionMode: detail.permissionMode, lastActivityAt: detail.lastActivityAt,
        recruitedBy: detail.recruitedBy?.name, recruitedAt: detail.recruitedAt, dismissedAt: detail.dismissedAt }),
        ...(messages || count ? { waiting: { messages, approvals: count } } : {}),
        ...(files ? { files: detail ? files : { send: files.send }, ...(!this.singleConversation(owner, id) && { partnerSessions: true }) }
          : { sharedWorkspace: !!holder && holder === this.port.environmentHolder(id) }) };
    }));
    return { partners,
      ...(mine.length && { waitingForReplies: mine.map(message => ({ messageId: message.id, to: message.to.name, sentAt: message.createdAt,
        state: message.status === "settled" || message.status === "returning" ? "answered, on its way to you"
          : asked.has(message.id) ? "waiting for the owner's approval" : "not answered yet" })) }),
      ...(mine.some(message => asked.has(message.id)) && { ownerApprovalNote: OWNER_APPROVAL }),
      ...(partners.some(partner => partner.external) && { externalNote: EXTERNAL_PARTNERS }),
      ...(options && { recruit: await this.recruitChoices(owner, self.agentId) }),
    };
  }
  /** The kernels, models and efforts a recruit of this partner may name. */
  private async recruitChoices(owner: string, agentId: string) {
    let options: ModelSettingsView | undefined;
    try { options = await this.port.models(owner, agentId); } catch { /* Listed as unavailable below. */ }
    const kernel = this.port.kernel(agentId), others = this.port.kernels(agentId).filter(name => name !== kernel);
    const permissionModes = await this.port.permissionModes?.(owner, agentId).catch(() => ({}));
    const choices = (view: ModelSettingsView | undefined) => ({
      models: view?.models.map(({ id, label, description, efforts, defaultEffort }) => ({ id, label, ...(description ? { description } : {}), efforts, ...(defaultEffort ? { defaultEffort } : {}) })) ?? [],
      efforts: view?.efforts ?? [] });
    // What the other kernels of the environment offer is read one after the other: each reading starts that kernel.
    const otherKernels: Array<Record<string, unknown>> = [];
    for (const name of others) {
      let view: ModelSettingsView | undefined;
      try { view = await this.port.kernelModels(owner, agentId, name); } catch { /* Listed as unavailable below. */ }
      otherKernels.push({ kernel: name, ...choices(view), default: { model: view?.defaultModel ?? "default", effort: "default" },
        ...(view && view.source !== "none" ? {} : { unavailable: "The model list of this kernel could not be read now. Recruit on it without model and effort, or call roster again later." }) });
    }
    return {
      kernels: kernel ? [kernel, ...others] : others,
      permissionModes: permissionModes ?? {},
      ...choices(options),
      yours: { kernel: kernel ?? null, model: options?.selection.model ?? options?.defaultModel ?? "default", effort: options?.selection.effort ?? "default" },
      ...(options && options.source !== "none" ? {} : { unavailable: "The model list could not be read now. Recruit without model and effort, or call roster again later." }),
      ...(otherKernels.length ? { otherKernels, otherKernelsNote: OTHER_KERNELS } : {}),
    };
  }
  private isDirectRecruit(owner: string, leaderId: string, targetId: string) {
    return this.store.entries<RecruitRecord>(RECRUITS).some(({ value }) =>
      value.owner === owner && value.agentId === targetId && value.by?.agentId === leaderId);
  }

  private async configure(admission: RunAdmission, target: Party, mode: PermissionMode) {
    const { owner, agentId: leaderId } = admission, targetId = target.agentId;
    if (!this.isDirectRecruit(owner, leaderId, targetId) || this.dismissed(leaderId) || this.dismissed(targetId) || this.external(owner, targetId))
      throw new PartnerError("partner_direct_recruit_required", { instruction: "Choose a managed partner whose recruitedBy is you." });
    await this.port.setPermissionMode(owner, targetId, mode);
    return { status: "configured", partner: { name: target.name, permissionMode: mode } };
  }
  private async recruit(admission: RunAdmission, turn: Turn, input: z.infer<typeof recruitInput>) {
    await this.origin(admission, turn);
    const owner = admission.owner, self = this.self(admission);
    const name = partnerName.safeParse(input.name);
    if (!name.success) throw new PartnerError("partner_name_invalid", { instruction: nameRule });
    const folded = name.data.toLowerCase();
    const existing = this.partners(owner).find(agent => agent.name.normalize().toLowerCase() === folded);
    // Router rejects a case-only collision. Don't leave a retry intent or restore a different spelling.
    if (existing && existing.name.normalize() !== name.data)
      throw new PartnerError("partner_name_taken", { partner: { name: existing.name, duty: this.port.duty(existing.id) ?? null } });
    const described = dutySchema.safeParse(input.duty);
    if (!described.success) throw new PartnerError("partner_duty_invalid", { instruction: "duty: one line of plain text, at most 200 characters, saying what the partner is responsible for." });
    const key = JSON.stringify([owner, name.data]);
    // Only unfinished recruits use a name as a retry key. Older completed records may still be here.
    const prior = this.store.get<RecruitRecord>(RECRUITS, key);
    const record = prior?.agentId ? undefined : prior;
    if (record && record.by?.agentId !== self.agentId) throw new PartnerError("partner_name_taken");
    // A dismissed partner comes back as it was: on its own kernel, whatever the recruit names.
    const returning = existing && this.dismissed(existing.id) && existing.id !== self.agentId ? existing : undefined;
    if (returning && this.external(owner, returning.id)) throw new PartnerError("partner_not_recruitable", { instruction:
      `"${returning.name}" is an agent on the owner's own computer that was dismissed. The owner connects such a partner; a recruit cannot bring it back. Tell the owner to restore it.` });
    if (returning && input.permissionMode !== undefined)
      throw new PartnerError("partners_invalid_input", { instruction: "Restore without permissionMode to keep the saved settings. Its direct recruiter can then use configure." });
    const selection = await this.selection(admission, input, returning?.id);
    let restored = false, agent: { id: string; name: string } | undefined = existing;
    if (returning) { this.store.delete(DISMISSALS, returning.id); restored = true; }
    else if (existing && record?.createdId !== existing.id) throw new PartnerError("partner_name_taken", {
      partner: { name: existing.name, duty: this.port.duty(existing.id) ?? null },
      instruction: existing.id === self.agentId ? "That is your own name. Choose another." : "A partner with this name exists. Send it a message, or choose another name." });
    else {
      const holder = this.port.environmentHolder(self.agentId);
      const requested = record ? record.permissionMode ?? "default" : recruitmentMode(this.store, owner, input.permissionMode);
      try { await this.port.assertShareable(owner, holder, selection.kernel, requested); }
      catch (error) {
        if (code(error, "") === "partner_permission_mode_unavailable") throw new PartnerError("partner_permission_mode_unavailable", {
          instruction: "The Host does not have this approval mode available. Choose default, or ask the owner to refresh the idle environment before retrying." });
        // The profile offers the kernel, but the environment's Host does not have its runtime available.
        if (code(error, "") === "environment_kernel_not_ready") throw new PartnerError("partner_kernel_not_available", { kernel: selection.kernel, reason: "kernel_runtime_unavailable",
          instruction: "This kernel is listed, but its runtime is not available in your environment now. Nothing was recruited. Recruit on another listed kernel, or tell the owner." });
        throw new PartnerError("partner_environment_unavailable", { reason: code(error, "environment_unavailable"), instruction: "A new partner runs in your environment, which cannot take one now. Tell the owner." });
      }
      // The intent is recorded first: a recruit that stopped half way is finished by repeating it.
      if (this.partners(owner).find(candidate => candidate.name.normalize().toLowerCase() === folded)?.id !== existing?.id || record?.createdId && record.createdId !== existing?.id)
        throw new PartnerError("partner_name_taken");
      const intent: RecruitRecord = record ?? { owner, name: name.data, by: { agentId: self.agentId, name: self.name }, at: iso(), permissionMode: requested };
      if (input.permissionMode && input.permissionMode !== (intent.permissionMode ?? "default"))
        throw new PartnerError("partners_invalid_input", { instruction: "Finish the original recruit with its original mode, then use configure." });
      if (intent.permissionMode !== undefined && intent.permissionMode !== "default" && turn.kind !== "owner") throw new PartnerError("partner_owner_conversation_required");
      this.store.transaction(() => {
        if (prior?.agentId) this.store.set(RECRUITS, recruitIdKey(owner, prior.agentId), prior);
        this.store.set(RECRUITS, key, intent);
      });
      try {
        const creating = this.port.create(owner, name.data);
        // Router reserves the ID before opening the runtime. Persist it even if opening later fails.
        const reserved = this.partners(owner).find(candidate => candidate.name.normalize() === name.data);
        if (reserved) this.store.set(RECRUITS, key, { ...intent, createdId: reserved.id });
        agent = await creating;
        intent.createdId = agent.id;
        this.store.set(RECRUITS, key, intent);
        await this.port.share(owner, agent.id, holder, described.data, selection.kernel, intent.permissionMode);
      } catch (error) {
        throw new PartnerError(code(error, "") === "agent_limit_reached" ? "partner_limit_reached" : "partner_recruit_failed", { reason: code(error, "recruit_failed"),
          instruction: "The partner was not recruited. Tell the owner; repeating the same recruit finishes one that stopped half way." });
      }
      const agentId = agent.id;
      this.store.transaction(() => {
        this.store.set(RECRUITS, recruitIdKey(owner, agentId), { owner, name: name.data, by: { agentId: self.agentId, name: self.name }, at: iso(), agentId });
        this.store.delete(RECRUITS, key);
      });
    }
    const partner = this.party(agent!);
    const settings = await this.applySelection(owner, partner.agentId,
      restored ? { ...(input.model !== undefined && selection.model ? { model: selection.model } : {}), ...(input.effort !== undefined && selection.effort ? { effort: selection.effort } : {}) }
        : { ...(selection.model ? { model: selection.model } : {}), ...(selection.effort ? { effort: selection.effort } : {}) }, restored);
    const kept = restored && partner.duty !== described.data, kernel = this.port.kernel(partner.agentId);
    const permissionMode = this.port.permissionMode?.(partner.agentId) ?? "default";
    return { status: restored ? "restored" : "recruited",
      partner: { name: partner.name, duty: partner.duty ?? null, kernel: kernel ?? null, permissionMode, model: settings.model ?? "default", effort: settings.effort ?? "default" },
      ...(kept ? { dutyKept: "This partner already had a duty, which cannot be changed. It is the one shown." } : {}),
      ...(restored && input.kernel !== undefined && input.kernel !== kernel ? { kernelKept: KERNEL_KEPT } : {}),
      ...(selection.dropped && !restored ? { effortNote: `Your effort "${selection.dropped}" is not offered for this model, so the partner uses the model's default.` } : {}),
      ...(restored ? { next: NEXT.restored(partner.name) } : {}) };
  }
  /**
   * kernel, model and effort of a recruit, and only values the roster lists. On the recruiter's kernel what is left
   * out is the recruiter's own. On another kernel of the environment nothing is carried over: what is left out is that
   * kernel's default. A partner that returns (`returning`) stays on its kernel and is checked against it.
   */
  private async selection(admission: RunAdmission, input: z.infer<typeof recruitInput>, returning?: string): Promise<{ kernel?: string; model?: string; effort?: string; dropped?: string }> {
    const own = this.port.kernel(admission.agentId), offered = this.port.kernels(admission.agentId);
    if (!returning && input.kernel !== undefined && !offered.includes(input.kernel)) throw new PartnerError("partner_kernel_not_available", { allowed: offered,
      instruction: "Use a kernel listed by roster, or leave kernel empty to use your own." });
    const kernel = returning ? this.port.kernel(returning) : input.kernel ?? own, inherits = kernel === own;
    let view: ModelSettingsView | undefined;
    try {
      view = returning && !inherits ? await this.port.models(admission.owner, returning)
        : inherits || !kernel ? await this.port.models(admission.owner, admission.agentId) : await this.port.kernelModels(admission.owner, admission.agentId, kernel);
    } catch { /* Refused below when a value was asked for. */ }
    if ((!view || view.source === "none") && (input.model !== undefined || input.effort !== undefined)) throw new PartnerError("partner_model_options_unavailable", {
      instruction: inherits ? "The model list cannot be read now, so model and effort cannot be checked. Recruit without them to use your own settings."
        : "The model list of this kernel cannot be read now, so model and effort cannot be checked. Recruit without them to use the kernel's default." });
    if (!view) return { ...(kernel ? { kernel } : {}) };
    if (input.model !== undefined && !view.models.some(option => option.id === input.model)) throw new PartnerError("partner_model_not_available", { allowed: view.models.map(option => option.id),
      instruction: inherits ? "Use a listed model id, or leave model empty to use your own." : "Use a model id listed for this kernel, or leave model empty to use the kernel's default." });
    const model = input.model ?? (inherits ? view.selection.model : undefined);
    const efforts = view.models.find(option => option.id === (model ?? view.defaultModel))?.efforts ?? view.efforts;
    if (input.effort !== undefined && !efforts.includes(input.effort)) throw new PartnerError("partner_effort_not_available", { allowed: efforts,
      instruction: "Use an effort listed for the model, or leave effort empty." });
    const inherited = inherits ? view.selection.effort : undefined, effort = input.effort ?? (inherited && efforts.includes(inherited) ? inherited : undefined);
    return { ...(kernel ? { kernel } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(input.effort === undefined && inherited && !effort ? { dropped: inherited } : {}) };
  }
  /** A partner's level among its default settings, under the name its kernel's Host gives that setting. */
  private level(agentId: string, settings: Record<string, unknown>) {
    const value = settings[this.port.effortSetting?.(agentId) ?? "effort"];
    return typeof value === "string" ? value : undefined;
  }
  /** A new partner starts with the selection; a restored one keeps its own settings unless values were given. */
  private async applySelection(owner: string, agentId: string, selection: { model?: string; effort?: string }, restored: boolean) {
    try {
      const work = await this.port.sessions(owner, agentId);
      const key = this.port.effortSetting?.(agentId) ?? "effort", prior = work.defaultSettings();
      const { model: priorModel, effort: _effort, [key]: _level, ...rest } = prior, priorEffort = this.level(agentId, prior);
      const model = selection.model ?? (restored && typeof priorModel === "string" ? priorModel : undefined);
      const effort = selection.effort ?? (restored ? priorEffort : undefined);
      if (model !== priorModel || effort !== priorEffort) work.setDefaultSettings({ ...rest, ...(model ? { model } : {}), ...(effort ? { [key]: effort } : {}) });
      return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
    } catch (error) {
      throw new PartnerError("partner_settings_not_applied", { reason: code(error, "settings_unavailable"),
        instruction: "The partner exists, but its model settings could not be set, so it is not ready for work. Tell the owner; do not send it messages yet." });
    }
  }
  private async dismiss(admission: RunAdmission, turn: Turn, name: string) {
    if (turn.kind !== "owner") throw new PartnerError("partner_owner_turn_required", { instruction: "A partner is dismissed only in a turn the owner started. Ask the owner first." });
    await this.ownerConversation(admission, true);
    const partners = this.partners(admission.owner), found = partners.find(agent => agent.name.normalize() === name);
    if (!name || !found) throw new PartnerError("partner_not_found", { instruction: missingPartner, partners: partners.filter(agent => agent.id !== admission.agentId).map(agent => agent.name) });
    if (!this.permitted(admission, found.id, found.name)) throw new PartnerError("partner_tool_not_authorized");
    if (found.id === admission.agentId) throw new PartnerError("partner_is_self", { instruction: "A partner cannot dismiss itself." });
    await this.archive(admission.owner, found.id, this.self(admission).name);
    return { status: "dismissed", name: found.name };
  }
  /** Dismiss: archive. The partner keeps everything and is hidden from the roster; `restore` or a recruit of its name brings it back. */
  async archive(owner: string, agentId: string, by: string) {
    if (!this.partners(owner).some(agent => agent.id === agentId)) throw new PartnerError("partner_not_found");
    if (!this.dismissed(agentId)) this.store.set(DISMISSALS, agentId, { owner, at: iso(), by });
    await this.port.dismissed(owner, agentId);
  }
  restore(owner: string, agentId: string) {
    if (!this.partners(owner).some(agent => agent.id === agentId)) throw new PartnerError("partner_not_found");
    this.store.delete(DISMISSALS, agentId);
  }
  private checkText(text: string) {
    if (!text.trim()) throw new PartnerError("partner_message_empty", { instruction: "Write the request in note when there are no owner words to forward." });
  }
  private async message(admission: RunAdmission, turn: Turn, input: z.infer<typeof messageInput>, callId: string, legacyText: boolean, runId?: string) {
    const { origin, words, context, files, supplements } = await this.currentInput(admission, turn);
    const to = this.recipient(admission, input.to);
    const external = this.external(admission.owner, to.agentId);
    const forwardOwner = input.forwardOwner ?? !external;
    const ownerAsked = forwardOwner ? words : undefined;
    const attachments = [...(forwardOwner && !external ? files.map(attachmentId => ({ attachmentId })) : []), ...input.attachments ?? []];
    const updates = forwardOwner && !external ? supplements : [];
    if (external && !ownerAsked && !input.note?.trim() && !attachments.length) throw new PartnerError("partner_message_empty", {
      instruction: "Write the sanitized question and necessary background in note. The owner's words are not sent automatically." });
    const intent: Intent = ownerAsked || updates.length ? "relay" : "ask";
    // Older sessions may still copy the request into text. Keep the owner's original formatting once.
    const text = input.note?.trim() && input.note.trim() !== ownerAsked?.trim() ? input.note : "";
    if (!ownerAsked && !updates.length && !attachments.length) this.checkText(text);
    return this.send(admission, turn, origin, callId, to, intent, text, { legacyText, context, session: input.session, title: input.title, ownerAsked, supplements: updates, files: attachments, runId });
  }
  /** What a thread takes along from where it was opened, within the size a first turn may have: the latest rounds, each text cut where it is too long. */
  private quoted(rounds: Array<{ by: string; text: string }>, asked: string) {
    const quotes = rounds.filter(round => round.text.trim()).map(round => ({ by: round.by, text: round.text.trim() }));
    return quotes;
  }
  private threadId({ owner, agentId, reference }: Pick<RunAdmission, "owner" | "agentId" | "reference">) {
    return "ps-" + digest([owner, agentId, reference, "own"]).slice(0, 32);
  }

  /** Reserve the transfer while the tool is running. The source still has an unpaired tool call here. */
  private async openOwn(admission: RunAdmission, turn: Turn, input: z.infer<typeof openingInput>, intent: Transfer["intent"] = { kind: "task" }) {
    const place = new PartnerError("partner_thread_not_available", { instruction: THREAD_REFUSED.place });
    const title = titleOf(input.title ?? "");
    if (!title) throw new PartnerError("threads_invalid_input", { instruction: THREAD_REFUSED.title });
    if (turn.kind !== "owner") throw place;
    const { origin, core, asked } = await this.ownerConversation(admission).catch(() => { throw place; });
    if (asked === undefined || (!asked.trim() && !turnFacts(core, origin.taskId).files.length)) throw place;
    const { owner, agentId } = admission, self = this.self(admission);
    const id = this.threadId(admission), source = core.ledger.contextFor(origin.sessionId);
    const context = input.context ?? (input.quote ? "quote" : "fresh");
    const count = context === "fresh" ? 0 : input.quote ?? (context === "quote" ? 1 : 0);
    const quotes = !count ? [] : this.quoted((this.port.rounds?.(owner, agentId, source, count) ?? [])
      .flatMap(round => [{ by: round.by, text: round.asked }, ...(round.note ? [{ by: round.noteBy!, text: round.note }] : []), { by: "you", text: round.answered }]), asked);
    // These ACP adapters share the source's live tool connection across native
    // forks. A fresh thread keeps both conversations usable at the same time.
    const kernel = this.port.kernel(agentId);
    const plan: Transfer = { title, source, parent: this.anchor(owner, agentId, source), asked: intent.kind === "discussion" ? intent.plan.messages[0]!.ownerAsked! : asked, quotes, intent, by: { id: agentId, name: self.name },
      ...(input.progress?.trim() ? { progress: input.progress.trim() } : {}),
      status: context === "fork" && kernelProfile(kernel).independentFork ? "waiting" : "quoted" };
    const inserted = this.store.insert(TRANSFERS, id, plan);
    if (!inserted && intent.kind === "discussion") await this.releaseRound(intent.plan);
    const saved = this.store.get<Transfer>(TRANSFERS, id)!;
    if ((saved.intent?.kind ?? "task") !== intent.kind) throw new PartnerError("thread_handoff_reserved");
    return { status: "opened", session: id, title: saved.title,
      ...(count ? { quotedRounds: saved.quotes.filter(q => q.by === "you").length } : {}), next: THREAD_OPENED };
  }

  private readonly transferring = new Map<string, Promise<void>>();
  /** Host has closed the run, but Router hasn't released the source for its next input yet. */
  async finishThread(admission: RunAdmission, completed: boolean) {
    const id = this.threadId(admission);
    const active = this.transferring.get(id);
    if (active) return active;
    const plan = this.store.get<Transfer>(TRANSFERS, id);
    if (!plan) return;
    if (!completed) {
      if (plan.intent?.kind === "discussion") await this.releaseRound(plan.intent.plan);
      this.store.delete(TRANSFERS, id);
      return;
    }
    const promise = this.transfer(admission, id, plan).finally(() => this.transferring.delete(id));
    this.transferring.set(id, promise);
    return promise;
  }

  private async transfer(admission: RunAdmission, id: string, plan: Transfer) {
    const { owner, agentId } = admission, { title, source, by, quotes, asked, progress } = plan;
    const work = await this.port.sessions(owner, agentId);
    const eventId = "po-" + digest([owner, agentId, id, "open"]).slice(0, 32);
    const core = (await this.port.conversations(agentId))!, ledger = core.ledger;
    const main = sessionOf(source), taskId = work.lookup(admission.reference)?.taskId ?? admission.reference;
    const { supplements, attachmentSource } = turnFacts(core, taskId);
    const request = [asked, ...supplements].join("\n");
    const round = plan.intent?.kind === "discussion" ? plan.intent.plan : undefined;
    const sourceEventId = ledger.turn(taskId)?.originEventId ?? null;
    let roundOpening: Parameters<WorkSessions["openTranscript"]>[0] | undefined;
    try {
      // The tool reserved an intent only. Check policy again after the source turn ends,
      // then validate the current roster and quota before creating any native binding.
      if (round) {
        await this.checkRound(admission, round);
        if (!this.roundReservations(admission, round)) {
          await this.releaseRound(round);
          this.store.delete(TRANSFERS, id);
          return;
        }
      }
      if (!work.lookup(eventId)) {
        // Host fork is not retry-idempotent. After interruption trust only a confirmed Router binding.
        if (plan.status === "forking") {
          if (work.getSession(id).parentSessionId !== source) throw new Error("thread_fork_unconfirmed");
          plan.status = "forked";
        }
        if (plan.status === "waiting") {
          if (ledger.contextFor(main) !== source) throw new Error("thread_source_changed");
          this.store.set(TRANSFERS, id, { ...plan, status: "forking" });
          try {
            await work.fork(source, id);
            plan.status = "forked";
          } catch (error) {
            if (!(error instanceof WorkError && NO_FORK.has(error.message))) throw error;
            plan.status = "quoted";
          }
          this.store.set(TRANSFERS, id, plan);
        }
        const note = progress ? "\nProgress from the same agent (verify before repeating any action): " + progress : "";
        let input = plan.status === "forked"
          ? "You are now in the task thread " + JSON.stringify(title) + ". Continue the owner's task from the inherited conversation, including corrections and tool results. The handoff is complete. Do not reopen it or resubmit completed work. Report here." + note
          : threadOpening({ title, source, by: "you", quotes, asked: request }) + note;
        const opening = { by, source, quotes, asked, ...(supplements.length && { supplements }), sourceEventId };
        if (round) {
          // The leader's first turn is the complete round. Never forward its
          // inherited context, opening quotes or in-flight updates to peers.
          // The ledger opening is written after the asynchronous guards, just before registration.
          roundOpening = { sessionId: id, eventId, text: request, display: { threadOpening: opening } };
        } else await work.submit({ eventId, sessionId: id, input, ...threadFiles(work, undefined, attachmentSource), display: { threadOpening: opening },
          admission: { ...admission, reference: eventId } });
      }
      const register = () => {
        this.sessions.open({ id, owner, agentId, title, startedBy: { agentId, name: by.name }, sourceEventId, ...(plan.parent && { parent: plan.parent }) });
        this.sessions.said(id, request);
      };
      if (round) {
        const hostContext = plan.status === "quoted" ? { source, quotes, supplements } : { supplements };
        await this.commitRound(admission, round, () => {
          if (roundOpening) work.openTranscript(roundOpening);
          register();
          if (plan.status === "quoted" || supplements.length)
            this.store.set("discussion_leader_context", round.id, { status: "stored", createdAt: iso(), hostContext });
        });
      } else this.store.transaction(register);
    } catch (error) {
      if (round) await this.releaseRound(round);
      report("thread_transfer_failed", error);
      work.deliver({ eventId: eventId + "-failure", targetSessionId: main,
        text: "话题「" + title + "」未能确认交接，请核对已有任务状态。系统没有重复发起任务。", connectionId: "web" });
    }
    this.store.delete(TRANSFERS, id);
  }

  /** Forward only the owner's current web message to their own thread. Never steer another partner's run. */
  private async threadUpdate(admission: RunAdmission, turn: Turn, action: "status" | "steer", id: string) {
    if (turn.kind !== "owner") throw new PartnerError("partner_thread_not_available");
    const { origin, core, asked: text } = await this.ownerConversation(admission);
    if (text === undefined) throw new PartnerError("partner_thread_not_available");
    const { owner, agentId } = admission, session = sessionOf(id);
    const target = this.sessions.get(session);
    if (!target || target.owner !== owner || target.agentId !== agentId || (target.startedBy.agentId && target.startedBy.agentId !== agentId))
      throw new PartnerError("partner_session_not_found");
    const { ledger } = core;
    const context = ledger.contextFor(session);
    if (id !== session && id !== context) throw new PartnerError("partner_session_closed", { continuedIn: context });
    const turns = ledger.busy(session).activeTurns.map(id => ledger.turn(id)!);
    const running = turns.find(t => t.state === "running" || t.state === "waiting");
    if (action === "status") {
      const latest = ledger.events(session, { latest: true, limit: 40 }).reverse().find(event => event.role === "assistant" && typeof event.body.text === "string");
      const waiting = this.outstanding(owner, ["sending", "running", "settled", "returning"])
        .some(m => m.from.agentId === agentId && sessionOf(m.origin.sessionId) === session);
      return { session, title: target.title, status: running?.state ?? (turns.length ? "queued" : waiting ? "waiting" : "idle"),
        ...(latest ? { latest: shortened(String(latest.body.text), 1200).text } : {}) };
    }
    const { attachmentSource, supplements } = turnFacts(core, origin.taskId);
    const forwarded = { source: ledger.contextFor(origin.sessionId), supplements };
    if (!text.trim() && !attachmentSource && !supplements.length) throw new PartnerError("partner_message_empty");
    const key = "forward-" + digest([agentId, admission.reference, session]).slice(0, 32);
    const prior = this.store.get<{ session: string; status: string }>(FORWARDS, key);
    if (prior) return prior;
    const remember = (status: string) => {
      const result = { session, status };
      this.store.set(FORWARDS, key, result);
      return result;
    };
    remember("unconfirmed");
    // Kernel steering safety is enforced by Host capability negotiation (`_meta.steering.supported`), never hardcoded here.
    if (running && this.port.steerThread) {
      try {
        const outcome = await this.port.steerThread(owner, agentId, session, running.turnId, text, key, forwarded, attachmentSource);
        if (outcome === "accepted" || outcome === "queued") {
          this.sessions.said(session, text);
          return remember(outcome === "queued" ? "queued" : "steered");
        }
      } catch (error) {
        if (error instanceof OutboundBlockedError) {
          this.store.delete(FORWARDS, key);
          throw new PartnerError(error.code, { status: "blocked", code: error.code });
        }
        if (!(error instanceof WorkError && error.message === "turn_not_running")) return remember("unconfirmed");
      }
    }
    const eventId = "po-" + digest([owner, agentId, session, key]).slice(0, 32);
    const work = await this.port.sessions(owner, agentId);
    await work.submit({ eventId, sessionId: session, input: text, display: { forwarded }, ...threadFiles(work, undefined, attachmentSource), admission: { ...admission, reference: eventId } });
    this.sessions.said(session, text);
    return remember("queued");
  }
  /** A partner names the thread its turn runs in: the owner finds a thread by its title. */
  private async rename(admission: RunAdmission, turn: Turn, name: string) {
    const title = titleOf(name);
    if (!title) throw new PartnerError("threads_invalid_input", { instruction: THREAD_REFUSED.title });
    const session = turn.kind === "message" ? (turn.message.sessionId ? this.sessions.get(turn.message.sessionId) : undefined)
      : turn.kind === "return" ? this.sessions.get(sessionOf(turn.batch.origin.sessionId))
      : turn.kind === "owner" ? this.sessions.get((await this.ownerConversation(admission, true)).origin.sessionId) : undefined;
    if (!session || session.owner !== admission.owner || session.agentId !== admission.agentId) throw new PartnerError("partner_session_not_available", { instruction: THREAD_REFUSED.rename });
    return { status: "renamed", session: session.id, title: this.sessions.rename(session.id, title)!.title };
  }
  /**
   * The session of the recipient a message runs in: the one it names, when the sender opened it, or a new one. `undefined`: the recipient's conversation with the owner (an agent on the owner's
   * computer).
   */
  private place(owner: string, from: Party, to: Party, into: { session?: string | undefined; title?: string | undefined }): { existing?: PartnerSession; title?: string } | undefined {
    const named = into.session !== undefined || into.title !== undefined;
    if (this.singleConversation(owner, to.agentId)) { if (named) throw new PartnerError("partner_session_not_available", { instruction: SESSION_REFUSED.external }); return undefined; }
    if (into.session === undefined) return { ...(into.title?.trim() ? { title: titleOf(into.title) } : {}) };
    const existing = this.sessions.get(sessionOf(into.session));
    if (!existing || existing.owner !== owner || existing.agentId !== to.agentId || existing.startedBy.agentId !== from.agentId)
      throw new PartnerError("partner_session_not_found", { instruction: SESSION_REFUSED.notFound });
    return { existing };
  }
  /** One tool call reserves one complete round. A retry of the same turn cannot start another. */
  private async discuss(admission: RunAdmission, turn: Turn, input: z.infer<typeof discussInput>, runId?: string) {
    // Hosts choose the participants, not the question or the issues peers should address.
    const start = "participants" in input ? input : undefined;
    const discussionId = "discussionId" in input ? input.discussionId : undefined;
    if (start && turn.kind !== "owner" && turn.kind !== "schedule") throw new PartnerError("partners_invalid_input");
    if (start?.materials?.some(ref => !/^(?:https?:\/\/[^\s/]+|(?:~|\.{0,2})\/\S)[^\p{Cc}\p{Zl}\p{Zp}]*$/u.test(ref)))
      throw new PartnerError("partners_invalid_input", { instruction: "Each material must be a file path starting with /, ./, ../, ~/ or an HTTP(S) URL." });
    const { owner, agentId, reference } = admission, { origin, words, files } = await this.currentInput(admission, turn);
    const background = start?.materials?.join("\n") || undefined;
    if (background && Buffer.byteLength(JSON.stringify(background)) > 4000) throw new PartnerError("partner_background_too_large");
    const id = discussionId ?? `pd-${digest([owner, agentId, reference]).slice(0, 32)}`;
    const current = this.sessions.get(sessionOf(origin.sessionId));
    const handoff = !origin.scheduleId && !current && origin.connectionId === "web" && !!start;
    const sessionId = handoff ? this.threadId(admission) : current?.id ?? origin.sessionId;
    const receipt = (d: NonNullable<PartnerMessage["discussion"]>) => ({
      status: handoff ? "reserved" : "sent", discussionId: id, session: sessionId, round: d.round,
      next: handoff ? THREAD_OPENED : "End your turn now. All replies or timeouts arrive together in this discussion. Do not poll or send again.",
    });
    const last = this.latestRound(admission, id, sessionId);
    const prior = last?.discussion;
    if (last?.origin.scheduleId !== origin.scheduleId && last) throw new PartnerError("discussion_not_found");
    if (prior?.reference === reference) return receipt(prior);
    if (discussionId && !prior) throw new PartnerError("discussion_not_found");
    if (prior && prior.round >= (origin.scheduleId ? SCHEDULE_DISCUSSION_LIMIT : DISCUSSION_LIMIT)) throw new PartnerError("discussion_limit", { instruction: "Summarize the discussion now." });
    if (prior && turn.kind === "return" && !prior.members.includes(turn.batch.messageIds[0]!))
      throw new PartnerError("discussion_wrong_round");
    const previous = (prior?.members ?? []).map(key => {
      const member = this.store.get<PartnerMessage>(MESSAGES, key);
      if (!member) throw new PartnerError("discussion_expired");
      if (!member.result || !(member.status === "returned" ||
        (turn.kind === "return" && member.status === "returning" && member.delivery?.batchId === turn.batch.id)))
        throw new PartnerError("discussion_pending", { instruction: "Wait for the complete round." });
      return member;
    });
    const asked = last?.ownerAsked && words ? last.ownerAsked + "\n\n用户补充\n" + words : last?.ownerAsked ?? words;
    if (!asked) throw new PartnerError("partner_message_empty");
    const title = titleOf(start?.title || current?.title || asked) || "Discussion";
    const recipients = prior ? previous.map(m => {
      const agent = this.partners(owner).find(agent => agent.id === m.to.agentId);
      if (!agent) throw new PartnerError("partner_not_found");
      return this.recipient(admission, agent.name.normalize());
    }) : start!.participants.map(name => this.recipient(admission, name));
    if (new Set(recipients.map(p => p.agentId)).size !== recipients.length)
      throw new PartnerError("partners_invalid_input", { instruction: "Choose distinct partners." });
    const round = (prior?.round ?? 0) + 1;
    const prepared = recipients.map((to, i) => {
      const text = discussionText(asked, background, previous, to.agentId);
      return this.prepare(admission, turn, { ...origin, sessionId }, id + "/" + round + "/" + i, to, "relay", text,
        previous[i] ? { session: previous[i].sessionId } : { title }, asked);
    });
    const discussion = { id, round, members: prepared.map(p => p.message.id), reference, ...(background ? { background } : {}) };
    const plan: RoundPlan = { id, sessionId, reference, title, round, external: recipients.map(to => this.external(owner, to.agentId)), previous: prior?.members ?? [],
      messages: prepared.map(({ message }) => ({ ...message, discussion, grants: { ...message.grants, write: false } })) };
    const attachments = [...(plan.external.some(Boolean) ? [] : files.map(attachmentId => ({ attachmentId }))), ...start?.attachments ?? []];
    try {
      // The source run is still live here. A handoff commits only after the leader's turn ends.
      if (attachments.length) for (const message of plan.messages) await this.stage(message, runId, attachments);
      await this.checkRound(admission, plan);
      if (handoff) {
        await this.openOwn(admission, turn, { title, context: "fork", quote: QUOTED_ROUNDS }, { kind: "discussion", plan });
      } else await this.commitRound(admission, plan);
    } catch (error) {
      await this.releaseRound(plan);
      throw error;
    }
    return receipt(discussion);
  }

  private latestRound({ owner, agentId }: RunAdmission, id: string, sessionId: string) {
    return this.store.newest<PartnerMessage>(MESSAGES, [{ members: ["discussion.id"], value: id },
      { members: ["owner"], value: owner }, { members: ["from.agentId"], value: agentId },
      { members: ["origin.sessionId"], value: sessionId }], 1)[0]?.value;
  }

  private async checkRound(admission: RunAdmission, plan: RoundPlan) {
    if (!this.port.guards) return;
    const checks = await Promise.allSettled(plan.messages.map(m => this.preflight(m, admission)));
    for (const result of checks) if (result.status === "rejected") throw result.reason;
  }

  /** Read-only checks, repeated in the reservation transaction because fork yields to other turns. */
  private roundReservations(admission: RunAdmission, plan: RoundPlan) {
    const { owner, agentId } = admission;
    const { messages, sessionId, id, reference, previous, round } = plan;
    const prior = this.latestRound(admission, id, sessionId)?.discussion;
    if (prior?.reference === reference) return undefined;
    if ((prior?.round ?? 0) + 1 !== round || digest(prior?.members ?? []) !== digest(previous))
      throw new PartnerError("discussion_wrong_round");
    return messages.map((message, i) => {
      const to = this.recipient(admission, message.to.name.normalize());
      if (to.agentId !== message.to.agentId || this.external(owner, to.agentId) !== plan.external[i] || !this.port.presence(owner, to.agentId)?.reachable)
        throw new PartnerError("partner_unavailable");
      const priorMember = previous[i] && this.store.get<PartnerMessage>(MESSAGES, previous[i]!);
      if (previous.length && (!priorMember || priorMember.to.agentId !== to.agentId ||
        !["returned", "returning"].includes(priorMember.status))) throw new PartnerError("discussion_wrong_round");
      const place = this.place(owner, message.from, to, previous.length ? { session: message.sessionId } : { title: plan.title });
      if (!!message.sessionId !== !!place || this.store.get(MESSAGES, message.id)) throw new PartnerError("discussion_conflict");
      return { message, place };
    });
  }

  private async commitRound(admission: RunAdmission, plan: RoundPlan, register?: () => void) {
    const won = this.store.transaction(() => {
      const reservations = this.roundReservations(admission, plan);
      if (!reservations) return false;
      register?.();
      for (const reservation of reservations) {
        reservation.message.createdAt = iso();
        this.reserve(reservation);
      }
      return true;
    });
    if (!won) return this.releaseRound(plan);
    await Promise.all(plan.messages.map(async message => {
      try { await this.submit(message); }
      catch (error) { this.retrySubmission(message, error); }
    }));
  }
  private readonly refusals = new Map<string, number>();
  private outboundBody(message: PartnerMessage) {
    const text = forwardedText(message);
    const input = JSON.stringify(message.discussion ? { message: text } :
      this.external(message.owner, message.to.agentId) ? externalIncoming(message) : incoming(message));
    return { input, text };
  }
  private async preflight(message: PartnerMessage, admission: RunAdmission) {
    const target = { owner: message.owner, agentId: message.to.agentId, external: this.external(message.owner, message.to.agentId) };
    const files = this.port.guards?.describe(target.agentId, target.external);
    if (!files) return;
    if (!target.external) throw new PartnerError("guard_requires_linked_host");
    const guard = this.port.guards!.factory(target);
    if (!guard) throw new PartnerError("guard_unavailable");
    const key = digest([admission.owner, admission.agentId, admission.reference, target.agentId]);
    const limit = () => new PartnerError("outbound_limit", { status: "blocked", code: "policy_block",
      to: message.to.name, reason: "Three consecutive policy refusals.", hint: "Stop and tell the owner.",
      ...(files?.length ? { rulesFile: files } : {}),
      instruction: "Three refusals for this target in this turn. Stop sending and tell the owner. Nothing was queued." });
    if ((this.refusals.get(key) ?? 0) >= 3) throw limit();
    try {
      await preflightMessage(guard, { input: this.outboundBody(message).input, json: true,
        sender: { kind: "agent", id: message.from.agentId, name: message.from.name },
        admission: { ...target, reference: message.id, kind: "delegation" } });
      this.refusals.delete(key);
    } catch (error) {
      const blocked = error instanceof OutboundBlockedError && error.code === "policy_block";
      if (blocked) {
        const count = (this.refusals.get(key) ?? 0) + 1;
        this.refusals.set(key, count);
        if (this.refusals.size > 4096) this.refusals.delete(this.refusals.keys().next().value!);
        if (count >= 3) throw limit();
      }
      // Never quote the command's free-form output, even when it claims to be safe.
      const code = blocked ? "policy_block" : "guard_unavailable";
      const hint = !blocked ? "Stop. Ask the owner to check the guard installation. Do not rewrite or retry."
        : message.discussion ? "Nothing was queued. Review the original question, materials and previous answers. Ask the owner to narrow the discussion."
        : message.ownerAsked ? "Nothing was queued. Set forwardOwner to false and write the sanitized question in note."
        : "Remove sensitive details from the question in note. Nothing was queued.";
      throw new PartnerError(code, { status: "blocked", code, to: message.to.name,
        reason: blocked ? "Outbound policy rejected this content." : "The outbound check could not complete.",
        hint, ...(files?.length ? { rulesFile: files } : {}), instruction: hint });
    }
  }
  /** Only this attempt's uncommitted copies can be discarded, even if a retry won the same reservation. */
  private async releaseFiles(message: PartnerMessage) {
    const ids = message.delegatedAttachments;
    if (!ids?.length) return;
    const saved = this.store.get<PartnerMessage>(MESSAGES, message.id);
    const pending = ids.filter(id => !saved?.delegatedAttachments?.includes(id));
    if (!pending.length) return;
    try { (await this.port.sessions(message.owner, message.to.agentId)).discardDelegation(message.id, pending); }
    catch (error) { report("partner_file_cleanup_failed", error); }
  }
  private async releaseRound(plan: RoundPlan) {
    for (const message of plan.messages) await this.releaseFiles(message);
  }
  private async stage(message: PartnerMessage, runId: string | undefined, files: z.infer<typeof fileInput>[]) {
    const { owner, from, to, id } = message;
    if (!runId) throw new PartnerError("attachment_export_denied");
    const caps = this.external(owner, to.agentId) ? await this.port.fileCapabilities?.(to.agentId) ?? fileCapabilities() : undefined;
    if (caps && !caps.send) throw new PartnerError("file_send_disabled", { status: "blocked", code: "file_send_disabled" });
    const ids: string[] = [];
    message.delegatedAttachments = ids;
    try {
      const source = await this.port.sessions(owner, from.agentId), target = await this.port.sessions(owner, to.agentId);
      const seen = new Set<string>(), content = new Set<string>();
      for (const file of files) {
        const key = "path" in file ? "path:" + file.path : file.attachmentId;
        if (seen.has(key)) continue;
        seen.add(key);
        const staged = "path" in file
          ? await source.stageFile(runId, file.path, fileType(file.path), target, id)
          : source.shareAttachment(runId, file.attachmentId, target, id);
        const identity = JSON.stringify([staged.name, staged.sha256]);
        if (content.has(identity)) target.discardDelegation(id, [staged.attachmentId]);
        else { content.add(identity); ids.push(staged.attachmentId); }
      }
      const metadata = await target.preflightDelegation(id, ids);
      if (!message.text.trim() && !message.ownerAsked && !message.supplements?.length) {
        message.requestedTitle ??= titleOf(metadata[0]!.name);
        message.text = "附件：" + metadata.map(f => f.name).join("、");
      }
    } catch (error) {
      const reason = error instanceof OutboundBlockedError ? error.rule ?? error.code : code(error, "attachment_export_denied");
      throw new PartnerError({ upstream: reason }, { status: "blocked", code: reason });
    }
  }
  private async send(admission: RunAdmission, turn: Turn, origin: Origin, callId: string, to: Party, intent: Intent, text: string,
    into: { legacyText: boolean; context: string; session?: string | undefined; title?: string | undefined; ownerAsked?: string | undefined; supplements: string[]; files: z.infer<typeof fileInput>[]; runId?: string | undefined }) {
    const source = this.readableSource(admission.owner, admission.agentId, into.context);
    const prepared = this.prepare(admission, turn, origin, callId, to, intent, text, into, into.ownerAsked, source?.sessionId);
    if (into.legacyText) prepared.message.legacyText = true;
    if (source && prepared.message.sourceSession && source.sessionId !== into.context) {
      if (source.toTurn) prepared.message.sourceTurn = source.toTurn;
      else prepared.message.sourceAt = source.at;
    }
    if (into.supplements.length) prepared.message.supplements = into.supplements;
    const saved = this.store.get<PartnerMessage>(MESSAGES, prepared.message.id);
    if (saved) return this.receipt(saved);
    let message: PartnerMessage;
    try {
      if (into.files.length) await this.stage(prepared.message, into.runId, into.files);
      if (this.port.guards) await this.preflight(prepared.message, admission);
      message = this.store.transaction(() => this.reserve(prepared));
    } finally { await this.releaseFiles(prepared.message); }
    if (message !== prepared.message) return this.receipt(message);
    try { await this.submit(message); }
    catch (error) {
      if (!(error instanceof WorkError) || error.status >= 500 || error.status === 429) {
        this.retrySubmission(message, error);
        return this.receipt(message);
      }
      const reason = code(error, "partner_unavailable");
      this.transition(message.id, ["sending"], current => ({ ...current, status: "collected", delivery: { attempts: 0, nextAttemptAt: iso(), via: "call", reason },
        result: { status: "rejected", answer: "", error: reason, settledAt: iso(), durationMs: 0 } }));
      throw new PartnerError("partner_message_not_sent", { reason, instruction: `The message did not reach "${to.name}" and nothing will come back for it. Tell the owner, or try again later.` });
    }
    return this.receipt(this.store.get<PartnerMessage>(MESSAGES, message.id)!);
  }
  private prepare(admission: RunAdmission, turn: Turn, origin: Origin, callId: string, to: Party, intent: Intent, text: string,
    into: { session?: string | undefined; title?: string | undefined }, ownerAsked: string | undefined, source?: string) {
    const owner = admission.owner, from = this.self(admission);
    if (origin.chain >= CHAIN_LIMIT) throw new PartnerError("partner_chain_limit", { instruction:
      "Too many rounds of messages have followed one request of the owner. Tell the owner where things stand and wait for the owner's next message." });
    const presence = this.port.presence(owner, to.agentId);
    if (presence?.external && !presence.reachable) throw new PartnerError("partner_unavailable", { device: presence.state,
      instruction: `"${to.name}" is an agent on the owner's own computer, and no computer is paired with it now. Nothing was sent. Tell the owner to pair it again.` });
    if (!presence?.reachable) throw new PartnerError("partner_unavailable", { environment: presence?.state ?? "none",
      instruction: `"${to.name}" cannot be woken by a message now: its environment is ${presence?.state ?? "missing"}. Nothing was sent. Tell the owner.` });
    const sender = this.authorization(admission, turn), grants = sender;
    const id = `pm-${digest([owner, from.agentId, admission.reference, callId]).slice(0, 32)}`;
    const place = this.place(owner, from, to, into), sessionId = place && (place.existing?.id ?? `ps-${digest([owner, to.agentId, id]).slice(0, 32)}`);
    const sourceSession = !presence.external ? source : undefined;
    const message: PartnerMessage = { id, owner, from, to, intent, text, status: "sending", createdAt: iso(), origin, sender, grants,
      ...(place?.title && { requestedTitle: place.title }), ...(sourceSession ? { sourceSession } : {}), ...(ownerAsked ? { ownerAsked } : {}),
      ...(sessionId ? { sessionId } : {}) };
    return { message, place };
  }
  private messageTitle(message: PartnerMessage) {
    return message.requestedTitle || titleOf(message.ownerAsked || message.supplements?.[0] || message.text) || "附件";
  }
  private reserve({ message, place }: ReturnType<Partners["prepare"]>) {
    const { id, owner, sessionId, origin, from, to } = message;
    if (!this.store.insert(MESSAGES, id, message)) return this.store.get<PartnerMessage>(MESSAGES, id)!;
    // Count successful reservations, including already returned messages. Retries above consume no slot.
    const turn = this.store.newest(MESSAGES, [{ members: ["owner"], value: owner }, { members: ["from.agentId"], value: from.agentId },
      { members: ["origin.taskId"], value: origin.taskId }], MESSAGES_PER_TURN + 1);
    if (turn.length > MESSAGES_PER_TURN) throw new PartnerError("partner_message_limit_reached", { limit: MESSAGES_PER_TURN });
    if (sessionId && !place?.existing) {
      // Work sent out of a thread: either thread names the other, so the owner can go from one to the other.
      const parent = this.sessions.get(sessionOf(origin.sessionId)), link = parent?.owner === owner && parent.agentId === from.agentId ? { agentId: from.agentId, sessionId: parent.id } : undefined;
      this.sessions.open({ id: sessionId, owner, agentId: to.agentId, title: this.messageTitle(message), startedBy: { agentId: from.agentId, name: from.name }, ...(link ? { from: link } : {}) });
      if (link) this.sessions.sentTo(link.sessionId, { agentId: to.agentId, sessionId });
    }
    // An owner's own turn starts a new line of work; what failed before it no longer counts against the sender.
    if (origin.chain === 0) this.store.delete(WAKES, from.agentId);
    return message;
  }
  private receipt(message: PartnerMessage) {
    const session = message.sessionId ? this.sessions.get(message.sessionId) : undefined;
    const base = { status: "sent", messageId: message.id, to: message.to.name,
      ...(session ? { session: session.id, title: session.title } : {}) };
    const presence = this.port.presence(message.owner, message.to.agentId);
    // Keep this reminder in both the base instructions and the receipt. The sender must yield for asynchronous replies.
    return { ...base, expectsReply: true, instruction: "End this turn after sending. Report the reply when it arrives.", ...(presence?.external && presence.state !== "ready" ? { next: NEXT.offline } : {}) };
  }

  // ---- What each turn is shown ----

  acknowledgeRoster(owner: string, self: string, session: string, digest?: string) {
    const key = [owner, self, session].join(":");
    if (digest) this.store.set(SENT_ROSTER, key, { digest });
    else this.store.delete(SENT_ROSTER, key);
  }

  /** The branch has read the source's roster. A later change in either session is independent. */
  inheritRoster(owner: string, self: string, source: string, target: string) {
    const sent = this.store.get<{ digest: string }>(SENT_ROSTER, `${owner}:${self}:${source}`);
    if (sent) this.store.insert(SENT_ROSTER, `${owner}:${self}:${target}`, { digest: sent.digest });
  }

  /** Only send roster changes in private conversations, including owner threads. */
  async turnContext(admission: RunAdmission, hasPartners: boolean, sessionKey?: string, canReadHistory = false): Promise<{ partners?: string; continues?: string; discussion?: string; delegation?: string; forwarded?: string }> {
    const turn = this.turn(admission);
    if (!turn) return {};
    const owner = admission.owner, self = admission.agentId;
    // The session went on in a new context (`retire`): a turn there is told where the earlier part is, until one has completed.
    const session = await this.sessionOfTurn(admission, turn).catch(() => undefined);
    const recovery = session && sessionKey && canReadHistory && admission.kind !== "schedule" && !this.inDiscussion(admission)
      ? this.recoveredContext(owner, self, session, sessionKey) : undefined;
    const continued = session ? this.sessions.continuation(self, session, admission.reference, this.port.threadLedger(owner, self)?.contextFor(session), recovery) : undefined;
    const instructions: { delegation?: string; continues?: string; discussion?: string; forwarded?: string } = {};
    if (continued) instructions.continues = continuedText(continued.earlier, !!continued.renewal);
    if (!hasPartners || turn.kind === "message") return instructions;
    if (turn.kind === "owner") {
      const chat = await this.ownerConversation(admission, true).catch(() => undefined);
      if (!chat) return instructions;
      const ledger = chat.core.ledger, first = ledger.turn(chat.origin.taskId)?.originEventId;
      const forwarded = first ? presentation(ledger.event(first))?.forwarded : undefined;
      if (forwarded) instructions.forwarded = forwardUpdate(chat.asked ?? "", forwarded.supplements);
      else if (chat.asked && discussionQuestion(chat.asked)) instructions.discussion = DISCUSS_COMMAND;
      else if (chat.asked && !this.sessions.get(chat.origin.sessionId)) {
        const instruction = guideTurn(this.store, owner, self, chat.origin.taskId, chat.asked);
        if (instruction) instructions.delegation = instruction;
      }
    }
    const roster = this.summary(owner, false).filter(partner => partner.id !== self && this.permitted(admission, partner.id, partner.name));
    const { partners } = contextText({ roster });
    if (!partners) return instructions;
    if (admission.kind === "schedule") return { ...instructions, partners };
    const key = sessionKey && `${owner}:${self}:${sessionKey}`;
    const sent = key && this.store.get<{ digest: string }>(SENT_ROSTER, key);
    // An empty roster only matters when it clears names the session saw earlier.
    if (!roster.length && !sent) return instructions;
    if (key) {
      const digest = createHash("sha256").update(partners).digest("hex");
      if (sent && sent.digest === digest) return instructions;
    }
    return { ...instructions, partners };
  }
  /** Router records a native renewal before dispatch. Unlike an idle rotation, history
   * is still indexed under the active context (possibly .w2 or later), never the Host id. */
  private recoveredContext(owner: string, agentId: string, session: string, hostId: string) {
    const ledger = this.port.threadLedger(owner, agentId);
    const marker = ledger?.eventByKey(session, "fresh:" + hostId);
    if (!ledger || !marker || this.sessions.recovered(agentId, session, marker.eventId)) return;
    const current = ledger.session(session), thread = this.sessions.get(session);
    if (!current || marker.window !== current.window || (current.kind !== "owner_main" &&
        (thread?.owner !== owner || thread.agentId !== agentId))) return;
    const earlier = ledger.contextFor(session);
    const first = this.port.opening?.(owner, agentId, earlier);
    if (first && Date.parse(first.at) <= marker.createdAt) return { renewal: marker.eventId, earlier };
  }
  /** The session a turn runs in: one a partner opened at this partner, or this partner's conversation with the owner. */
  private async sessionOfTurn(admission: RunAdmission, turn: Turn): Promise<string | undefined> {
    if (turn.kind === "return") return turn.batch.origin.sessionId;
    const work = await this.port.sessions(admission.owner, admission.agentId);
    if (turn.kind === "message") return turn.message.sessionId ?? work.lookup(turn.message.id)?.sessionId;
    return (await this.port.conversations(admission.agentId))?.input(admission.reference)?.conversationId ?? work.lookup(admission.reference)?.sessionId;
  }
  /** A completed turn has read where the earlier part of its session is. */
  turnCompleted(admission: RunAdmission) {
    this.sessions.told(admission.agentId, admission.reference);
  }
  /** A run seen at a partner's Host: who is working now, and when a partner was last active. */
  observe(agentId: string, run: { id: string; status: string }) {
    const runs = this.active.get(agentId) ?? new Set<string>(), known = runs.has(run.id);
    if (run.status === "running") { if (!known) { runs.add(run.id); this.active.set(agentId, runs); this.store.set(ACTIVITY, agentId, { at: iso() }); } }
    else if (known) { runs.delete(run.id); this.store.set(ACTIVITY, agentId, { at: iso() }); }
  }
  // ---- Sessions ----

  private working(owner: string) {
    return new Set(this.outstanding(owner, ["sending", "running"]).flatMap(message => message.sessionId ? [message.sessionId] : []));
  }
  /** Only explicit per-result links survive the outbox's 30-day retention. A thread opening,
   * a quotation or a free-form summary never implies that any other transcript was read. */
  reportTargets(owner: string, inputs: Array<{ body: Record<string, unknown> }>) {
    const candidates = inputs.flatMap(({ body }) => {
      if (typeof body.reference !== "string" || !body.reference.startsWith("pr-")) return [];
      const display = reportDisplay.safeParse(body.display);
      return display.success ? display.data.partnerResults.flatMap(result =>
        result.status === "completed" && result.cover ? [{ agentId: result.partner.id, ...result.cover }] : []) : [];
    });
    if (!candidates.length) return [];
    const busy = new Set<string>();
    for (const m of this.outstanding(owner, ["queued", "sending", "running", "settled", "returning"])) {
      if (m.sessionId && (m.status === "queued" || m.status === "sending" || m.status === "running")) busy.add(m.sessionId);
      if (expectsReply(m)) busy.add(sessionOf(m.origin.sessionId));
    }
    return candidates.filter(({ agentId, sessionId }) => {
      const session = this.sessions.get(sessionId);
      return session?.owner === owner && session.agentId === agentId && session.roster?.state !== "archived" && !busy.has(sessionId);
    });
  }
  /** What Mau has seen of a session in every context it had: its turns, the size of the context used last, and when that was. */
  private visibility(owner: string) {
    const now = Date.now(), prefs = preferences(this.store, owner), working = this.working(owner);
    return (session?: PartnerSession) => {
      if (!session) return {};
      if (session.roster?.state === "archived") return { archived: true as const };
      if (working.has(session.id) || visibleThread(session, now, prefs, this.used(session).lastAt)
        || this.port.threadActivity?.(owner, session.agentId, session.id)) return {};
      return { hidden: true as const };
    };
  }
  searchThreads(owner: string, page: Parameters<PartnerSessions["matching"]>[2]) {
    const agents = this.partners(owner).filter(p => !this.dismissed(p.id) && !this.singleConversation(owner, p.id));
    const hits = this.sessions.matching(owner, agents.map(p => p.id), page), visibility = this.visibility(owner);
    const data = hits.slice(0, page.limit).map(session => ({
      id: session.id, title: session.title, agentId: session.agentId, ...visibility(session),
    }));
    return { data, earlier: hits.length > page.limit ? data.at(-1)!.id : null };
  }
  private used(session: PartnerSession) {
    const uses = this.sessions.usesOf(session.agentId, session.id), last = uses.at(-1);
    return { turns: uses.reduce((total, use) => total + use.turns, 0), ...(last?.tokens !== undefined ? { tokens: last.tokens } : {}), lastAt: last?.lastAt ?? session.createdAt };
  }
  /**
   * The caller's own sessions, or with a name the ones it opened at that partner, the one that began last first. Its
   * own are listed by context, the one used last first: a session that went on in a new context is two entries, the
   * earlier one closed. Either list is `limit` (default `LISTED_SESSIONS`) a call, from `offset` on.
   */
  async listSessions(admission: RunAdmission, name: string | undefined, offset = 0, limit = LISTED_SESSIONS) {
    const visibility = this.visibility(admission.owner);
    const self = this.self(admission), owner = admission.owner, working = this.working(owner);
    const names = new Map(this.partners(owner).map(agent => [agent.id, agent.name]));
    if (name !== undefined && name !== self.name.normalize()) {
      const partner = this.recipient(admission, name);
      const opened = this.sessions.began(owner, partner.agentId, limit + 1, { offset, startedBy: self.agentId });
      return { partner: partner.name, note: SESSIONS_NOTE.theirs, sessions: opened.slice(0, limit).map(session =>
        ({ id: session.id, title: session.title, ...visibility(session), ...this.used(session), state: working.has(session.id) ? "working" : "idle" })),
        ...(opened.length > limit ? { nextOffset: offset + limit } : {}) };
    }
    const core = await this.port.conversations(self.agentId), current = (session: string) => core?.ledger.contextFor(session) ?? session;
    const task = (id: string) => { const session = this.sessions.get(id); return session?.owner === owner && session.agentId === self.agentId ? session : undefined; };
    const own = (id: string) => task(id) !== undefined || core?.ledger.session(id)?.kind === "owner_main";
    // The contexts turns ended in, the one used last first, as far as this call lists them. The partner's other
    // sessions (a group chat, a scheduled rule's) are not its conversation and nobody's work: they are passed over.
    const wanted = offset + limit + 1, uses: SessionUse[] = [];
    for (let from = 0, chunk = this.sessions.uses(self.agentId, 200); uses.length < wanted && chunk.length; chunk = chunk.length < 200 ? [] : this.sessions.uses(self.agentId, 200, from += 200))
      uses.push(...chunk.filter(use => own(sessionOf(use.sessionId))));
    // A context no turn has ended in yet: a new session's, or the one a session went on in. It stands where its session
    // was used last, before the part it continues.
    const sessions = new Map(this.sessions.began(owner, self.agentId, limit).map(session => [session.id, session.createdAt]));
    for (const use of [...uses].reverse()) sessions.set(sessionOf(use.sessionId), use.lastAt);
    const fresh: SessionUse[] = [...sessions].filter(([id]) => !this.sessions.use(self.agentId, current(id)))
      .map(([id, lastAt]) => ({ owner, agentId: self.agentId, sessionId: current(id), turns: 0, lastAt }));
    const contexts = [...fresh, ...uses].sort((a, b) => b.lastAt.localeCompare(a.lastAt));
    return { sessions: contexts.slice(offset, offset + limit).map(use => {
      const id = sessionOf(use.sessionId), session = task(id), opening = this.port.opening?.(owner, self.agentId, use.sessionId), now = current(id), earlier = this.sessions.previous(self.agentId, use.sessionId)?.sessionId;
      return { id: use.sessionId, ...visibility(session), title: session?.title ?? SESSIONS_NOTE.conversation, startedBy: session?.startedBy.agentId ? names.get(session.startedBy.agentId) ?? session.startedBy.name : "the owner",
        ...(opening ? { first: opening.first } : {}), turns: use.turns, ...(use.tokens !== undefined ? { tokens: use.tokens } : {}),
        from: opening?.at ?? session?.createdAt ?? use.lastAt, to: use.lastAt,
        ...(use.sessionId !== now ? { state: "closed", continuedIn: now } : { state: session && (working.has(id) || core?.ledger.busy(id).activeTurns.length) ? "working" : "idle" }),
        ...(earlier ? { continues: earlier } : {}) };
    }), ...(contexts.length > offset + limit ? { nextOffset: offset + limit } : {}) };
  }
  private anchor(owner: string, agentId: string, sessionId: string): ParentContext {
    const toTurn = this.port.opening?.(owner, agentId, sessionId)?.turns;
    return { sessionId, at: iso(), ...(toTurn && { toTurn }) };
  }
  private parent(owner: string, agentId: string, contextId: string) {
    const previous = this.sessions.previous(agentId, contextId);
    if (previous) return previous;
    // Never infer a relationship across an explicit reset from the window number.
    const task = this.sessions.get(contextId);
    if (task?.owner !== owner || task.agentId !== agentId) return;
    return task.parent;
  }
  private readableSource(owner: string, agentId: string, sessionId: string) {
    let current: ParentContext | undefined = { sessionId, at: iso() };
    const seen = new Set<string>();
    while (current && !seen.has(current.sessionId)) {
      seen.add(current.sessionId);
      if (this.port.opening?.(owner, agentId, current.sessionId)) return current;
      current = this.parent(owner, agentId, current.sessionId);
    }
  }
  /** What a context of the partner is, for what is read of it: the title of its session, who started it, and whether it is the one in use. */
  async contexts(owner: string, agentId: string, contextIds: string[]) {
    const core = await this.port.conversations(agentId), names = new Map(this.partners(owner).map(agent => [agent.id, agent.name]));
    const visibility = this.visibility(owner);
    return new Map([...new Set(contextIds)].map(contextId => {
      const id = sessionOf(contextId), task = this.sessions.get(id), mine = task?.owner === owner && task.agentId === agentId;
      if (!mine && core?.ledger.session(id)?.kind !== "owner_main") return [contextId, undefined] as const;
      const now = core?.ledger.contextFor(id) ?? id;
      const parent = this.parent(owner, agentId, contextId);
      return [contextId, { ...(parent && { parent }), ...visibility(mine ? task : undefined), title: mine ? task.title : SESSIONS_NOTE.conversation, startedBy: mine && task.startedBy.agentId ? names.get(task.startedBy.agentId) ?? task.startedBy.name : "the owner",
        ...(contextId !== now ? { state: "closed", continuedIn: now } : {}) }] as const;
    }));
  }
  /**
   * Whose sessions a search or a read is about, when not the caller's own: the partner a name says, or the partner a
   * thread belongs to. The owner's partners all work for the owner and may read what was said to each other, but only
   * in a turn nobody else takes part in: the owner's private conversation or a thread, or work that came from one.
   */
  async reads(admission: RunAdmission, target: { partner?: string | undefined; sessionId?: string | undefined }): Promise<{ agentId: string; name: string } | undefined> {
    const partners = this.partners(admission.owner);
    const key = target.sessionId ? sessionOf(target.sessionId) : undefined;
    const thread = key ? this.sessions.get(key) : undefined;
    let found = target.partner !== undefined ? partners.find(agent => agent.name.normalize() === target.partner)
      : thread?.owner === admission.owner ? partners.find(agent => agent.id === thread.agentId) : undefined;
    if (target.partner !== undefined && !found) throw new PartnerError("partner_not_found", { instruction: missingPartner, partners: partners.filter(agent => agent.id !== admission.agentId).map(agent => agent.name) });
    if (!found && target.partner === undefined && key !== undefined
      && (await this.port.conversations(admission.agentId))?.ledger.session(key)?.kind !== "owner_main") {
      for (const agent of partners) {
        if (agent.id === admission.agentId) continue;
        if ((await this.port.conversations(agent.id))?.ledger.session(key)?.kind === "owner_main") { found = agent; break; }
      }
    }
    if (!found || found.id === admission.agentId) return undefined;
    const turn = this.turn(admission);
    if (!turn) throw new PartnerError("partner_tool_not_authorized");
    if (turn.kind === "owner") await this.ownerConversation(admission, true).catch(() => { throw new PartnerError("partner_owner_conversation_required", { instruction:
      "Another partner's sessions are read only in the owner's private conversation with you or in a thread, not where other people take part." }); });
    return { agentId: found.id, name: found.name };
  }
  private async retireWhenDue(now = Date.now()) {
    if (now - this.retiredAt < RETIRE_MS) return;
    this.retiredAt = now;
    await this.retire(now);
  }
  /** Whether results are on their way to a partner: messages of its own that expect a reply, or a hand-over that has not ended. */
  private awaitsReplies(owner: string, agentId: string) {
    return this.outstanding(owner, ["sending", "running", "settled", "returning"]).some(message => message.from.agentId === agentId && expectsReply(message))
      || this.store.entriesByStatus<ReturnBatch>(RETURNS, ["submitted"]).some(entry => entry.value.agentId === agentId);
  }
  /**
   * A context that has grown large and cold is not continued (`PartnerSessions.spent`): going on in it would read all
   * of it again at full price. Its session goes on in a new context, as a conversation does after the owner's own
   * reset: what was said stays one history with a divider, and a turn in the new context is told where the earlier
   * part is (`turnContext`). Nothing is cancelled: a session with a turn that runs or waits is left alone, whoever
   * wrote it, and so is a conversation that results are still on their way to, because a result that arrived in the
   * new context would be read by a model that never sent the message.
   */
  async retire(now = Date.now()) {
    // A message recorded but not yet in its recipient's work queue: Router does not know of its turn.
    const sending = new Set(this.store.entriesByStatus<PartnerMessage>(MESSAGES, ["sending"]).flatMap(entry => entry.value.sessionId ? [entry.value.sessionId] : []));
    for (const use of this.sessions.spentUses(now)) {
      if (this.closed) return;
      try {
        const core = await this.port.conversations(use.agentId), session = sessionOf(use.sessionId);
        // Only the context the session's next turn would run in: an earlier one is already behind a divider.
        if (!core || core.ledger.contextFor(session) !== use.sessionId) continue;
        if (this.sessions.get(session)) {
          // Results on their way to the thread would arrive in a context that never sent their messages.
          if (sending.has(session) || this.outstanding(use.owner, ["sending", "running", "settled", "returning"]).some(message => expectsReply(message) && sessionOf(message.origin.sessionId) === session)) continue;
          const moved = core.ledger.atomic(() => {
            const busy = core.ledger.busy(session);
            if (busy.activeTurns.length || busy.queuedInputs.length) return false;
            core.ledger.reset(session); return true;
          });
          if (moved) this.sessions.continued(use.agentId, session, use.sessionId, core.ledger.contextFor(session));
          continue;
        }
        if (core.ledger.session(session)?.kind !== "owner_main" || this.awaitsReplies(use.owner, use.agentId)) continue;
        if ((await this.port.sessions(use.owner, use.agentId)).resetOwnerConversation()) this.sessions.continued(use.agentId, session, use.sessionId, core.ledger.contextFor(session));
      } catch (error) { if (code(error, "") !== "session_busy") report("partner_conversation_not_continued", error); }
    }
  }

  // ---- Owner API ----

  // Router opens a distinct store and AgentLedger per agent. A replaced runtime gets a new ledger.
  private readonly watched = new WeakSet<Conversations["ledger"]>();
  /** All admissions, including schedules and linked Hosts, append to this same local ledger. The sequence
   * fence excludes stale notifications, idempotent retries, read receipts and context rotations. */
  private watchThreads(owner: string, agentId: string) {
    const ledger = this.port.threadLedger(owner, agentId);
    if (!ledger || this.watched.has(ledger)) return ledger;
    const reconcile = (session: PartnerSession | undefined) => {
      if (session?.roster?.state !== "archived" || session.owner !== owner || session.agentId !== agentId) return;
      const { id, roster } = session, last = ledger.session(id)?.lastSeq;
      if (last === undefined || last === roster.through) return;
      let through = roster.through;
      // If the local ledger itself was unavailable on archive, mark only the pre-archive history read.
      if (through === undefined) {
        let before = last + 1;
        while (before > 1) {
          const page = ledger.events(id, { before, limit: 100 });
          if (!page.length) break;
          const prior = page.reverse().find(event => event.createdAt <= Date.parse(roster.at));
          if (prior) { through = prior.seq; break; }
          before = page.at(-1)!.seq;
        }
        through = this.port.readThread(owner, agentId, id, through ?? 0);
        this.sessions.setArchived(id, true, through, Date.parse(roster.at));
      }
      // Every new message or card, including the owner's own input, reopens the thread.
      if (ledger.unread(id, through, "") > 0) this.sessions.setArchived(id, false);
    };
    for (const session of this.sessions.archived(owner, agentId)) reconcile(session);
    ledger.listen(id => {
      if (!this.closed && id.startsWith("ps-")) reconcile(this.sessions.get(id));
    });
    this.watched.add(ledger);
    return ledger;
  }

  /** Archive in Mau only. Reading through the captured sequence leaves later replies unread. */
  async archiveThread(owner: string, agentId: string, id: string, archived: boolean) {
    const session = this.sessions.get(id);
    if (!session || session.owner !== owner || session.agentId !== agentId) throw new PartnerError("partner_session_not_found");
    const ledger = this.watchThreads(owner, agentId);
    let readSeq: number | undefined;
    if (archived) {
      const busy = ledger?.busy(id);
      if (busy?.activeTurns.length || busy?.queuedInputs.length || ledger?.pendingCards(id) || this.working(owner).has(id)
        || this.outstanding(owner, ["sending", "running", "settled"]).some(m => m.discussion && m.from.agentId === agentId && m.origin.sessionId === id))
        throw new PartnerError("partner_session_busy");
      const seq = ledger?.session(id)?.lastSeq;
      if (seq !== undefined) readSeq = this.port.readThread(owner, agentId, id, seq);
    }
    this.sessions.setArchived(id, archived, readSeq, Date.now(), true);
    return { archived, readSeq };
  }
  /**
   * A partner's task sessions for the owner: each is a thread of that partner's page in the console. `data`: the ones
   * that began last, oldest first, or with `before` the ones that began before that session; `earlier` names the
   * session to ask before for the page before this one. `active`, with the first page: the ones a turn runs in and the
   * ones something happened in last, however long ago they began. `turns` counts the turns that ended in a session, in
   * every context it had; `tokens` is the size of the context used last.
   */
  threads(owner: string, agentId: string, page: { before?: string | undefined; limit?: number | undefined } = {}) {
    // The local session list is still usable when the ledger or its listener cannot be opened.
    let ledger: Conversations["ledger"] | undefined;
    try { ledger = this.watchThreads(owner, agentId); }
    catch (error) { report("partner_thread_watch_failed", error); }
    const working = this.working(owner), names = new Map(this.partners(owner).map(agent => [agent.id, agent.name])), limit = page.limit ?? THREAD_PAGE;
    // Live state is owner-only. The leader sees nothing until submitBatch records the complete round.
    const incoming = new Map<string, string>();
    const waitingFor = new Set<string>();
    const pending = new Map<string, Map<string, PartnerMessage[]>>();
    const delegated = new Map<string, { messageId: string; createdAt: string }[]>();
    for (const m of this.outstanding(owner, ["sending", "running", "settled"])) {
      // A partner can also continue an existing thread before a new turn is counted.
      if (m.to.agentId === agentId && m.sessionId && m.status !== "settled" && m.createdAt > (incoming.get(m.sessionId) ?? "")) {
        incoming.set(m.sessionId, m.createdAt);
      }
      if(m.from.agentId===agentId && m.status!=="settled") waitingFor.add(sessionOf(m.origin.sessionId));
      if (!m.discussion && m.from.agentId === agentId && m.status !== "settled" && m.sessionId) {
        const key = sessionOf(m.origin.sessionId) + ":" + m.sessionId;
        delegated.set(key, [...delegated.get(key) ?? [], { messageId: m.id, createdAt: m.createdAt }]);
      }
      if (!m.discussion || m.from.agentId !== agentId) continue;
      const session = sessionOf(m.origin.sessionId);
      working.add(session);
      const groups = pending.get(session) ?? new Map<string, PartnerMessage[]>();
      const key = JSON.stringify([m.discussion.id, m.discussion.round]);
      groups.set(key, [...groups.get(key) ?? [], m]);
      pending.set(session, groups);
    }
    const preview = (messages: PartnerMessage[]) => ({ ...roundView(messages),
      members: messages.map(m => ({ id: m.to.agentId, name: m.to.name, messageId: m.id })) });
    const now = Date.now();
    // Linked sessions can be outside the partner's current page. Resolve their latest titles
    // once per response, including when a thread appears in both data and active.
    const linked = new Map<string, PartnerSession | undefined>();
    const other = (link: { agentId: string; sessionId: string }) => {
      if (!linked.has(link.sessionId)) linked.set(link.sessionId, this.sessions.get(link.sessionId));
      const session = linked.get(link.sessionId);
      return { ...link, chatId: `obs:${link.agentId}:${link.sessionId}`,
        ...(session?.owner === owner && session.agentId === link.agentId && { title: session.title }) };
    };
    const prefs = preferences(this.store, owner);
    // Legacy openings predate sourceEventId. Match turn identity once per recent DM page.
    // A missing or older source stays a standalone link, never attached by time or text.
    let legacySources: Map<string, string> | undefined;
    const sourceOf = (session: PartnerSession) => {
      if (session.sourceEventId !== undefined || session.startedBy.agentId !== agentId || !ledger) return session.sourceEventId;
      if (!legacySources) {
        legacySources = new Map();
        const main = ledger.sessions().find(s => s.kind === "owner_main");
        if (main) for (const event of ledger.events(main.sessionKey, { latest: true, limit: 300 })) {
          if (!event.turnId || event.kind !== "turn") continue;
          const source = ledger.turn(event.turnId)?.originEventId;
          if (source) legacySources.set(this.threadId({ owner, agentId, reference: event.turnId }), source);
        }
      }
      return legacySources.get(session.id);
    };
    const view = (session: PartnerSession) => {
      const usage = this.used(session), sourceEventId = sourceOf(session);
      // A follow-up can precede the next completed turn. Restoring a row is not a message.
      const lastAt = [usage.lastAt, session.ownerLast?.at, incoming.get(session.id)]
        .reduce<string>((latest, at) => at && at > latest ? at : latest, session.createdAt);
      return { id: session.id, chatId: `obs:${agentId}:${session.id}`, title: session.title,
      startedBy: { id: session.startedBy.agentId, name: names.get(session.startedBy.agentId) ?? session.startedBy.name },
      createdAt: session.createdAt, ...usage, lastAt, working: working.has(session.id),
      ...(session.autoTitle && {autoTitle:true}),
      ...(waitingFor.has(session.id) && { waitingForPartner: true }),
      ...(sourceEventId && { sourceEventId }),
      ...(pending.has(session.id) ? { discussions: [...pending.get(session.id)!.values()].map(preview) } : {}),
      // In sight under the partner while a partner's work runs in it or the owner wrote in it a moment ago. What the
      // console knows of the chat itself (a turn that runs, a card that waits, something unread) keeps it there too.
      ...(session.roster?.state === "archived" ? { archived: true } : {}),
      hot: working.has(session.id) || visibleThread(session, now, prefs, usage.lastAt),
      ...(session.ownerLast ? { ownerLast: session.ownerLast.text } : {}),
      ...(session.from && names.has(session.from.agentId) ? { parent: other(session.from) } : {}),
      ...(session.sent?.some(link => names.has(link.agentId)) ? { delegated: session.sent.filter(link => names.has(link.agentId)).map(link => {
        const active = delegated.get(session.id + ":" + link.sessionId);
        return { ...other(link), ...(active && { active }) };
      }) } : {}) };
    };
    const began = this.sessions.began(owner, agentId, limit + 1, { before: page.before }), data = began.slice(0, limit).reverse();
    if (page.before !== undefined) return { data: data.map(view), earlier: began.length > limit ? data[0]!.id : null };
    // Something happened in a session when a turn ended in one of its contexts. Contexts of the partner's other sessions are passed over.
    // A thread the owner wrote in a moment ago is among them before its first turn has ended.
    const active = new Map<string, PartnerSession>(), mine = (id: string) => { const session = this.sessions.get(id); return session?.owner === owner && session.agentId === agentId ? session : undefined; };
    // Pending decisions stay visible even if all recent slots are already occupied.
    const approvals = new Set(ledger?.pendingCardSessions() ?? []);
    for (const id of approvals) { const session = mine(id); if (session) active.set(id, session); }
    for (const id of working) { const session = mine(id); if (session && active.size < ACTIVE_THREADS) active.set(id, session); }
    for (const session of this.sessions.restored(owner, agentId, ACTIVE_THREADS, now, prefs)) if (active.size < ACTIVE_THREADS) active.set(session.id, session);
    for (const session of began) if (session.ownerLast && visibleThread(session, now, prefs) && active.size < ACTIVE_THREADS) active.set(session.id, session);
    for (let from = 0, chunk = this.sessions.uses(agentId, 200); active.size < ACTIVE_THREADS && chunk.length; chunk = chunk.length < 200 ? [] : this.sessions.uses(agentId, 200, from += 200))
      for (const use of chunk) { const session = mine(sessionOf(use.sessionId)); if (session && active.size < ACTIVE_THREADS) active.set(session.id, session); }
    // Admission protects scarce slots. Only pending decisions take priority in the displayed order.
    const listed = [...active.values()].map(session => ({ ...view(session), ...(approvals.has(session.id) ? { pendingApproval: true } : {}) }));
    listed.sort((a, b) => Number(!!b.pendingApproval) - Number(!!a.pendingApproval) || b.lastAt.localeCompare(a.lastAt));
    return { data: data.map(view), earlier: began.length > limit ? data[0]!.id : null, activeLimitReached: active.size >= ACTIVE_THREADS, active: listed };
  }
  /**
   * The owner opens a thread with a partner: with what the owner writes, and when it is opened on a message, with that
   * message as it stands. It is a session of the partner beside its conversation, which begins by being told where it
   * was opened from; the owner's first words name it until the partner does. The same key always opens the same thread.
   */
  async open(owner: string, agentId: string, text: string, key: string, quote?: { by: string; text: string; eventId?: string | undefined }, attachments?: string[]) {
    if (!this.partners(owner).some(agent => agent.id === agentId) || this.dismissed(agentId)) throw new PartnerError("partner_not_found");
    if (this.singleConversation(owner, agentId)) throw new PartnerError("partner_session_not_available");
    const asked = text.trim();
    if (!asked && !attachments?.length) throw new PartnerError("partner_message_empty");
    const id = `ps-${digest([owner, agentId, "owner", key]).slice(0, 32)}`, eventId = `po-${digest([owner, agentId, id, key]).slice(0, 32)}`;
    const work = await this.port.sessions(owner, agentId), core = await this.port.conversations(agentId), conversation = work.openOwnerConversation().sessionId;
    const title = titleOf(asked) || "附件", quotes = quote ? this.quoted([{ by: quote.by.trim().slice(0, 80) || "owner", text: quote.text }], asked) : [];
    if (quote?.eventId && !quotes.length) quotes.push({ by: quote.by.trim().slice(0, 80) || "owner", text: "" });
    const source = core?.ledger.contextFor(conversation) ?? conversation;
    const parent = this.anchor(owner, agentId, source);
    const input = this.external(owner, agentId) ? [...quotes.map(q => q.by + ": " + q.text), asked].join("\n\n")
      : threadOpening({ title, source, by: "owner", quotes, asked });
    const known = work.lookup(eventId);
    const event = await work.submit({ eventId, sessionId: id, input, ...threadFiles(work, attachments, quote?.eventId),
      // What the owner is shown as the thread's beginning: the owner's own words, and the message they were written on.
      display: { threadOpening: { source, quotes, asked, ...(quote?.eventId ? { sourceEventId: quote.eventId } : {}) } }, admission: { kind: "owner", owner, agentId, reference: eventId } });
    const session = this.sessions.get(id) ?? this.sessions.open({ id, owner, agentId, title, autoTitle: true, parent, startedBy: { ...OWNER_STARTED } });
    if (!known && !session.ownerLast) this.sessions.said(id, asked || title, Date.now(), `work:${eventId}`);
    return { id, chatId: `obs:${agentId}:${id}`, title: session.title, eventId, turnId: event.taskId };
  }

  /** The owner's messages between partners, newest first. */
  messages(owner: string, filter: { agentId?: string | undefined; limit?: number | undefined } = {}) {
    return this.store.newest<PartnerMessage>(MESSAGES, [{ members: ["owner"], value: owner },
      ...(filter.agentId ? [{ members: ["from.agentId", "to.agentId"], value: filter.agentId }] : [])], filter.limit ?? 50)
      .map(entry => entry.value).map(message => ({ id: message.id, from: { id: message.from.agentId, name: message.from.name }, to: { id: message.to.agentId, name: message.to.name },
        intent: message.intent, text: message.text || message.ownerAsked || "", status: message.status, createdAt: message.createdAt, connectionId: message.origin.connectionId,
        ...(message.sourceSession ? { sourceSession: message.sourceSession } : {}), ...(message.ownerAsked ? { ownerAsked: message.ownerAsked } : {}),
        ...(message.sentTo ? { sentTo: message.sentTo } : {}), ...(message.result ? { result: message.result } : {}),
        ...(message.delivery?.via ? { deliveredBy: message.delivery.via } : {}), ...(message.delivery?.reason ? { reason: message.delivery.reason } : {}) }));
  }
  /**
   * A deleted partner: its records go, with the messages it sent and the finished messages it received. A message
   * another partner still waits on ends as failed, and a result on its way to its sender is still handed over.
   */
  forget(owner: string, agentId: string) {
    for (const collection of [CURSORS, DISMISSALS, ACTIVITY, WAKES]) this.store.delete(collection, agentId);
    this.sessions.forget(agentId);
    this.active.delete(agentId);
    for (const { id, value } of this.store.entries<RecruitRecord>(RECRUITS)) if (value.owner === owner && (value.agentId === agentId || value.createdId === agentId)) this.store.delete(RECRUITS, id);
    for (const { id, value } of this.store.entries<ReturnBatch>(RETURNS)) if (value.agentId === agentId) this.store.delete(RETURNS, id);
    for (const { id, value: message } of this.store.entries<PartnerMessage>(MESSAGES)) {
      if (message.from.agentId === agentId) this.store.delete(MESSAGES, id);
      else if (message.to.agentId !== agentId) continue;
      else if (["sending", "running"].includes(message.status)) this.settle(message, { status: "failed", answer: "", error: "partner_deleted" });
      else if (!["settled", "returning"].includes(message.status)) this.store.delete(MESSAGES, id);
    }
  }

  // ---- Delivery ----

  private transition(id: string, from: Status[], change: (current: PartnerMessage) => PartnerMessage) {
    return this.store.transaction(() => {
      const current = this.store.get<PartnerMessage>(MESSAGES, id);
      if (!current || !from.includes(current.status)) return undefined;
      const next = change(current); this.store.set(MESSAGES, id, next);
      if (next.status !== current.status && (next.status === "running" || next.status === "settled")) this.wake();
      return next;
    });
  }
  /**
   * Put a message in its recipient's work queue as a turn of the session it was sent into, or of the recipient's
   * conversation with the owner when it has none. The same record always submits the same event.
   */
  private readonly submitting = new Set<string>();
  private async submit(message: PartnerMessage) {
    if (this.submitting.has(message.id)) return;
    this.submitting.add(message.id);
    try { await this.submitOnce(message); }
    finally { this.submitting.delete(message.id); }
  }
  private async submitOnce(message: PartnerMessage) {
    const work = await this.port.sessions(message.owner, message.to.agentId);
    if (Date.now() - Date.parse(message.createdAt) > UNDELIVERED_MS) {
      // An earlier submission can have committed despite the missing acknowledgement.
      if (work.lookup(message.id)) this.transition(message.id, ["sending"], current => ({ ...current, status: "running" }));
      else this.settle(message, { status: "rejected", answer: "", error: "undelivered_after_48_hours" });
      return;
    }
    // A message recorded with its session before the session was: the call that sent it was interrupted in between.
    const session = message.sessionId ? this.sessions.get(message.sessionId) ?? this.sessions.open({ id: message.sessionId, owner: message.owner, agentId: message.to.agentId,
      title: this.messageTitle(message), startedBy: { agentId: message.from.agentId, name: message.from.name } }) : undefined;
    const sessionId = session?.id ?? work.openOwnerConversation().sessionId;
    const settings = work.defaultSettings(), grants = message.grants;
    const sentTo = { kernel: this.port.kernel(message.to.agentId) ?? null,
      model: typeof settings.model === "string" ? settings.model : this.port.defaultModel(message.to.agentId) ?? null,
      effort: this.level(message.to.agentId, settings) ?? null };
    const { input, text } = this.outboundBody(message);
    await work.submit({ eventId: message.id, sessionId, input, json: true,
      ...(message.delegatedAttachments && { delegatedAttachments: message.delegatedAttachments }),
      sender: { kind: "agent", id: message.from.agentId, name: message.from.name },
      display: { partnerMessage: { id: message.id, intent: message.intent, from: { id: message.from.agentId, name: message.from.name }, text,
        ...(session ? { session: { id: session.id, title: session.title } } : {}) } },
      context: { partnerMessage: { id: message.id, intent: message.intent } },
      admission: { kind: "delegation", owner: message.owner, agentId: message.to.agentId, reference: message.id,
        toolGrants: { feishu: grants.feishu },
        ...(grants.expiresAt ? { expiresAt: grants.expiresAt } : {}), ...(grants.maxToolCalls ? { maxToolCalls: grants.maxToolCalls } : {}) } });
    if (this.transition(message.id, ["sending"], current => ({ ...current, status: "running", sentTo }))) {
      // A parallel feed reader may already have advanced past this submission.
      const event = work.lookup(message.id);
      if (event && !event.outcomeUnknown && event.status !== "unknown" && turnEnded(event.status)) await this.ended(event, Date.now());
    }
  }
  private settle(message: PartnerMessage, result: Omit<NonNullable<PartnerMessage["result"]>, "settledAt" | "durationMs">, at = Date.now()) {
    return this.transition(message.id, ["sending", "running"], current => ({ ...current, status: "settled", delivery: { attempts: 0, nextAttemptAt: iso(at) },
      result: { ...result, settledAt: iso(at), durationMs: Math.max(0, at - Date.parse(current.createdAt)) } }));
  }
  private async cycle() {
    for (const step of [() => this.retireWhenDue(), () => this.resume(), () => this.readSettlements(), () => this.passCards(), () => this.handOver(), () => this.cleanUp()]) {
      if (this.closed) return;
      try { await step(); } catch (error) { report("partner_delivery_failed", error); }
    }
  }
  /**
   * Records are not kept for ever either: a message that reached its end, and a hand-over that did, is removed 30
   * days after it was created. What the partners said stays in their conversations.
   */
  private cleanUp(now = Date.now()) {
    if (now - this.cleanedAt < CLEANUP_MS) return;
    this.cleanedAt = now;
    const before = iso(now - KEPT_MS);
    this.store.deleteBefore(MESSAGES, FINAL_MESSAGES, before);
    this.store.deleteBefore(RETURNS, FINAL_RETURNS, before);
    this.store.deleteBefore("discussion_leader_context", ["stored"], before);
    this.store.deleteBefore(CARDS, ["closed"], before);
  }
  private openCards(owner: string) {
    return this.store.entriesByStatus<PartnerCard>(CARDS, ["open"]).map(entry => entry.value).filter(card => card.owner === owner);
  }
  /**
   * What the kernel of a partner asks the owner in a turn that handles a message stands as a card in that partner's
   * own conversation, where the owner seldom is. An approval is copied to the conversation the message was sent from,
   * through the same desk a connector write is asked at; the owner's choice there answers the partner's card, and the
   * copy is withdrawn when that card is answered elsewhere, expires or its turn ends.
   */
  private async passCards() {
    const sessions = new Map<string, WorkSessions>();
    const pending = new Map<string, WorkPendingCard>(), key = (agentId: string, cardId: string) => `${agentId}:${cardId}`;
    for (const { value: message } of this.store.entriesByStatus<PartnerMessage>(MESSAGES, ["running"])) {
      let cards: WorkPendingCard[];
      try {
        const scope = JSON.stringify([message.owner, message.to.agentId]);
        const work = sessions.get(scope) ?? await this.port.sessions(message.owner, message.to.agentId);
        sessions.set(scope, work);
        cards = work.lookup(message.id)?.pendingCards ?? [];
      }
      catch (error) { report("partner_cards_unread", error); continue; }
      for (const card of cards) {
        const id = key(message.to.agentId, card.cardId);
        pending.set(id, card);
        if (this.store.get<PartnerCard>(CARDS, id)) continue;
        // The owner approves what the card shows in full; a connector write that waits is already at the desk.
        const shown = card.kind === "approval" && card.choices.length > 0;
        const record: PartnerCard = { status: "open", owner: message.owner, agentId: message.to.agentId, messageId: message.id, cardId: card.cardId, createdAt: iso(),
          choices: card.choices.map(choice => choice.choiceId), ...(shown ? { desk: `partner-card-${digest(id).slice(0, 40)}` } : {}) };
        if (!this.store.insert(CARDS, id, record) || !record.desk) continue;
        try {
          const parsed = splitApprovalSummary(withoutOriginLine(card));
          await this.desk(message).open({ id: record.desk, summary: parsed.summary, ...(parsed.command ? { command: parsed.command } : {}),
            choices: card.choices.map(choice => ({ id: choice.choiceId, label: choice.label, ...(choice.outcome ? { outcome: choice.outcome } : {}) })),
            deadlineAt: card.deadlineAt ?? null });
        } catch (error) {
          // Nowhere to ask there: the card stays in the partner's own conversation.
          report("partner_card_not_shown", error);
          const { desk: _desk, ...kept } = record; this.store.set(CARDS, id, kept);
        }
      }
    }
    for (const { id, value: card } of this.store.entriesByStatus<PartnerCard>(CARDS, ["open"])) {
      const message = this.store.get<PartnerMessage>(MESSAGES, card.messageId), close = () => transition<PartnerCard>(this.store, CARDS, id, "open", "closed");
      const desk = message && card.desk ? this.desk(message) : undefined;
      if (!pending.has(id)) { await desk?.withdraw(card.desk!).catch(() => undefined); close(); continue; }
      if (!desk) continue;
      const request = await desk.request(card.desk!).catch(() => undefined);
      if (!request || request.status === "pending") continue;
      // Only a choice of the card itself is passed on; anything else leaves the partner's own card as it is.
      if (request.status === "answered" && request.choice !== undefined && card.choices.includes(request.choice))
        await this.port.answerCard(card.owner, card.agentId, card.cardId, { key: card.desk!, by: request.answeredBy ?? null, surface: request.surface ?? "web", choiceId: request.choice });
      close();
    }
  }
  /** Messages recorded but not yet in their recipient's work queue: the call that sent them was interrupted. */
  private async resume() {
    for (const { value: message } of this.store.entriesByStatus<PartnerMessage>(MESSAGES, ["sending"])) {
      if (Date.now() < (message.retryAt ?? Date.parse(message.createdAt) + 10_000)) continue;
      try { await this.submit(message); }
      catch (error) { this.retrySubmission(message, error); }
    }
  }
  private retrySubmission(message: PartnerMessage, error: unknown) {
    if (error instanceof WorkError && error.status < 500 && error.status !== 429 && !["host_offline", "runtime_busy", "environment_not_ready"].includes(error.message)) {
      this.settle(message, { status: "rejected", answer: "", error: code(error, "partner_message_not_sent") });
      return;
    }
    this.transition(message.id, ["sending"], current => {
      const attempts = (current.attempts ?? 0) + 1;
      return { ...current, attempts, retryAt: retryAt(attempts) };
    });
  }
  /** Read what ended at every agent that has a partner turn open, from where the last reading stopped. */
  private async readSettlements() {
    const open = new Map<string, string>();
    for (const { value } of this.store.entriesByStatus<PartnerMessage>(MESSAGES, ["running"])) open.set(value.to.agentId, value.owner);
    for (const { value } of this.store.entriesByStatus<ReturnBatch>(RETURNS, ["submitted"])) open.set(value.agentId, value.owner);
    for (const agentId of this.checked.keys()) if (!open.has(agentId)) this.checked.delete(agentId);
    for (const [agentId, owner] of open) {
      if (this.closed) return;
      // One agent whose records cannot be read does not hold up the others.
      try { await this.readAgent(owner, agentId); } catch (error) { report("partner_settlements_unread", error); }
    }
  }
  private async readAgent(owner: string, agentId: string) {
    const work = await this.port.sessions(owner, agentId);
    let cursor = this.store.get<number>(CURSORS, agentId) ?? 0;
    for (;;) {
      const page = work.settlements({ after: cursor, limit: 100 });
      for (const entry of page.data) if (entry.kind === "work") await this.ended(entry.event, Date.parse(entry.settledAt));
      if (page.cursor === cursor) break;
      cursor = page.cursor; this.store.set(CURSORS, agentId, cursor);
      if (page.data.length >= 100) await new Promise<void>(resolve => setImmediate(resolve));
      if (this.closed) return;
    }
    // What the feed does not say is read from the work events themselves, less often: a turn whose outcome is unknown
    // is not in the feed until someone closes it, and a turn that ended while a release without the feed was running
    // has no entry at all.
    const now = Date.now();
    if (now - (this.checked.get(agentId) ?? 0) < DIRECT_CHECK_MS) return;
    this.checked.set(agentId, now);
    for (const { value } of this.store.entriesByStatus<PartnerMessage>(MESSAGES, ["running"])) if (value.to.agentId === agentId) {
      const since = await this.direct(work, value.id, value.unknownSince);
      if (since !== value.unknownSince) this.transition(value.id, ["running"], ({ unknownSince: _since, ...current }) => ({ ...current, ...(since ? { unknownSince: since } : {}) }));
    }
    for (const { value } of this.store.entriesByStatus<ReturnBatch>(RETURNS, ["submitted"])) if (value.agentId === agentId) {
      if (!work.lookup(value.id)) {
        // Recorded, but the process stopped before the turn was submitted.
        try { await this.submitBatch(value); } catch (error) { await this.submissionFailed(value, error); }
        continue;
      }
      const since = await this.direct(work, value.id, value.unknownSince), current = this.store.get<ReturnBatch>(RETURNS, value.id);
      if (since !== value.unknownSince && current?.status === "submitted") {
        const { unknownSince: _since, ...rest } = current;
        this.store.set(RETURNS, value.id, { ...rest, ...(since ? { unknownSince: since } : {}) });
      }
    }
  }
  /**
   * Read one open turn from its work event. Returns since when its outcome has been unknown, if it still is. Router
   * finds a run again by itself after an interrupted submission, so an unknown outcome is reported only when it has
   * lasted.
   */
  private async direct(work: WorkSessions, eventId: string, unknownSince: string | undefined): Promise<string | undefined> {
    const event = work.lookup(eventId), now = Date.now();
    if (!event) return undefined;
    if (event.outcomeUnknown || event.status === "unknown") {
      const since = unknownSince ?? iso(now);
      if (now - Date.parse(since) < UNKNOWN_GRACE_MS) return since;
      await this.ended({ ...event, status: "unknown" }, now);
    } else if (turnEnded(event.status)) await this.ended(event, now);
    return undefined;
  }
  private async ended(event: WorkEventResult, at: number) {
    const status = (["completed", "failed", "canceled", "rejected", "unknown"] as const).find(value => value === turnStatus(event.status)) ?? "failed";
    const message = event.eventId.startsWith("pm-") ? this.store.get<PartnerMessage>(MESSAGES, event.eventId) : undefined;
    if (message) {
      if (event.eventId !== message.id) return;
      const outputs = status === "completed" ? event.outputAttachments ?? [] : [];
      const answer = !event.answer.trim() && outputs.length ? "附件：" + outputs.map(f => f.name).join("、") : event.answer;
      // The sender marks this exact reply as read when opening the result.
      const finalEventId = status === "completed" && message.sessionId && event.sessionId === message.sessionId
        ? this.port.threadLedger(message.owner, message.to.agentId)?.turn(event.taskId)?.finalEventId : undefined;
      this.settle(message, { status, answer, ...(finalEventId && { finalEventId }), ...(outputs.length && { outputIds: outputs.map(f => f.attachmentId) }), ...(event.error ? { error: event.error } : status === "unknown" ? { error: "outcome_unknown" } : {}) }, at);
      // Repeated after a crash: the cards the run left open are closed whichever reading settled the message.
      if (event.runId) await this.port.closeApprovals(message.to.agentId, event.runId, id => this.desk(message).withdraw(id)).catch(() => undefined);
      return;
    }
    const batch = event.eventId.startsWith("pr-") ? this.store.get<ReturnBatch>(RETURNS, event.eventId) : undefined;
    if (!batch || batch.status !== "submitted") return;
    // A Host run can already have changed files or launched tools even if its final answer
    // failed. Acknowledge delivery separately from the outcome of that run.
    if (event.runId || status === "completed" || status === "canceled" || status === "unknown") {
      const reason = status === "canceled" ? "turn_cancelled" : status === "unknown" ? "turn_outcome_unknown"
        : status === "completed" ? undefined : event.error ?? "turn_failed";
      this.store.transaction(() => {
        this.store.set(RETURNS, batch.id, { ...batch, status: "completed" });
        for (const id of batch.messageIds) this.transition(id, ["returning"], current => {
          const { reason: _prior, ...delivery } = current.delivery!;
          return { ...current, status: "returned", delivery: { ...delivery, via: "turn", ...(reason && { reason }) } };
        });
      });
      return;
    }
    this.retry(batch, event.error ?? "turn_failed");
  }
  /** A failed acknowledgement can follow a committed submission. If Router cannot confirm
   * absence, keep the submitted batch for reconciliation under its original event ID. */
  private async submissionFailed(batch: ReturnBatch, error: unknown) {
    try {
      const work = await this.port.sessions(batch.owner, batch.agentId);
      if (work.lookup(batch.id)) return;
    } catch (lookupError) {
      report("partner_return_unconfirmed", lookupError);
      return;
    }
    this.retry(batch, code(error, "turn_not_submitted"));
  }
  /** The original settlement time bounds retries even if the sender stays offline. */
  private retry(batch: ReturnBatch, reason: string) {
    this.store.transaction(() => {
      this.store.set(RETURNS, batch.id, { ...batch, status: "failed" });
      for (const id of batch.messageIds) this.transition(id, ["returning"], current =>
        ({ ...current, status: "settled", delivery: { attempts: batch.attempt, nextAttemptAt: iso(retryAt(batch.attempt)), reason } }));
    });
  }
  /** Hand settled results to their senders: one turn per sender and route, after the turn that sent them has ended. */
  private async handOver() {
    const groups = new Map<string, PartnerMessage[]>(), now = Date.now();
    for (const { value: message } of this.store.entriesByStatus<PartnerMessage>(MESSAGES, ["settled"])) {
      if (now - Date.parse(message.result!.settledAt) > UNDELIVERED_MS) {
        this.transition(message.id, ["settled"], current => ({ ...current, status: "dropped", delivery: { ...current.delivery!, reason: "undelivered_after_48_hours" } })); continue;
      }
      if (Date.parse(message.delivery!.nextAttemptAt) > now) continue;
      const key = JSON.stringify([message.owner, message.from.agentId, message.origin.sessionId, message.origin.connectionId,
        message.origin.scheduleId, message.discussion?.id, message.discussion?.round, !message.discussion && message.result?.outputIds?.length ? message.id : null]);
      groups.set(key, [...groups.get(key) ?? [], message]);
    }
    for (const group of groups.values()) {
      if (this.closed) return;
      const { owner, from, discussion } = group[0]!;
      if (discussion && group.length !== discussion.members.length) continue;
      // A result is not handed over while the turn that sent its message still runs: that turn may be waiting for it.
      const ready: PartnerMessage[] = [];
      for (const message of group) if (ready.length < BATCH && await this.port.turnEnded(from.agentId, message.origin.taskId).catch(() => false)) ready.push(message);
      if (!ready.length || (discussion && ready.length !== discussion.members.length)) continue;
      const attempt = Math.max(...ready.map(message => message.delivery!.attempts)) + 1;
      const scheduleId = ready[0]!.origin.scheduleId;
      if (scheduleId && !this.port.schedule?.(scheduleId)) {
        for (const message of ready) this.transition(message.id, ["settled"], current => ({ ...current, status: "dropped" }));
        continue;
      }
      if (scheduleId && this.outstanding(owner, ["sending","running","returning"]).some(m => m.origin.scheduleId === scheduleId)) continue;
      const origin = { ...(scheduleId && { scheduleId }), sessionId: ready[0]!.origin.sessionId, connectionId: ready[0]!.origin.connectionId, chain: Math.max(...ready.map(message => message.origin.chain)) };
      const authorization: Authorization = { feishu: ready.every(message => message.sender.feishu),
        write: !discussion && ready.every(message => message.sender.write) };
      let batch: ReturnBatch | undefined;
      try {
        const work = await this.port.sessions(owner, from.agentId);
        const wakes = this.store.get<number>(WAKES, from.agentId) ?? 0, failures = ready.every(failed);
        const connected = work.deliveryConnections().includes(origin.connectionId);
        // A thread is read on the web: a result returns there as a turn, and there is no line apart from it.
        if (!scheduleId && !discussion && failures && wakes >= FAILURE_WAKES && !this.sessions.get(sessionOf(origin.sessionId))) {
          // The sender was woken for failures often enough. The owner gets a line; the results stay readable.
          work.deliver({ eventId: `partner-notice-${digest(ready.map(message => message.id)).slice(0, 32)}`, targetSessionId: origin.sessionId, text: noticeText(ready),
            ...(connected ? { connectionId: origin.connectionId } : {}) });
          for (const message of ready) this.transition(message.id, ["settled"], current => ({ ...current, status: "returned", delivery: { ...current.delivery!, via: "notice", reason: "failure_wake_limit" } }));
          continue;
        }
        // Only what is still waiting now goes into the turn: a result may have been read with wait a moment ago.
        batch = this.store.transaction(() => {
          const taken = ready.filter(message => this.transition(message.id, ["settled"], current => ({ ...current, status: "returning" }))).map(message => message.id);
          if (!taken.length) return undefined;
          const record: ReturnBatch = { id: `pr-${digest([taken, attempt]).slice(0, 32)}`, owner, agentId: from.agentId, messageIds: taken, status: "submitted", origin, authorization,
            attempt, createdAt: iso(), reply: connected ? { connectionId: origin.connectionId } : {} };
          for (const id of taken) this.transition(id, ["returning"], current => ({ ...current, delivery: { ...current.delivery!, batchId: record.id } }));
          this.store.set(RETURNS, record.id, record);
          return record;
        });
        if (!batch) continue;
        await this.submitBatch(batch);
        this.wake();
        this.store.set(WAKES, from.agentId, failures ? wakes + 1 : 0);
      } catch (error) {
        report("partner_return_not_submitted", error);
        if (batch) await this.submissionFailed(batch, error);
        else for (const message of ready) this.transition(message.id, ["settled"], current =>
          ({ ...current, delivery: { attempts: attempt, nextAttemptAt: iso(retryAt(attempt)), reason: code(error, "turn_not_submitted") } }));
      }
    }
  }
  /** The turn that hands a batch to its sender. It answers the owner where the messages were sent from. The same batch always submits the same event. */
  private async submitBatch(batch: ReturnBatch) {
    const work = await this.port.sessions(batch.owner, batch.agentId);
    const messages = batch.messageIds.map(id => this.store.get<PartnerMessage>(MESSAGES, id)).filter((message): message is PartnerMessage => !!message);
    const senders = new Map(messages.map(message => [message.to.agentId, message.to.name])), authorization = batch.authorization;
    const first = messages[0]?.discussion;
    const context = first?.round === 1 ? this.store.get<{ hostContext: unknown }>("discussion_leader_context", first.id)?.hostContext : undefined;
    const scheduled = batch.origin.scheduleId && this.port.schedule?.(batch.origin.scheduleId);
    if (batch.origin.scheduleId && !scheduled) throw new PartnerError("partner_tool_not_authorized");
    const copies = new Map<string, string[]>();
    for (const message of messages) {
      const ids = message.result?.outputIds;
      if (!ids?.length) continue;
      const source = await this.port.sessions(batch.owner, message.to.agentId);
      const files = source.shareResult(message.id, work, batch.id, ids);
      copies.set(message.id, files.map(f => f.attachmentId));
    }
    await work.submit({ eventId: batch.id, ...(copies.size && { delegatedAttachments: [...copies.values()].flat() }),
      sessionId: batch.origin.sessionId, input: JSON.stringify(returned(messages, context)), json: true,
      // What the owner is shown in the sender's conversation: each partner's result, apart from the lines written for the model.
      display: { ...(messages[0]?.discussion ? { discussion: roundView(messages)! } : {}), partnerResults: messages.map(message => {
        const result = message.result!;
        return { messageId: message.id, ...(copies.has(message.id) && { attachmentIds: copies.get(message.id)! }), partner: { id: message.to.agentId, name: message.to.name }, intent: message.intent, status: result.status,
          ...(message.sessionId && result.finalEventId && { cover: { sessionId: message.sessionId, finalEventId: result.finalEventId } }),
          ...(result.error ? { error: result.error } : {}), answer: result.answer.trim(), durationMs: result.durationMs };
      }) },
      // One partner's results are that partner's; several partners' are the system's.
      ...(senders.size === 1 ? { sender: { kind: "agent" as const, id: [...senders.keys()][0]!, name: [...senders.values()][0]! } } : {}),
      // Router answers the owner on a channel only from the owner conversation; in a thread the answer stays in the thread.
      ...(scheduled || this.sessions.get(sessionOf(batch.origin.sessionId)) ? {} : { reply: batch.reply }),
      admission: scheduled ? routerAdmission({ ...scheduled.admission, reference: batch.id }) : { kind: "delegation", owner: batch.owner, agentId: batch.agentId, reference: batch.id,
        toolGrants: { feishu: authorization.feishu } } });
    for (const message of messages) if (!message.discussion && message.result?.status === "completed" && message.ownerAsked)
      guideResult(this.store, batch.owner, batch.agentId, message.origin.taskId, message.ownerAsked);
  }
  /** Where the owner is asked for a turn that handles a message: the conversation the message was sent from. */
  private desk(message: PartnerMessage) {
    return ownerDesk(() => this.port.sessions(message.owner, message.from.agentId), (card, sessions) => {
      const connection = message.origin.connectionId;
      // The text is what a channel shows and what stands in the transcript. `display` carries the same as members, for a
      // console to show in its own words and language.
      const operation = card.connection === undefined ? undefined : { connection: card.connection, arguments: shownArguments(card.arguments) };
      return { title: `伙伴「${message.to.name}」请求批准`,
        text: [`处理「${message.from.name}」转来的消息时需要执行：${card.summary}`,
          ...(card.command ? [card.command] : []),
          ...(operation ? [`连接：${operation.connection}`, `参数：${operation.arguments}`] : [])].join("\n"),
        display: { partnerApproval: { partner: { id: message.to.agentId, name: message.to.name }, from: { id: message.from.agentId, name: message.from.name },
          messageId: message.id, summary: card.summary, ...(card.command ? { command: card.command } : {}), ...operation } },
        ...(sessions.deliveryConnections().includes(connection) ? { connectionId: connection } : {}) };
    });
  }
}

/**
 * Router starts the text of a card raised in a turn the owner did not start with one bracketed line that says which
 * agent's message started it. In the conversation that message was sent from, the card's own first line says so.
 */
function withoutOriginLine(card: { text: string; origin?: unknown }): string {
  const [first = "", ...rest] = card.text.split("\n");
  return card.origin && rest.length && first.startsWith("［") && first.endsWith("］") ? rest.join("\n") : card.text;
}
const SHELL_LINE = /^(?:\/(?:usr\/|opt\/|bin\/|sbin\/)|\$\s|(?:bash|zsh|sh|env|sudo|git|gh|npm|npx|pnpm|yarn|node|python3?|pip3?|curl|wget|docker|kubectl|[a-z][a-z0-9_-]*cli|agent-browser|sqlite3|rg|grep|awk|sed|cat|ls|find|rm|cp|mv|mkdir|chmod|chown|tar|ssh|scp)\b)/;
/** Separate a kernel approval's human reason from its raw shell command so UIs can render the command in a code block. */
function splitApprovalSummary(text: string): { summary: string; command?: string } {
  const lines = text.split("\n");
  const cmdStart = lines.findIndex((line, index) => index > 0 && SHELL_LINE.test(line.trim()));
  if (cmdStart > 0) {
    const summary = lines.slice(0, cmdStart).join("\n").trim();
    const command = lines.slice(cmdStart).join("\n").trim();
    if (summary && command) return { summary, command };
  }
  const trimmed = text.trim();
  if (SHELL_LINE.test(trimmed)) return { summary: "执行命令", command: trimmed };
  return { summary: text };
}
