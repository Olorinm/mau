import { ScheduleCard, ReportDetails, scheduleLabel, alarm } from "./schedule";
import { recording, ms, record, screen, navigating, feature, message as sent, partner, sideView as trackSide } from "../telemetry";
import { rosterLoad, rosterOpen, streamScroll } from "../interaction-diagnostics";
import { backgroundRead } from "../api/read-retry";
import { composeTimeline, liveDiscussions } from "./ledger-timeline";
import { recovery, sendingBlocked } from "../api/recovery";
import { ThreadSubtitle } from "./thread-subtitle";
import { ConnectionNotice } from "./connection-notice";
import { useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentProps, type CSSProperties, type DragEvent } from "react";
import { keepPreviousData, queryOptions, useMutation, useMutationState, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  CollectionEmptyState,
  Conversation,
  ListDetailLayout,
  LoadingSurface,
  MessageFileCard,
  RoomHeaderActions,
  type ConversationComposer,
  type MessageView,
  type PartnerLinkResolver,
} from "@olorinm/agent-ui/pages";
import { Button, Dialog, DialogContent, DialogTitle, PartnerAvatar, choosePixelAvatar, EmptyState, PixelAvatarGroup, ProductIcon, StatusLine, TextButton, ThreadIcon, useCompactLayout, useToast } from "@olorinm/agent-ui/app";
import { ChatMarkdown, PendingCard, type ToolPart } from "@olorinm/agent-ui";
import { usePastes, ContextMeter } from "../experience";
import { blockBuildReload } from "../build-version";
import { mauApi, type ThreadHit, type PartnerThread, type ThreadLink } from "../api/client";
import { useTeam, fromPlan } from "../onboarding/team";
import { starterKernels, type KernelInfo } from "../onboarding/starter-team";
import { StarterTeamCanvas } from "../onboarding/starter-team-canvas";
import { LeaderGuide, LeaderGuideQuestion } from "../onboarding/leader-guide";
import { DiscussNextStep } from "../onboarding/discuss-next-step";
import { KernelLoginDialog } from "../onboarding/kernel-login-dialog";
import { ApiError, type PartnerRef } from "../api/http";
import { answerInteraction, describeInteraction, type NativeRequest } from "@olorinm/agent-host/interactions";
import {
  AttachmentDrafts, LedgerClient, attachmentKind, cardAnswerBody, foldEvents, formatBytes, ledgerApi, partnerThreadChat,
  type AttachmentRef, type Card, type ChatSummary, type LedgerApi, type LedgerBubble, type LedgerChatView, type LedgerFold, type LedgerSocket, type LedgerTurn,
  type MessageDisplay, type PartnerIntent, type PartnerResult, type PendingAnswer,
} from "../api/ledger";
import { beforeAccessReloadEvent, reloadDrafts, reloadReplyKeys, saveReloadDrafts, saveReloadReplyKeys, type Session } from "../api/session";
import { errorMessage, errorSentence, failureMessage, localizeApprovalChoices, useI18n, type Translate } from "../i18n";
import { TaskSurface, WorkingSurface, type RunControls, type TaskLike } from "./run-surface";
import { InteractionDockProvider, PartnerFigureProvider, RunMessage, SharedChatProvider, useInteractionDock, usePendingQueue, type PartnerFigureResolver, type RunIncoming } from "@olorinm/agent-ui/pages";
import { LedgerCreateGroupDialog, LedgerGroupMembersDialog, useLedgerGroup } from "./ledger-group";
import { AgentDetail } from "./agent-detail";
import { CreateAgentDialog } from "./create-agent";
import { PurgeChatDialog } from "./purge-chat-dialog";
import { OPEN_THREADS, newestPages, openThreads, rosterActivity, rosterOrder, withPage, type ThreadBook } from "./thread-paging";
import { nativeBridge } from "./resource-open";
import { AttachmentImage } from "./attachment-image";
import { liveViewUrl } from "../api/live-view";
import {OpenWorkspace,WorkspaceSideView,type WorkspaceTarget} from "./workspace";
import { BrowserSideView, Clamped, DocumentSideView, type PartnerDocument, FileSideView } from "./side-views";
import { ApprovalTitle, LedgerApproval, approvalStep, isDockedApprovalCard, parseApprovalCard } from "./approval-card";
import { rosterPreview } from "./roster-preview";
import { ChatRoster, type ChatEntry, type ChatSection, type ThreadRow, ThreadButton, ThreadMark } from "./chat-switcher";
import { ROSTER_DEFAULT, ROSTER_MAX, ROSTER_MIN, useRosterSeam } from "./roster-seam";
import { MauMark } from "../mau-mark";
import { openSettings } from "../settings/route";

// A short burst while a run settles, then return to the normal interval even if a run stays busy.
const threadPoll = (working: boolean, updates: number) => working && updates < 10 ? 3000 : 15_000;
const terminalTurn = ["completed", "failed", "canceled", "unknown"];
type ThreadQuote = { who: string; text: string; eventId?: string; files?: AttachmentRef[] };
type ThreadBody = { text: string; key: string; attachments?: string[]; quote?: { by: string; text: string; eventId?: string } };
const threadChat = (chatId: string) => !!partnerThreadChat(chatId);

// A paste can be a small edit or a new request. Keep the handoff only while most
// adjacent character pairs from the short example survive, including in unspaced text.
function keepsGuideDraft(example: string, value: string) {
  if (value.includes(example)) return true;
  let kept = 0;
  for (let i = 1; i < example.length; i++) {
    if (value.includes(example.slice(i - 1, i + 1))) kept++;
  }
  return kept * 2 > example.length - 1;
}

type TimelineRow = ReturnType<typeof composeTimeline<React.ReactNode>>["rows"][number];
type TranscriptProps = Omit<ComponentProps<typeof Conversation>, "messages"> & {
  rows: TimelineRow[];
  panel: MessageView[] | undefined;
  guide: MessageView | undefined;
  loadedId: string | undefined;
  locating: boolean;
  timings: { renderStart: number; rootsStart: number; timelineStart: number; timelineEnd: number };
};

/** Keep deferred work inside the conversation so expanding history doesn't re-fold the ledger or rebuild the roster. */
function InputReplacement({ archived, disabled, onRestore }: {
  archived?: boolean; disabled?: boolean; onRestore?(): void;
}) {
  const zh = useI18n().language === "zh-CN";
  return <div role="status" className="mau-replacement" data-archived={archived ? "" : undefined} data-readonly={!archived ? "" : undefined}>
    <span>{archived ? zh ? "此话题已归档。要继续，请先取消归档。" : "This thread is archived. Unarchive it to continue."
      : zh ? "这个对话只能查看，不能在这里回复。" : "This conversation can be read here, not replied to."}</span>
    {archived && <Button variant="primary" disabled={disabled} onClick={onRestore}>{zh ? "取消归档" : "Unarchive"}</Button>}
  </div>;
}

function ChatWithQuestions({ dock, rows, panel, guide, loadedId, locating, timings, onReachStart, ...props }: TranscriptProps) {
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const preview = useTailScreen(loadedId, locating);
  const messages = useMemo(() => {
    if (panel) return grouped(preview ? panel.slice(-6) : panel);
    const list = grouped((preview ? rows.slice(-12) : rows).map(({ message, entries }) => {
      if (!entries.length) return message;
      return message.body ? { ...message, body: <>{message.body}{entries}</> }
        : { ...message, actions: <>{message.actions}{entries}</> };
    }));
    return guide ? [...list, guide] : list;
  }, [rows, panel, guide, preview]);
  useLayoutEffect(() => {
    if (!recording || !loadedId) return;
    const { renderStart, rootsStart, timelineStart, timelineEnd } = timings;
    record("chat_render", { chat_kind: panel ? "thread" : "dm", preview,
      roots_ms: ms(timelineStart - rootsStart), timeline_ms: ms(timelineEnd - timelineStart),
      render_ms: ms(timelineEnd - renderStart), layout_ms: ms(performance.now() - timelineEnd),
      message_count: messages.length });
  }, [loadedId, preview]);
  return <InteractionDockProvider slot={slot}>
    <Conversation {...props} onScrollSample={streamScroll} messages={messages} {...(!preview && onReachStart ? { onReachStart } : {})}
      dock={props.replacement ? null : <div className="mau-input-dock"><div className="mau-question-dock" ref={setSlot} />{dock}</div>} />
  </InteractionDockProvider>;
}
// Observed sessions are titled by their session key when they have no label. Feishu groups read as the channel;
// an Agent's own work sessions ("work:…") are not conversations and stay out of the list.
// Router titles an unlabeled session with its session key ("feishu:group:<chat>[:<thread>]", "work:<name>"); the chat id
// itself is opaque.
const observedKey = (chat: ChatSummary) => chat.kind !== "observed" ? undefined
  : /^[a-z][a-z-]*:\S+$/.test(chat.title) ? chat.title : /^obs:[^:]+:(.+)$/.exec(chat.chatId)?.[1];
/**
 * The fold of a thread's events, kept until the thread has a newer event: a page with many threads folds each one
 * when it changes, not on every render. The client appends to the same list, so the list alone does not say.
 */
const threadFolds = new WeakMap<object, { lastSeq: number; fold: LedgerFold }>();
const foldOnce = (view: LedgerChatView) => {
  const kept = threadFolds.get(view.events);
  if (kept?.lastSeq === view.lastSeq) return kept.fold;
  const fold = foldEvents(view.events);
  threadFolds.set(view.events, { lastSeq: view.lastSeq, fold });
  return fold;
};
/** How a chat that is a thread of a partner's page is shown: its first round on the page, or all of it in the panel. */
interface ThreadTarget extends ThreadLink { keepRow?: boolean; archived?: boolean; kind: "thread"; seed?: PartnerThread; origin?: ThreadLink }
interface ThreadMode { root?: boolean; panel?: boolean; title?: string | undefined }
/** The session a thread root message belongs to (`""` for the main conversation). */
const threadScope = (id: string) => /^thread:([^:]+):/.exec(id)?.[1] ?? "";
/** A reply following one from the same sender drops the repeated avatar and name, never across different threads. */
const grouped = (messages: MessageView[]) => messages.map((message, index) => {
  const previous = messages[index - 1];
  if (message.id.startsWith("approvals:")) return { ...message, continued: true };
  return previous && !message.id.startsWith("host:") && message.role === "assistant" && previous.role === "assistant"
    && message.title === previous.title
    && !previous.id.startsWith("approvals:")
    && threadScope(message.id) === threadScope(previous.id)
    ? { ...message, continued: true } : message;
});
// Defer identity only. A quick switch can never pair one chat's text with another header.
function useTailScreen(id: string | undefined, locating: boolean) {
  const complete = useDeferredValue(id ?? null, null);
  // Once a full view has been committed (including a search or unread target), never
  // shorten it on the next render when search closes or a read receipt arrives.
  const [expanded, setExpanded] = useState<string>();
  const preview = !!id && complete !== id && expanded !== id && !locating;
  useLayoutEffect(() => {
    if (!preview && locating) setExpanded(id);
    else if (expanded && expanded !== id) setExpanded(undefined);
  }, [preview, locating, id, expanded]);
  return preview;
}

const channelNames: Record<string, [string, string]> = {
  matrix: ["Matrix", "Matrix"], feishu: ["飞书", "Feishu"], "grove-mail": ["邮件", "Mail"], agentmail: ["邮件", "Mail"],
  telegram: ["Telegram", "Telegram"], weixin: ["微信", "WeChat"], schedule: ["定时", "Schedule"],
};
const deliveryNames: Record<string, [string, string]> = {
  queued: ["排队中", "queued"], sending: ["发送中", "sending"], sent: ["已送达", "sent"], suppressed: ["未发送", "not sent"],
  rejected: ["发送失败", "failed"], unknown: ["送达未知", "unknown"], replied: ["已回复", "replied"],
};

const cardStatusNames: Record<string, [string, string]> = {
  answered: ["已回答", "Answered"], approved: ["已允许", "Approved"], rejected: ["已拒绝", "Rejected"],
  expired: ["已过期", "Expired"], canceled: ["已取消", "Canceled"],
};
/** How a request of a partner closed; one that is closed before it was answered was withdrawn by the partner's side. */
const requestStatusKeys = { approved: "card.approved", rejected: "card.rejected", expired: "card.expired", canceled: "card.withdrawn" } as const;
/**
 * A request of the product in words, its title first. A partner's request carries its members and is worded in the
 * interface's language; the operation's arguments are shown as they are written. Any other is the server's text.
 */
function requestText(t: Translate, card: Card, zh: boolean): string[] {
  const schedule = card.display?.scheduleConfirmation;
  if (schedule) {
    const list = (items: readonly string[]) => items.join(t("list.separator")) || t("card.schedule.none");
    return [t(`card.schedule.title.${schedule.kind}`), [
      t("card.schedule.name", { name: schedule.name }),
      schedule.schedule.type === "once" ? scheduleLabel(schedule.schedule, zh, schedule.timeZone) : schedule.schedule.type === "weekly" || schedule.schedule.type === "monthly" ? scheduleLabel(schedule.schedule, zh, schedule.timeZone) + " · " + schedule.timeZone : schedule.schedule.type === "daily" ? t("card.schedule.daily", { at: schedule.schedule.at, timeZone: schedule.timeZone })
        : t("card.schedule.interval", { minutes: String(schedule.schedule.minutes), timeZone: schedule.timeZone }),
      t(schedule.execution === "direct" ? "card.schedule.message" : "card.schedule.instruction", { text: schedule.instruction }),
      schedule.operations ? t("card.schedule.operations", { connections: list(schedule.connections), operations: list(schedule.operations) })
        : t("card.schedule.connections", { connections: list(schedule.connections) }),
      ...(schedule.skills.length ? [t("card.schedule.skills", { skills: list(schedule.skills) })] : []),
      ...(schedule.precheck ? [t("card.schedule.precheck", { precheck: schedule.precheck })] : []),
      schedule.notify === null ? t("card.schedule.notify.none") : schedule.notify === "web" ? t("card.schedule.notify.web") : t("card.schedule.notify.connection", { connection: schedule.notify }),
    ].join("\n")];
  }
  const approval = card.display?.partnerApproval;
  if (!approval) return card.text.split("\n\n");
  return [`${approval.partner.name} · ${approval.summary}`, approval.arguments ?? approval.command ?? ""].filter(Boolean);
}

/**
 * A ledger card outside a run surface (Router's own "重新执行 / 不用了" card, a partner's request for approval, or a
 * turn without a loaded run): buttons answer by choice, free-text cards by text. A pending handoff card reads its
 * live text (the private link is never stored in history).
 */
function LedgerCardView({ client, api, chatId, card, answer }: {
  client: LedgerClient; api: LedgerApi; chatId: string; card: Card; answer: PendingAnswer | undefined;
}) {
  const { t, language } = useI18n(), zh = language === "zh-CN";
  const interruptedWork = card.source === "router" && threadChat(chatId) && !card.canRetry;
  if (interruptedWork) {
    card = { ...card, text: t("cards.interruptedWork"), choices: [{ choiceId: "1", label: t("cards.endTurn"), style: "primary" }], freeText: false };
  }
  const pending = card.status === "pending";
  const live = useQuery({ queryKey: ["ledger-card", chatId, card.cardId, card.status], enabled: pending && card.source === "mau-handoff",
    queryFn: ({ signal }) => api.card(chatId, card.cardId, signal), retry: false, refetchOnWindowFocus: false });
  const busy = answer?.state === "sending";
  const send = (body: PendingAnswer["body"]) => void client.answerCard(chatId, card.cardId, body).catch(() => undefined);
  const request = card.source === "product", [heading, ...rest] = request ? requestText(t, card, zh) : [];
  const approval = isDockedApprovalCard(card) ? parseApprovalCard(t, card) : undefined;
  const closed = request ? requestStatusKeys[card.status as keyof typeof requestStatusKeys] : undefined;
  const text = live.data?.text ?? card.text;
  const prompt = request ? (rest.length ? rest.join("\n\n") : heading ?? "") : text;
  // What waits for the owner is a card of the conversation's queue; the messages keep one line that opens it.
  const waits = pending && answer?.state !== "stale" && (card.kind === "sensitive" || card.choices.length > 0 || card.freeText);
  const queueKey = waits ? "card:" + card.cardId : undefined;
  const dock = useInteractionDock(queueKey);
  const activate = usePendingQueue();
  const failed = answer && (answer.state === "failed" || answer.state === "rejected") ? answer : undefined;
  const error = failed ? <span role="alert" className="thread-approval-error">{errorMessage(t, failed.error ?? "request_failed")}</span> : undefined;
  const attributes = { className: "mau-ledger-card", "data-density": "compact", "data-card-id": card.cardId, "data-card-status": card.status, "data-card-source": card.source };
  if (queueKey) {
    // A partner's request is answered by approving or rejecting, in that order.
    const labels = card.display?.partnerApproval?.connection !== undefined ? [t("card.partnerApproval.approve"), t("card.partnerApproval.reject")]
      : card.display?.scheduleConfirmation ? [t("card.schedule.confirm"), t("card.schedule.reject")] : [];
    const choices = localizeApprovalChoices(t, card.choices.map((choice, index) => ({ ...choice, label: labels[index] ?? choice.label })));
    const notice = card.kind === "sensitive" || card.source === "mau-handoff";
    const summary = firstLine(notice ? text : request ? heading ?? prompt : prompt) || t("cards.request");
    const pendingCard = notice ? (
      <PendingCard kind="notice" title={summary} pending={busy} error={error}
        choices={choices.map((choice, index) => ({ id: choice.choiceId, label: choice.label, primary: index === 0 }))}
        onChoose={choiceId => send({ choiceId })}>
        {card.kind === "sensitive" ? <p>{t("cards.sensitive")}</p>
          : <ChatMarkdown markdown={text.split("\n").map(line => line.trim()).filter(Boolean).filter(line => line !== summary).join("\n\n")} />}
      </PendingCard>
    ) : (
      <PendingCard immediate={request || card.source === "router"} key={card.cardId} pending={busy} error={error}
        questions={[{ id: card.cardId, title: request && rest.length ? heading ?? prompt : prompt,
          ...(request && rest.length ? { description: rest.join("\n\n") } : {}), allowCustom: card.freeText,
          options: choices.map(({ choiceId, label }) => ({ value: choiceId, label })) }]}
        {...(card.source === "host" && card.kind === "question" ? { onDecline: () => send({
          result: card.native ? answerInteraction(describeInteraction(card.native as NativeRequest), { action: "cancel" }) : { answers: {} },
        }) } : {})}
        onChoose={choiceId => send({ choiceId })} onWrite={text => send({ text })} />
    );
    const body = <SharedChatProvider>{pendingCard}</SharedChatProvider>;
    const waiting = t(notice ? "cards.waitingAction" : "cards.waitingAnswer", { label: summary });
    return <div {...attributes}>
      {dock ? <>
        <button type="button" className="room-run-waiting" onClick={() => activate?.(queueKey)}>{waiting}</button>
        {dock(<div data-card-id={card.cardId}>{body}</div>)}
      </> : body}
    </div>;
  }
  // What was asked, and how it ended. Nothing here is answered any more.
  return <div {...attributes}>
    {interruptedWork && !pending ? null : approval ? <ApprovalTitle parsed={approval} />
      : request ? <div className="mau-card-text">{rest.length ? <strong>{heading}</strong> : null}<p>{rest.length ? rest.join("\n\n") : heading}</p></div>
      : <ChatMarkdown markdown={text} />}
    {card.status !== "pending" ? <p className="mau-muted mau-card-status"><StatusLine tone={card.status === "approved" ? "success" : "neutral"}>
      {interruptedWork && card.status === "answered" ? t("cards.turnEnded")
        : closed ? t(closed) : [cardStatusNames[card.status]?.[zh ? 0 : 1] ?? card.status, card.summary].filter(Boolean).join(" · ")}</StatusLine></p> : null}
    {answer?.state === "stale" ? <p className="mau-muted">{t("card.answeredElsewhere")}</p> : null}
    {error}
  </div>;
}

/** The first line of a request, short enough for the one line the messages keep. */
function firstLine(text: string): string {
  const line = text.split("\n").map(item => item.trim()).find(Boolean) ?? "";
  return line.length > 80 ? line.slice(0, 80) + "…" : line;
}

/** Curved recall arrow for the message withdraw menu item, matching ThreadIcon's 14px stroke weight. */
function WithdrawIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M5.5 3.5L2.5 6.5L5.5 9.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M3 6.5H9.5C11.7091 6.5 13.5 8.29086 13.5 10.5C13.5 11.6 13.05 12.6 12.3 13.3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

/** One ledger turn rendered with the existing run surface, keyed by turnId. */
function LedgerTurnSurface({ api, chatId, turn, token, fallback, segments, controls, partnerLink, waiting, incoming, delegatedAt, steps, native }: {
  native: boolean;
  delegatedAt?: string | undefined;
  api: LedgerApi; chatId: string; turn: LedgerTurn; token: string; fallback: string; segments?: LedgerBubble["segments"];
  /** Approvals the owner decided in the conversation about this turn. */
  steps?: ToolPart[] | undefined;
  /** What another partner sent that this turn answers. */
  incoming?: RunIncoming[] | undefined;
  /** What a turn that has not started waits for. */
  waiting?: string | undefined;
  controls: RunControls; partnerLink?: PartnerLinkResolver | undefined;
}) {
  const terminal = terminalTurn.includes(turn.state);
  const detail = useQuery({
    queryKey: ["ledger-turn", token, chatId, turn.turnId, turn.state],
    queryFn: ({ signal }) => api.turn(chatId, turn.turnId, signal),
    retry: false,
    // A state change (running → completed) refetches; keep the run on screen meanwhile instead of remounting it.
    placeholderData: keepPreviousData,
    ...(terminal ? { staleTime: Infinity } : {}),
    refetchInterval: (query) => query.state.error || terminal ? false : 3000,
  });
  // Keep a delivered answer in its bubble while details load. Bare text can briefly
  // fit a whole page in the viewport and trigger a spurious request for older messages.
  if (!detail.data && !incoming) {
    if (!terminal && !detail.error) return <WorkingSurface key={turn.turnId} fallback={fallback} segments={segments} waiting={waiting} controls={controls} />;
    if (!fallback && !turn.error) return null;
    if (!terminal) return <ChatMarkdown markdown={fallback} />;
  }
  // keepPreviousData can still describe a running turn after its terminal event arrived.
  const status = terminal ? turn.state : detail.data?.state ?? turn.state;
  const task: TaskLike = { id: turn.turnId, native, status, error: turn.error, delegatedAt, runs: detail.data?.runs ?? [], cancelRequested: !!(turn.cancelRequested || turn.stoppedByOwner) };
  return <TaskSurface key={turn.turnId} task={task} token={token} agentId={turn.agentId} fallback={fallback} segments={segments} controls={controls} partnerLink={partnerLink} waiting={waiting} incoming={incoming} steps={steps} />;
}

async function saveAttachment(api: LedgerApi, ref: AttachmentRef, open = false) {
  const url = URL.createObjectURL(await api.downloadAttachment(ref));
  const link = document.createElement("a");
  if (open) nativeBridge()?.postMessage({ action: "openDownload", url });
  link.href = url; link.download = ref.name; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** A file as a download chip (name and size). */
const codeExtensions = /\.(?:[cm]?[jt]sx?|json|ya?ml|toml|py|go|rs|java|kt|swift|rb|php|sh|css|html?|xml|sql)$/i;
/** "Text", "PDF", "PNG"…: the file's kind, from its type or extension. */
function fileKind(attachment: AttachmentRef, zh: boolean) {
  const extension = /\.([a-z0-9]{1,8})$/i.exec(attachment.name)?.[1];
  if (attachment.contentType.startsWith("text/") && !codeExtensions.test(attachment.name)) return zh ? "文本" : "Text";
  if (extension) return extension.toUpperCase();
  return attachment.contentType.split("/")[1]?.toUpperCase() ?? (zh ? "文件" : "File");
}
/** A file in a message: a card with its kind; a click downloads it. */
function AttachmentChip({ api, attachment, onError, detail, onPreview }: { api: LedgerApi; attachment: AttachmentRef; onError(error: unknown): void; detail?: string;
  /** Opens the file beside the conversation instead of downloading it. */
  onPreview?: ((attachment: AttachmentRef) => void) | undefined }) {
  const { language } = useI18n(), zh = language === "zh-CN";
  const size = formatBytes(attachment.size);
  const kind = attachmentKind(attachment.contentType);
  return <MessageFileCard name={attachment.name} title={onPreview ? (zh ? `查看 ${attachment.name}` : `View ${attachment.name}`) : (zh ? `下载 ${attachment.name}` : `Download ${attachment.name}`)}
    kind={kind === "image" ? "image" : codeExtensions.test(attachment.name) ? "code" : kind === "text" ? "text" : "file"}
    detail={detail ?? (size ? `${fileKind(attachment, zh)} · ${size}` : fileKind(attachment, zh))}
    onOpen={() => onPreview ? onPreview(attachment) : void saveAttachment(api, attachment).catch(onError)} />;
}
/** Message attachments: images inline, other files as download chips. */
function LedgerAttachments({ api, attachments, onError, onPreview }: { api: LedgerApi; attachments: readonly AttachmentRef[]; onError(error: unknown): void;
  onPreview?: ((attachment: AttachmentRef) => void) | undefined }) {
  const { language } = useI18n();
  return <div className="mau-attachments" data-message-attachments>
    {attachments.map((ref) => attachmentKind(ref.contentType) === "image"
      ? <AttachmentImage key={ref.attachmentId} api={api} attachment={ref} thumbnail
        fallback={<AttachmentChip api={api} attachment={ref} onError={onError} detail={language === "zh-CN" ? "图片无法显示" : "Image unavailable"} />} />
      : <AttachmentChip key={ref.attachmentId} api={api} attachment={ref} onError={onError} onPreview={onPreview} />)}
  </div>;
}

/**
 * Messages served by Router's owner ledger (agent-router ADR 0005).
 */
export function LedgerMessagesScreen({ session, initialAgentId, onStartHandled, limits }: {
  session: Session; initialAgentId?: string | undefined; onStartHandled?(): void;
  /** `GET /me` attachment limits (ADR 0005 16.5). */
  limits?: { bytes: number; perMessage: number; messageBytes?: number } | undefined;
}) {
  const { t, language } = useI18n();
  const zh = language === "zh-CN";
  const { toast } = useToast();
  const queries = useQueryClient();
  const phase = useSyncExternalStore(recovery.subscribe, recovery.snapshot);
  const sendDisabled = sendingBlocked(phase) || phase === "retrying";
  const agents = useQuery({ ...backgroundRead, queryKey: ["agents", session.owner], queryFn: () => mauApi(session.token).agents(),
    // Provisioning and lifecycle changes are durable server operations; poll faster only while one runs.
    refetchInterval: (query) => query.state.data?.some((item) => item.environment?.busy) ? 1000
      // A computer that is pairing shows up within seconds.
      : query.state.data?.some((item) => item.connection === "pairing" && !item.dismissed) ? 3000 : 10_000 });
  // The partners as they work together: who recruited whom, and what waits at each. Read more often while something waits.
  const partnerViews = useQuery({ queryKey: ["partners", session.owner], queryFn: () => mauApi(session.token).partners(), ...backgroundRead,
    refetchInterval: (query) => query.state.data?.some((item) => item.waiting.messages || item.waiting.approvals) ? 3000 : 10_000 });
  const api = useMemo(() => ledgerApi(session.token), [session.token]);
  const client = useMemo(() => new LedgerClient(api, { onReconnectAttempt: attempt => recovery.socket(attempt), socket: (url) => new WebSocket(url) as unknown as LedgerSocket }), [api]);
  // One send can yield a receipt, several socket events and chat summaries before
  // the next paint. Read the latest snapshot once per frame, keeping clicks synchronous.
  const subscribeToLedger = useCallback((refresh: () => void) => {
    let frame: number | undefined, connection = client.connection.state;
    const unsubscribe = client.subscribe(() => {
      // A fast reconnect can complete within a single frame. Preserve both
      // transitions for the roster refresh, coalescing only ordinary updates.
      if (connection !== client.connection.state) {
        connection = client.connection.state;
        if (frame !== undefined) cancelAnimationFrame(frame);
        frame = undefined;
        refresh();
        return;
      }
      frame ??= requestAnimationFrame(() => { frame = undefined; refresh(); });
    });
    return () => {
      unsubscribe();
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [client]);
  useSyncExternalStore(subscribeToLedger, client.getVersion);
  // Composer uploads (ADR 0005 16.5): each file is uploaded when it is picked, pasted or dropped.
  const limitsRef = useRef(limits);
  limitsRef.current = limits;
  const uploads = useMemo(() => new AttachmentDrafts((file, name, options) => api.uploadAttachment(file, name, options), {
    limits: () => limitsRef.current ?? { bytes: 256 * 1024 * 1024, perMessage: 16 },
    preview: (file) => URL.createObjectURL(file), revoke: (url) => URL.revokeObjectURL(url),
  }), [api]);
  useSyncExternalStore(uploads.subscribe, uploads.getVersion);
  const [dragging, setDragging] = useState(false);
  useEffect(() => {
    const reconnect = () => client.reconnect();
    globalThis.addEventListener("mau:session-restored", reconnect);
    client.connect();
    return () => { globalThis.removeEventListener("mau:session-restored", reconnect); client.disconnect(); };
  }, [client]);
  // Keep bounded query retries. Recovery already replays blocked reads and wakes the socket.
  const chats = useQuery({ queryKey: ["ledger-chats", session.token], queryFn: ({ signal }) => client.loadChats(signal) });
  const connection = client.connection.state;
  useEffect(() => record("ws_state", { state:connection }), [connection]);
  const indexAtDisconnect = useRef<number | null>(null);
  useEffect(() => {
    // Refresh once on a new hello, unless the index was already refreshed during recovery.
    if (connection === "reconnecting") indexAtDisconnect.current ??= chats.dataUpdatedAt;
    if (connection === "open" && indexAtDisconnect.current !== null) {
      if (indexAtDisconnect.current === chats.dataUpdatedAt) void chats.refetch({ cancelRefetch: false });
      indexAtDisconnect.current = null;
    }
  }, [connection, chats.dataUpdatedAt, chats.refetch]);
  const names = new Map(agents.data?.map(({ agent }) => [agent.id, agent.name]) ?? []);
  // Each partner is drawn with the figure the owner chose for it, wherever it appears.
  useEffect(() => { for (const item of agents.data ?? []) choosePixelAvatar(item.agent.id, item.figure ?? undefined); }, [agents.data]);

  const [selected, setSelected] = useState<string>();
  const pendingDm = useRef<{ agentId: string; thread: boolean } | undefined>(undefined);
  // The partner whose profile stands in place of the list of conversations, and the new-partner dialog.
  const [profile, setProfile] = useState<string>();
  // A narrow screen shows one thing at a time: the list, then a conversation, then a profile on top of either.
  const compact = useCompactLayout();
  const [creating, setCreating] = useState(false);
  // Active thread is independent of the right-hand inspector so file previews and browser handoff work inside threads too.
  const [target, setTarget] = useState<ThreadTarget>();
  const [sideView, setSideView] = useState<WorkspaceTarget | { kind: "file"; attachment: AttachmentRef } | { kind: "browser"; cardId: string }
    | { kind: "document"; agentId: string; name: PartnerDocument }>();
  const clearViews = () => { setTarget(undefined); setSideView(undefined); };
  const dismissedHandoff = useRef<string | undefined>(undefined);
  const [grouping, setGrouping] = useState(false);
  const [membersOpen, setMembersOpen] = useState(false);
  // Text kept across an Access re-login reload ("重新登录") is restored once.
  const [restoreComposer] = useState(() => {
    const owner = sessionStorage.getItem("mau.reloadOwner");
    return !owner || owner === session.owner;
  });
  const [drafts, setDrafts] = useState<Record<string, string>>(() => restoreComposer ? reloadDrafts() : {});
  const pastes = usePastes(zh);
  const latestDrafts = useRef(() => drafts);
  latestDrafts.current = () => pastes.snapshot(drafts);
  // What was last sent in each thread and has not been answered for: sending the same words again is the same message,
  // so a reply whose answer was lost on the way back does not become a second turn. Kept across that reload with the text.
  const replyKeys = useRef(new Map(Object.entries(restoreComposer ? reloadReplyKeys() : {})));
  useEffect(() => {
    reloadDrafts(sessionStorage, true); reloadReplyKeys(sessionStorage, true);
    sessionStorage.removeItem("mau.reloadOwner");
    uploads.restoreAfterReload(session.owner);
    client.restoreAfterReload(session.owner);
    const save = () => {
      const snapshot = { ...latestDrafts.current() };
      sessionStorage.setItem("mau.reloadOwner", session.owner);
      saveReloadDrafts(snapshot);
      saveReloadReplyKeys(Object.fromEntries(replyKeys.current));
      uploads.saveForReload(session.owner);
      client.saveForReload(session.owner);
    };
    globalThis.addEventListener(beforeAccessReloadEvent, save);
    return () => globalThis.removeEventListener(beforeAccessReloadEvent, save);
  }, [client, session.owner, uploads]);
  const [withdrawing, setWithdrawing] = useState<{ chatId: string; eventId: string; deleteReply?: boolean }>();
  const [quoted, setQuoted] = useState<{ chatId: string; eventId: string; agentId: string; name: string; id: string; text: string }>();
  // Phase 4 control: "新对话" asks to stop a running turn first; purge needs the chat's name typed.
  const [busyReset, setBusyReset] = useState<string>();
  const [purging, setPurging] = useState<{ chatId: string; title: string }>();

  // The chat index can outlive a deleted partner in this client. Keep groups independent of their members.
  const list = client.chatList().filter(chat => chat.kind === "group" || names.has(chat.agentIds[0] ?? ""));
  const otherChats = list.filter(chat => chat.kind === "observed" && !observedKey(chat)?.startsWith("work:") && !threadChat(chat.chatId));
  const current = selected ? list.find(chat => chat.chatId === selected) : undefined;
  const chatIdOnScreen = current?.chatId;
  useEffect(() => {
    if (!chatIdOnScreen) return;
    void client.openChat(chatIdOnScreen).catch(() => undefined);
    return () => client.closeChat(chatIdOnScreen);
  }, [client, chatIdOnScreen]);
  // A turn that starts or ends, or a card that opens or closes, changes what waits at the partners.
  const previousThreads = useRef<Map<string, string>>(undefined);
  // Reads already carry the updated count. Refresh thread metadata on a new message or card,
  // so one report covering several threads never causes one refresh per partner.
  const activityOf = (chat: ChatSummary) =>
    `${chat.activeTurns}:${chat.pendingCards}:${threadChat(chat.chatId) ? chat.lastEvent?.eventId ?? "" : chat.unread > 0}`;
  const activity = list.map((chat) => `${chat.chatId}:${activityOf(chat)}`).join("\n");
  useEffect(() => {
    void queries.invalidateQueries({ queryKey: ["partners", session.owner] });
    // A new turn can restore an archived thread. Refresh only its partner on both start and finish.
    const changed = new Set<string>(), next = new Map<string, string>();
    for (const chat of list) {
      if (!threadChat(chat.chatId) || !chat.agentIds[0]) continue;
      const state = activityOf(chat);
      next.set(chat.chatId, state);
      if (previousThreads.current && previousThreads.current.get(chat.chatId) !== state) changed.add(chat.agentIds[0]);
    }
    previousThreads.current = next;
    for (const id of changed) refreshThreads(id);
  }, [activity]);
  // If a selected partner disappears, desktop opens the next conversation and mobile returns to the list.
  useEffect(() => {
    if (current || pendingDm.current || !agents.isSuccess || (selected && !chats.isSuccess)) return;
    const partners = new Set(agents.data.flatMap(({ agent, dismissed }) => dismissed ? [] : [agent.id]));
    const first = compact ? undefined : list.find(chat => chat.kind === "dm" && partners.has(chat.agentIds[0] ?? ""))
      ?? list.find(chat => chat.kind === "group") ?? otherChats[0];
    if (target && agents.data.some(item => item.agent.id === target.agentId)) return;
    if (target || selected !== first?.chatId) { setSelected(first?.chatId); clearViews(); }
  }, [list, otherChats, selected, current, compact, agents.data, agents.isSuccess, chats.isSuccess, target]);

  const renderStart = recording ? performance.now() : 0;
  const view = chatIdOnScreen ? client.view(chatIdOnScreen) : undefined;
  const fold = useMemo(() => view ? foldEvents(view.events) : undefined, [view?.events, view?.lastSeq]);
  const targetView = target ? client.view(target.chatId) : undefined;
  const targetFold = targetView && foldOnce(targetView);
  const activeScreenChatId = target?.chatId ?? current?.chatId;
  const activeScreenFold = target ? targetFold : fold;
  // A pending browser handoff: works identically in main chat and threads.
  const handoffCard = activeScreenFold ? [...activeScreenFold.cards.values()].find((card) => card.source === "mau-handoff" && card.status === "pending") : undefined;
  const handoffLive = useQuery({ queryKey: ["ledger-card", activeScreenChatId, handoffCard?.cardId, "pending"], enabled: !!activeScreenChatId && !!handoffCard,
    queryFn: ({ signal }) => api.card(activeScreenChatId!, handoffCard!.cardId, signal), retry: false, refetchOnWindowFocus: false });
  const handoffUrl = handoffCard ? liveViewUrl(handoffLive.data) : undefined;
  useEffect(() => {
    if (handoffCard && handoffUrl && dismissedHandoff.current !== handoffCard.cardId) { setProfile(undefined); setSideView({ kind: "browser", cardId: handoffCard.cardId }); }
    else if (!handoffCard) setSideView((view) => view?.kind === "browser" ? undefined : view);
  }, [handoffCard?.cardId, handoffUrl, activeScreenChatId]);
  // A thread the owner is about to open here: nothing exists until its first words are sent.
  const [draftThread, setDraftThread] = useState<{ quote?: ThreadQuote }>();
  useEffect(() => {
    setDraftThread(undefined);
    setSideView(view => view?.kind === "workspace" || view?.kind === "file" || view?.kind === "document" ? undefined : view);
  }, [current?.chatId, target?.chatId]);
  const room = useLedgerGroup({ token: session.token, chat: current, view, agents: agents.data ?? [] });
  const agentName = (agentId: string) => room.group ? room.nameOf(agentId) : names.get(agentId) ?? current?.title ?? agentId;

  // A click on an existing chat also supersedes an earlier, slower openDm.
  const navigation = useRef(0);
  const cancelOpen = () => { pendingDm.current = undefined; navigation.current++; };
  const start = useMutation({
    mutationFn: ({ agentId }: { agentId: string; thread: boolean }) => api.openDm(agentId),
    onSuccess: (summary, request) => {
      if (pendingDm.current !== request) return;
      pendingDm.current = undefined;
      onStartHandled?.();
      client.updateSummary(summary);
      if (!request.thread) clearViews();
      setSelected(summary.chatId);
    },
    onError: (error, request) => {
      if (pendingDm.current !== request) return;
      cancelOpen();
      // A failed parent DM must not dismiss a transcript the owner can already read.
      onStartHandled?.();
      if (!(error instanceof ApiError && error.status === 401)) toast({ kind: "error", title: t("partners.openFailed") });
    },
  });
  const startDm = (agentId: string, thread = false) => {
    // Reuse an in-flight DM request, but respect the most recent click on this partner.
    if (pendingDm.current?.agentId === agentId) { pendingDm.current.thread = thread; return; }
    const request = { agentId, thread };
    pendingDm.current = request;
    start.mutate(request);
  };
  const requested = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (initialAgentId && agents.data?.some(({ agent }) => agent.id === initialAgentId) && requested.current !== initialAgentId) {
      requested.current = initialAgentId;
      startDm(initialAgentId);
    }
    if (!initialAgentId) requested.current = undefined;
  }, [initialAgentId, agents.data]);

  const pendingSends = client.hasPendingSends;
  useEffect(() => blockBuildReload(pastes.pending || pendingSends || uploads.hasDrafts || Object.values(drafts).some((value) => !!value.trim())), [pastes.pending, pendingSends, drafts, uploads.hasDrafts]);

  const [uploadError, setUploadError] = useState<unknown>();

  const reset = useMutation({
    mutationFn: (input: { chatId: string; cancelActive: boolean }) => client.reset(input.chatId, input.cancelActive),
    onSuccess: () => setBusyReset(undefined),
    onError: (failed, input) => { if (failed instanceof ApiError && failed.code === "session_busy") setBusyReset(input.chatId); },
  });
  const quiet = (failed: unknown) => failed instanceof ApiError && failed.code === "session_busy" ? null : failed;
  const error = agents.error ?? chats.error ?? uploadError ?? quiet(reset.error)
    ?? (view?.error ? new ApiError(view.error, 0) : null);
  const failure = error ? (
    <p role="alert" className="mau-error">
      {errorMessage(t, error instanceof ApiError ? error.code : "request_failed")}
      {chats.error || view?.error ? <Button onClick={() => { void chats.refetch(); if (selected) void client.openChat(selected).catch(() => undefined); }}>{zh ? "重新连接" : "Reconnect"}</Button> : null}
    </p>
  ) : null;

  const titleOf = (chat: ChatSummary) => {
    const key = observedKey(chat);
    if (!key || chat.title !== key && chat.title !== chat.chatId) return chat.title;
    const agent = names.get(chat.agentIds[0] ?? "");
    const parts = key.split(":");
    const channel = parts[0] === "feishu" && parts[1] === "group" ? (parts[3] ? (zh ? "飞书话题" : "Feishu thread") : (zh ? "飞书群聊" : "Feishu group"))
      : parts[0] === "feishu" ? (zh ? "飞书" : "Feishu")
      : channelNames[parts[0]!]?.[zh ? 0 : 1] ?? (zh ? "其他渠道" : "Other channel");
    // Several sessions of one channel are told apart by the tail of their own id.
    const tail = (parts[3] ?? parts[2] ?? parts[1] ?? "").slice(-4);
    return `${agent ? `${agent} · ` : ""}${channel}${tail ? ` ${tail}` : ""}`;
  };

  // Everyone the owner can talk to: each partner (with or without a chat yet), then groups and other channels' sessions.
  type Entry = ChatEntry & { chat?: ChatSummary | undefined; agentId?: string | undefined };
  const clock = (at: string | undefined) => {
    if (!at) return undefined;
    const date = new Date(at);
    return date.toDateString() === new Date().toDateString() ? date.toLocaleTimeString(language, { hour: "2-digit", minute: "2-digit" })
      : date.toLocaleDateString(language, { month: "numeric", day: "numeric" });
  };
  const dms = new Map(list.flatMap((chat) => chat.kind === "dm" && chat.agentIds[0] ? [[chat.agentIds[0], chat] as const] : []));
  const unavailable = ["unconfigured", "paused", "deleting", "deleted", "needs_action"];
  const views = new Map(partnerViews.data?.map((item) => [item.id, item]) ?? []);
  // The last event is a preview of the conversation when somebody in it wrote it: a person, or a partner the chat is
  // with. What another partner sent into it is recorded as the text its model reads, and a system line is not a message.
  const preview = (chat: ChatSummary | undefined) => {
    const last = chat?.lastEvent;
    if (!chat || !last) return undefined;
    const { type, id } = last.sender;
    const participant = type === "person" || type === "external" || type === "agent" && chat.agentIds.includes(id);
    return participant ? rosterPreview(last.preview, t("partners.tablePreview")) || undefined : undefined;
  };
  const partnerEntry = ({ agent, environment, dismissed, kind, connection }: NonNullable<typeof agents.data>[number]): Entry => {
    const chat = dms.get(agent.id), state = environment?.state ?? "unconfigured", waiting = dismissed ? undefined : views.get(agent.id)?.waiting;
    // A partner on the owner's computer is online or offline; a computer that is off is not working, whatever waits for it.
    const device = kind === "external" ? connection ?? "pairing" : undefined, away = device !== undefined && device !== "online";
    // Its sessions are threads of its page, not conversations of their own: what is new or running in one shows here.
    const sessions = list.filter((item) => threadChat(item.chatId) && item.agentIds[0] === agent.id);
    const working = !away && (!!chat?.activeTurns || !!waiting?.messages || sessions.some((item) => item.activeTurns) || threadRows.get(agent.id)?.some(row => row.state === "running"));
    // The figure's eyes carry the state: aside while a reply runs (the owner's or another partner's message), closed
    // when the environment cannot take messages or the partner is dismissed.
    const figure = dismissed || away ? "offline" : working ? "working" : !device && unavailable.includes(state) ? "offline" : "idle";
    return { key: "agent:" + agent.id, title: agent.name,
      status: dismissed ? t("partners.dismissedState") : waiting?.approvals ? t("partners.waitingApproval") : working ? (zh ? "正在处理" : "Working") : t(device ? `device.${device}` : `state.${state}`),
      unread: chat?.unread ?? 0, chat, agentId: agent.id,
      threadUnread: sessions.reduce((sum, item) => sum + item.unread, 0),
      note: waiting?.approvals ? t("partners.waitingApproval") : !dismissed && !device && state === "needs_action" ? t("state.needs_action") : undefined,
      alarm: alarm(hotLists[withThreads.findIndex(row => row.agent.id === agent.id)]?.data?.mainSchedules),
      threads: dismissed ? undefined : threadRows.get(agent.id),
      avatar: (size) => <PartnerAvatar seed={agent.id} fallbackName={agent.name} size={size} state={figure} /> };
  };
  // A dismissed partner keeps its conversation and is put away from the list.
  const activeAgents = (agents.data ?? []).filter((item) => !item.dismissed);
  // Each partner's hot threads stand under its row in the list, whichever conversation is on screen.
  const threadHistory = (agents.data ?? []).filter(item => item.kind !== "external" || item.partnerSessions);
  const withThreads = threadHistory.filter(item => !item.dismissed);
  const hotLists = useQueries({ queries: withThreads.map(({ agent }) => queryOptions({ queryKey: ["partner-threads-hot", session.owner, agent.id],
    queryFn: () => mauApi(session.token).sessions(agent.id), ...backgroundRead,
    refetchInterval: query => threadPoll(!!query.state.data?.active?.some(item => item.working), query.state.dataUpdateCount) })) });
  const summaries = new Map(list.map((chat) => [chat.chatId, chat]));
  // How a thread stands, from what is known of it: a reply runs, an approval or a question waits for the owner, something is unread.
  const threadState = (thread: PartnerThread, chat: Pick<ChatSummary, "activeTurns" | "pendingCards" | "unread"> | undefined): ThreadRow["state"] =>
    thread.pendingApproval || chat?.pendingCards ? "approval" : thread.waitingForPartner && !chat?.activeTurns ? "sleep" : thread.working || chat?.activeTurns ? "running"
      : chat?.unread ? "unread" : "idle";
  const threadTitle = (thread: PartnerThread, state: ThreadRow["state"]) =>
    thread.autoTitle && state === "running" ? (zh ? "正在处理" : "Working") : thread.title;
  const stateLabel = (state: ThreadRow["state"]) => state === "idle" || state === "unread" ? "" : state==="sleep" ? (zh?"等待伙伴回复":"Waiting for partner") : state === "approval" ? t("partners.waitingApproval") : t(`threads.state.${state}`);
  // Select the transcript synchronously. Opening its parent DM may finish later, or already be in flight.
  const openRosterThread = (agentId: string, thread: PartnerThread | { id: string; chatId: string; title?: string; archived?: boolean }, origin?: ThreadLink, keepRow = false) => {
    const chat = dms.get(agentId);
    navigation.current++;
    setProfile(undefined);
    setDraftThread(undefined);
    setTarget({ kind: "thread", agentId, keepRow, archived: !!thread.archived, sessionId: thread.id, chatId: thread.chatId, ...(origin && { origin }),
      ...("startedBy" in thread ? { seed: thread } : thread.title ? { title: thread.title } : {}) });
    setSideView((view) => view?.kind === "file" || view?.kind === "browser" ? undefined : view);
    if (!chat) { startDm(agentId, true); return; }
    pendingDm.current = undefined;
    setSelected(chat.chatId);
  };
  const [books, setBooks] = useState<Record<string, ThreadBook<PartnerThread>>>({});
  const openHit = (hit: ThreadHit, link = false) => {
    const chatId = `obs:${hit.agentId}:${hit.id}`;
    if (link) navigating("thread_link");
    else rosterOpen(client.eventCount(chatId), "roster_search");
    openRosterThread(hit.agentId, { ...hit, chatId });
  };
  const latestHit = useRef(openHit);
  latestHit.current = openHit;
  useEffect(() => {
    let serial = 0;
    const pick = async (event: Event) => {
      const id = (event as CustomEvent).detail;
      if (typeof id !== "string" || !/^ps-[a-f0-9]{32}$/.test(id)) return;
      const request = ++serial, page = navigation.current;
      try {
        const [hit] = (await mauApi(session.token).findThreads({ id })).data;
        if (request !== serial || navigation.current !== page) return;
        if (hit) { latestHit.current(hit, true); return; }
      } catch { /* A missing or inaccessible thread never navigates outside Mau. */ }
      if (request === serial && navigation.current === page) toast({ kind: "error", title: t("threads.loadFailed") });
    };
    window.addEventListener("mau:show-topic", pick);
    return () => { serial++; window.removeEventListener("mau:show-topic", pick); };
  }, [session.token, toast, t]);
  const focusRestored = useRef<string | undefined>(undefined);
  const archiveKey = ["thread-archive", session.owner];
  const archiving = new Set(useMutationState({ filters: { mutationKey: archiveKey, status: "pending" },
    select: mutation => (mutation.state.variables as { id: string }).id }));
  const archive = useMutation({
    mutationKey: archiveKey,
    mutationFn: ({ agentId, id, archived }: { agentId: string; id: string; archived: boolean }) =>
      mauApi(session.token).archiveThread(agentId, id, archived),
    onSuccess: ({ archived, readSeq }, { agentId, id }) => {
      feature(archived ? "thread_archive" : "thread_restore");
      if (readSeq !== undefined) client.acknowledgeRead(`obs:${agentId}:${id}`, readSeq);
      // A paged-in thread can predate both first pages. Keep its header in sync too.
      setBooks(values => {
        const book = values[agentId];
        return book ? { ...values, [agentId]: { ...book, paged: book.paged.map(item => item.id === id ? { ...item, archived } : item) } } : values;
      });
      setTarget(current => current?.sessionId === id ? { ...current, archived } : current);
      void queries.invalidateQueries({ queryKey: ["thread-search", session.owner] });
      if (!archived && target?.sessionId === id) focusRestored.current = id;
      if (archived) toast({ kind: "success", placement: "top", title: t("threads.archived"),
        action: { label: t("common.undo"), onClick: () => archive.mutate({ agentId, id, archived: false }) } });
      refreshThreads(agentId);
    },
    onError: (error, { agentId }) => {
      if (error instanceof ApiError && error.status === 401) return;
      toast({ kind: "error", title: failureMessage(t, error) });
      refreshThreads(agentId);
    },
  });
  // A successful write must finish even if the next read needs to reconnect.
  const refreshThreads = (agentId: string) => {
    for (const key of ["partner-sessions", "partner-threads-hot"]) {
      void queries.invalidateQueries({ queryKey: [key, session.owner, agentId] });
    }
  };
  let rowCount = 0;
  const threadRows = new Map(withThreads.map(({ agent }, index) => {
    const page = hotLists[index]?.data, seen = new Set<string>();
    const rows = [...page?.active ?? [], ...page?.data ?? []].flatMap((thread): (ThreadRow & { activity: string })[] => {
      if (seen.has(thread.id)) return [];
      seen.add(thread.id);
      const chat = summaries.get(thread.chatId), state = threadState(thread, chat);
      const open = target?.sessionId === thread.id;
      const busy = state === "running" || state === "approval";
      if (thread.archived && !busy) return [];
      // Preserve a clicked row after marking it read. Opening a cold search hit does not insert a row.
      const shown = thread.schedules?.length || thread.hot || (open && target?.keepRow) || busy || !!chat?.unread;
      return shown ? [{ id: thread.id, activity: rosterActivity(thread, chat?.lastEvent?.at), alarm: alarm(thread.schedules), title: threadTitle(thread, state), state, unread: chat?.unread ?? 0, stateLabel: state === "unread" ? t("threads.unread") : stateLabel(state),
        current: open, open: () => { rosterOpen(client.eventCount(thread.chatId)); openRosterThread(agent.id, thread, undefined, true); },
        ...(!busy && !thread.archived ? { archive: { label: t("threads.archive"), pending: archiving.has(thread.id),
          run: () => archive.mutate({ agentId: agent.id, id: thread.id, archived: true }) } } : {}) }] : [];
    }).sort(rosterOrder);
    rowCount += rows.length;
    return [agent.id, rows] as const;
  }));
  useEffect(() => rosterLoad(list.reduce((n, chat) => n + Number(!!chat.activeTurns), 0), rowCount), [activity, rowCount]);
  const agentEntries: Entry[] = activeAgents.map(partnerEntry);
  // Existing conversations and partner links still resolve after dismissal.
  const dismissedEntries: Entry[] = (agents.data ?? []).filter((item) => item.dismissed).map(partnerEntry);
  const chatEntry = (chat: ChatSummary): Entry => ({ key: "chat:" + chat.chatId, title: titleOf(chat), preview: preview(chat),
    time: clock(chat.lastEvent?.at), unread: chat.unread, chat,
    ...(chat.kind === "group" ? { status: `${chat.agentIds.length + 1} ${zh ? "位成员" : "participants"}` }
      : { agentId: chat.agentIds[0], status: zh ? "只读" : "Read-only" }),
    avatar: (size) => chat.kind === "group" ? <PixelAvatarGroup seeds={chat.agentIds} size={size} />
      : <PartnerAvatar seed={chat.agentIds[0] ?? chat.chatId} fallbackName={chat.title} size={size} /> });
  const groupEntries = list.filter((chat) => chat.kind === "group").map(chatEntry);
  const otherEntries = otherChats.map(chatEntry);
  const allEntries = [...agentEntries, ...groupEntries, ...otherEntries];
  const {guide,plan,refreshPlan,checking,apply,action,permission,single,openTerminal} = useTeam(session, agents.isSuccess && agents.data.length===0);
  const [kernelLogin,setKernelLogin] = useState<{kernel:KernelInfo;seat:string}>();
  const delegateDraft = useRef<{ chatId: string; text: string } | undefined>(undefined);
  const announcedKernels = useRef(new Set<string>());
  useEffect(() => {
    for (const seat of plan?.seats ?? []) {
      const member = guide?.members?.[seat.role];
      if (!member?.fallback || member.kernel === seat.preferred || !plan?.kernels.includes(seat.preferred)) continue;
      const product = starterKernels[seat.preferred].product;
      if (announcedKernels.current.has(product)) continue;
      announcedKernels.current.add(product);
      toast({kind:"info",title:zh ? product+" 已就绪，可在资料页切换" : product+" is ready. Switch in the partner profile."});
    }
  },[plan,guide,zh,toast]);
  const guideFailed = (error:unknown) => toast({kind:"error",title:failureMessage(t,error)});
  const [skipping, setSkipping] = useState(false);
  const finishGuide = () => {
    if (permission.isPending || skipping) return;
    setSkipping(true);
    void action("skip").catch(guideFailed).finally(() => setSkipping(false));
  };
  const startTeam = (template:"starter"|"blank") => apply.mutate(template,{
    onSuccess:async next=>{
      if (template==="blank") {setCreating(true); return;}
      await agents.refetch();
      if (next.leaderId) startDm(next.leaderId);
    },onError:guideFailed,
  });
  useEffect(()=>{
    const replay=()=>void action("replay").then(next=>{
      if (next.leaderId) {setProfile(undefined);setSideView(undefined);startDm(next.leaderId);}
      else if (activeAgents.length) toast({kind:"error",title:zh?"当前还没有初始小队":"No starter team yet"});
    }).catch(guideFailed);
    window.addEventListener("mau:replay",replay);
    return ()=>window.removeEventListener("mau:replay",replay);
  });
  const currentKey = !current ? undefined : current.kind === "dm" ? "agent:" + current.agentIds[0] : "chat:" + current.chatId;
  // The profile card follows the conversation; it closes on one that has no single partner.
  const currentAgent = current && current.kind !== "group" ? current.agentIds[0] : undefined;
  useEffect(() => { setProfile((open) => open === undefined ? open : currentAgent && names.has(currentAgent) ? currentAgent : undefined); }, [current?.chatId]);
  const profileSummary = profile ? agents.data?.find(({ agent }) => agent.id === profile) : undefined;
  useEffect(() => {
    if (profile && agents.isSuccess && !profileSummary) setProfile(undefined);
  }, [profile, profileSummary, agents.isSuccess]);
  // The sessions the partner on screen works in beside this conversation. Each is a thread of this page: its first
  // round stands in the conversation where it began, and the rest opens beside it.
  const threadAgent = target?.agentId ?? (current?.kind === "dm" && currentAgent && threadHistory.some(item => item.agent.id === currentAgent) ? currentAgent : undefined);
  const canOpenThread = withThreads.some(item => item.agent.id === threadAgent);
  const canDiscuss = activeAgents.some(item => item.agent.id === currentAgent && item.canDiscuss);
  // The threads of each partner the page has been given, page by page.
  const given = useRef(books);
  given.current = books;
  const threads = useQuery({ queryKey: ["partner-sessions", session.owner, threadAgent], enabled: !!threadAgent, ...backgroundRead,
    queryFn: () => newestPages(given.current[threadAgent!], (before) => mauApi(session.token).sessions(threadAgent!, before ? { before, limit: OPEN_THREADS } : {})),
    refetchInterval: (query) => threadPoll([...query.state.data?.data ?? [], ...query.state.data?.active ?? []].some((item) => item.working), query.state.dataUpdateCount) });
  useEffect(() => {
    const page = threads.data;
    if (threadAgent && page) setBooks((values) => ({ ...values, [threadAgent]: withPage(values[threadAgent], page, true) }));
  }, [threads.data, threadAgent]);
  const book = threadAgent ? books[threadAgent] : undefined, earlierThreads = !!book?.earlier;
  const pagingThreads = useRef<Promise<void>>(undefined);
  const moreThreads = () => pagingThreads.current ??= (async () => {
    const before = book?.earlier;
    if (!threadAgent || !before) return;
    const page = await mauApi(session.token).sessions(threadAgent, { before, limit: OPEN_THREADS });
    setBooks((values) => ({ ...values, [threadAgent]: withPage(values[threadAgent], page, false) }));
  })().finally(() => { pagingThreads.current = undefined; });
  const openThreadId = target?.sessionId;
  const { live: liveThreads, read: readThreads, from: threadsFrom } = useMemo(() => openThreads(book, threadAgent ? threads.data?.active ?? [] : [], openThreadId), [book, threads.data, threadAgent, openThreadId]);
  const threadList = useMemo(() => [...liveThreads, ...readThreads], [liveThreads, readThreads]);
  // The selected transcript has its own address even if neither history page lists it yet.
  // Diff subscriptions so a reordered hot list never disconnects the conversation on screen.
  const threadChats = [...new Set([...(target ? [target.chatId] : []), ...liveThreads.map(item => item.chatId)])].join("\n");
  const readChats = readThreads.map(item => item.chatId).join("\n");
  const followed = useRef(new Set<string>());
  useEffect(() => () => {
    for (const id of followed.current) client.closeChat(id);
    followed.current.clear();
  }, [client]);
  useEffect(() => {
    const ids = new Set(threadChats ? threadChats.split("\n") : []);
    for (const id of followed.current) if (!ids.has(id)) client.closeChat(id);
    for (const id of ids) if (!followed.current.has(id)) void client.openChat(id).catch(() => undefined);
    followed.current = ids;
  }, [client, threadChats]);
  useEffect(() => { for (const id of readChats ? readChats.split("\n") : []) void client.readChat(id).catch(() => undefined); }, [client, readChats]);
  // A thread is read from its first round: the page shows where it began. One at a time; a
  // thread whose earlier part could not be read is shown from what was read, and tried again when the page is opened again.
  const [stalled, setStalled] = useState<ReadonlySet<string>>(new Set());
  const needsHistory = (id: string) => {
    const read = client.view(id);
    return read.loaded && read.hasOlder && !read.error && !stalled.has(id);
  };
  const unreadHead = target && needsHistory(target.chatId) ? target.chatId : threadList.find(item => needsHistory(item.chatId))?.chatId;
  const headEvents = unreadHead ? client.view(unreadHead).events : undefined;
  useEffect(() => {
    if (unreadHead) void client.loadOlder(unreadHead).catch(() => setStalled(values => new Set(values).add(unreadHead)));
  }, [client, unreadHead, headEvents]);
  const threadsLoading = threadList.some((item) => { const read = client.view(item.chatId); return !read.error && !stalled.has(item.chatId) && (!read.loaded || read.hasOlder); });
  const show = (entry: Entry) => {
    navigation.current++;
    if (entry.chat || entry.key === currentKey) pendingDm.current = undefined;
    if (entry.key === currentKey) return;
    setProfile(undefined);
    if (entry.chat) { clearViews(); setSelected(entry.chat.chatId); }
    else if (entry.agentId) startDm(entry.agentId);
  };
  // The name in a conversation's header leads to who is in it: the partner's profile, or the members of a group.
  const currentEntry = [...allEntries, ...dismissedEntries].find((entry) => entry.key === currentKey);
  // The list beside the conversation: resized by its seam, a strip of avatars below what its rows read at, and kept
  // behind the header's avatar when dragged on from there. A profile always has the room it needs.
  const seam = useRosterSeam(!compact && !!currentEntry && !!view, zh);
  const rosterMode = compact || profile ? "full" : seam.mode, rosterHidden = rosterMode === "away";
  const awayUnread = rosterHidden ? allEntries.reduce((sum, entry) => sum + (entry.key === currentKey ? 0 : entry.unread) + (entry.threadUnread ?? 0), 0) : 0;
  const about = !current ? undefined : current.kind === "group" ? () => setMembersOpen(true)
    : currentAgent && names.has(currentAgent) ? () => setProfile((open) => open === currentAgent ? undefined : currentAgent) : undefined;
  // From a thread, a row of the list leads back to a conversation: the partner's own row to its own.
  const pick = (entry: Entry, search = false) => {
    rosterOpen(0, search ? "roster_search" : "roster");
    // A direct click on the parent row returns to its main conversation.
    if (entry.key === currentKey && (target || draftThread)) {
      setTarget(undefined);
      setSideView((view) => view?.kind === "file" || view?.kind === "browser" ? undefined : view);
      setDraftThread(undefined);
    }
    show(entry);
  };
  const page = !compact ? undefined : profileSummary ? "profile" : selected || target ? "chat" : "list";
  // Another partner named in a conversation (the sender of a message, a recruit, the one that asks for approval)
  // leads to the conversation with it.
  const openPartner = (agentId: string | undefined) => {
    const entry = agentId && agentId !== currentAgent ? [...agentEntries, ...dismissedEntries].find((item) => item.agentId === agentId) : undefined;
    return entry ? () => { navigating("partner_link"); show(entry); } : undefined;
  };
  // A run's activity names partners as its tool was given them: by name.
  const partnerIds = new Map((agents.data ?? []).map(({ agent }) => [agent.name, agent.id]));
  const partnerLink: PartnerLinkResolver = (name) => openPartner(partnerIds.get(name));
  // A row about a partner carries that partner's figure where a step of another kind has its icon.
  const partnerFigure: PartnerFigureResolver = (name) => {
    const id = partnerIds.get(name);
    return id ? <PartnerAvatar seed={id} fallbackName={name} size={16} animated={false} /> : undefined;
  };
  const partnerAuthor = ({ id, name }: PartnerRef) => {
    const open = openPartner(id);
    return { title: name, avatar: <PartnerAvatar seed={id} fallbackName={name} size={28} animated={false} />, ...(open ? { onAuthorClick: open } : {}) };
  };
  // A result that is not completed says so under the partner's name, with the reason in words where there is one.
  /** What is said of a result that is not a whole answer: that it is not completed (and why), or that it was cut. */
  const resultNote = (result: PartnerResult) => {
    const cut = result.cut ? t("partners.result.cut", { name: result.partner.name }) : "";
    if (result.status === "completed") return { failed: false, text: cut };
    const status = t(`partners.result.${result.status === "canceled" ? "cancelled" : result.status}`), reason = result.error;
    // A reason that is a code has a sentence here, or stays behind the status as its tooltip; the runtime's own words are shown.
    const code = reason && /^[A-Za-z0-9_.:-]+$/.test(reason) ? reason : undefined;
    const said = code ? errorSentence(t, code) : reason;
    const text = said ? t("partners.result.reason", { status, reason: said }) : status;
    return { failed: true, text: [text, cut].filter(Boolean).join(" "), ...(code && !said ? { code } : {}) };
  };
  const resultStatus = (result: PartnerResult) => {
    const note = resultNote(result);
    if (!note.text) return {};
    return note.failed ? { state: "failed", status: <span {...(note.code ? { title: note.code } : {})}>{note.text}</span> } : { state: "note", status: note.text };
  };
  const hostContext = (round: NonNullable<MessageDisplay["discussion"]>, eventId?: string): MessageView[] => {
    if (!round.background || !threadAgent) return [];
    return [{ id: eventId ? "host:" + eventId : "host:" + round.discussionId + ":" + round.round, role: "assistant",
      ...partnerAuthor({ id: threadAgent, name: agentName(threadAgent) }), copyText: round.background,
      content: <ChatMarkdown markdown={round.background} /> }];
  };
  /**
   * What another partner sent, as the first steps of the reply it started: a row under that partner's figure that
   * names it and opens the message as it was written.
   */
  const incomingRows = (eventId: string, display: MessageDisplay | undefined, title?: string, stopped = false): RunIncoming[] | undefined => {
    const { partnerMessage: sent, partnerResults: results } = display ?? {};
    const row = (key: string, partner: PartnerRef, kind: "reply" | PartnerIntent, text: string, note?: { text: string; code?: string }): RunIncoming => {
      const [before = "", after = ""] = stopped && kind === "reply" ? (zh ? ["处理 ", " 的回复"] : ["Handling ", "’s reply"]) : t(`partners.incoming.${kind}`, { name: "\u0000" }).split("\u0000");
      const summary = before + partner.name + after;
      return { key, icon: <PartnerAvatar seed={partner.id} fallbackName={partner.name} size={16} animated={false} />, before, name: partner.name, after,
        summary: title ? t("partners.incoming.titled", { summary, title }) : summary,
        ...(text ? { content: <ChatMarkdown markdown={text} />, contentLabel: t(kind === "reply" ? "partners.incoming.replyText" : "partners.incoming.messageText") } : {}),
        ...(note?.text ? { note: note.text, ...(note.code ? { noteTitle: note.code } : {}) } : {}) };
    };
    if (results) return results.map((result, index) => row(`${eventId}:${index}`, result.partner, "reply", result.answer, resultNote(result)));
    return sent ? [row(eventId, sent.from, sent.intent, sent.text)] : undefined;
  };

  const insertPrompt = (value: string) => {
    const dest = target?.chatId ?? selected;
    if (dest) setDrafts((values) => ({ ...values, [dest]: value }));
  };
  const actorAvatar = (bubble: LedgerBubble) => <PartnerAvatar seed={bubble.sender.id} fallbackName={bubble.sender.name} size={28} animated={false} {...(bubble.sender.type === "person" ? { appearance: "illustrated" as const } : {})} />;
  // The DM merges the owner's messages from every channel; non-web origins carry a small badge.
  const badge = (bubble: LedgerBubble) => bubble.channel && bubble.channel.kind !== "web" && bubble.channel.kind !== "room" ? (
    <span className="mau-channel-badge" data-channel={bubble.channel.kind}>
      {bubble.channel.label ?? channelNames[bubble.channel.kind]?.[zh ? 0 : 1] ?? bubble.channel.kind}
    </span>
  ) : null;
  const describe = (bubble: LedgerBubble) => {
    const parts: string[] = [];
    if (bubble.redacted) return "";
    if (bubble.edited) parts.push(zh ? "已编辑" : "edited");
    if (bubble.steerStatus === "failed" || bubble.steerStatus === "blocked") {
      const reason = bubble.steerError === "attachment_not_found" ? (zh ? "附件已失效，请重新上传" : "Reattach the missing file")
        : bubble.steerError === "session_archived" ? (zh ? "会话已归档" : "Conversation archived")
        : (zh ? "请重新发送" : "Send again");
      parts.push((zh ? "未送达 · " : "Undelivered · ") + reason);
    } else if (bubble.steerStatus === "unknown") parts.push(zh ? "正在确认是否送达" : "Checking delivery");
    else if (bubble.steerStatus === "queued") parts.push(zh ? "已转为新消息" : "Queued as a new message");
    if (bubble.possibleDuplicate) parts.push(zh ? "可能重复执行" : "may be a duplicate run");
    for (const delivery of bubble.deliveries)
      parts.push(`${channelNames[delivery.channel.kind]?.[zh ? 0 : 1] ?? delivery.channel.kind} · ${deliveryNames[delivery.status]?.[zh ? 0 : 1] ?? delivery.status}`);
    for (const reaction of bubble.reactions) parts.push(`${reaction.key} ${reaction.senders.length}`);
    return parts.join(" · ");
  };
  const attachmentsOf = (refs: readonly AttachmentRef[]) => refs.length ? <LedgerAttachments api={api} attachments={refs} onError={setUploadError}
    onPreview={draftThread ? undefined : (attachment) => { setProfile(undefined); setSideView({ kind: "file", attachment }); }} /> : undefined;

  // Only the owner's own web messages can be withdrawn (no edit); the key is present only on those (§8.2).
  const canRedact = (item: LedgerBubble) => item.kind === "message" && item.role === "user" && !item.redacted
    && !!item.idempotencyKey && (item.channel?.kind ?? "web") === "web";
  /**
   * What stands in one chat, as the messages of a conversation. `thread`: the chat is a session of the partner, shown
   * as a thread of its page. Its first round stands on the page as any reply does (`root`); in the panel beside it
   * (`panel`) what the other partner asked is a message of that partner, so that the thread reads as the two of them.
   */
  const beginThread = (quote?: ThreadQuote) => {
    setProfile(undefined);
    clearViews();
    setDraftThread(quote ? { quote } : {});
  };
  const branchAction = (who: string, text: string, source?: LedgerBubble) => ({
    id: "thread", label: t("threads.openHere"), icon: <ThreadIcon />, onSelect: () => beginThread({ who, text,
      ...(source?.attachments.length ? { eventId: source.eventId, files: source.attachments } : {}) }),
  });
  const mainFold = fold;
  const turnRenderer = (chatId: string, view: LedgerChatView, fold: LedgerFold, branch = false, writable = false) => {
    const blocked = [...fold.cards.values()].some(card => card.status === "pending" && card.source === "router");
    const answersByTurn = new Map(fold.items.flatMap(item => item.kind === "message" && item.turnId && item.role === "assistant" ? [[item.turnId, item] as const] : []));
    const finals = new Map([...answersByTurn].map(([id, item]) => [id, item.text]));
    // A decided partner or connector approval of a turn on this page is a step of that turn.
    const steps = new Map<string, ToolPart[]>();
    for (const card of fold.cards.values()) if (isDockedApprovalCard(card) && card.status !== "pending" && card.turnId && fold.turns.has(card.turnId))
      steps.set(card.turnId, [...steps.get(card.turnId) ?? [], approvalStep(t, card)]);
    // Text Router already streamed for a turn stays on screen while its run loads (no blank between the two).
    for (const item of view.inflight) if (!finals.has(item.turnId) && item.text) finals.set(item.turnId, item.text);
    // The run surface answers through the card (one record for every surface); cancel and steer use the turn routes.
    const pendingCard = (turn: LedgerTurn, callId: string) =>
      [...fold.cards.values()].find(item => item.turnId === turn.turnId && item.callId === callId && item.status === "pending");
    const controlsFor = (turn: LedgerTurn): RunControls => ({
      canAnswer: callId => !!pendingCard(turn, callId),
      answer: async (callId: string, request: Parameters<RunControls["answer"]>[1], answer: Parameters<RunControls["answer"]>[2]) => {
        const card = pendingCard(turn, callId);
        if (!card) throw new ApiError("card_not_found", 404);
        const allows = "choice" in answer ? request.choices?.find((choice) => choice.id === answer.choice)?.allows
          : "action" in answer ? answer.action === "accept" : undefined;
        const response = await client.answerCard(chatId, card.cardId, cardAnswerBody(card, answerInteraction(request, answer), allows));
        if (response?.status === "stale") throw new ApiError("card_answer_stale", 409);
      },
      ...(writable ? { cancel: () => client.cancelTurn(chatId, turn.turnId) } : {}),
      ...(turn.cancelRequestedAt ? { cancelRequestedAt: turn.cancelRequestedAt } : {}),
    });
    return (turn: LedgerTurn, incoming?: RunIncoming[], delegatedAt?: string): MessageView => {
      const name = agentName(turn.agentId), partner = agents.data?.find(({ agent }) => agent.id === turn.agentId);
      const genuinelyQueued = turn.state === "queued" && turn.phase !== "starting";
      // A partner on the owner's computer starts the turn when that computer is paired and connected.
      const waiting = turn.state === "queued" && blocked ? (zh ? "等待上一轮确认" : "Waiting for confirmation of the previous turn")
        : turn.state === "waiting" ? (zh ? "等待你的回答" : "Waiting for your answer")
        : partner?.kind === "external" && partner.connection !== "online" ? t(`device.${partner.connection ?? "pairing"}`)
        : genuinelyQueued ? (zh ? "排队中" : "Queued")
        : turn.state === "queued" ? (zh ? "启动中" : "Starting") : undefined;
      const source = answersByTurn.get(turn.turnId);
      if (source?.redacted) return { id: "turn:" + turn.turnId, role: "assistant", title: name,
        avatar: <PartnerAvatar seed={turn.agentId} fallbackName={name} size={28} animated={false} />,
        content: <p className="mau-muted mau-redacted">{zh ? "消息已删除" : "Message deleted"}</p> };
      const segments = source?.segments ?? (!source ? view.inflight.find(item => item.turnId === turn.turnId)?.segments : undefined);
      const answer = segments?.map(item => item.text).join("\n\n") || finals.get(turn.turnId);
      const finished = source?.final && terminalTurn.includes(turn.state);

      return {
        ...(branch && answer && terminalTurn.includes(turn.state) ? { menuActions: [branchAction(name, answer, answersByTurn.get(turn.turnId))] } : {}),
        id: "turn:" + turn.turnId, role: "assistant", title: name,
        avatar: <PartnerAvatar seed={turn.agentId} fallbackName={name} size={28} animated={false} />,
        attachments: attachmentsOf(answersByTurn.get(turn.turnId)?.attachments ?? []),
        copyText: answer ?? "",
        ...(segments?.length ? { segments } : {}),
        ...(finished && answer ? { onDownload: () => {
          const url = URL.createObjectURL(new Blob([answer], { type: "text/markdown;charset=utf-8" }));
          const link = document.createElement("a");
          link.href = url; link.download = (zh ? "完整回复" : "Reply") + ".md"; link.click();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
        } } : {}),
        ...(writable && finished ? {
          onReply: (segment) => setQuoted({ chatId, eventId: source.eventId, agentId: turn.agentId, name,
            id: segment.id, text: Array.from(segment.text).slice(0, 4000).join("") }),
          onDelete: () => setWithdrawing({ chatId, eventId: source.eventId, deleteReply: true }),
          deletePending: withdrawing?.eventId === source.eventId,
        } : {}),
        body: <LedgerTurnSurface api={api} chatId={chatId} turn={turn} token={session.token} native={partner?.environment?.execution === "native"}
          delegatedAt={delegatedAt} segments={segments} fallback={answer ?? ""} steps={steps.get(turn.turnId)} controls={controlsFor(turn)} partnerLink={partnerLink} waiting={waiting} incoming={incoming} />,
      };
    };
  };

  // The host ledger contains results. Subscribe to child chats only while the parent is open,
  // and match their runs by the original partner message ID.
  const hotPage = target ? hotLists[withThreads.findIndex(item => item.agent.id === target.agentId)]?.data : undefined;
  const hostThread = target && (threadList.find(item => item.chatId === target.chatId)
    ?? hotPage?.active?.find(item => item.chatId === target.chatId) ?? hotPage?.data.find(item => item.chatId === target.chatId) ?? target.seed);
  const liveRounds = liveDiscussions(hostThread, hostThread && foldOnce(client.view(hostThread.chatId)));
  const members = liveRounds.flatMap(round => round.members);
  const delegationMembers = new Map<string, PartnerRef>(members.map(m => [m.messageId, m]));
  const participants = new Set(members.map(m => m.id));
  const activeDelegations = new Map<string, string>();
  const deliveries = new Set<string>();
  for (const link of hostThread?.delegated ?? []) for (const active of link.active ?? []) {
    activeDelegations.set(active.messageId, active.createdAt);
    participants.add(link.agentId);
    delegationMembers.set(active.messageId, { id: link.agentId, name: agentName(link.agentId) });
  }
  if (hostThread) for (const item of foldOnce(client.view(hostThread.chatId)).items) {
    if (item.redacted || !item.display) continue;
    for (const result of item.display.partnerResults ?? []) {
      if (!item.display.discussion) deliveries.add(result.messageId);
      delegationMembers.set(result.messageId, result.partner);
      participants.add(result.partner.id);
    }
  }
  const peerChats = hostThread?.delegated?.filter(link => participants.has(link.agentId)).map(link => link.chatId).join("\n") ?? "";
  useEffect(() => {
    if (!peerChats) return;
    const ids = peerChats.split("\n");
    for (const id of ids) void client.openChat(id).catch(() => undefined);
    return () => { for (const id of ids) client.closeChat(id); };
  }, [client, peerChats]);
  const peerTurns = new Map<string, MessageView>();
  for (const chatId of peerChats ? peerChats.split("\n") : []) {
    const peer = client.view(chatId), state = foldOnce(peer);
    const render = turnRenderer(chatId, peer, state);
    for (const item of state.items) {
      const id = item.display?.partnerMessage?.id;
      // A newly invited partner can answer before the roster refreshes.
      const member = id && delegationMembers.get(id);
      if (!member || item.redacted) continue;
      const turn = item.turnId ? state.turns.get(item.turnId)
        : [...state.turns.values()].find(t => t.inputEventIds.includes(item.eventId));
      const delegatedAt = deliveries.has(id) ? "" : activeDelegations.get(id);
      if (turn && turn.agentId === member.id && (!deliveries.has(id) || terminalTurn.includes(turn.state)))
        peerTurns.set(id, { ...render(turn, undefined, delegatedAt), ...partnerAuthor(member), id: "peer:" + id });
    }
  }
  const transcript = (current: ChatSummary, view: LedgerChatView, fold: LedgerFold, thread?: ThreadMode): MessageView[] => {
    // Preserve the expanded live discussion row when the first result replaces it.
    const discussionPeers = new Set<string>();
    const answers = new Map(view.answers.map((item) => [item.cardId, item]));
    const redactions = new Map(view.redactions.map((item) => [item.eventId, item]));
    const messages: MessageView[] = [];
    let rounds = 0;
    const shown = new Set(fold.items.map((item) => item.eventId));
    const turnView = turnRenderer(current.chatId, view, fold, !thread && canOpenThread, Boolean(thread?.panel) || (!thread && !current.readOnly));
    const turnsByInput = new Map<string, LedgerTurn[]>();
    const placed = new Set<string>();
    for (const turn of fold.turns.values()) {
      const input = turn.inputEventIds.find((id) => shown.has(id));
      if (!input) continue;
      turnsByInput.set(input, [...(turnsByInput.get(input) ?? []), turn]);
      placed.add(turn.turnId);
    }
    // Steered follow-up user messages belong right above the turn reply they were injected into.
    const steeredByTurn = new Map<string, LedgerBubble[]>();
    const deferredSteers = new Set<string>();
    for (const item of fold.items) {
      if (item.kind === "message" && item.role === "user" && item.steer && item.turnId && placed.has(item.turnId)) {
        steeredByTurn.set(item.turnId, [...(steeredByTurn.get(item.turnId) ?? []), item]);
        deferredSteers.add(item.eventId);
      }
    }
    const renderBubble = (item: LedgerBubble): MessageView => {
      const update = !item.redacted && item.display?.forwarded;
      const text = update ? [item.text, ...update.supplements].filter(Boolean).join("\n")
        : item.kind === "window" ? (zh ? "新对话" : "New chat")
        : item.kind === "member" ? room.memberText(item.eventId) ?? item.text
        : item.card?.source === "product" ? requestText(t, item.card, zh).join("\n\n") : item.text;
      const details = describe(item), channel = badge(item), addressed = item.redacted ? "" : room.addressedLine(item.eventId);
      // The owner’s bubbles hide the author and subtitle. Keep delivery changes visible below the message.
      const deliveryStatus = item.role === "user" && (item.steerStatus || item.possibleDuplicate) ? details : "";
      const withdrawal = redactions.get(item.eventId);
      const requester = item.card?.display?.partnerApproval?.partner;
      return {
        id: item.eventId, role: item.role === "user" ? "user" : "assistant",
        ...(item.redacted ? {} : { copyText: text }),
        ...(item.replySegment && !item.redacted ? { reply: { text: item.replySegment.text } } : {}),
        ...(requester ? partnerAuthor(requester) : { title: item.sender.name, avatar: actorAvatar(item) }),
        ...(!deliveryStatus && (channel || details) ? { subtitle: <>{channel}{channel && details ? " " : null}{details}</> } : {}),
        content: item.kind === "card" && item.card ? <LedgerCardView client={client} api={api} chatId={current.chatId} card={item.card} answer={answers.get(item.card.cardId)} />
          : item.redacted ? <p className="mau-muted mau-redacted">{item.sender.type === "person" ? (zh ? "消息已撤回" : "Message withdrawn") : (zh ? "消息已删除" : "Message deleted")}</p>
          : update ? <ChatMarkdown markdown={zh ? `来自主对话，用户说：“${text}”` : `From the main conversation, the owner said: “${text}”`} />
          : text ? <ChatMarkdown markdown={text} /> : undefined,
        ...(() => {
          const actions = [
            ...(canRedact(item) && !withdrawal ? [{ id: "redact", label: zh ? "撤回" : "Withdraw", icon: <WithdrawIcon />,
              onSelect: () => setWithdrawing({ chatId: current.chatId, eventId: item.eventId }) }] : []),
            // A thread opened on a message begins with that message, word for word.
            ...(!thread && canOpenThread && (text || item.attachments.length) && !item.redacted && !withdrawal ? [branchAction(item.sender.name ?? "", text, item)] : []),
          ];
          return actions.length ? { menuActions: actions } : {};
        })(),
        // A state keeps the line visible; a stateless status is a hover-only timestamp.
        ...(addressed && !withdrawal ? { state: "addressed", status: <span className="mau-addressed">{addressed}</span> } : {}),
        ...(deliveryStatus && !withdrawal ? {
          state: item.steerStatus === "failed" || item.steerStatus === "blocked" ? "failed" : item.steerStatus === "unknown" ? "pending" : "note",
          status: deliveryStatus,
        } : {}),
        ...(withdrawal ? {
          state: withdrawal.state === "sending" ? "pending" : "failed",
          status: withdrawal.state === "sending" ? (zh ? "撤回中…" : "Withdrawing…") : errorMessage(t, withdrawal.error ?? "request_failed"),
          ...(withdrawal.state !== "sending" ? { actions: <>
            {withdrawal.state === "failed" ? <TextButton onClick={() => void client.redact(current.chatId, item.eventId).catch(() => undefined)}>{t("common.retry")}</TextButton> : null}
            <TextButton onClick={() => client.dismissRedaction(current.chatId, item.eventId)}>{t("common.dismiss")}</TextButton>
          </> } : {}),
        } : {}),
        ...(item.attachments.length || item.quotedAttachments?.length ? { attachments: attachmentsOf([...(item.quotedAttachments ?? []), ...item.attachments]) } : {}),
      };
    };
    const pushTurn = (attached: LedgerTurn, incoming?: RunIncoming[]) => {
      for (const steered of steeredByTurn.get(attached.turnId) ?? []) messages.push(renderBubble(steered));
      messages.push(turnView(attached, incoming));
    };
    // Decided approvals of no turn on this page stand together as the process of one row, in the same step rows.
    let resolvedApprovals: Array<{ eventId: string; card: Card }> = [];
    const flushResolvedApprovals = () => {
      if (!resolvedApprovals.length) return;
      const batch = resolvedApprovals;
      resolvedApprovals = [];
      const first = batch[0]!;
      messages.push({
        id: "approvals:" + first.eventId,
        role: "assistant",
        title: "",
        body: <div className="mau-approval-log">
          <RunMessage id={"approvals:" + first.eventId} status="done" parts={batch.map((entry) => approvalStep(t, entry.card))}
            onResolveApproval={() => undefined} onResolveQuestion={() => undefined} />
        </div>,
      });
    };
    // Router records the prompt and intermediate answers in a conversation-backed task.
    // Its single publishable result arrives separately, after notification policy is applied.
    const background = new Set(fold.items.flatMap(item => item.origin === "schedule" && item.role === "user" && item.turnId ? [item.turnId] : []));
    for (const item of fold.items) {
      if (item.turnId && background.has(item.turnId) && item.kind === "message" && !item.steer) {
        placed.add(item.turnId);
        continue;
      }
      if (deferredSteers.has(item.eventId)) continue;
      const turn = item.turnId ? fold.turns.get(item.turnId) : undefined;
      if (thread && item.kind === "message" && item.role === "user" && !item.steer && ++rounds === 2) {
        flushResolvedApprovals();
        if (thread.root) break;
      }
      // A waiting partner or connector approval is a card of the queue; a decided one is a step of its turn, or of one
      // process row where its turn is not on this page.
      if (!thread?.root && item.kind === "card" && isDockedApprovalCard(item.card)) {
        if (item.card.status === "pending") continue;
        if (!(item.card.turnId && fold.turns.has(item.card.turnId))) resolvedApprovals.push({ eventId: item.eventId, card: item.card });
        continue;
      }
      flushResolvedApprovals();
      // Replies and Host cards of a turn are shown inside its run surface; Router's own cards have no Host call there.
      if (turn && item.role !== "user" && (item.kind === "message" || item.kind === "card" && item.card?.source !== "router")) {
        if (!placed.has(turn.turnId)) { placed.add(turn.turnId); messages.push(turnView(turn)); }
        continue;
      }
      // A thread the owner or the partner itself opened begins with the owner's words, and with what it took along as
      // a quote. The partner's own opening stands under its figure; the text written for the model is not shown.
      const opening = item.kind === "message" && item.role === "user" && !item.redacted ? item.display?.threadOpening : undefined;
      if (opening) {
        const who = (by: string) => by === "owner" ? t("threads.you") : by === "you" ? opening.by?.name ?? names.get(current.agentIds[0] ?? "") ?? current.title : by;
        const sourceId = opening.sourceEventId ?? (opening.by && thread?.panel ? hostThread?.sourceEventId : undefined);
        const original = sourceId ? mainFold?.items.find(message => message.eventId === sourceId) : undefined;
        const files = item.quotedAttachments ?? original?.attachments ?? [];
        const asked = [opening.asked, ...opening.supplements ?? []].filter(Boolean).join("\n");
        const quotes = opening.by ? [...opening.quotes, { by: "owner", text: asked }] : opening.quotes;
        messages.push({ ...(!opening.by ? renderBubble(item) : {}), id: item.eventId, role: opening.by ? "assistant" : "user", copyText: asked,
          content: quotes.length || opening.asked ? <>
            {quotes.map((quote, index) => <blockquote key={index} className="mau-thread-quote">
              <strong>{who(quote.by)}：</strong>
              {quote.text ? <ChatMarkdown markdown={quote.text} /> : null}
              {index === quotes.length - 1 ? attachmentsOf(files) : null}
            </blockquote>)}
            {!opening.by && opening.asked ? <ChatMarkdown markdown={opening.asked} /> : null}
          </> : undefined,
          ...(item.attachments.length ? { attachments: attachmentsOf(item.attachments) } : {}),
          ...(opening.by ? partnerAuthor(opening.by) : { title: item.sender.name, avatar: actorAvatar(item) }) });
        for (const attached of turnsByInput.get(item.eventId) ?? []) pushTurn(attached);
        continue;
      }
      // What partners sent each other is recorded as an input no person wrote, with what to show of it beside the text
      // written for the model. Where it started a reply, it is the first step of that reply: a row that names the
      // partner and opens what it wrote, so the conversation stays between the owner and this partner. Where no reply
      // followed, a message stands under the sender's figure as the sender wrote it and each result under the figure
      // of the partner that answered. An input recorded without that is shown as its whole text.
      if (item.kind === "message" && item.role === "user" && item.origin === "delegation" && !item.redacted) {
        const { partnerMessage: sent, partnerResults: results } = item.display ?? {};
        const round = item.display?.discussion;
        if (round && results) messages.push(...hostContext(round, item.eventId));
        const answering = turnsByInput.get(item.eventId) ?? [], incoming = !item.attachments.length && answering.length && !thread?.panel && !round ? incomingRows(item.eventId, item.display, thread?.title, answering[0]?.state === "canceled") : undefined;
        if (incoming) { answering.forEach((turn, index) => pushTurn(turn, index === 0 ? incoming : undefined)); continue; }
        if (results) results.forEach((result, index) => {
          const attachments = attachmentsOf(result.attachmentIds
            ? item.attachments.filter(ref => result.attachmentIds!.includes(ref.attachmentId))
            : index === 0 ? item.attachments : []);
          const peer = thread?.panel && peerTurns.get(result.messageId);
          if (peer) {
            // A child turn is reusable, but each ledger delivery needs its own React key and scroll anchor.
            const id = round && !discussionPeers.has(peer.id) ? peer.id : `peer:${item.eventId}:${index}`;
            if (round) discussionPeers.add(peer.id);
            messages.push({ ...peer, id, attachments, ...resultStatus(result) });
            return;
          }
          messages.push({
            id: `${item.eventId}:${index}`, role: "assistant", attachments, ...partnerAuthor(result.partner),
            ...(result.answer ? { copyText: result.answer, content: <ChatMarkdown markdown={result.answer} /> } : {}), ...resultStatus(result) });
        });
        else if (sent) messages.push({ id: item.eventId, role: "assistant", attachments: attachmentsOf(item.attachments), copyText: sent.text,
          content: thread?.panel && sent.from.id !== current.agentIds[0] ? <Clamped more={t("threads.more")} less={t("threads.less")}><ChatMarkdown markdown={sent.text} /></Clamped> : <ChatMarkdown markdown={sent.text} />,
          ...partnerAuthor(sent.from), subtitle: t(`partners.intent.${sent.intent}`) });
        else messages.push({ id: item.eventId, role: "assistant", attachments: attachmentsOf(item.attachments), copyText: item.text, content: item.text,
          ...(item.sender.type === "agent" ? partnerAuthor(item.sender) : { title: t("partners.results"), avatar: actorAvatar(item) }) });
        for (const attached of turnsByInput.get(item.eventId) ?? []) pushTurn(attached);
        continue;
      }
      if (item.kind === "message" && item.role === "assistant" && !item.redacted && item.display?.scheduleRule) {
        messages.push({ ...renderBubble(item), content: <ScheduleCard id={item.display.scheduleRule} session={session} /> });
        continue;
      }
      if (item.kind === "message" && !item.redacted && item.display?.collaboration) {
        messages.push({ ...renderBubble(item), content: <><ChatMarkdown markdown={item.text} /><ReportDetails details={item.display.collaboration} /></> });
        continue;
      }
      const system = item.kind === "notice" || item.kind === "window" || item.kind === "member" || item.kind === "action";
      const text = item.kind === "window" ? (zh ? "新对话" : "New chat")
        : item.kind === "member" ? room.memberText(item.eventId) ?? item.text
        : item.card?.source === "product" ? requestText(t, item.card, zh).join("\n\n") : item.text;
      const divider = item.kind === "window" || item.kind === "member" ||
        (item.kind === "notice" && item.sender.type === "system" && item.sender.id === "mau" && !item.turnId);
      if (system) { messages.push({ id: item.eventId, role: "system",
        content: <span className={divider ? "mau-chat-divider" : "mau-chat-info"} data-kind={item.kind}>{text}</span> });
        for (const attached of turnsByInput.get(item.eventId) ?? []) pushTurn(attached);
        continue; }
      messages.push(renderBubble(item));
      for (const attached of turnsByInput.get(item.eventId) ?? []) pushTurn(attached);
    }
    flushResolvedApprovals();
    if (thread?.root) return messages;
    // Active turns whose input and replies are not loaded (older page) still show their run surface.
    for (const turn of fold.turns.values()) if (!placed.has(turn.turnId) && !terminalTurn.includes(turn.state)) messages.push(turnView(turn));
    // Streams of turns not yet in the loaded page (accumulated text; durable events replace it).
    for (const item of view.inflight) if (!fold.turns.has(item.turnId)) {
      const name = agentName(item.agentId);
      messages.push({ id: "inflight:" + item.turnId, role: "assistant", title: name, state: "streaming",
        avatar: <PartnerAvatar seed={item.agentId} fallbackName={name} size={28} animated={false} />, content: <ChatMarkdown markdown={item.text} /> });
    }
    for (const item of view.pending) messages.push({
      id: "pending:" + item.idempotencyKey, role: "user", title: session.owner, copyText: item.text,
      ...(item.text ? { content: <ChatMarkdown markdown={item.text} /> } : {}),
      ...(item.attachments.length ? { attachments: attachmentsOf(item.attachments) } : {}),
      state: item.state === "accepted" ? "sent" : item.state === "sending" ? "pending" : "failed",
      status: item.state === "sending" ? (zh ? "发送中…" : "Sending…") : item.state === "accepted" ? (zh ? "已发送" : "Sent")
        : item.retryAt !== undefined ? (zh ? "发送失败，正在重试…" : "Not sent, retrying…")
        : errorMessage(t, item.error ?? "request_failed"),
      ...(item.state === "failed" || item.state === "rejected" ? { actions: <>
        {item.state === "failed" ? <TextButton onClick={() => void client.retry(item.idempotencyKey).catch(() => undefined)}>{t("common.retry")}</TextButton> : null}
        <TextButton onClick={() => client.discard(item.idempotencyKey)}>{t("common.dismiss")}</TextButton>
      </> } : {}),
    });
    return messages;
  };
  const openThread = (thread: PartnerThread) => { if (threadAgent) openRosterThread(threadAgent, thread); };
  const threadSummary = (chatId: string, title: string, updatedAt: string): ChatSummary =>
    client.chats.get(chatId) ?? { chatId, kind: "observed", title, agentIds: [threadAgent!], readOnly: true,
      lastSeq: 0, generation: 0, readSeq: 0, unread: 0, lastEvent: null, activeTurns: 0, pendingCards: 0, updatedAt };
  // Inline summaries need the opening round. The selected transcript below needs only its chat ID.
  const showingMain = !target && !draftThread;
  const [searchChat, setSearchChat] = useState<string>();
  const [searchTarget, setSearchTarget] = useState<{ thread: string; message: string }>();
  const searching = !!activeScreenChatId && searchChat === activeScreenChatId;
  const loadedId = target ? targetView?.loaded ? target.chatId : undefined
    : showingMain && current?.kind === "dm" && view?.loaded ? current.chatId : undefined;
  const locating = searching || !!searchTarget || !!(target ? summaries.get(target.chatId) : current)?.unread;
  const rootsStart = recording ? performance.now() : 0;
  const threadViews = showingMain ? threadList.flatMap((thread) => {
    const chat = threadSummary(thread.chatId, thread.title, thread.lastAt);
    const threadView = client.view(thread.chatId);
    if (!threadView.loaded || threadView.hasOlder && !stalled.has(thread.chatId)) return [];
    const threadFold = foldOnce(threadView);
    const first = threadFold.items.find((item) => item.kind === "message" && item.role === "user" && !item.steer);
    if (!first) return [];
    return [{ thread, chat, view: threadView, fold: threadFold, at: first.at }];
  }) : [];
  // On the page, a thread is the round it began with, never glued onto another session. Under it stands Mau's native
  // thread entry line naming the work, its latest state, opening the full thread on the right.
  const roots = threadViews.map((item) => {
    // A thread is one line in the conversation, under what it grew from. One the owner opened shows the owner's first
    // words there; one the partner opened itself hangs under the owner's message that asked for it; work another
    // partner sent stands under that partner's figure, since its message is no part of this conversation.
    const own = item.thread.startedBy.id === threadAgent, mine = !names.has(item.thread.startedBy.id);
    const round = mine ? transcript(item.chat, item.view, item.fold, { root: true }).map((message) => ({ ...message, id: `thread:${item.thread.id}:${message.id}` })) : [];
    const views: MessageView[] = own ? [] : mine ? round.filter((message) => message.role === "user").slice(0, 1)
      : [{ id: `thread:${item.thread.id}:sent`, role: "assistant", ...partnerAuthor({ id: item.thread.startedBy.id, name: names.get(item.thread.startedBy.id) ?? item.thread.startedBy.name }) }];
    const mark = threadState(item.thread, item.chat), state = stateLabel(mark);
    const entry = (
      <ThreadButton className="mau-thread-entry" data-thread={item.thread.id}
        onClick={() => { navigating("inline_card"); openThread(item.thread); }}>
        <span className="mau-thread-entry-title">
          <strong>{threadTitle(item.thread, mark)}</strong>
          <ThreadMark state={mark} label={mark === "unread" ? t("threads.unread") : state} />
          <ProductIcon name="next" size={14} />
        </span>
      </ThreadButton>
    );
    const index = views.length - 1;
    if (index >= 0) views[index] = views[index]!.body ? { ...views[index]!, body: <>{views[index]!.body}{entry}</> } : { ...views[index]!, actions: entry };
    const source = item.thread.sourceEventId ?? item.fold.items[0]?.display?.threadOpening?.sourceEventId;
    return { at: item.at, views, ...(own ? { entry, source, id: item.thread.id } : {}) };
  });
  // Pending partner/operation approvals of the active chat (main chat or thread) sit in one focused bottom dock above the composer.
  const activeApprovalFold = target ? targetFold : fold;
  const activeApprovalView = target ? targetView : view;
  const pendingApprovalCards = useMemo(
    () => (activeApprovalFold?.items ?? []).flatMap((item) => item.kind === "card" && isDockedApprovalCard(item.card) && item.card.status === "pending" ? [item.card] : []),
    [activeApprovalFold],
  );
  const currentAnswers = useMemo(() => new Map((activeApprovalView?.answers ?? []).map((item) => [item.cardId, item])), [activeApprovalView]);
  // The page: the conversation, and each thread where it began.
  const timelineStart = recording ? performance.now() : 0;
  const timeline = showingMain ? fold : undefined;
  const conversation = current && view && timeline ? transcript(current, view, timeline) : [];
  const { oldest, rows } = composeTimeline(timeline, conversation, roots, !!view?.hasOlder, threadsFrom);
  const behind = !!view?.hasOlder && earlierThreads && oldest !== undefined && threadsFrom > oldest;
  useEffect(() => { if (behind) void moreThreads().catch(() => undefined); }, [behind, book?.earlier]);
  // What the top of the page loads next: earlier messages of the conversation, then earlier threads. Not while threads are being read.
  const pageEarlier = !current || threadsLoading ? undefined : view?.hasOlder ? () => client.loadOlder(current.chatId).catch((failed: unknown) => { setUploadError(failed); throw failed; })
    : earlierThreads ? moreThreads : undefined;
  // The thread open beside the conversation: all of it, and a place to write in it.
  const opened = target && (() => {
    const view = client.view(target.chatId), fold = foldOnce(view);
    const chat = threadSummary(target.chatId, target.title ?? t("threads.label"), hostThread?.lastAt ?? "");
    return { chat, view, fold };
  })();
  const panelMessages = opened ? transcript(opened.chat, opened.view, opened.fold, { panel: true }) : [];
  for (const [index, liveRound] of liveRounds.entries()) {
    const group = zh ? `讨论 ${index + 1} · 第 ${liveRound.round} 轮` : `Discussion ${index + 1} · Round ${liveRound.round}`;
    panelMessages.push(...hostContext(liveRounds.length > 1
      ? { ...liveRound, background: [group, liveRound.background].filter(Boolean).join("\n\n") } : liveRound));
    for (const member of liveRound.members) panelMessages.push(peerTurns.get(member.messageId) ?? {
      id: "peer:" + member.messageId, role: "assistant", ...partnerAuthor(member), body: <WorkingSurface waiting={zh ? "已提交，等待确认" : "Submitted, awaiting confirmation"} />,
    });
  }
  for (const [id] of activeDelegations) {
    if (deliveries.has(id) || members.some(member => member.messageId === id)) continue;
    panelMessages.push(peerTurns.get(id) ?? {
      id: "peer:" + id, role: "assistant", ...partnerAuthor(delegationMembers.get(id)!),
      body: <WorkingSurface waiting={zh ? "已提交，等待确认" : "Submitted, awaiting confirmation"} />,
    });
  }
  const timelineEnd = recording ? performance.now() : 0;
  // A read receipt belongs to the transcript actually on screen.
  const readingMain = !draftThread && !target && view?.loaded;
  const reading = compact && profile ? undefined : opened?.view.loaded && currentAgent === target?.agentId ? { chatId: opened.chat.chatId, view: opened.view }
    : readingMain && current ? { chatId: current.chatId, view } : undefined;
  useEffect(() => {
    if (!reading || reading.view.lastSeq <= reading.view.readSeq) return;
    const mark = () => {
      if (document.visibilityState === "visible") void client.markRead(reading.chatId, reading.view.lastSeq).catch(() => undefined);
    };
    mark();
    document.addEventListener("visibilitychange", mark);
    return () => document.removeEventListener("visibilitychange", mark);
  }, [client, reading?.chatId, reading?.view.lastSeq, reading?.view.readSeq]);
  // A retry with the same text, quote and ordered uploads reuses the original key. Keep the
  // previews until the server accepts the message so a failed request can be retried as-is.
  const threadBody = (chatId: string, text: string, quote?: ThreadQuote): ThreadBody | undefined => {
    const files = uploads.list(chatId);
    if ((!text && !files.length) || files.some(item => item.state !== "ready")) return;
    const attachments = uploads.ready(chatId).map(ref => ref.attachmentId);
    const extra = {
      ...(attachments.length ? { attachments } : {}),
      ...(quote ? { quote: { by: quote.who.slice(0, 80), text: Array.from(quote.text).slice(0, 4001).join(""),
        ...(quote.eventId ? { eventId: quote.eventId } : {}) } } : {}),
    };
    const signature = quote || attachments.length ? JSON.stringify(extra) : undefined;
    const held = replyKeys.current.get(chatId);
    const key = held?.text === text && held.signature === signature ? held.key : crypto.randomUUID();
    replyKeys.current.set(chatId, { text, key, ...(signature ? { signature } : {}) });
    return { text, key, ...extra };
  };
  const sentThreadBody = (chatId: string, body: ThreadBody) => {
    if (replyKeys.current.get(chatId)?.key === body.key) replyKeys.current.delete(chatId);
    if (body.attachments) {
      for (const file of uploads.list(chatId)) {
        if (file.ref && body.attachments.includes(file.ref.attachmentId)) uploads.remove(chatId, file.id);
      }
    }
  };
  const openNewThread = useMutation({
    mutationFn: (input: { agentId: string; draftKey: string; body: ThreadBody; navigation: number }) =>
      mauApi(session.token).openSession(input.agentId, input.body),
    onSuccess: (opened, input) => {
      feature("thread_new");
      sentThreadBody(input.draftKey, input.body);
      clearDraft(input.draftKey);
      if (navigation.current === input.navigation) {
        setDraftThread(undefined);
        setTarget({ kind: "thread", agentId: input.agentId, sessionId: opened.id, chatId: opened.chatId, title: opened.title });
      }
      refreshThreads(input.agentId);
    },
    onError: (failed) => { if (!(failed instanceof ApiError && failed.status === 401)) toast({ kind: "error", title: failureMessage(t, failed) }); },
  });
  const sendThreadOpening = (agentId: string, draftKey: string, text: string, quote?: ThreadQuote) => {
    if (openNewThread.isPending) return;
    if (uploads.list(draftKey).some(item => item.state === "failed")) {
      toast({ kind: "error", title: zh ? "有附件上传失败，请重试或移除后再发送" : "Some attachments failed to upload. Retry or remove them before sending." });
      return;
    }
    const body = threadBody(draftKey, pastes.text(draftKey, text), quote);
    if (body) {
      sent(body.text.length, body.attachments?.length ?? 0, false, partner(agentId, names.get(agentId)), !!quote);
      openNewThread.mutate({ agentId, draftKey, body, navigation: navigation.current });
    }
  };
  // The search of a conversation reaches into its threads: a match there opens the thread.
  const threadSearch = !searching || target ? [] : threadViews.flatMap((item) => item.fold.items.filter((bubble) => bubble.kind === "message" && !bubble.redacted && bubble.text)
    .map((bubble) => ({ id: `thread:${item.thread.id}:${bubble.role !== "user" && bubble.turnId ? "turn:" + bubble.turnId : bubble.eventId}`,
      sender: bubble.sender.name, text: bubble.display?.partnerMessage?.text ?? bubble.text })));
  useEffect(() => {
    if (!searchTarget) return;
    if (openThreadId !== searchTarget.thread) { setSearchTarget(undefined); return; }
    if (!opened?.view.loaded) return;
    const target = document.querySelector(`[data-thread-page="${CSS.escape(searchTarget.thread)}"] [data-room-message-id="${CSS.escape(searchTarget.message)}"]`);
    if (target) target.scrollIntoView({ block: "center" });
    if (target || !opened.view.hasOlder) setSearchTarget(undefined);
  }, [searchTarget, openThreadId, opened?.view.loaded, opened?.view.events]);
  const locate = (id: string) => {
    const found = /^thread:([^:]+):(.+)$/.exec(id), inPage = document.querySelector(`[data-room-message-id="${CSS.escape(id)}"]`);
    if (inPage || !found) return inPage?.scrollIntoView({ block: "center", behavior: "smooth" });
    const thread = threadViews.find((item) => item.thread.id === found[1])?.thread;
    if (!thread) return;
    setSearchTarget({ thread: thread.id, message: found[2]! });
    navigating("search");
    openThread(thread);
  };

  const canSend = !!current && !current.readOnly && (current.kind === "dm" || current.kind === "group");
  const insertMention = (chatId: string, name: string) => setDrafts((values) => {
    const draft = values[chatId] ?? "";
    const base = draft.endsWith("@") ? draft.slice(0, -1) : draft;
    return { ...values, [chatId]: `${base}${base && !/\s$/.test(base) ? " " : ""}@${name} ` };
  });
  // Uploading files show their progress, failed ones their error (with a retry where it can help).
  const draftDetail = (item: ReturnType<typeof uploads.list>[number]) => item.state === "uploading"
    ? `${zh ? "上传中" : "Uploading"} ${item.size ? Math.min(99, Math.floor(item.loaded / item.size * 100)) : 0}%`
    : item.state === "failed" ? errorMessage(t, item.error ?? "request_failed") : formatBytes(item.size);
  const composerFiles = (chatId: string) => uploads.list(chatId).map((item) => ({ id: item.id, name: item.name, kind: item.kind,
    ...(item.previewUrl ? { previewUrl: item.previewUrl } : {}), detail: draftDetail(item),
    onRemove: () => uploads.remove(chatId, item.id),
  })) satisfies NonNullable<ConversationComposer["attachments"]>;
  const fileComposer = (chatId: string) => ({
    onFiles: (picked: File[]) => { if (picked.length) { setUploadError(undefined); uploads.add(chatId, picked); } },
    ...pastes.props(chatId),
    attachments: [...pastes.attachments(chatId), ...composerFiles(chatId)],
  });
  const dropFiles = (chatId: string) => ({
    onDragOver: (event: DragEvent) => { if ([...event.dataTransfer.types].includes("Files")) { event.preventDefault(); setDragging(true); } },
    onDragLeave: (event: DragEvent) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false); },
    onDrop: (event: DragEvent) => {
      setDragging(false);
      if (!event.dataTransfer.files.length) return;
      event.preventDefault();
      setUploadError(undefined);
      uploads.add(chatId, [...event.dataTransfer.files]);
    },
  });
  const uploadNotice = (chatId: string) => {
    const failedDrafts = uploads.list(chatId).filter(item => item.state === "failed");
    return <>
      {failure}
      {dragging ? <p className="mau-muted" role="status">{zh ? "松开以添加附件" : "Drop to attach"}</p> : null}
      {uploads.busy(chatId) ? <p className="mau-muted" role="status">{zh ? "附件上传完成后才能发送。" : "Files are uploading; send when they are done."}</p> : null}
      {failedDrafts.length ? <p role="alert" className="mau-error">
        {failedDrafts.map((item) => <span key={item.id} className="mau-attachment-error">
          {item.name}：{errorMessage(t, item.error ?? "request_failed")}
          {["too_many_attachments", "attachment_too_large"].includes(item.error ?? "") ? null
            : <Button onClick={() => uploads.retry(chatId, item.id)}>{t("common.retry")}</Button>}
          <Button onClick={() => uploads.remove(chatId, item.id)}>{zh ? "移除" : "Remove"}</Button>
        </span>)}
      </p> : null}
    </>;
  };
  const isThread = Boolean(target && opened);
  const activeChat = isThread ? opened!.chat : current;
  const activeView = isThread ? opened!.view : view;
  const activeFold = isThread ? opened!.fold : fold;
  const activeAgentId = isThread ? target!.agentId : currentAgent;
  const destination = profile ? "profile" : isThread ? hostThread?.parent || target?.origin ? "subthread" : "thread"
    : current?.kind === "observed" ? "other" : current?.kind ?? "other";
  const screenAgent = profile ?? activeAgentId, screenName = screenAgent && names.get(screenAgent);
  useEffect(() => {
    if (activeChat || profile) screen(destination, profile ?? activeChat!.chatId, screenAgent, screenName);
  }, [destination, activeChat?.chatId, profile, screenAgent, screenName]);
  useEffect(() => trackSide(sideView?.kind), [sideView?.kind]);
  useEffect(() => { window.dispatchEvent(new Event("mau:layout")); }, [rosterMode, seam.drawn, profile, !!allEntries.length]);
  const archivedTopic = !!(isThread && (hostThread ? hostThread.archived : target?.archived));
  const activeCanSend = isThread ? Boolean(opened!.view.loaded && !archivedTopic) : canSend;
  useEffect(() => {
    if (!activeCanSend || !target?.sessionId || focusRestored.current !== target.sessionId) return;
    focusRestored.current = undefined;
    document.querySelector<HTMLTextAreaElement>(".room-composer textarea")?.focus();
  }, [activeCanSend, target?.sessionId]);
  // A steer is a normal durable send with a preferred running turn. Router decides delivery.
  const activeTurns = activeCanSend && (isThread || current?.kind === "dm") && activeFold
    ? [...activeFold.turns.values()].filter(turn => !terminalTurn.includes(turn.state)).sort((a, b) => a.seq - b.seq) : [];
  const executing = activeTurns.find(turn => turn.state === "running" || turn.state === "waiting");
  const runningTurn = executing ?? activeTurns.find(turn => turn.phase === "starting") ?? activeTurns[0];
  // An earlier steer awaiting its receipt is still part of this turn. Only a
  // separate, unconfirmed send must keep later messages behind it.
  const steerableTurn = executing && !executing.cancelRequested && activeTurns.length === 1 &&
    !activeView?.pending.some(item => item.steerTurnId !== executing.turnId) ? executing : undefined;
  const nativeCommands = useQuery({
    queryKey: ["native-commands", session.token, activeAgentId, activeChat?.chatId, activeChat?.generation],
    enabled: Boolean((isThread || (current?.kind === "dm" && !current.readOnly)) && activeAgentId && drafts[activeChat?.chatId ?? ""]?.startsWith("/")),
    queryFn: () => mauApi(session.token).nativeCommands(activeAgentId!), retry: false, staleTime: 15_000,
  });
  const editDraft = (chatId: string, value: string) => {
    const example = delegateDraft.current;
    if (example?.chatId === chatId && !keepsGuideDraft(example.text, value)) delegateDraft.current = undefined;
    setDrafts(values => ({ ...values, [chatId]: value }));
  };
  const clearDraft = (chatId: string) => { pastes.clear(chatId); editDraft(chatId, ""); };
  // Picking an option edits the draft. Only an explicit submission invokes local controls.
  const localCommand = (name: string, description: string, action: (args: string) => void) => ({
    id: name, name, description,
    onSubmit: (args: string) => {
      if (!current) return;
      if (name !== "thread" && uploads.list(current.chatId).length) {
        toast({ kind: "error", title: zh ? `/${name} 不支持附件，请先移除附件` : `Remove attachments before using /${name}.` });
        return;
      }
      if (args && name !== "thread") {
        toast({ kind: "error", title: zh ? `/${name} 后不能添加文字` : `/${name} does not accept arguments.` });
        return;
      }
      action(args);
    },
  });
  const discussionCommands = (chatId: string, send: () => void) => canDiscuss ? [{
    id: "discuss", name: "discuss",
    description: zh ? "发起多方讨论，可在问题中点名伙伴" : "Start a discussion and optionally name the participants",
    onSubmit: (args: string) => {
      if (args) send();
      else setDrafts(values => ({ ...values, [chatId]: "/discuss " }));
    },
  }] : [];
  const discussionPlaceholder = (chatId: string) => canDiscuss && /^\/discuss /i.test(drafts[chatId] ?? "")
    ? (zh ? "输入讨论问题，可点名伙伴…" : "Ask a question and optionally name participants…") : undefined;
  const threadDisallowedCommands = new Set(["new", "clear", "thread"]);
  const activeCommands = !activeChat ? undefined : isThread ? [
    ...discussionCommands(activeChat.chatId, () => onSend(true)),
    ...(nativeCommands.data?.commands ?? []).filter(command => !threadDisallowedCommands.has(command.name.toLowerCase())
      && !(canDiscuss && command.name.toLowerCase() === "discuss"))
      .map(command => ({ ...command, id: "native:" + command.name })),
  ] : current?.kind === "dm" && !current.readOnly ? [
    localCommand("new", zh ? "开始新对话，之前的上下文不再带入" : "Start a new chat without the earlier context", () => {
      clearDraft(current.chatId);
      reset.mutate({ chatId: current.chatId, cancelActive: false });
    }),
    ...(canOpenThread && threadAgent ? [localCommand("thread", zh ? "新建话题，可直接发送文字或附件" : "Start a thread with text or attachments", (args) => {
      if (guide?.stage==="welcome" && currentAgent===guide.leaderId) finishGuide();
      if (pastes.text(current.chatId, args) || uploads.list(current.chatId).length) sendThreadOpening(threadAgent, current.chatId, args);
      else { clearDraft(current.chatId); beginThread(); }
    })] : []),
    // A discussion needs a turn of its own, even if the partner is still answering.
    ...discussionCommands(current.chatId, () => onSend(true)),
    localCommand("clear", zh ? "永久清空与它的聊天记录" : "Permanently clear the chat history", () => {
      clearDraft(current.chatId);
      setPurging({ chatId: current.chatId, title: current.title });
    }),
    ...(nativeCommands.data?.commands ?? []).filter(command => command.name.toLowerCase() !== "thread"
      && !(canDiscuss && command.name.toLowerCase() === "discuss"))
      .map(command => ({ ...command, id: "native:" + command.name })),
  ] : undefined;
  const onSend = async (newTurn = false) => {
    if (!activeChat) return;
    const chatId = activeChat.chatId, text = pastes.text(chatId, drafts[chatId] ?? "");
    const files = uploads.list(chatId);
    // Block sending until uploads finish, and never drop failed attachments while sending text alone.
    if (files.some(item => item.state === "uploading")) return;
    if (files.some(item => item.state === "failed")) {
      toast({ kind: "error", title: zh ? "有附件上传失败，请重试或移除后再发送" : "Some attachments failed to upload. Retry or remove them before sending." });
      return;
    }
    const ready = uploads.ready(chatId);
    if (!text.trim() && !ready.length) return;
    // Reject commands unsupported in threads explicitly rather than sending them as plain text.
    if (isThread) {
      const blockedCmd = /^\/(new|clear|thread)(?:\s|$)/i.exec(text.trim())?.[1]?.toLowerCase();
      if (blockedCmd) {
        toast({ kind: "error", title: zh ? `话题内不支持 /${blockedCmd}，请新建话题或使用归档` : `/${blockedCmd} is not supported in a thread. Open a new thread or archive this one.` });
        return;
      }
    }
    const afterSend = () => {
      if (isThread && target) {
        void queries.invalidateQueries({ queryKey: ["partner-threads-hot", session.owner] });
        void queries.invalidateQueries({ queryKey: ["partner-sessions", session.owner, target.agentId] });
      }
    };
    const quote = quoted?.chatId === chatId ? quoted : undefined;
    const steerTurnId = newTurn || quote ? undefined : steerableTurn?.turnId;
    if (!steerTurnId && !isThread && guide?.stage === "welcome" && currentAgent === guide.leaderId) {
      if (delegateDraft.current?.chatId === chatId && text.trim() && !text.startsWith("/")) {
        try { await action("delegate", text); }
        catch (error) { guideFailed(error); return; }
      } else finishGuide();
      delegateDraft.current = undefined;
    }
    sent(text.length, ready.length, !!steerTurnId);
    const attachments = uploads.take(chatId);
    clearDraft(chatId);
    const mentions = !isThread && activeChat.kind === "group" ? room.mentions(text) : undefined;
    if (quote) setQuoted(undefined);
    void client.send(chatId, { text, attachments, ...(steerTurnId && { steerTurnId }), ...(quote ? { replyTo: quote.eventId, replySegmentId: quote.id } : {}),
      ...(mentions ? { mentions: quote && !mentions.all && !mentions.agentIds.length ? { agentIds: [quote.agentId] } : mentions } : {}) })
      .then((res) => { if (!isThread) room.record(res); afterSend(); }, () => undefined);
  };

  // A thread takes the place of the conversation it belongs to: the same partner, in the thread's own context.
  const gotoThread = (next: ThreadLink) => {
    // Preserve the way back even if the child predates the first page of its partner's history.
    const origin = target && hostThread?.delegated?.some(link => link.chatId === next.chatId)
      ? { agentId: target.agentId, sessionId: target.sessionId, chatId: target.chatId, title: hostThread.title } : undefined;
    navigating(origin ? "header_children" : "header_parent");
    openRosterThread(next.agentId, { ...next, id: next.sessionId }, origin);
  };
  const leaveThread = () => { navigating("back"); cancelOpen(); setTarget(undefined); setSideView((value) => value?.kind === "file" || value?.kind === "browser" ? undefined : value); setDraftThread(undefined); };
  const usage = isThread ? hostThread?.usage : current?.kind === "dm" ? hotLists[withThreads.findIndex(item => item.agent.id === activeAgentId)]?.data?.mainUsage : undefined;
  const threadStalled = isThread && target ? stalled.has(target.chatId) : false;
  const retryThreadLoad = () => {
    if (!target || !opened) return;
    if (opened.view.error) void client.openChat(opened.chat.chatId).catch(() => undefined);
    if (threadStalled) setStalled(values => { const next = new Set(values); next.delete(opened.chat.chatId); return next; });
  };
  const onSearchOpenChange = (open: boolean) => setSearchChat(open ? activeScreenChatId : undefined);
  const activeSearchMessages = !searching ? [] : isThread
    ? panelMessages.flatMap((message) => message.copyText ? [{ id: message.id, sender: String(message.title ?? ""), text: message.copyText }] : [])
    : [...conversation.flatMap((message) => message.copyText ? [{ id: message.id, sender: String(message.title ?? ""), text: message.copyText }] : []), ...threadSearch];
  // A thread about to be opened: a box for its first words, and the message it is opened on, quoted as a reply quotes one.
  const draftKey = current ? "draft:" + current.chatId : "";
  const draftPage = !isThread && draftThread && threadAgent && current ? (
    <div className="mau-dropzone" data-thread-page="draft" {...dropFiles(draftKey)}>
      <OpenWorkspace.Provider value={entry=>{setProfile(undefined);setSideView(entry)}}><PartnerFigureProvider value={partnerFigure}><Conversation onScrollSample={streamScroll} conversationId={draftKey}
        header={<>
          <header className="room-header mau-chat-header">
            <button type="button" className="mau-header-button" aria-label={t("threads.back")} title={t("threads.back")} onClick={leaveThread}><ProductIcon name="back" /></button>
            <div className="mau-chat-title">
              {currentEntry?.avatar(32)}
              <span><strong>{t("threads.new")}</strong><small>{current.title}</small></span>
            </div>
          </header>
          <ConnectionNotice />
        </>}
        notice={uploadNotice(draftKey)}
        messages={[]}
        dock={null}
        composer={{
          ...fileComposer(draftKey),
          sendDisabled,
          value: drafts[draftKey] ?? "",
          onChange: (value) => setDrafts((values) => ({ ...values, [draftKey]: value })),
          placeholder: t("threads.first"),
          textareaProps: { autoFocus: true },
          ...(draftThread.quote ? { reply: { title: draftThread.quote.who, text: draftThread.quote.text,
            attachments: attachmentsOf(draftThread.quote.files ?? []), onCancel: () => setDraftThread({}) } } : {}),
          disabled: openNewThread.isPending,
          onSend: () => sendThreadOpening(threadAgent, draftKey, (drafts[draftKey] ?? "").trim(), draftThread.quote),
        }} /></PartnerFigureProvider></OpenWorkspace.Provider>
    </div>
  ) : undefined;

  const sections: ChatSection[] = [
    { id: "agents", title: zh ? "伙伴" : "Partners", entries: agentEntries,
      action: { label: t("agents.create"), onSelect: () => setCreating(true) } },
    { id: "groups", title: zh ? "群聊" : "Groups", entries: groupEntries,
      action: { label: zh ? "新建群聊" : "New group", onSelect: () => setGrouping(true) } },
    { id: "others", title: zh ? "其他渠道" : "Other channels", entries: otherEntries },
  ];
  const leader = !isThread && current?.kind === "dm" && currentAgent && canSend && currentAgent === guide?.leaderId
    ? { id: currentAgent, name: agentName(currentAgent) } : undefined;
  const peers = guide?.peers ?? [];
  const tourFree = !!leader && !!view?.loaded && !pendingApprovalCards.length && !runningTurn;
  const welcome = tourFree && guide?.stage === "welcome" && peers.length > 0;
  const discuss = tourFree && guide?.stage === "discuss" && guide.canDiscuss && canDiscuss;
  const guideMessage: MessageView | undefined = welcome && leader ? {
    id: "host:onboarding-guide", role: "assistant", ...partnerAuthor(leader), copyText: "", content: <LeaderGuide leader={leader} />,
  } : undefined;
  const seats = plan ? fromPlan(plan) : [];
  const rosterSeats = single ? seats.filter(s => !guide?.members?.[s.role]).map(s => {
    const kernel = s.wants ?? s.kernel ?? starterKernels[s.prefers[0]!], name = s.name[zh ? 0 : 1];
    return { key: "seat:" + s.role, name, seed: s.seed, note: s.kernel ? (zh ? "点击补齐小队" : "Finish setup")
      : kernel.product + " · " + (kernel.status === "missing" ? zh ? "未安装" : "Not installed"
        : kernel.status === "timeout" ? zh ? "检测超时" : "Timed out" : kernel.status === "signedOut" ? zh ? "未登录" : "Signed out" : zh ? "状态未知" : "Unknown"),
      onSelect: () => s.kernel ? startTeam("starter") : setKernelLogin({ kernel, seat: name }) };
  }) : [];
  const showCanvas = plan?.enabled && guide && ((guide.partial && guide.stage !== "done") ||
    guide.stage === "pending" && !allEntries.length && !dismissedEntries.length && !failure && !agents.isPending && !chats.isPending);
  const header = isThread && target && opened ? (
    <header className="room-header mau-chat-header">
      <button type="button" className="mau-header-button" aria-label={t("threads.back")} title={t("threads.back")} onClick={leaveThread}><ProductIcon name="back" /></button>
      <div className="mau-chat-title">
        {[...agentEntries, ...dismissedEntries].find(item => item.agentId === target.agentId)?.avatar(32)}
        <span>
          <strong>{hostThread?.title ?? target.title ?? opened.chat.title}</strong>
          <ThreadSubtitle key={target.chatId} agentId={target.agentId} thread={hostThread} origin={target.origin}
            names={names} onOpen={gotoThread} />
        </span>
      </div>
      <div className="room-header-actions">
        {handoffCard && handoffUrl && sideView?.kind !== "browser" ? <button type="button" className="mau-header-button" aria-label={zh ? "接管浏览器" : "Browser handoff"}
          title={zh ? "接管浏览器" : "Browser handoff"} onClick={() => { setProfile(undefined); setSideView({ kind: "browser", cardId: handoffCard.cardId }); }}><ProductIcon name="globe" /></button> : null}
        <RoomHeaderActions roomId={opened.chat.chatId} roomTitle={hostThread?.title ?? target.title ?? opened.chat.title}
          messages={activeSearchMessages} onSearchOpenChange={onSearchOpenChange}
          onLocateMessage={locate} />
      </div>
    </header>
  ) : (
    <header className="room-header mau-chat-header">
      {compact ? <button type="button" className="mau-header-button" aria-label={zh ? "返回" : "Back"} title={zh ? "返回" : "Back"}
        onClick={() => { cancelOpen(); setProfile(undefined); setSelected(undefined); }}><ProductIcon name="back" /></button> : null}
      {currentEntry ? <button type="button" className="mau-chat-title" data-chat-key={currentEntry.key} title={currentEntry.title} disabled={!about && !rosterHidden}
        onClick={() => {
          // With the list dismissed, this avatar is how it comes back.
          if (rosterHidden) { seam.comeBack(); return; }
          about?.();
        }}
        {...(rosterHidden ? { "data-roster-away": "", "aria-label": zh ? "展开会话列表" : "Show conversations" } : {})}>
        <span className="mau-chat-figure">{currentEntry.avatar(32)}{awayUnread ? <span className="mau-badge">{awayUnread}</span> : null}</span>
        <span><strong>{currentEntry.title}</strong>{currentEntry.status ? <small>{currentEntry.status}</small> : null}</span>
      </button> : <span className="mau-chat-title" />}
      {current ? <div className="room-header-actions">
        {handoffCard && handoffUrl && sideView?.kind !== "browser" ? <button type="button" className="mau-header-button" aria-label={zh ? "接管浏览器" : "Browser handoff"}
          title={zh ? "接管浏览器" : "Browser handoff"} onClick={() => { setProfile(undefined); setSideView({ kind: "browser", cardId: handoffCard.cardId }); }}><ProductIcon name="globe" /></button> : null}
        <RoomHeaderActions roomId={current.chatId} roomTitle={current.title}
          messages={activeSearchMessages} onSearchOpenChange={onSearchOpenChange}
          onLocateMessage={locate}
          {...(room.group ? {
            onRename: (title: string) => void room.rename(title, (summary) => client.updateSummary(summary)).catch(setUploadError),
            onOpenSettings: () => setMembersOpen(true),
          } : {})} />
      </div> : null}
    </header>
  );

  return (
    <>
      {pastes.viewer}
      {showCanvas ? <StarterTeamCanvas seats={seats} checking={checking} onRefresh={refreshPlan} pending={apply.isPending}
        onStart={()=>startTeam("starter")} onBlank={()=>startTeam("blank")}
        onOpenTerminal={plan?.canOpenTerminal ? openTerminal : undefined} />
        : !allEntries.length && !dismissedEntries.length ? (
        <CollectionEmptyState label={zh ? "对话" : "Conversations"} loading={!failure && (chats.isPending || agents.isPending)} illustration="messages"
          title={t("agents.empty")} description={t("agents.emptyDetail")}
          actions={[{ label: t("agents.create"), variant: "primary", onClick: () => setCreating(true) }]}
          notice={<>{failure}<ConnectionNotice floating /></>} />
      ) : (
        <div className="mau-stage" data-page={page} data-read-only={!isThread && current && !canSend ? "" : undefined}
          ref={seam.stage} data-roster-mode={rosterMode}
          style={{ "--mau-roster-width": `${profile && !compact ? Math.max(seam.width, ROSTER_DEFAULT) : seam.drawn}px` } as CSSProperties}
          {...(page === "chat" || page === "profile" ? { "data-app-page": "" } : {})}>
          {page === "list" ? <ConnectionNotice floating /> : null}
          <ChatRoster session={session} compactChat={page === "chat"} onTopic={hit => openHit(hit)} partnerName={id => names.get(id) ?? ""} seats={rosterSeats} sections={sections} current={isThread || draftPage ? undefined : currentKey} onPick={pick} mode={rosterMode}
            label={zh ? "全部对话" : "All conversations"} searchLabel={zh ? "搜索伙伴和话题" : "Search partners and threads"} emptyLabel={zh ? "没有找到" : "Nothing found"} addLabel={zh ? "新建" : "New"}
            dismissed={{ names: dismissedEntries.map(entry => entry.title), matches: count => t("partners.dismissedMatches", { count }),
              label: t("partners.viewDismissed"), open: () => openSettings({ section: "dismissed" }) }}
            {...(compact ? { lead: <div className="mau-roster-lead">
              <MauMark size={30} />
              <button type="button" className="mau-roster-account" aria-label={zh ? "设置" : "Settings"} title={zh ? "设置" : "Settings"} onClick={() => openSettings({ section: null })}>
                <PartnerAvatar seed={session.owner} fallbackName={session.owner} size={32} appearance="illustrated" />
              </button>
            </div> } : {})}
            onProfile={{ label: zh ? "伙伴资料" : "Partner profile", available: (entry) => entry.key.startsWith("agent:") && names.has(entry.key.slice(6)),
              open: (entry) => { navigating("roster"); cancelOpen(); setProfile(entry.key.slice(6)); } }}
            onBack={() => { navigating("back"); setProfile(undefined); }}
            profile={profileSummary ? { label: zh ? "伙伴资料" : "Partner profile", backLabel: zh ? "全部对话" : "All conversations",
              content: <AgentDetail key={profileSummary.agent.id} session={session} summary={profileSummary}
                partners={agents.data ?? []} partner={views.get(profileSummary.agent.id)} onPartner={setProfile}
                document={sideView?.kind === "document" && sideView.agentId === profileSummary.agent.id ? sideView.name : undefined}
                onDocument={(name) => setSideView(name ? { kind: "document", agentId: profileSummary.agent.id, name } : undefined)} /> } : undefined} />
          {!compact && !rosterHidden && !profile ? (
            <div className="mau-roster-resizer" role="separator" aria-orientation="vertical" aria-valuemin={ROSTER_MIN} aria-valuemax={ROSTER_MAX} aria-valuenow={seam.width} tabIndex={0}
              aria-label={zh ? "调整会话列表宽度" : "Resize conversations"} {...seam.seam}>
              <span className="mau-roster-grip" />
              <span className="mau-roster-width-badge" ref={seam.badge} />
            </div>
          ) : null}
          <ListDetailLayout list={null} detailOpen onBack={() => undefined}
            {...(sideView?.kind === "browser" && handoffUrl ? { inspector: (
              <BrowserSideView url={handoffUrl} onClose={() => { dismissedHandoff.current = sideView.cardId; setSideView(undefined); }} />
            ) } : sideView?.kind==="workspace"?{inspector:<WorkspaceSideView key={sideView.runId+sideView.path} target={sideView} token={session.token} close={()=>setSideView(undefined)}/>}
              : sideView?.kind === "file" ? { inspector: (
              <FileSideView key={sideView.attachment.attachmentId} api={api} attachment={sideView.attachment} onClose={() => setSideView(undefined)}
                onDownload={(open) => void saveAttachment(api, sideView.attachment, open).catch(setUploadError)} />
            ) } : sideView?.kind === "document" ? { inspector: (
              <DocumentSideView key={sideView.agentId + sideView.name} session={session} agentId={sideView.agentId} name={sideView.name} onClose={() => setSideView(undefined)} />
            ) } : {})}
            detail={draftPage ? draftPage : activeChat && activeView ? (
            // One unified conversation surface for main chats (DM, group, read-only) and threads.
            <div className="mau-dropzone" data-dragging={dragging || undefined}
              {...(isThread && target ? { "data-thread-page": target.sessionId } : {})}
              {...(activeCanSend ? dropFiles(activeChat.chatId) : {})}>
            <OpenWorkspace.Provider value={entry=>{setProfile(undefined);setSideView(entry)}}><PartnerFigureProvider value={partnerFigure}><ChatWithQuestions key={isThread && target ? target.sessionId : "main"} conversationId={activeChat.chatId}
              {...(!isThread && pageEarlier ? { onReachStart: pageEarlier } : {})}
              header={<>{header}<ConnectionNotice /></>}
              notice={<>{uploadNotice(activeChat.chatId)}{isThread && (activeView.error || threadStalled) ? <p className="mau-error" role="alert" style={{ paddingInline: "var(--sp-4)" }}>
                {activeView.error ? errorSentence(t, activeView.error) ?? t("threads.loadFailed") : t("threads.historyFailed")} <TextButton onClick={retryThreadLoad}>{t("common.retry")}</TextButton>
              </p> : null}</>}
              {...(isThread
                ? { empty: activeView.error || threadStalled ? null : !activeView.loaded || activeView.hasOlder ? <LoadingSurface label={t("common.loading")} /> : t("threads.empty") }
                : !activeView.loaded ? { empty: <LoadingSurface label={t("common.loading")} /> } : {})}
              rows={rows} panel={isThread ? panelMessages : undefined} guide={guideMessage}
              loadedId={loadedId} locating={locating} timings={{ renderStart, rootsStart, timelineStart, timelineEnd }}
              dock={<>{!pendingApprovalCards.length && !isThread && welcome ? <LeaderGuideQuestion onSkip={finishGuide} skipping={skipping} permission={guide.permissionVersion === undefined ? undefined : permission} teammates={peers} thread={canOpenThread} discuss={!!guide?.canDiscuss && canDiscuss}
                onTry={(text, delegate) => { delegateDraft.current = delegate ? { chatId: activeChat.chatId, text } : undefined; insertPrompt(text); }} />
                : !pendingApprovalCards.length && !isThread && discuss && leader ? <DiscussNextStep leader={leader} reviewers={peers.slice(0, 2)}
                  onPrefill={text => { insertPrompt(text.replace("上面的方案", "以下问题").replace("the plan above", "this question") + "\n" + (guide?.question ?? "")); finishGuide(); }}
                  onLogin={kernel => setKernelLogin({ kernel, seat: "" })} onDismiss={finishGuide} /> : null}
                {pendingApprovalCards.map(card => <LedgerApproval key={card.cardId} client={client} chatId={activeChat.chatId}
                  card={card} answer={currentAnswers.get(card.cardId)} onOpenPartner={openPartner} />)}</>}
              replacement={archivedTopic && target ? <InputReplacement archived disabled={archiving.has(target.sessionId) || sendDisabled}
                onRestore={() => archive.mutate({ agentId: target.agentId, id: target.sessionId, archived: false })} />
                : !activeCanSend && !isThread ? <InputReplacement /> : undefined}
              {...(!isThread && activeCanSend && room.hint(drafts[activeChat.chatId] ?? "") ? { trailing: <p role="status" className="mau-mention-hint">{room.hint(drafts[activeChat.chatId] ?? "")}</p> } : {})}
              composer={{
                sendDisabled,
                ...(quoted?.chatId === activeChat.chatId ? { reply: { title: quoted.name, text: quoted.text, onCancel: () => setQuoted(undefined) } } : {}),
                value: drafts[activeChat.chatId] ?? "",
                onChange: (value) => editDraft(activeChat.chatId, value),
                disabled: !activeCanSend || (!isThread && openNewThread.isPending && openNewThread.variables.draftKey === activeChat.chatId),
                placeholder: !activeCanSend && !isThread ? (zh ? "此对话只读" : "This conversation is read-only")
                  : !isThread && activeChat.kind === "group" ? (zh ? "@伙伴 让他回答，@所有人 让大家都回答…" : "@a partner to ask them, @all to ask everyone…")
                  : discussionPlaceholder(activeChat.chatId) ?? (isThread ? t("threads.reply") : (zh ? "发送消息…" : "Send a message…")),
                ...(activeCanSend ? fileComposer(activeChat.chatId) : {}),
                ...(usage && { footerMeter: <ContextMeter usage={usage} zh={zh} /> }),
                ...(!isThread && activeChat.kind === "group" && activeCanSend ? { mentions: [
                  ...room.candidates.map(({ id, name }) => ({ id, label: name,
                    avatar: <PartnerAvatar seed={id} fallbackName={name} size={20} animated={false} />,
                    onSelect: () => insertMention(activeChat.chatId, name) })),
                  { id: "all", kind: "all" as const, label: zh ? "所有人" : "all", detail: zh ? "群里的伙伴都回答" : "Every partner in the group answers",
                    onSelect: () => insertMention(activeChat.chatId, zh ? "所有人" : "all") },
                ] } : {}),
                ...(activeCommands?.length ? { commands: activeCommands } : {}),
                ...(runningTurn ? { running: true, onStop: () => void client.cancelTurn(activeChat.chatId, runningTurn.turnId).catch(setUploadError) } : {}),
                onSend,
              }} /></PartnerFigureProvider></OpenWorkspace.Provider>
            </div>
          ) : (
            <>
              {header}
              {failure}
              {!compact ? <ConnectionNotice floating /> : null}
              {start.isPending || chats.isPending ? <LoadingSurface label={t("common.loading")} />
                : <EmptyState illustration="messages" title={zh ? "选一个伙伴开始对话" : "Pick a partner to start"} />}
            </>
          )} />
        </div>
      )}
      <KernelLoginDialog kernel={kernelLogin?.kernel} seat={kernelLogin?.seat}
        onRun={plan?.canOpenTerminal && kernelLogin ? () => openTerminal(kernelLogin.kernel) : undefined}
        onClose={()=>{ setKernelLogin(undefined); refreshPlan(); }}/>
      {creating ? <CreateAgentDialog session={session} partners={activeAgents} onClose={() => setCreating(false)}
        onCreated={(id) => { setCreating(false); void agents.refetch().then(() => startDm(id)); }} /> : null}
      {withdrawing ? (
        <Dialog open onOpenChange={(value) => { if (!value) setWithdrawing(undefined); }}>
          <DialogContent aria-describedby={undefined}>
            <DialogTitle>{withdrawing.deleteReply ? (zh ? "删除本轮全部回复？" : "Delete all replies in this turn?") : zh ? "撤回这条消息？" : "Withdraw this message?"}</DialogTitle>
            <p className="mau-muted">{withdrawing.deleteReply ? (zh ? "仅从此对话删除，已发送到其他渠道的消息会保留。" : "Messages sent to other channels will remain.") : zh ? "撤回后，对话里只显示“消息已撤回”。" : "The chat will show “Message withdrawn” in its place."}</p>
            <div className="modal-actions">
              <Button onClick={() => setWithdrawing(undefined)}>{t("common.cancel")}</Button>
              <Button onClick={() => { const target = withdrawing; setWithdrawing(undefined);
                void client.redact(target.chatId, target.eventId, target.deleteReply).catch(setUploadError); }}>{withdrawing.deleteReply ? (zh ? "删除" : "Delete") : zh ? "撤回" : "Withdraw"}</Button>
            </div>
          </DialogContent>
        </Dialog>
      ) : null}
      {busyReset ? (
        <Dialog open onOpenChange={(value) => { if (!value) { setBusyReset(undefined); reset.reset(); } }}>
          <DialogContent aria-describedby={undefined}>
            <DialogTitle>{zh ? "当前任务进行中" : "A task is running"}</DialogTitle>
            <p className="mau-muted">{zh ? "开始新对话前，需要先停止正在执行的任务。新对话对所有渠道（网页、飞书、邮件等）生效。"
              : "Starting a new chat stops the running task first. The new chat applies to every channel."}</p>
            <div className="modal-actions">
              <Button onClick={() => { setBusyReset(undefined); reset.reset(); }}>{t("common.cancel")}</Button>
              <Button disabled={reset.isPending} onClick={() => reset.mutate({ chatId: busyReset, cancelActive: true })}>{zh ? "停止并开始新对话" : "Stop and start a new chat"}</Button>
            </div>
          </DialogContent>
        </Dialog>
      ) : null}
      <PurgeChatDialog chat={purging} onClose={() => setPurging(undefined)}
        purge={(chatId, cancelActive) => client.purge(chatId, chatId, cancelActive)} />
      <LedgerCreateGroupDialog token={session.token} open={grouping} agents={activeAgents}
        onOpenChange={setGrouping} onCreated={(summary) => { setGrouping(false); cancelOpen(); client.updateSummary(summary); clearViews(); setSelected(summary.chatId); }} />
      {room.group && membersOpen ? <LedgerGroupMembersDialog token={session.token} open chat={room.group}
        members={room.members} agents={activeAgents} onOpenChange={setMembersOpen}
        onChanged={(change) => room.applyChange(change, (summary) => client.updateSummary(summary))} /> : null}
    </>
  );
}
