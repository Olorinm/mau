import { Hash } from "fast-sha256";
import { feature, recording, ms } from "../telemetry";
import { recovery } from "./recovery";
import { ApiError, request, type PartnerRef } from "./http";

/*
 * Router owner-ledger web channel (agent-router ADR 0005, section 8).
 * HTTP carries every command and history read; one WebSocket per tab carries events.
 * Durable events are ordered per chat by (generation, seq); gaps are repaired from history.
 * This module has no React dependency so the state machine is testable on its own.
 */

export const ledgerBase = "/_agent-router/v1/web";
/** Mau partner threads have their own write surface. Other observed chats remain read-only. */
export const partnerThreadChat = (id: string) => /^obs:([^:]+):(ps-[0-9a-f]{32})$/.exec(id);

// ---- Shared types (ADR 0005 §8.2) ----
export type Actor = { type: "person" | "agent" | "system" | "external"; id: string; name: string };
export type ChannelTag = { kind: "web" | "room" | "feishu" | "grove-mail" | "telegram" | "weixin" | "schedule"; label?: string };
export type AttachmentRef = { attachmentId: string; name: string; contentType: string; size: number | null; sha256: string | null; url: string };
export type DeliveryState = { deliveryId: string; channel: ChannelTag; status: "queued" | "sending" | "sent" | "suppressed" | "rejected" | "unknown" | "replied"; error?: string };
export type CardStatus = "pending" | "answered" | "approved" | "rejected" | "expired" | "canceled";
// `display` is what Mau attaches to an input or a card of a partner, for showing it apart from the text written for
// the model or a channel. Router keeps it and does not read it; an event recorded without it has only its text.
export type PartnerIntent = "relay" | "ask";
/** One partner's result, handed back in the conversation its message was sent from. */
export interface PartnerResult {
  cover?: { sessionId: string; finalEventId: string };
  attachmentIds?: string[];
  messageId: string; partner: PartnerRef; intent: PartnerIntent;
  status: "completed" | "failed" | "cancelled" | "canceled" | "rejected" | "unknown";
  /** Why it is not completed: a code or the partner runtime's own words. */
  error?: string;
  /** The partner's answer; empty when it gave none. */
  answer: string;
  /** Characters left out of a long answer; the whole answer is in that partner's conversation. */
  cut?: number;
  durationMs: number;
}
export interface DiscussionRound { discussionId: string; round: number; background?: string }
export interface MessageDisplay {
  scheduleRule?: string;
  scheduleReport?: string;
  collaboration?: import("./client").Collaboration;
  discussion?: DiscussionRound;
  /** A partner's message in the recipient's conversation; `text` is what the sender wrote. */
  partnerMessage?: { id: string; intent: PartnerIntent; from: PartnerRef; text: string };
  /** The results of a partner's messages, in the sender's conversation. */
  partnerResults?: PartnerResult[];
  /**
   * The first input of a thread the owner or the partner itself opened: the owner's words, and what the thread took
   * along as it was said (`by`: `owner`, `you` for the partner, or a name). `by` of the opening: the partner, when it opened the thread.
   */
  forwarded?: { source: string; supplements: string[] };
  threadOpening?: { by?: PartnerRef; supplements?: string[]; source: string; sourceEventId?: string | null; quotes: Array<{ by: string; text: string }>; asked: string };
}
/** A rule the Agent asked to create, change or enable, as it will run once the owner confirms. `notify`: a connection id, `web`, or null for none. */
export interface ScheduleConfirmation {
  kind: "create" | "update" | "resume"; name: string; schedule: import("./client").Schedule; timeZone: string;
  execution: "agent" | "direct"; instruction: string; connections: string[]; operations?: string[]; skills: string[]; precheck?: string; notify: string | null;
}
export interface CardDisplay {
  scheduleConfirmation?: ScheduleConfirmation;
  /** `partner` asks to run an operation while it handles a message of `from`; `arguments` is JSON text. */
  partnerApproval?: { partner: PartnerRef; from: PartnerRef; messageId: string; summary: string; command?: string; connection?: string; arguments?: string };
}
export interface Card {
  canRetry?: boolean;
  cardId: string; agentId: string; turnId: string; claimId: string; callId: string;
  kind: "question" | "approval" | "connector_approval" | "sensitive";
  /**
   * Phase 4: from the callId prefix; `router` marks Router's own cards (the unknown-turn "重新执行 / 不用了") and
   * `product` a card Mau put in the conversation that belongs to no run (a partner's approval request).
   */
  source?: "host" | "mau-approval" | "mau-handoff" | "router" | "product";
  text: string;
  choices: Array<{ choiceId: string; label: string; style?: "primary" | "danger" }>;
  freeText: boolean;
  native?: { method: string; params: unknown };
  deadlineAt: string | null; status: CardStatus;
  summary?: string;
  display?: CardDisplay;
}
export type TurnState = "queued" | "running" | "waiting" | "completed" | "failed" | "canceled" | "unknown";
export type ChatEventBody =
  | { kind: "message"; role: "user" | "assistant"; text: string; html?: string; attachments?: AttachmentRef[]; quotedAttachments?: AttachmentRef[];
      mentions?: { agentIds: string[]; all: boolean }; replyTo?: string; replySegment?: AnswerSegment; segments?: AnswerSegment[]; final?: boolean; possibleDuplicate?: boolean;
      deliveries?: DeliveryState[];
      /** Router phase 3: the stored target of a redaction (empty text), also when the `redaction` event is not loaded. */
      redacted?: boolean;
      /** Phase 4: steered into a running turn (rendered inside its run surface). */
      steer?: boolean;
      steerStatus?: string; steerError?: string;
      /** What started an input that no channel message carried; `delegation` is a partner's message or its results. */
      origin?: "work" | "delegation" | "schedule"; display?: MessageDisplay }
  | { kind: "notice"; code?: string; text: string; level: "info" | "warning" }
  | { kind: "action"; targetCardId: string; label: string }
  | { kind: "card"; card: Card }
  | { kind: "card.update"; cardId: string; status: CardStatus; answeredBy?: Actor; summary?: string }
  | { kind: "turn"; agentId: string; state: TurnState; phase?: "starting"; inputEventIds: string[]; error?: string }
  | { kind: "steer.update"; targetEventId: string; targetTurnId?: string; steerStatus: string; steerError?: string; steer?: boolean; possibleDuplicate?: boolean }
  | { kind: "delivery"; targetEventId: string; delivery: DeliveryState }
  | { kind: "edit"; targetEventId: string; text: string }
  | { kind: "redaction"; targetEventId: string }
  | { kind: "reaction"; targetEventId: string; key: string; removed: boolean }
  | { kind: "window"; window: number; reason: "reset" | "migration" }
  | { kind: "member"; action: "add" | "remove" | "rename"; member?: Actor; title?: string };
export type ChatEvent = {
  chatId: string; seq: number; generation: number; eventId: string; at: string;
  sender: Actor; channel?: ChannelTag; turnId?: string; idempotencyKey?: string;
} & ChatEventBody;
type ReadReceipt = { chatId: string; readSeq: number; lastSeq: number; generation: number; unread: number };
export interface ChatSummary {
  chatId: string; kind: "dm" | "group" | "observed"; title: string; agentIds: string[];
  readOnly: boolean; lastSeq: number; generation: number; readSeq: number; unread: number;
  lastEvent: { eventId: string; at: string; preview: string; sender: Actor } | null;
  activeTurns: number; pendingCards: number; updatedAt: string;
}
export interface AnswerSegment { id: string; text: string; phase?: "final_answer" }
export interface Inflight { segments?: AnswerSegment[]; turnId: string; agentId: string; text: string; updatedAt: string; afterSeq: number }
export interface EventPage {
  chatId: string; generation: number; lastSeq: number;
  mode: "page" | "delta" | "reset";
  reset?: { reason: "generation_changed" | "gap_too_large" | "not_found" };
  events: ChatEvent[];
  olderCursor: number | null;
  newerCursor: number | null;
  inflight: Inflight[];
}
export interface SendRequest {
  idempotencyKey: string; text: string; attachments?: string[];
  mentions?: { agentIds: string[]; all?: boolean }; replySegmentId?: string; replyTo?: string;
}
export interface SendResponse {
  status: "accepted" | "duplicate"; event: ChatEvent;
  addressed: Array<{ agentId: string; state: "queued" | "control" | "not_addressed" }>;
}
/**
 * Owner redaction (撤回) of an own web message, ADR 0005 §16.4 (decision 4e; Router serves it from phase 3 with `send`):
 * `POST /chats/:chatId/events/:eventId/redact` with an idempotency key, answered with the stored `redaction` event,
 * the same way a send is answered with its stored message. `dropped`: the input had not started yet.
 */
export interface RedactResponse { status: "accepted" | "duplicate"; event: ChatEvent; dropped?: boolean }
export interface TurnDetail {
  turnId: string; chatId: string; agentId: string; state: string; phase?: "starting"; admission: string;
  inputEventIds: string[]; finalEventId: string | null; cardIds: string[];
  runs: Array<{ claimId: string; runId: string | null; toolCount?: number; summary?: {durationMs?:number;plan?:{done:number;total:number};rejected?:boolean;externalFailed?:boolean}; phase: "checking" | "submitting" | "running" | "finished" | "unknown"; error: string | null }>;
}
export type AnswerBody = { choiceId: string } | { text: string } | { result: unknown };
export type AnswerRequest = { idempotencyKey: string } & AnswerBody;
export interface AnswerResponse { status: "accepted" | "duplicate" | "stale"; card: Card }
export interface ResetResponse { window: number; event: ChatEvent }
export interface PurgeResponse { generation: number; purgedEvents: number; window: number }
export type CancelResponse = { status: "accepted" } | { status: "already_finished"; state: string };
export type SteerResponse = { status: "accepted"; event: ChatEvent } | { status: "unsupported" | "busy" | "not-applied" };
export interface LedgerMe {
  person: { id: string; name: string }; ownerId: string; identities: unknown[];
  /** Request and attachment limits (`attachmentLimits`). */
  limits?: Record<string, unknown>;
}
/** A verified `(provider, namespace, subject)` of the owner (ADR 0005 phase 6 implementation notes). */
export interface PersonIdentity {
  identityId: string; personId: string; provider: string; namespace: string; subject: string;
  verifiedBy: "login" | "config" | "pairing" | "admin" | string; createdAt: string; lastSeenAt: string | null;
  removable: boolean; fixed?: "identity_from_config" | "identity_in_use";
}
export interface PairingCode { id: string; code: string; expiresAt: string; instructions: string }
export interface PendingPairingCode { id: string; createdAt: string; expiresAt: string }
export interface HistoryQuery { before?: number; after?: number; generation?: number; limit?: number; strict?: boolean }

// ---- HTTP ----
const keyPattern = /^[A-Za-z0-9_-]{16,128}$/;
export function newIdempotencyKey(): string {
  return crypto.randomUUID();
}

async function failure(response: Response): Promise<ApiError> {
  const data = await response.json().catch(() => undefined) as { error?: unknown } | undefined;
  return new ApiError(typeof data?.error === "string" && /^[A-Za-z0-9_]+$/.test(data.error) ? data.error
    : response.status === 429 ? "rate_limited" : "request_failed", response.status);
}

export function ledgerApi(token: string, base = ledgerBase) {
  const chat = (id: string) => base + "/chats/" + encodeURIComponent(id);
  const signalOf = (signal?: AbortSignal) => signal ? { signal } : {};
  return {
    me: (signal?: AbortSignal) => request<LedgerMe>(base + "/me", { token, ...signalOf(signal) }),
    socketTicket: () => request<{ ticket: string; expiresAt: string }>(base + "/socket-tickets", { token, body: {}, replay: true }),
    chats: (cursor?: string | null, signal?: AbortSignal) => request<{ data: ChatSummary[]; next: string | null }>(
      base + "/chats?" + new URLSearchParams({ archived: "false", ...(cursor ? { cursor } : {}) }), { token, ...signalOf(signal) }),
    openDm: (agentId: string) => request<ChatSummary>(base + "/chats/dm", { token, body: { agentId } }),
    chat: (chatId: string, signal?: AbortSignal) => request<ChatSummary & { members: Actor[] }>(chat(chatId), { token, ...signalOf(signal) }),
    events: (chatId: string, query: HistoryQuery = {}, signal?: AbortSignal) => {
      const params = new URLSearchParams();
      if (query.before !== undefined) params.set("before", String(query.before));
      if (query.after !== undefined) params.set("after", String(query.after));
      if (query.generation !== undefined) params.set("generation", String(query.generation));
      if (query.limit !== undefined) params.set("limit", String(query.limit));
      if (query.strict) params.set("strict", "true");
      const search = params.toString();
      return request<EventPage>(chat(chatId) + "/events" + (search ? "?" + search : ""), { token, ...signalOf(signal) });
    },
    send: (chatId: string, body: SendRequest) => {
      if (!keyPattern.test(body.idempotencyKey)) throw new ApiError("invalid_idempotency_key", 0);
      return request<SendResponse>(chat(chatId) + "/messages", { token, body, replay: true });
    },
    redact: (chatId: string, eventId: string, idempotencyKey: string, deleteReply = false) => {
      if (!keyPattern.test(idempotencyKey)) throw new ApiError("invalid_idempotency_key", 0);
      const path = chat(chatId);
      return request<RedactResponse>(path + "/events/" + encodeURIComponent(eventId) + "/redact", { token, body: { idempotencyKey, ...(deleteReply ? { deleteReply } : {}) } });
    },
    /** "新对话": 409 `session_busy` while a turn runs, unless `cancelActive` (ADR 0005 16.3). */
    reset: (chatId: string, idempotencyKey: string, cancelActive = false) =>
      request<ResetResponse>(chat(chatId) + "/reset", { token, body: { idempotencyKey, ...(cancelActive ? { cancelActive: true } : {}) } }),
    /** Permanent; `confirm` must equal the chat id (typed confirmation, ADR 0005 16.4). */
    purge: (chatId: string, confirm: string, idempotencyKey: string, cancelActive = false) =>
      request<PurgeResponse>(chat(chatId) + "/purge", { token, body: { idempotencyKey, confirm, ...(cancelActive ? { cancelActive: true } : {}) } }),
    /** The live card: while a handoff card is pending it carries the private link (`native.params.handoff`), which history never stores. */
    card: (chatId: string, cardId: string, signal?: AbortSignal) => request<Card>(chat(chatId) + "/cards/" + encodeURIComponent(cardId), { token, ...signalOf(signal) }),
    read: (chatId: string, seq: number) => request<{ readSeq: number; unread: number; linked?: ReadReceipt[] }>(chat(chatId) + "/read", { token, body: { seq } }),
    turn: (chatId: string, turnId: string, signal?: AbortSignal) => request<TurnDetail>(chat(chatId) + "/turns/" + encodeURIComponent(turnId), { token, ...signalOf(signal) }),
    cancelTurn: (chatId: string, turnId: string) => {
      const path = chat(chatId);
      return request<CancelResponse>(path + "/turns/" + encodeURIComponent(turnId) + "/cancel", { token, body: {} });
    },
    steer: (chatId: string, turnId: string, text: string, idempotencyKey = newIdempotencyKey(), attachments?: string[]) => {
      const path = chat(chatId);
      return request<SteerResponse>(path + "/turns/" + encodeURIComponent(turnId) + "/steer", { token, body: { idempotencyKey, text, attachments } });
    },
    answerCard: (chatId: string, cardId: string, answer: AnswerRequest) => {
      if (!keyPattern.test(answer.idempotencyKey)) throw new ApiError("invalid_idempotency_key", 0);
      const path = chat(chatId);
      return request<AnswerResponse>(path + "/cards/" + encodeURIComponent(cardId) + "/answer", { token, body: answer });
    },
    createGroup: (title: string, agentIds: string[], idempotencyKey = newIdempotencyKey()) =>
      request<ChatSummary>(base + "/groups", { token, body: { idempotencyKey, title, agentIds } }),
    updateGroup: (roomId: string, patch: { title?: string; archived?: boolean }) =>
      request<ChatSummary>(base + "/groups/" + encodeURIComponent(roomId), { token, method: "PATCH", body: patch }),
    addMember: (roomId: string, agentId: string) =>
      request<{ members: Actor[] }>(base + "/groups/" + encodeURIComponent(roomId) + "/members", { token, body: { agentId } }),
    removeMember: (roomId: string, agentId: string) =>
      request<{ members: Actor[] }>(base + "/groups/" + encodeURIComponent(roomId) + "/members/" + encodeURIComponent(agentId), { token, method: "DELETE" }),
    identities: (signal?: AbortSignal) => request<{ data: PersonIdentity[] }>(base + "/identities", { token, ...signalOf(signal) }),
    revokeIdentity: (identityId: string) => request<null>(base + "/identities/" + encodeURIComponent(identityId), { token, method: "DELETE" }),
    pairingCodes: (signal?: AbortSignal) => request<{ data: PendingPairingCode[] }>(base + "/identities/pairing-codes", { token, ...signalOf(signal) }),
    createPairingCode: () => request<PairingCode>(base + "/identities/pairing-codes", { token, body: {} }),
    cancelPairingCode: (id: string) => request<null>(base + "/identities/pairing-codes/" + encodeURIComponent(id), { token, method: "DELETE" }),
    /**
     * Raw-body upload (ADR 0005 16.5, client contract 8): the body is the `Blob` itself, never a `ReadableStream`, so the
     * browser sets `Content-Length`. In a browser it goes through XMLHttpRequest for upload progress; elsewhere through fetch.
     */
    async uploadAttachment(file: Blob, name: string, options: AbortSignal | UploadOptions = {}): Promise<AttachmentRef> {
      const { signal, onProgress, maxBytes } = options instanceof AbortSignal ? { signal: options } as UploadOptions : options;
      if (maxBytes !== undefined && file.size > maxBytes) throw new ApiError("attachment_too_large", 413);
      return recovery.run(token, false, async token => {
        const headers = {
          // An edge login (Cloudflare Access) has no token: no bearer, the edge adds its JWT.
          Accept: "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}),
          "Content-Type": file.type || "application/octet-stream",
          "X-File-Name": "UTF-8''" + encodeURIComponent(name),
          "X-Sha256": await sha256Hex(file, signal),
        };
        if (typeof XMLHttpRequest === "function") return xhrUpload(base + "/attachments", file, headers, onProgress, signal);
        const response = await fetch(base + "/attachments", {
          // Same-origin cookies let an edge access gate (Cloudflare Access) pass the request.
          method: "POST", credentials: "same-origin", redirect: "error", body: file, headers,
          ...signalOf(signal),
        }).catch(() => { throw new ApiError(signal?.aborted ? "upload_aborted" : "network_error", 0); });
        if (!response.ok) throw await failure(response);
        const ref = await response.json() as AttachmentRef;
        onProgress?.(file.size, file.size);
        return ref;
      }, signal);
    },
    /** An img can load the URL directly with an edge session. A local session needs the bearer header on download. */
    directImageUrl: (attachmentId: string) => token ? undefined : attachmentUrl(attachmentId, base),
    async downloadAttachment(attachment: string | Pick<AttachmentRef, "attachmentId">, signal?: AbortSignal): Promise<Blob> {
      return recovery.run(token, true, async token => {
        const response = await fetch(attachmentUrl(attachment, base), {
          credentials: "same-origin", redirect: "error", headers: token ? { Authorization: `Bearer ${token}` } : {}, ...signalOf(signal),
        }).catch(() => { throw new ApiError("network_error", 0); });
        if (!response.ok) throw await failure(response);
        return response.blob();
      }, signal);
    },
  };
}
export type LedgerApi = ReturnType<typeof ledgerApi>;

// ---- Attachments (ADR 0005 16.5) ----
export interface UploadOptions {
  signal?: AbortSignal;
  /** Bytes sent so far and the total, as the browser reports them. */
  onProgress?(loaded: number, total: number): void;
  /** `limits.attachmentBytes`: larger files are refused before any bytes are sent (413 `attachment_too_large`). */
  maxBytes?: number;
}
async function sha256Hex(file: Blob, signal?: AbortSignal): Promise<string> {
  const hash = new Hash(), reader = file.stream().getReader();
  try {
    for (;;) {
      if (signal?.aborted) throw new ApiError("upload_aborted", 0);
      const { value, done } = await reader.read();
      if (done) break;
      hash.update(value);
    }
  } finally { reader.releaseLock(); }
  return [...hash.digest()].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function xhrUpload(url: string, file: Blob, headers: Record<string, string>, onProgress: UploadOptions["onProgress"], signal: AbortSignal | undefined): Promise<AttachmentRef> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new ApiError("upload_aborted", 0)); return; }
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    xhr.open("POST", url);
    // Same-origin requests carry the edge access cookie by default (`withCredentials` only affects cross-origin).
    for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value);
    xhr.upload.onprogress = (event) => { if (event.lengthComputable) onProgress?.(event.loaded, event.total); };
    xhr.onload = () => {
      signal?.removeEventListener("abort", abort);
      let data: { error?: unknown } | undefined;
      try { data = JSON.parse(xhr.responseText); } catch { data = undefined; }
      if (xhr.status === 201 || xhr.status === 200) { onProgress?.(file.size, file.size); resolve(data as unknown as AttachmentRef); return; }
      reject(new ApiError(typeof data?.error === "string" && /^[A-Za-z0-9_]+$/.test(data.error) ? data.error
        : xhr.status === 429 ? "rate_limited" : xhr.status === 413 ? "attachment_too_large" : "request_failed", xhr.status));
    };
    xhr.onerror = () => { signal?.removeEventListener("abort", abort); reject(new ApiError("network_error", 0)); };
    xhr.onabort = () => { signal?.removeEventListener("abort", abort); reject(new ApiError("upload_aborted", 0)); };
    signal?.addEventListener("abort", abort, { once: true });
    xhr.send(file);
  });
}
/**
 * The same-origin download URL (`/_agent-router/v1/web/attachments/<id>`, the `url` the server returns). It is built
 * from the id, so a stored or forged `url` can never point the console at another origin or path.
 */
export function attachmentUrl(attachment: string | Pick<AttachmentRef, "attachmentId">, base = ledgerBase): string {
  return base + "/attachments/" + encodeURIComponent(typeof attachment === "string" ? attachment : attachment.attachmentId);
}
export type AttachmentKind = "image" | "text" | "file";
/** Inline images: raster types only (SVG downloads like any other file). */
export function attachmentKind(contentType: string): AttachmentKind {
  return /^image\/(png|jpeg|gif|webp|avif|bmp)$/.test(contentType) ? "image" : contentType.startsWith("text/") ? "text" : "file";
}
export function formatBytes(size: number | null | undefined): string {
  if (size === null || size === undefined) return "";
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(size < 10 * 1024 ? 1 : 0)} KB`;
  return `${(size / 1024 / 1024).toFixed(size < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}
/** Attachment limits from `GET /me` (`limits.attachmentBytes`, `attachmentsPerMessage`), with the ADR defaults. */
export function attachmentLimits(me: LedgerMe | null | undefined): { bytes: number; perMessage: number; messageBytes: number; quotaBytes: number | null } {
  const limits = me?.limits ?? {}, number = (value: unknown, fallback: number) => typeof value === "number" && value > 0 ? value : fallback;
  return { bytes: number(limits.attachmentBytes, 256 * 1024 * 1024), perMessage: number(limits.attachmentsPerMessage, 16),
    messageBytes: number(limits.attachmentMessageBytes, 512 * 1024 ** 2),
    quotaBytes: typeof limits.attachmentQuotaBytes === "number" ? limits.attachmentQuotaBytes : null };
}

export interface DraftAttachment {
  id: string; chatId: string; name: string; contentType: string; size: number; kind: AttachmentKind;
  state: "uploading" | "ready" | "failed";
  /** Bytes sent so far while uploading. */
  loaded: number;
  error?: string; ref?: AttachmentRef;
  /** A local object URL for image previews in the composer. */
  previewUrl?: string;
}
interface DraftEntry { item: DraftAttachment; file?: File; abort?: AbortController }
export interface AttachmentDraftOptions {
  limits?(): { bytes: number; perMessage: number; messageBytes?: number };
  preview?(file: File): string | undefined;
  revoke?(url: string): void;
  id?(): string;
}
/**
 * Composer attachments per chat: each picked, pasted or dropped file is uploaded at once (one at a time per chat),
 * with progress; too many or too large files fail before upload. A send takes the uploaded references.
 */
export class AttachmentDrafts {
  private readonly chats = new Map<string, DraftEntry[]>();
  private readonly queues = new Map<string, Promise<void>>();
  private readonly listeners = new Set<() => void>();
  private version = 0;
  private next = 0;
  constructor(private readonly upload: (file: File, name: string, options: UploadOptions) => Promise<AttachmentRef>, private readonly options: AttachmentDraftOptions = {}) {}
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  getVersion = () => this.version;
  private notify() { this.version++; for (const listener of this.listeners) listener(); }
  private entries(chatId: string) { let list = this.chats.get(chatId); if (!list) this.chats.set(chatId, list = []); return list; }
  list(chatId: string): DraftAttachment[] { return (this.chats.get(chatId) ?? []).map((entry) => entry.item); }
  get hasDrafts(): boolean { return this.chats.size > 0; }
  busy(chatId: string): boolean { return this.list(chatId).some((item) => item.state === "uploading"); }
  ready(chatId: string): AttachmentRef[] { return this.list(chatId).flatMap((item) => item.state === "ready" && item.ref ? [item.ref] : []); }
  /** Only after an Access renewal. Keep uploaded references, never raw files or expiring blob URLs. */
  saveForReload(owner: string, storage: Storage = sessionStorage) {
    const ready = [...this.chats.keys()].map(chatId => [chatId, this.ready(chatId)] as const).filter(([, files]) => files.length);
    if (ready.length) storage.setItem("mau.reloadUploads", JSON.stringify({ owner, ready }));
  }
  restoreAfterReload(owner: string, storage: Storage = sessionStorage) {
    const raw = storage.getItem("mau.reloadUploads");
    if (!raw) return;
    storage.removeItem("mau.reloadUploads");
    try {
      const saved = JSON.parse(raw);
      if (saved?.owner !== owner || !Array.isArray(saved.ready)) return;
      for (const [chatId, files] of saved.ready) {
        if (typeof chatId !== "string" || !Array.isArray(files) || this.chats.has(chatId)) continue;
        for (const ref of files) {
          if (typeof ref?.attachmentId !== "string" || typeof ref.name !== "string" || typeof ref.contentType !== "string" || !Number.isFinite(ref.size)) continue;
          this.entries(chatId).push({ item: { id: `draft-${++this.next}`, chatId, ref, state: "ready", name: ref.name,
            contentType: ref.contentType, size: ref.size, loaded: ref.size, kind: attachmentKind(ref.contentType) } });
        }
      }
      this.notify();
    } catch { /* Ignore malformed session data. */ }
  }
  add(chatId: string, files: readonly File[]): void {
    if (!files.length) return;
    const list = this.entries(chatId);
    for (const file of files) {
      const kind = attachmentKind(file.type), name = file.name || "attachment";
      const preview = kind === "image" ? this.options.preview?.(file) : undefined;
      const item: DraftAttachment = { id: this.options.id?.() ?? `draft-${++this.next}`, chatId, name, contentType: file.type || "application/octet-stream",
        size: file.size, kind, state: "uploading", loaded: 0, ...(preview ? { previewUrl: preview } : {}) };
      const entry: DraftEntry = { item, file };
      list.push(entry);
      this.enqueue(entry);
    }
    this.notify();
  }
  private fail(entry: DraftEntry, error: string) { entry.item = { ...entry.item, state: "failed", error }; }
  private enqueue(entry: DraftEntry) {
    const limits = this.options.limits?.() ?? attachmentLimits(null);
    const active = this.entries(entry.item.chatId).filter(other => other.item.state !== "failed");
    if (active.length > limits.perMessage) return this.fail(entry, "too_many_attachments");
    if (entry.item.size > limits.bytes) return this.fail(entry, "attachment_too_large");
    if (active.reduce((n, other) => n + other.item.size, 0) > (limits.messageBytes ?? 512 * 1024 ** 2))
      return this.fail(entry, "attachments_too_large");
    const chatId = entry.item.chatId, prior = this.queues.get(chatId) ?? Promise.resolve();
    entry.abort = new AbortController();
    const run = prior.then(() => this.send(entry));
    this.queues.set(chatId, run);
    void run.finally(() => { if (this.queues.get(chatId) === run) this.queues.delete(chatId); });
  }
  private async send(entry: DraftEntry) {
    if (!entry.file || !this.has(entry) || entry.abort?.signal.aborted) return;
    try {
      const limits = this.options.limits?.();
      const ref = await this.upload(entry.file, entry.item.name, { signal: entry.abort!.signal, ...(limits ? { maxBytes: limits.bytes } : {}),
        onProgress: (loaded) => { if (!this.has(entry)) return; entry.item = { ...entry.item, loaded }; this.notify(); } });
      if (!this.has(entry)) return;
      entry.item = { ...entry.item, state: "ready", loaded: entry.item.size, ref };
      delete entry.item.error;
    } catch (error) {
      if (!this.has(entry)) return;
      this.fail(entry, error instanceof ApiError ? error.code : "request_failed");
    }
    this.notify();
  }
  private has(entry: DraftEntry) { return this.chats.get(entry.item.chatId)?.includes(entry) ?? false; }
  /** Upload a failed file again (not for files refused by the limits). */
  retry(chatId: string, id: string) {
    const entry = this.chats.get(chatId)?.find((other) => other.item.id === id);
    if (!entry || entry.item.state !== "failed" || ["too_many_attachments", "attachment_too_large", "attachments_too_large"].includes(entry.item.error ?? "")) return;
    entry.item = { ...entry.item, state: "uploading", loaded: 0 }; delete entry.item.error;
    this.enqueue(entry);
    this.notify();
  }
  remove(chatId: string, id: string) {
    const list = this.chats.get(chatId), index = list?.findIndex((entry) => entry.item.id === id) ?? -1;
    if (!list || index < 0) return;
    const [entry] = list.splice(index, 1);
    if (!list.length) this.chats.delete(chatId);
    entry!.abort?.abort();
    if (entry!.item.previewUrl) this.options.revoke?.(entry!.item.previewUrl);
    this.notify();
  }
  /** The uploaded references for a send; the chat's drafts are cleared (failed ones too). */
  take(chatId: string): AttachmentRef[] {
    const refs = this.ready(chatId);
    for (const entry of this.chats.get(chatId) ?? []) { entry.abort?.abort(); if (entry.item.previewUrl) this.options.revoke?.(entry.item.previewUrl); }
    this.chats.delete(chatId);
    this.notify();
    return refs;
  }
}
/** What the state machine needs from HTTP; tests supply a fake server. */
export type LedgerTransport = Pick<LedgerApi, "socketTicket" | "events" | "send" | "read" | "chats" | "redact">;
/** Phase 4 commands (cards and control); a transport without them cannot answer, reset or purge. */
export type LedgerCommands = Pick<LedgerApi, "answerCard" | "reset" | "purge" | "steer" | "cancelTurn">;

// ---- Socket ----
export interface LedgerSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number; reason?: string }) => void) | null;
  onerror: ((event: unknown) => void) | null;
}
export type SocketFactory = (url: string) => LedgerSocket;
export interface LedgerClock {
  now(): number;
  random(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}
const systemClock: LedgerClock = {
  now: () => Date.now(), random: () => Math.random(),
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};
export function browserSocketUrl(ticket: string, location: Pick<Location, "protocol" | "host"> = globalThis.location): string {
  return `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}${ledgerBase}/socket?` + new URLSearchParams({ ticket });
}

// ---- State machine ----
export type ConnectionState = "idle" | "connecting" | "open" | "reconnecting" | "closed";
export interface PendingSend {
  steerTurnId?: string;
  idempotencyKey: string; chatId: string; text: string; attachments: AttachmentRef[];
  mentions?: { agentIds: string[]; all?: boolean }; replySegmentId?: string; replyTo?: string;
  state: "sending" | "accepted" | "failed" | "rejected"; error?: string; createdAt: number;
  /** Transmissions so far; network failures are retried automatically with the same key. */
  attempts: number;
  /** Set while an automatic retry is scheduled (epoch ms). */
  retryAt?: number;
}
export interface PendingRedaction { chatId: string; eventId: string; idempotencyKey: string; state: "sending" | "failed" | "rejected"; error?: string }
/**
 * A card answer in flight. `stale`: another surface (chat, run view, another tab) answered first; the card's own
 * `card.update` closes it. A network failure keeps the key, so a retry cannot answer twice.
 */
export interface PendingAnswer { chatId: string; cardId: string; idempotencyKey: string; body: AnswerBody; state: "sending" | "failed" | "rejected" | "stale"; error?: string }
export interface LedgerChatView {
  chatId: string; loaded: boolean; generation: number; lastSeq: number; readSeq: number;
  events: readonly ChatEvent[]; hasOlder: boolean; inflight: readonly Inflight[];
  pending: readonly PendingSend[]; redactions: readonly PendingRedaction[]; answers: readonly PendingAnswer[]; error?: string;
}
interface ChatState {
  chatId: string; loaded: boolean; generation: number; lastSeq: number; readSeq: number;
  events: ChatEvent[]; olderCursor: number | null;
  inflight: Map<string, Inflight>;
  /** Live frames past a gap, kept until history fills it. */
  buffered: Map<number, ChatEvent>;
  requestedSeq?: number;
  repair?: Promise<void>; retry?: unknown;
  olderRequest?: Promise<void>;
  error?: string; view?: LedgerChatView;
}
interface Request { method: string; chatIds: string[] }

const terminalTurn = new Set<TurnState>(["completed", "failed", "canceled", "unknown"]);
const retryable = (error: unknown) => !(error instanceof ApiError) || error.status === 0 || error.status === 429 || error.status >= 500;

export interface LedgerClientOptions {
  socket: SocketFactory;
  onReconnectAttempt?(attempt: number): void;
  socketUrl?: (ticket: string) => string;
  clock?: LedgerClock;
  idempotencyKey?: () => string;
  /** Maximum reconnect delay; the base doubles from 1 s. */
  maxBackoffMs?: number;
  /** Automatic resends after a network failure (1 s, 2 s, 4 s …); then the bubble waits for a manual retry. */
  sendRetries?: number;
}

/**
 * Owner-scoped chat state over the ledger web API: history pages, a live socket with per-chat seq,
 * gap catch-up, reset/snapshot reloads, reconnect with backoff, and optimistic sends deduped by idempotencyKey.
 */
export class LedgerClient {
  readonly chats = new Map<string, ChatSummary>();
  connection: { state: ConnectionState; epoch?: string; attempt: number; error?: string } = { state: "idle", attempt: 0 };
  private readonly states = new Map<string, ChatState>();
  /** Chats the UI has open; they are (re)subscribed on every socket. */
  private readonly open = new Set<string>();
  private readonly pending = new Map<string, PendingSend>();
  get hasPendingSends() { return this.pending.size > 0; }
  private readonly resend = new Map<string, unknown>();
  private readonly redactions = new Map<string, PendingRedaction>();
  private readonly answers = new Map<string, PendingAnswer>();
  private readonly listeners = new Set<() => void>();
  private readonly requests = new Map<string, Request>();
  private readonly clock: LedgerClock;
  private socket: LedgerSocket | undefined;
  private reconnectTimer: unknown;
  private reauthorizedAt = -Infinity;
  private heartbeat: unknown;
  private dialGeneration = 0;
  private maxSubscriptions = 200;
  private subscribed = new Set<string>();
  private readonly confirmed = new Map<string, number>();
  private heartbeatMs = 30_000;
  private lastFrameAt = 0;
  private nextRequest = 1;
  private version = 0;
  private stopped = true;

  constructor(private readonly api: LedgerTransport & Partial<LedgerCommands>, private readonly options: LedgerClientOptions) {
    this.clock = options.clock ?? systemClock;
  }

  // -- observation (useSyncExternalStore) --
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  getVersion = () => this.version;
  private notify() {
    this.version++;
    for (const state of this.states.values()) delete state.view;
    for (const listener of this.listeners) listener();
  }

  view(chatId: string): LedgerChatView {
    const state = this.state(chatId);
    if (state.view) return state.view;
    const shown = new Set(state.events.flatMap((event) => event.idempotencyKey ? [event.idempotencyKey] : []));
    return state.view = {
      chatId, loaded: state.loaded, generation: state.generation, lastSeq: state.lastSeq, readSeq: state.readSeq,
      events: state.events, hasOlder: state.olderCursor !== null, inflight: [...state.inflight.values()],
      pending: [...this.pending.values()].filter((item) => item.chatId === chatId && (item.state === "rejected" || !shown.has(item.idempotencyKey))),
      redactions: [...this.redactions.values()].filter((item) => item.chatId === chatId),
      answers: [...this.answers.values()].filter((item) => item.chatId === chatId),
      ...(state.error ? { error: state.error } : {}),
    };
  }
  eventCount(chatId: string) { return this.states.get(chatId)?.events.length ?? 0; }
  private state(chatId: string): ChatState {
    let state = this.states.get(chatId);
    if (!state) {
      state = { chatId, loaded: false, generation: 0, lastSeq: 0, readSeq: this.chats.get(chatId)?.readSeq ?? 0,
        events: [], olderCursor: null, inflight: new Map(), buffered: new Map() };
      this.states.set(chatId, state);
    }
    return state;
  }

  // -- chat index --
  private indexRequest = 0;
  async loadChats(signal?: AbortSignal) {
    const request = ++this.indexRequest;
    const before = new Map(this.chats);
    const incoming = new Map<string, ChatSummary>();
    let cursor: string | null = null;
    do {
      const page: { data: ChatSummary[]; next: string | null } = await this.api.chats(cursor, signal);
      signal?.throwIfAborted();
      if (request !== this.indexRequest) return [...this.chats.values()];
      for (const summary of page.data) incoming.set(summary.chatId, summary);
      cursor = page.next;
    } while (cursor);
    // Commit all pages together. An openDm, read or socket update during the request wins over its snapshot.
    for (const [id, summary] of incoming) if (this.chats.get(id) === before.get(id)) this.applySummary(summary);
    for (const [id, old] of before) if (!incoming.has(id) && this.chats.get(id) === old) this.chats.delete(id);
    this.notify();
    return [...this.chats.values()];
  }
  updateSummary(summary: ChatSummary) {
    this.applySummary(summary);
    this.notify();
  }
  private applySummary(summary: ChatSummary) {
    this.confirmed.set(summary.chatId, Math.max(this.confirmed.get(summary.chatId) ?? 0, summary.readSeq));
    const state = this.states.get(summary.chatId);
    // A summary taken before a read this page has already sent still counts what was read since.
    const ahead = state && state.readSeq > summary.readSeq;
    this.chats.set(summary.chatId, ahead ? { ...summary, readSeq: state.readSeq, ...(state.readSeq >= summary.lastSeq ? { unread: 0 } : {}) } : summary);
    if (!state) return;
    if (summary.readSeq > state.readSeq) state.readSeq = summary.readSeq;
    if (state.loaded && summary.generation !== state.generation) void this.snapshot(summary.chatId);
  }
  /** Newest activity first, as the server orders `GET /chats`. */
  chatList(): ChatSummary[] {
    return [...this.chats.values()].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  }

  // -- history --
  /** Load the latest page once and keep the chat subscribed while open. */
  async openChat(chatId: string) {
    this.open.delete(chatId);
    this.open.add(chatId);
    const state = this.state(chatId);
    if (!state.loaded || state.error) await (state.repair ?? this.snapshot(chatId));
    else if (this.connection.state === "open") this.syncSubscriptions();
  }
  closeChat(chatId: string) {
    if (!this.open.delete(chatId)) return;
    if (this.connection.state === "open") this.syncSubscriptions();
  }
  /**
   * Load the latest page of a chat once, without following it: what is read is not kept up to date, and takes none
   * of the subscriptions a connection is allowed. `openChat` follows it from where this left it.
   */
  async readChat(chatId: string) {
    const state = this.state(chatId);
    if (!state.loaded) await (state.repair ?? this.snapshot(chatId));
  }
  async loadOlder(chatId: string) {
    const state = this.state(chatId);
    if (!state.loaded || state.olderCursor === null) return;
    // Promoting a background thread to the foreground must not fetch the same cursor twice.
    if (state.olderRequest) return state.olderRequest;
    const request: Promise<void> = this.api.events(chatId, { before: state.olderCursor }).then(page => {
      // Disregard replies to requests predating a fresh snapshot, even when the cursors match.
      if (state.olderRequest !== request) return;
      delete state.olderRequest;
      if (page.mode === "reset" || page.generation !== state.generation) return this.snapshot(chatId);
      const first = state.events[0]?.seq ?? Infinity;
      state.events = [...page.events.filter(event => event.seq < first), ...state.events];
      state.olderCursor = page.olderCursor;
      this.notify();
    }, error => {
      if (state.olderRequest !== request) return;
      delete state.olderRequest;
      throw error;
    });
    state.olderRequest = request;
    return request;
  }

  /** Discard local events and load the latest page (reset, snapshot_required, generation change). */
  private snapshot(chatId: string): Promise<void> {
    const state = this.state(chatId);
    return this.serial(state, () => this.load(state));
  }
  /** Gap repair; concurrent callers share the running repair. */
  private repair(state: ChatState): Promise<void> {
    return state.repair ?? this.serial(state, () => this.catchUp(state));
  }
  /** One history operation per chat at a time; live frames are buffered meanwhile. */
  private serial(state: ChatState, task: () => Promise<void>): Promise<void> {
    const run = (state.repair ?? Promise.resolve()).catch(() => undefined).then(task);
    const tracked: Promise<void> = run.catch((error: unknown) => {
      state.error = error instanceof ApiError ? error.code : "request_failed";
      // A failed repair with frames still waiting retries on a timer, never in a tight loop.
      if ((state.buffered.size || (state.requestedSeq ?? 0) > state.lastSeq) && state.retry === undefined)
        state.retry = this.clock.setTimeout(() => { delete state.retry; void this.repair(state); }, 2000);
    }).finally(() => {
      if (state.repair !== tracked) return;
      delete state.repair;
      this.drain(state);
      this.notify();
      // Frames past a gap arrived while the repair ran: repair again unless a retry is already timed.
      if ((state.buffered.size || (state.requestedSeq ?? 0) > state.lastSeq) && state.retry === undefined) void this.repair(state);
    });
    state.repair = tracked;
    return run;
  }
  private async load(state: ChatState): Promise<void> {
    const page = await this.api.events(state.chatId, {});
    // A reconnect can return only the tail of a transcript already on screen. Reuse its contiguous
    // prefix only at a matching event in the same generation. Never carry it across a rewrite or purge.
    const first = page.events[0];
    const overlap = first && page.olderCursor !== null && state.generation === page.generation
      ? state.events.findIndex(event => event.seq === first.seq && event.eventId === first.eventId) : -1;
    const keep = overlap > 0 && state.events[overlap - 1]!.seq + 1 === first!.seq;
    delete state.olderRequest;
    state.loaded = true;
    state.generation = page.generation;
    state.events = keep ? [...state.events.slice(0, overlap), ...page.events] : [...page.events];
    if (!keep) state.olderCursor = page.olderCursor;
    state.lastSeq = page.events.at(-1)?.seq ?? page.lastSeq;
    if (state.requestedSeq && state.requestedSeq > page.lastSeq) delete state.requestedSeq;
    state.inflight = new Map(page.inflight.map((item) => [item.turnId, item]));
    state.buffered = new Map([...state.buffered].filter(([seq, event]) => seq > state.lastSeq && event.generation === page.generation));
    delete state.error;
    for (const event of page.events) this.settle(event);
    this.notify();
    if (this.open.has(state.chatId) && this.connection.state === "open") this.syncSubscriptions(state.chatId);
    if (page.newerCursor !== null || page.lastSeq > state.lastSeq) await this.catchUp(state);
  }

  /** Fill `lastSeq+1 …` from history (`after=`); then drain buffered live frames. */
  private async catchUp(state: ChatState): Promise<void> {
    let guard = 0;
    for (;;) {
      const page = await this.api.events(state.chatId, { after: state.lastSeq, generation: state.generation });
      if (page.mode === "reset" || page.generation !== state.generation) return this.load(state);
      for (const event of page.events) this.accept(state, event);
      if (page.newerCursor === null) {
        for (const item of page.inflight) state.inflight.set(item.turnId, item);
        break;
      }
      if (!page.events.length || ++guard > 1000) throw new ApiError("invalid_response", 200);
    }
    this.drain(state);
    delete state.error;
    // History has not reached a buffered frame yet (publication race): try again shortly.
    if ((state.buffered.size || (state.requestedSeq ?? 0) > state.lastSeq) && state.retry === undefined)
      state.retry = this.clock.setTimeout(() => { delete state.retry; void this.repair(state); }, 1000);
  }

  /** Apply one event from any source. Returns true when it was shown now. */
  private ingest(event: ChatEvent): boolean {
    const state = this.state(event.chatId);
    if (!state.loaded) return false;            // the first page load will include it
    if (state.repair) { state.buffered.set(event.seq, event); return false; }
    if (event.generation !== state.generation) {
      state.buffered.set(event.seq, event);
      void this.snapshot(event.chatId).catch(() => undefined);
      return false;
    }
    if (event.seq <= state.lastSeq) { this.settle(event); return false; }
    if (event.seq > state.lastSeq + 1) {
      state.buffered.set(event.seq, event);
      void this.repair(state);
      return false;
    }
    this.accept(state, event);
    this.drain(state);
    return true;
  }
  private accept(state: ChatState, event: ChatEvent) {
    if (event.seq <= state.lastSeq) return;   // duplicate
    if (event.seq !== state.lastSeq + 1 || event.generation !== state.generation) throw new ApiError("invalid_response", 200);
    state.events.push(event);
    state.lastSeq = event.seq;
    state.buffered.delete(event.seq);
    if (event.turnId && ((event.kind === "message" && event.final) || (event.kind === "turn" && terminalTurn.has(event.state))))
      state.inflight.delete(event.turnId);
    this.settle(event);
  }
  private drain(state: ChatState) {
    for (const [seq, event] of [...state.buffered]) if (seq <= state.lastSeq || event.generation !== state.generation) state.buffered.delete(seq);
    for (let next = state.buffered.get(state.lastSeq + 1); next; next = state.buffered.get(state.lastSeq + 1))
      this.accept(state, next);
  }
  /** A stored event with the sender's key replaces the optimistic bubble. */
  private settle(event: ChatEvent) {
    if (event.idempotencyKey && this.pending.get(event.idempotencyKey)?.chatId === event.chatId) {
      this.pending.delete(event.idempotencyKey);
      this.cancelResend(event.idempotencyKey);
    }
    if (event.kind === "redaction") this.redactions.delete(event.chatId + "\n" + event.targetEventId);
    // The card's own update is the final word, whichever surface answered.
    if (event.kind === "card.update" && event.status !== "pending") {
      const answer = this.answers.get(event.chatId + "\n" + event.cardId);
      if (answer && answer.state !== "sending") this.answers.delete(event.chatId + "\n" + event.cardId);
    }
  }

  // Access renewal tears down the client, including sends whose uploaded references
  // have already left the composer. Restore these as explicit, same-key retries.
  saveForReload(owner: string, storage: Storage = sessionStorage) {
    storage.setItem("mau.reloadOutbox", JSON.stringify({ owner, sends: [...this.pending.values()] }));
  }
  restoreAfterReload(owner: string, storage: Storage = sessionStorage) {
    const raw = storage.getItem("mau.reloadOutbox");
    if (!raw) return;
    storage.removeItem("mau.reloadOutbox");
    try {
      const saved = JSON.parse(raw);
      if (saved?.owner !== owner || !Array.isArray(saved.sends)) return;
      for (const item of saved.sends) {
        if (!keyPattern.test(item?.idempotencyKey) || typeof item.chatId !== "string" || typeof item.text !== "string" ||
            !Array.isArray(item.attachments) || item.attachments.some((ref: AttachmentRef) => typeof ref?.attachmentId !== "string")) continue;
        if (this.state(item.chatId).events.some(e => e.idempotencyKey === item.idempotencyKey)) continue;
        this.pending.set(item.idempotencyKey, { ...item, state: "failed", error: "request_failed", retryAt: undefined });
      }
      this.notify();
    } catch { /* The tab may contain an old or incomplete snapshot. */ }
  }

  // -- commands --
  async send(chatId: string, input: { steerTurnId?: string; text: string; attachments?: AttachmentRef[]; mentions?: { agentIds: string[]; all?: boolean }; replySegmentId?: string; replyTo?: string }) {
    const key = (this.options.idempotencyKey ?? newIdempotencyKey)();
    const item: PendingSend = { ...(input.steerTurnId && !input.replyTo && !input.replySegmentId && { steerTurnId: input.steerTurnId }), idempotencyKey: key, chatId, text: input.text, attachments: input.attachments ?? [], state: "sending", createdAt: this.clock.now(), attempts: 0,
      ...(input.mentions ? { mentions: input.mentions } : {}), ...(input.replySegmentId ? { replySegmentId: input.replySegmentId } : {}), ...(input.replyTo ? { replyTo: input.replyTo } : {}) };
    this.pending.set(key, item);
    this.notify();
    return this.transmit(item);
  }
  /** Retry with the same key: the server answers `duplicate` if the first attempt was stored. */
  retry(idempotencyKey: string) {
    const item = this.pending.get(idempotencyKey);
    if (!item || item.state === "sending" || item.state === "accepted") return Promise.resolve(undefined);
    this.cancelResend(idempotencyKey);
    return this.transmit(item);
  }
  discard(idempotencyKey: string) {
    this.cancelResend(idempotencyKey);
    if (this.pending.delete(idempotencyKey)) this.notify();
  }
  private cancelResend(idempotencyKey: string) {
    if (!this.resend.has(idempotencyKey)) return;
    this.clock.clearTimeout(this.resend.get(idempotencyKey));
    this.resend.delete(idempotencyKey);
    const item = this.pending.get(idempotencyKey);
    if (item) delete item.retryAt;
  }
  private async transmitSteer(item: PendingSend): Promise<SendResponse> {
    const reply = await this.command("steer")(item.chatId, item.steerTurnId!, item.text, item.idempotencyKey,
      item.attachments.length ? item.attachments.map(ref => ref.attachmentId) : undefined);
    if (reply.status !== "accepted") throw new ApiError("steer_" + reply.status, 409);
    return { status: "accepted", event: reply.event, addressed: [] };
  }
  private async transmit(item: PendingSend): Promise<SendResponse | undefined> {
    item.state = "sending"; item.attempts++; delete item.error; delete item.retryAt; this.notify();
    try {
      const response = item.steerTurnId ? await this.transmitSteer(item) : await this.api.send(item.chatId, {
        idempotencyKey: item.idempotencyKey, text: item.text,
        ...(item.attachments.length ? { attachments: item.attachments.map((ref) => ref.attachmentId) } : {}),
        ...(item.mentions ? { mentions: item.mentions } : {}), ...(item.replySegmentId ? { replySegmentId: item.replySegmentId } : {}), ...(item.replyTo ? { replyTo: item.replyTo } : {}),
      });
      // Shown as sent until the event is in order (socket or catch-up), whichever comes first.
      if (this.pending.has(item.idempotencyKey)) item.state = "accepted";
      if (response.event) this.ingest(response.event);
      this.notify();
      return response;
    } catch (error) {
      if (!this.pending.has(item.idempotencyKey)) return undefined;
      item.state = retryable(error) ? "failed" : "rejected";
      item.error = error instanceof ApiError ? error.code : "request_failed";
      // Network failures resend with the same key: the server answers `duplicate` if the first attempt was stored.
      if (item.state === "failed" && item.attempts <= (this.options.sendRetries ?? 3)) {
        const delay = 1000 * 2 ** (item.attempts - 1);
        item.retryAt = this.clock.now() + delay;
        this.resend.set(item.idempotencyKey, this.clock.setTimeout(() => {
          this.resend.delete(item.idempotencyKey);
          if (this.pending.get(item.idempotencyKey) === item && item.state === "failed") void this.transmit(item).catch(() => undefined);
        }, delay));
      }
      this.notify();
      throw error;
    }
  }
  /**
   * Redact (撤回) an own message. One key per target, so a retry after a network failure reuses it.
   * The target disappears when the stored `redaction` event is in order (response or socket).
   */
  async redact(chatId: string, eventId: string, deleteReply = false) {
    const id = chatId + "\n" + eventId;
    const item = this.redactions.get(id) ?? { chatId, eventId, idempotencyKey: (this.options.idempotencyKey ?? newIdempotencyKey)(), state: "sending" as const };
    if (this.redactions.get(id)?.state === "sending") return undefined;
    item.state = "sending"; delete item.error;
    this.redactions.set(id, item);
    this.notify();
    try {
      const response = await this.api.redact(chatId, eventId, item.idempotencyKey, deleteReply);
      this.redactions.delete(id);
      this.ingest(response.event);
      this.notify();
      return response;
    } catch (error) {
      if (this.redactions.get(id) !== item) return undefined;
      item.state = retryable(error) ? "failed" : "rejected";
      item.error = error instanceof ApiError ? error.code : "request_failed";
      this.notify();
      throw error;
    }
  }
  private command<K extends keyof LedgerCommands>(name: K): LedgerCommands[K] {
    const command = this.api[name];
    if (!command) throw new ApiError("feature_unavailable", 0);
    return command.bind(this.api) as LedgerCommands[K];
  }
  /**
   * Answer a card (ADR 0005 16.1). One key per card answer; a retry after a network failure reuses it, so the server
   * returns `duplicate` instead of answering twice. A later answer than another surface's is `stale`.
   */
  async answerCard(chatId: string, cardId: string, body: AnswerBody) {
    const id = chatId + "\n" + cardId, prior = this.answers.get(id);
    if (prior?.state === "sending") return undefined;
    const reuse = prior?.state === "failed" && JSON.stringify(prior.body) === JSON.stringify(body);
    const item: PendingAnswer = { chatId, cardId, body, state: "sending",
      idempotencyKey: reuse ? prior.idempotencyKey : (this.options.idempotencyKey ?? newIdempotencyKey)() };
    if (recording && !reuse) {
      const event = this.state(chatId).events.findLast(e => e.kind === "card" && e.card.cardId === cardId);
      if (event?.kind === "card" && (event.card.kind.includes("approval") || event.card.display?.partnerApproval)) {
        const choice = "choiceId" in body ? body.choiceId : "";
        const decision = choice === "0" ? "allow" : choice === "1" ? "deny" : ["always","session","cancel"].includes(choice) ? choice : "other";
        feature("approval_decide", { decision, wait_ms: ms(Date.now() - Date.parse(event.at)) });
      }
    }
    this.answers.set(id, item);
    this.notify();
    try {
      const response = await this.command("answerCard")(chatId, cardId, { idempotencyKey: item.idempotencyKey, ...body } as AnswerRequest);
      // A stale answer stays visible ("已在其他地方回答") only while the card's own update has not arrived.
      if (this.answers.get(id) === item) {
        if (response.status === "stale" && !this.cardClosed(chatId, cardId)) item.state = "stale";
        else this.answers.delete(id);
      }
      this.notify();
      return response;
    } catch (error) {
      if (this.answers.get(id) !== item) return undefined;
      item.state = retryable(error) ? "failed" : "rejected";
      item.error = error instanceof ApiError ? error.code : "request_failed";
      this.notify();
      throw error;
    }
  }
  private cardClosed(chatId: string, cardId: string) {
    return this.state(chatId).events.some((event) => event.kind === "card.update" && event.cardId === cardId && event.status !== "pending");
  }
  dismissAnswer(chatId: string, cardId: string) {
    if (this.answers.delete(chatId + "\n" + cardId)) this.notify();
  }
  /** "新对话". Rejects with `session_busy` (409) while a turn runs unless `cancelActive`; the window event is shown at once. */
  async reset(chatId: string, cancelActive = false) {
    const response = await this.command("reset")(chatId, (this.options.idempotencyKey ?? newIdempotencyKey)(), cancelActive);
    if (this.ingest(response.event)) this.notify();
    return response;
  }
  /** Permanent purge; the chat reloads in its new generation (the socket also sends `snapshot_required`). */
  async purge(chatId: string, confirm: string, cancelActive = false) {
    const response = await this.command("purge")(chatId, confirm, (this.options.idempotencyKey ?? newIdempotencyKey)(), cancelActive);
    const state = this.state(chatId);
    state.buffered.clear();
    await this.snapshot(chatId);
    return response;
  }
  async cancelTurn(chatId: string, turnId: string) {
    feature("stop_turn");
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([this.command("cancelTurn")(chatId, turnId), new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new ApiError("request_timeout", 408)), 10_000);
      })]);
    } finally { clearTimeout(timeout); }
  }
  /** Add text to a running turn. `unsupported` when the kernel cannot take it; the steered message arrives as an event. */
  async steer(chatId: string, turnId: string, text: string) {
    const response = await this.command("steer")(chatId, turnId, text, (this.options.idempotencyKey ?? newIdempotencyKey)());
    if (response.status === "accepted" && this.ingest(response.event)) this.notify();
    return response;
  }
  dismissRedaction(chatId: string, eventId: string) {
    if (this.redactions.delete(chatId + "\n" + eventId)) this.notify();
  }

  /** A read acknowledged by Router (including in another tab or by archiving). Never clear a newer reply. */
  acknowledgeRead(chatId: string, readSeq: number, receipt?: Partial<ReadReceipt>) {
    const state = this.states.get(chatId), summary = this.chats.get(chatId);
    const generation = summary?.generation ?? state?.generation;
    if (generation && receipt?.generation !== undefined && receipt.generation !== generation) return;
    this.confirmed.set(chatId, Math.max(this.confirmed.get(chatId) ?? 0, readSeq));
    if (state && readSeq > state.readSeq) state.readSeq = readSeq;
    // A trailing turn event has a seq but does not count as unread. Only trust the server's
    // count while its snapshot still covers our latest summary (HTTP and socket may race).
    if (summary && readSeq >= summary.readSeq) this.chats.set(chatId, {
      ...summary, readSeq, unread: receipt?.lastSeq !== undefined && receipt.lastSeq >= summary.lastSeq && receipt.unread !== undefined
        ? receipt.unread : readSeq >= summary.lastSeq ? 0 : summary.unread,
    });
    this.notify();
  }

  /** Read markers are monotonic on the server; lower values are not sent. */
  async markRead(chatId: string, seq: number) {
    const state = this.state(chatId);
    if (seq <= (this.confirmed.get(chatId) ?? 0)) return;
    state.readSeq = Math.max(seq, state.readSeq);
    const summary = this.chats.get(chatId);
    if (summary && seq > summary.readSeq) this.chats.set(chatId, { ...summary, readSeq: seq, unread: seq >= summary.lastSeq ? 0 : summary.unread });
    this.notify();
    const result = await this.api.read(chatId, seq);
    for (const read of result.linked ?? []) this.acknowledgeRead(read.chatId, read.readSeq, read);
    this.acknowledgeRead(chatId, result.readSeq, { unread: result.unread, lastSeq: Math.max(seq, summary?.lastSeq ?? 0),
      ...(summary && { generation: summary.generation }) });
  }

  // -- socket --
  connect() {
    if (!this.stopped) return;
    this.stopped = false;
    void this.dial();
  }
  disconnect() {
    this.dialGeneration++;
    this.subscribed.clear();
    this.requests.clear();
    this.stopped = true;
    for (const key of [...this.resend.keys()]) this.cancelResend(key);
    this.clock.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    this.clock.clearTimeout(this.heartbeat);
    const socket = this.socket;
    this.socket = undefined;
    socket?.close(1000, "client_closed");
    this.connection = { ...this.connection, state: "closed" };
    this.notify();
  }
  private async dial() {
    const generation = ++this.dialGeneration;
    if (this.stopped) return;
    this.connection = { ...this.connection, state: this.connection.attempt || this.connection.state === "open" ? "reconnecting" : "connecting" };
    this.notify();
    let ticket: string;
    try {
      // Tickets are single-use and short-lived, so every dial asks for a new one.
      ticket = (await this.api.socketTicket()).ticket;
    } catch (error) {
      if (this.stopped || generation !== this.dialGeneration) return;
      if (error instanceof ApiError && (error.status === 401 || error.status === 403 || error.code === "access_session_expired")) return this.stop(error.code);
      return this.schedule();
    }
    if (this.stopped || generation !== this.dialGeneration) return;
    const socket = this.options.socket((this.options.socketUrl ?? browserSocketUrl)(ticket));
    this.socket = socket;
    this.heartbeat = this.clock.setTimeout(() => {
      if (this.socket !== socket || this.connection.state === "open") return;
      this.closed(4000);
      socket.close(4000, "hello_timeout");
    }, 15_000);
    this.lastFrameAt = this.clock.now();
    socket.onmessage = (message) => { if (this.socket === socket) this.frame(message.data); };
    socket.onclose = (event) => { if (this.socket === socket) this.closed(event.code); };
    socket.onerror = () => undefined;
  }
  /** Wake a stopped socket after a session change, or skip its current backoff.
   * Never race an in-flight ticket or replace an already connected stream. */
  reconnect() {
    if (this.stopped) { this.connect(); return; }
    if (!this.socket && this.reconnectTimer !== undefined) {
      this.clock.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
      void this.dial();
    }
  }
  private stop(error: string) {
    // A live console can regain access without remounting. Avoid hammering a
    // forbidden ticket endpoint while still allowing permission changes.
    if (this.options.onReconnectAttempt) return this.schedule(30_000);
    this.stopped = true;
    this.connection = { ...this.connection, state: "closed", error };
    this.notify();
  }
  private schedule(minimum = 0) {
    if (this.stopped) return;
    const attempt = this.connection.attempt++;
    this.options.onReconnectAttempt?.(attempt + 1);
    const ceiling = Math.min(this.options.maxBackoffMs ?? 30_000, 1000 * 2 ** attempt);
    // Full jitter in [ceiling/2, ceiling] so many tabs do not reconnect together after a restart.
    const delay = Math.max(minimum, Math.round(ceiling / 2 + this.clock.random() * ceiling / 2));
    this.connection = { ...this.connection, state: "reconnecting" };
    this.notify();
    this.clock.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = this.clock.setTimeout(() => { this.reconnectTimer = undefined; void this.dial(); }, delay);
  }
  private closed(code: number) {
    this.subscribed.clear();
    this.socket = undefined;
    this.clock.clearTimeout(this.heartbeat);
    this.requests.clear();
    for (const state of this.states.values()) state.inflight.clear();
    if (this.stopped) return;
    // 4401 (revoked session, or an edge JWT at its `exp`): ask for a new ticket once a minute at most. The ticket request
    // then decides: a renewed Access session continues, an expired one stops with access_session_expired.
    if (code === 4401) {
      const now = this.clock.now();
      if (now - this.reauthorizedAt < 60_000) return this.stop("unauthorized");
      this.reauthorizedAt = now;
      return void this.dial();
    }
    if (code === 4403) return this.stop("forbidden");
    // 4408 backpressure and 1012 restart reconnect and catch up through subscribe replay.
    this.schedule(code === 4429 ? 30_000 : 0);
  }
  private beat() {
    this.clock.clearTimeout(this.heartbeat);
    this.heartbeat = this.clock.setTimeout(() => {
      const socket = this.socket;
      if (!socket) return;
      // No frame (not even pong) for two intervals: the connection is dead.
      if (this.clock.now() - this.lastFrameAt > this.heartbeatMs * 2) {
        this.socket = undefined;
        socket.close(4000, "heartbeat_timeout");
        return this.closed(4000);
      }
      for (const id of this.open) if (!this.subscribed.has(id) && this.states.get(id)?.loaded) void this.repair(this.state(id));
      socket.send("ping");
      this.beat();
    }, this.heartbeatMs);
  }
  private syncSubscriptions(refresh?: string) {
    const next = new Set([...this.open].reverse().filter(id => this.states.get(id)?.loaded).slice(0, this.maxSubscriptions));
    this.request("unsubscribe", [...this.subscribed].filter(id => !next.has(id)));
    const add = [...next].filter(id => !this.subscribed.has(id) || id === refresh);
    if (add.length) this.request("subscribe", add);
    this.subscribed = next;
  }
  private request(method: "subscribe" | "unsubscribe", chatIds: string[]) {
    const socket = this.socket;
    if (!socket || !chatIds.length) return;
    const id = String(this.nextRequest++);
    this.requests.set(id, { method, chatIds });
    const params = method === "subscribe"
      ? { chats: chatIds.flatMap((chatId) => {
          const state = this.states.get(chatId);
          return state?.loaded ? [{ chatId, afterSeq: state.lastSeq, generation: state.generation }] : [];
        }), index: true }
      : { chatIds };
    socket.send(JSON.stringify({ type: "req", id, method, params }));
  }
  private frame(raw: unknown) {
    this.lastFrameAt = this.clock.now();
    if (typeof raw !== "string" || raw === "pong") return;
    let message: { type?: string; id?: string; ok?: boolean; result?: unknown; error?: { code?: string }; event?: string; data?: unknown };
    try { message = JSON.parse(raw); } catch { return; }
    if (message.type === "res" && typeof message.id === "string") return this.response(message);
    if (message.type !== "event") return;
    const data = message.data as Record<string, unknown> | undefined;
    switch (message.event) {
      case "hello": {
        const hello = data as { epoch?: string; heartbeatMs?: number; limits?: { maxSubscriptions?: number } };
        const limit = hello.limits?.maxSubscriptions;
        this.maxSubscriptions = limit && Number.isSafeInteger(limit) && limit > 0 ? limit : 200;
        if (hello.epoch !== this.connection.epoch) for (const state of this.states.values()) state.inflight.clear();
        if (typeof hello.heartbeatMs === "number" && hello.heartbeatMs > 0) this.heartbeatMs = hello.heartbeatMs;
        this.connection = { state: "open", attempt: 0, ...(hello.epoch ? { epoch: hello.epoch } : {}) };
        this.options.onReconnectAttempt?.(0);
        this.beat();
        this.subscribed.clear();
        this.syncSubscriptions();
        this.notify();
        return;
      }
      case "chat.event":
        if (data?.bodyRef && data.bodyRef === data.eventId && typeof data.chatId === "string") {
          const state = this.states.get(data.chatId);
          if (state?.loaded && typeof data.seq === "number" && data.seq > state.lastSeq) {
            state.requestedSeq = Math.max(state.requestedSeq ?? 0, data.seq);
            void this.repair(state).catch(() => undefined);
          }
          return;
        }
        if (this.ingest(data as unknown as ChatEvent)) this.notify();
        return;
      case "chat.stream": {
        const stream = data as { chatId: string; segments?: AnswerSegment[]; turnId: string; agentId: string; text: string; afterSeq: number };
        const state = this.states.get(stream.chatId);
        if (!state?.loaded) return;
        state.inflight.set(stream.turnId, { turnId: stream.turnId, agentId: stream.agentId, text: stream.text, ...(stream.segments ? { segments: stream.segments } : {}),
          afterSeq: stream.afterSeq, updatedAt: new Date(this.clock.now()).toISOString() });
        this.notify();
        return;
      }
      case "chats.updated":
        this.updateSummary(data as unknown as ChatSummary);
        return;
      case "chat.read": {
        const read = data as ReadReceipt;
        this.acknowledgeRead(read.chatId, read.readSeq, read);
        return;
      }
      case "snapshot_required": {
        const chatId = (data as { chatId: string }).chatId;
        const state = this.states.get(chatId);
        if (state) { state.buffered.clear(); void this.snapshot(chatId).catch(() => undefined); }
        return;
      }
    }
  }
  /**
   * Subscribe results (ADR 0005 8.4): chats that failed are listed in `result.errors` and only they get an error;
   * `ok:false` is a request-level failure for every chat in it. `mode` is informational: a `reset` is always
   * followed by a `snapshot_required` frame, which is what reloads the chat.
   */
  private response(message: { id?: string; ok?: boolean; result?: unknown; error?: { code?: string } }) {
    const request = this.requests.get(message.id!);
    this.requests.delete(message.id!);
    if (!request || request.method !== "subscribe") return;
    const failed = message.ok
      ? ((message.result as { errors?: Array<{ chatId: string; code?: string }> } | undefined)?.errors ?? [])
      : request.chatIds.map((chatId) => ({ chatId, code: message.error?.code }));
    for (const item of failed) {
      const state = this.states.get(item.chatId);
      if (state) state.error = item.code ?? "subscribe_failed";
    }
    if (failed.length) this.notify();
  }
}

// ---- Folding (ADR 0005 §8.2 "Folding rules for clients") ----
export interface LedgerBubble {
  eventId: string; seq: number; at: string; sender: Actor; channel?: ChannelTag; turnId?: string;
  kind: "message" | "notice" | "action" | "card" | "window" | "member";
  role: "user" | "assistant" | "system"; text: string; html?: string;
  attachments: AttachmentRef[]; quotedAttachments?: AttachmentRef[]; replyTo?: string; replySegment?: AnswerSegment; segments?: AnswerSegment[]; final?: boolean; possibleDuplicate?: boolean; edited?: boolean;
  /** Redacted (撤回): the bubble stays as a placeholder; text, html and attachments are cleared. */
  redacted?: boolean;
  reactions: Array<{ key: string; senders: string[] }>; deliveries: DeliveryState[];
  level?: "info" | "warning"; card?: Card; idempotencyKey?: string;
  /** Steered into a running turn (phase 4); shown with that turn's run surface. */
  steer?: boolean;
  steerStatus?: string; steerError?: string;
  /** What started an input that no channel message carried. */
  origin?: "work" | "delegation" | "schedule";
  display?: MessageDisplay;
}
export interface LedgerTurn { turnId: string; agentId: string; state: TurnState; phase?: "starting"; cancelRequested?: boolean; stoppedByOwner?: boolean; cancelRequestedAt?: number; inputEventIds: string[]; error?: string; seq: number }
export interface LedgerFold { items: LedgerBubble[]; turns: Map<string, LedgerTurn>; cards: Map<string, Card> }

/** edit, redaction, reaction, card.update and delivery modify their target and are not bubbles. */
export function foldEvents(events: readonly ChatEvent[]): LedgerFold {
  const items: LedgerBubble[] = [], byId = new Map<string, LedgerBubble>();
  const turns = new Map<string, LedgerTurn>(), cards = new Map<string, Card>();
  const reactions = new Map<string, Map<string, Set<string>>>();
  // Older workers also wrote their wait receipt. Pair by semantics and turn even on out-of-order pages.
  const stopRequest = (event: ChatEvent) => event.kind === "notice" && event.sender.type === "system" && event.sender.id === "router"
    && (event.code === "cancel_requested" || (event.code === undefined && event.level === "info" && event.text === "正在停止当前任务。"));
  const stops = new Set<string>();
  for (const event of events) if (event.turnId && stopRequest(event)) stops.add(event.turnId);
  for (const [index, event] of events.entries()) {
    const base = { eventId: event.eventId, seq: event.seq, at: event.at, sender: event.sender,
      ...(event.channel ? { channel: event.channel } : {}), ...(event.turnId ? { turnId: event.turnId } : {}),
      ...(event.idempotencyKey ? { idempotencyKey: event.idempotencyKey } : {}),
      attachments: [] as AttachmentRef[], reactions: [] as LedgerBubble["reactions"], deliveries: [] as DeliveryState[] };
    let bubble: LedgerBubble | undefined;
    // A Host replacement is discovered at dispatch, after the user's message. Place
    // its divider before the input that started this turn, even while the reply streams.
    // Older Routers wrote a bare, unbound assistant line directly after "starting".
    const previous = events[index - 1];
    const legacyRenewal = event.kind === "message" && event.sender.type === "agent" && event.role === "assistant" &&
      !event.turnId && !event.final && !event.redacted && !event.attachments?.length && !event.display &&
      event.text === "已开启新的内核会话，聊天记录已保留。" &&
      (!previous || (previous.kind === "turn" && previous.phase === "starting" && previous.agentId === event.sender.id));
    if (legacyRenewal || (event.kind === "window" && event.reason === "migration")) {
      const turnId = event.turnId ?? previous?.turnId;
      const input = turnId && turns.get(turnId)?.inputEventIds.find(id => byId.has(id));
      const before = input ? items.indexOf(byId.get(input)!) : -1;
      const divider: LedgerBubble = { ...base, kind: "window", role: "system", text: "",
        sender: { type: "system", id: "router", name: "Router" } };
      items.splice(before < 0 ? items.length : before, 0, divider);
      byId.set(event.eventId, divider);
      continue;
    }
    switch (event.kind) {
      case "message":
        bubble = { ...base, kind: "message", role: event.role, text: event.text, attachments: event.attachments ?? [], deliveries: [...(event.deliveries ?? [])],
          ...(event.quotedAttachments && !event.redacted ? { quotedAttachments: event.quotedAttachments } : {}),
          ...(event.segments?.length ? { segments: event.segments } : {}), ...(event.replySegment ? { replySegment: event.replySegment } : {}),
          ...(event.html ? { html: event.html } : {}), ...(event.replyTo ? { replyTo: event.replyTo } : {}),
          ...(event.final ? { final: true } : {}), ...(event.possibleDuplicate ? { possibleDuplicate: true } : {}),
          ...(event.steer ? { steer: true } : {}), ...(event.steerStatus && { steerStatus: event.steerStatus }), ...(event.steerError && { steerError: event.steerError }), ...(event.origin ? { origin: event.origin } : {}),
          ...(event.display ? { display: event.display } : {}),
          ...(event.redacted ? { redacted: true, text: "", attachments: [] } : {}) };
        break;
      case "notice": {
        // Router sends the stop acknowledgement as an info notice with the affected turnId.
        // It belongs on that turn, even if another message has already been queued below it.
        if (event.turnId && stopRequest(event)) {
          const turn = turns.get(event.turnId);
          if (turn && !terminalTurn.has(turn.state)) { turn.cancelRequested = true; turn.cancelRequestedAt = Date.parse(event.at); }
          break;
        }
        if (event.turnId && stops.has(event.turnId) && event.code === undefined && event.level === "info" &&
            (event.sender.type === "agent" || (event.sender.type === "system" && event.sender.id === "router")) &&
            event.text === "Cancellation requested; waiting for the worker to stop and acknowledge.") break;
        bubble = { ...base, kind: "notice", role: "system", text: event.text, level: event.level };
        break;
      }
      case "action": bubble = { ...base, kind: "action", role: "user", text: event.label }; break;
      case "card": cards.set(event.card.cardId, { ...event.card }); bubble = { ...base, kind: "card", role: "assistant", text: event.card.text, card: cards.get(event.card.cardId)! }; break;
      case "window": bubble = { ...base, kind: "window", role: "system", text: String(event.window) }; break;
      case "member": bubble = { ...base, kind: "member", role: "system", text: event.title ?? event.member?.name ?? "" }; break;
      case "turn": {
        const previous = turns.get(event.turnId ?? "");
        const turnId = event.turnId;
        if (turnId) turns.set(turnId, {
          turnId, agentId: event.agentId, state: event.state, seq: previous?.seq ?? event.seq,
          ...(event.state === "canceled" && stops.has(turnId) ? { stoppedByOwner: true } : {}),
          ...(previous?.cancelRequested && !terminalTurn.has(event.state) ? { cancelRequested: true, cancelRequestedAt: previous.cancelRequestedAt ?? 0 } : {}),
          ...(event.state === "queued" && event.phase === "starting" ? { phase: "starting" as const } : {}),
          inputEventIds: event.inputEventIds.length ? event.inputEventIds : previous?.inputEventIds ?? [],
          ...(event.error ? { error: event.error } : {}),
        });
        break;
      }
      case "card.update": {
        const card = cards.get(event.cardId);
        if (card) {
          card.status = event.status;
          if (event.summary) card.summary = event.summary;
        }
        break;
      }
      case "edit": {
        const target = byId.get(event.targetEventId);
        if (target && !target.redacted && target.sender.id === event.sender.id) { target.text = event.text; target.edited = true; delete target.html; }
        break;
      }
      case "redaction": {
        const target = byId.get(event.targetEventId);
        // Kept in place so the chat shows that a message was withdrawn; turns placed after it stay put.
        if (target?.turnId && !target.steer) {
          for (const card of cards.values()) if (card.turnId === target.turnId && card.source === "router") card.canRetry = false;
        }
        if (target) { delete target.display; delete target.segments; delete target.replySegment; target.redacted = true; target.text = ""; target.attachments = []; delete target.quotedAttachments; target.reactions = []; delete target.html; delete target.edited; }
        break;
      }
      case "reaction": {
        if (!byId.has(event.targetEventId) || byId.get(event.targetEventId)!.redacted) break;
        const keys = reactions.get(event.targetEventId) ?? new Map<string, Set<string>>();
        const senders = keys.get(event.key) ?? new Set<string>();
        if (event.removed) senders.delete(event.sender.id); else senders.add(event.sender.id);
        keys.set(event.key, senders);
        reactions.set(event.targetEventId, keys);
        break;
      }
      case "steer.update": {
        const target = byId.get(event.targetEventId);
        if (!target) break;
        target.steerStatus = event.steerStatus;
        if (event.steerError) target.steerError = event.steerError;
        if (event.targetTurnId) target.turnId = event.targetTurnId;
        if (event.steer === false) target.steer = false;
        if (event.possibleDuplicate) target.possibleDuplicate = true;
        break;
      }
      case "delivery": {
        const target = byId.get(event.targetEventId);
        if (!target) break;
        const index = target.deliveries.findIndex((item) => item.deliveryId === event.delivery.deliveryId);
        if (index >= 0) target.deliveries[index] = event.delivery; else target.deliveries.push(event.delivery);
        break;
      }
    }
    if (bubble) { items.push(bubble); byId.set(bubble.eventId, bubble); }
  }
  for (const [eventId, keys] of reactions) {
    const target = byId.get(eventId);
    if (target && !target.redacted) target.reactions = [...keys].filter(([, senders]) => senders.size).map(([key, senders]) => ({ key, senders: [...senders] }));
  }
  return { items, turns, cards };
}

// ---- Card answers from the run surface (ADR 0005 16.7) ----
/**
 * Map an answer given in the run surface (built with `@olorinm/agent-host/interactions`) to the card answer Router
 * accepts. Approvals answer by choice (Router's choice 0 allows, 1 denies; `session/request_permission` follows its
 * options), Mau's synthetic handoff and Router's own cards by text, Host questions by their native result.
 */
export function cardAnswerBody(card: Pick<Card, "kind" | "source" | "native" | "choices">, native: unknown, allows: boolean | undefined): AnswerBody {
  if (card.kind === "sensitive") throw new ApiError("sensitive_input_requires_native_entry", 422);
  const value = native && typeof native === "object" ? native as Record<string, unknown> : {};
  if (card.kind === "connector_approval") return { choiceId: value.choice === "once" ? "0" : "1" };
  if (card.kind === "approval") {
    if (card.native?.method === "session/request_permission") {
      const options = (card.native.params as { options?: Array<{ optionId?: unknown }> } | null)?.options ?? [];
      const index = options.findIndex((option) => option.optionId === (value.outcome as { optionId?: unknown } | undefined)?.optionId);
      if (index >= 0) return { choiceId: String(index) };
    }
    const method = card.native?.method ?? "";
    if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval" ||
        method === "item/permissions/requestApproval" || method === "approval") {
      let choiceId: string | undefined;
      if (method === "item/permissions/requestApproval") {
        if (allows === false) choiceId = "1";
        else if (allows === true) choiceId = value.scope === "session" ? "session" : "0";
      } else {
        const decision = method === "approval" ? value.choice : value.decision;
        switch (decision) {
          case "once": case "accept": choiceId = "0"; break;
          case "deny": case "decline": choiceId = "1"; break;
          case "session": case "acceptForSession": choiceId = "session"; break;
          case "always": choiceId = "always"; break;
          case "cancel": choiceId = "cancel"; break;
        }
      }
      if (choiceId && card.choices.some(choice => choice.choiceId === choiceId)) return { choiceId };
      throw new ApiError("choice_not_found", 422);
    }
    if (allows === undefined) throw new ApiError("choice_not_found", 422);
    return { choiceId: allows ? "0" : "1" };
  }
  if (card.source === "mau-handoff" || card.source === "router") {
    const answers = value.answers && typeof value.answers === "object" ? Object.values(value.answers as Record<string, unknown>) : [];
    const first = answers.map((item) => Array.isArray((item as { answers?: unknown })?.answers) ? (item as { answers: unknown[] }).answers[0] : item)
      .find((item): item is string => typeof item === "string" && !!item.trim());
    const text = first ?? (typeof value.answer === "string" ? value.answer : undefined);
    if (!text) throw new ApiError("choice_or_text_required", 422);
    const choice = card.choices.find((item) => item.label === text);
    return choice ? { choiceId: choice.choiceId } : { text };
  }
  return { result: native };
}
