import { useEffect, useMemo, useState } from "react";
import { ActivityRow, ChatProvider, Disclosure, InteractionActions } from "@olorinm/agent-ui";
import { Button, PartnerAvatar, ProductIcon, TextButton } from "@olorinm/agent-ui/app";
import type { Card, LedgerClient, PendingAnswer } from "../api/ledger";
import type { PartnerRef } from "../api/http";
import { errorMessage, useI18n, type Translate } from "../i18n";

const SHELL_LINE = /^(?:\/(?:usr\/|opt\/|bin\/|sbin\/)|\$\s|(?:bash|zsh|sh|env|sudo|git|gh|npm|npx|pnpm|yarn|node|python3?|pip3?|curl|wget|docker|kubectl|[a-z][a-z0-9_-]*cli|agent-browser|sqlite3|rg|grep|awk|sed|cat|ls|find|rm|cp|mv|mkdir|chmod|chown|tar|ssh|scp)\b)/;

/** Whether a ledger card is a partner/operation approval that belongs in the bottom dock (pending) or process log (resolved). */
export function isDockedApprovalCard(card: Card | undefined): card is Card {
  if (!card || card.source !== "product") return false;
  if (card.display?.scheduleConfirmation) return false;
  return Boolean(card.display?.partnerApproval) || card.kind === "approval" || card.kind === "connector_approval";
}

export interface ParsedApproval {
  partner?: PartnerRef | undefined;
  from?: PartnerRef | undefined;
  title: string;
  reason: string;
  connection?: string | undefined;
  codeText?: string | undefined;
}

function splitLegacySummary(raw: string): { reason: string; command?: string } {
  const lines = raw.split("\n");
  const cmdStart = lines.findIndex((line, index) => index > 0 && SHELL_LINE.test(line.trim()));
  if (cmdStart > 0) {
    const reason = lines.slice(0, cmdStart).join("\n").trim();
    const command = lines.slice(cmdStart).join("\n").trim();
    if (reason && command) return { reason, command };
  }
  const trimmed = raw.trim();
  if (SHELL_LINE.test(trimmed)) return { reason: "", command: trimmed };
  return { reason: trimmed };
}

function formatCodePayload(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    try {
      return JSON.stringify(JSON.parse(trimmed), null, 2);
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

/** Parse a partner or generic approval card into prose + optional command/arguments payload. */
export function parseApprovalCard(t: Translate, card: Card): ParsedApproval {
  const approval = card.display?.partnerApproval;
  if (approval) {
    if (approval.connection !== undefined) {
      return {
        partner: approval.partner,
        from: approval.from,
        title: t("card.partnerApproval.title", { partner: approval.partner.name }),
        reason: approval.summary,
        connection: approval.connection,
        ...(approval.arguments ? { codeText: formatCodePayload(approval.arguments) } : {}),
      };
    }
    const split = approval.command ? { reason: approval.summary, command: approval.command } : splitLegacySummary(approval.summary);
    return {
      partner: approval.partner,
      from: approval.from,
      title: t("card.partnerApproval.title", { partner: approval.partner.name }),
      reason: split.reason || t("approvals.dock.command"),
      ...(split.command ? { codeText: split.command } : {}),
    };
  }
  const split = splitLegacySummary(card.text);
  return {
    title: t("approvals.dock.title"),
    reason: split.reason || card.text,
    ...(split.command ? { codeText: split.command } : {}),
  };
}

export function ApprovalParameters({ parsed, open = false }: { parsed: ParsedApproval; open?: boolean }) {
  const { t } = useI18n();
  return parsed.codeText ? (
    <details className="room-chat-tools" open={open}>
      <summary>{t(parsed.connection ? "approvals.dock.arguments" : "approvals.dock.command")}</summary>
      <pre className="thread-activity-row-full-detail">{parsed.codeText}</pre>
    </details>
  ) : null;
}

const statusKeys = {
  approved: "card.approved",
  answered: "card.approved",
  rejected: "card.rejected",
  expired: "card.expired",
  canceled: "card.withdrawn",
} as const;

/** Localize standard kernel/connector approval button labels into crisp Chinese (`允许` / `拒绝` / `本次会话允许`). */
export function localizeApprovalChoices<T extends { label: string }>(choices: readonly T[], zh: boolean): T[] {
  if (!zh) return [...choices];
  const hasExplicitDeny = choices.some((c) => /^(?:deny|decline|reject|拒绝|拒绝这次操作)$/i.test(c.label.trim()));
  return choices.map((item) => {
    const raw = item.label.trim();
    if (/^(?:allow once|allow|approve|approve this operation|批准这次操作|允许一次|同意)$/i.test(raw)) return { ...item, label: "允许" };
    if (/^(?:allow for (?:this )?session)$/i.test(raw)) return { ...item, label: "本次会话允许" };
    if (/^(?:allow for this turn)$/i.test(raw)) return { ...item, label: "本轮允许" };
    if (/^(?:always allow)$/i.test(raw)) return { ...item, label: "始终允许" };
    if (/^(?:deny|decline|decline this operation|reject|拒绝这次操作)$/i.test(raw)) return { ...item, label: "拒绝" };
    if (/^(?:cancel)$/i.test(raw)) return { ...item, label: hasExplicitDeny ? "取消" : "拒绝" };
    return item;
  });
}

/**
 * Pending partner/operation approvals aggregated into Mau's native interactive card (`.thread-question-card`)
 * pinned above the composer, using native `.thread-question-card-nav` pagination, `.thread-activity-row-full-detail`
 * code blocks, and `<InteractionActions>` buttons.
 */
export function ApprovalDock({
  client,
  chatId,
  cards,
  answers,
  onOpenPartner,
}: {
  client: LedgerClient;
  chatId: string;
  cards: readonly Card[];
  answers: ReadonlyMap<string, PendingAnswer>;
  onOpenPartner: (agentId: string | undefined) => (() => void) | undefined;
}) {
  const { t, language } = useI18n();
  const zh = language === "zh-CN";
  const [index, setIndex] = useState(0);

  const safeIndex = cards.length ? Math.min(index, cards.length - 1) : 0;
  useEffect(() => {
    if (safeIndex !== index) setIndex(safeIndex);
  }, [safeIndex, index]);

  if (!cards.length) return null;

  const card = cards[safeIndex] ?? cards[0]!;
  const parsed = parseApprovalCard(t, card);
  const answer = answers.get(card.cardId);
  const busy = answer?.state === "sending";
  const openPartner = onOpenPartner(parsed.partner?.id);
  const labels = card.display?.partnerApproval?.connection !== undefined
    ? [t("card.partnerApproval.approve"), t("card.partnerApproval.reject")]
    : [];
  const subtitle = [
    parsed.from ? t("approvals.dock.from", { from: parsed.from.name }) : "",
    parsed.connection ?? "",
  ].filter(Boolean).join(" · ");
  const step = (delta: number) => {
    if (cards.length <= 1) return;
    setIndex((current) => (current + delta + cards.length) % cards.length);
  };

  return (
    <div
      className="mau-approval-dock-wrap"
      role="region"
      aria-label={t("approvals.dock.title")}
      onKeyDown={(event) => {
        if (event.key === "ArrowLeft") { event.preventDefault(); step(-1); }
        else if (event.key === "ArrowRight") { event.preventDefault(); step(1); }
      }}
    >
      <section className="thread-question-card mau-approval-dock" data-card-id={card.cardId} data-density="compact">
        <div className="thread-question-card-header">
          <div>
            <div className="thread-question-card-title mau-approval-dock-title">
              {parsed.partner ? (
                <PartnerAvatar seed={parsed.partner.id} fallbackName={parsed.partner.name} size={18} animated={false} />
              ) : null}
              {openPartner && parsed.partner ? (
                <button type="button" className="mau-approval-partner-link" onClick={openPartner}>
                  {parsed.title}
                </button>
              ) : (
                <span>{parsed.title}</span>
              )}
            </div>
            {subtitle ? <div className="thread-question-card-description">{subtitle}</div> : null}
          </div>
          {cards.length > 1 ? (
            <div className="thread-question-card-nav" aria-label={t("approvals.dock.title")}>
              <button
                type="button"
                aria-label={t("approvals.dock.prev")}
                title={t("approvals.dock.prev")}
                onClick={() => step(-1)}
              >
                <ProductIcon name="previous" size={16} />
              </button>
              <span aria-live="polite">{safeIndex + 1} / {cards.length}</span>
              <button
                type="button"
                aria-label={t("approvals.dock.next")}
                title={t("approvals.dock.next")}
                onClick={() => step(1)}
              >
                <ProductIcon name="next" size={16} />
              </button>
            </div>
          ) : null}
        </div>

        <div className="room-chat-tools mau-approval-dock-body">
          {parsed.reason ? <div className="thread-activity-row-title">{parsed.reason}</div> : null}
          <ApprovalParameters key={card.cardId} parsed={parsed} open />
        </div>

        {card.choices.length && answer?.state !== "stale" ? (
          <ChatProvider Button={Button}>
            <InteractionActions
              key={card.cardId}
              disabled={busy}
              choices={localizeApprovalChoices(
                card.choices.map((choice, choiceIndex) => ({
                  id: choice.choiceId,
                  label: labels[choiceIndex] ?? choice.label,
                  primary: choice.style !== "danger" && choiceIndex === 0,
                })),
                zh,
              )}
              onChoose={(choiceId) => client.answerCard(chatId, card.cardId, { choiceId }).catch(() => undefined)}
            />
          </ChatProvider>
        ) : null}

        {answer?.state === "stale" ? (
          <div className="thread-question-card-expired">{t("card.answeredElsewhere")}</div>
        ) : null}

        {answer && (answer.state === "failed" || answer.state === "rejected") ? (
          <div role="alert" className="thread-approval-error mau-approval-dock-error">
            <span>{errorMessage(t, answer.error ?? "request_failed")}</span>
            {answer.state === "failed" ? (
              <TextButton onClick={() => void client.answerCard(chatId, card.cardId, answer.body as { choiceId: string }).catch(() => undefined)}>
                {t("common.retry")}
              </TextButton>
            ) : null}
            <TextButton onClick={() => client.dismissAnswer(chatId, card.cardId)}>{t("common.cancel")}</TextButton>
          </div>
        ) : null}
      </section>
    </div>
  );
}

/**
 * Resolved partner approvals folded into Mau's native collapsible process disclosure (`Disclosure variant="room-run"`
 * + `ActivityRow`), matching how native run approvals fold into execution steps.
 */
export function ApprovalProcessGroup({
  cards,
}: {
  cards: readonly Card[];
  onOpenPartner?: (agentId: string | undefined) => (() => void) | undefined;
}) {
  const { t } = useI18n();
  const parsedList = useMemo(() => cards.map((card) => ({ card, parsed: parseApprovalCard(t, card) })), [cards, t]);
  const approved = cards.filter((c) => c.status === "approved" || c.status === "answered").length;
  const rejected = cards.filter((c) => c.status === "rejected").length;
  const other = cards.length - approved - rejected;

  const summaryLine = useMemo(() => {
    if (parsedList.length === 1) {
      const { card, parsed } = parsedList[0]!;
      const statusKey = statusKeys[card.status as keyof typeof statusKeys];
      const statusLabel = statusKey ? t(statusKey) : card.status;
      return `${statusLabel} · ${parsed.partner ? `${parsed.partner.name} · ` : ""}${parsed.reason || parsed.title}`;
    }
    const parts: string[] = [];
    if (approved) parts.push(t("approvals.log.approvedCount", { count: String(approved) }));
    if (rejected) parts.push(t("approvals.log.rejectedCount", { count: String(rejected) }));
    if (other) parts.push(t("approvals.log.otherCount", { count: String(other) }));
    return `${t("approvals.log.group", { count: String(cards.length) })}${parts.length ? ` · ${parts.join(" · ")}` : ""}`;
  }, [parsedList, approved, rejected, other, cards.length, t]);

  return (
    <div className="room-chat-agent-stack mau-approval-log" data-density="compact">
      <Disclosure variant="room-run" summary={<span>{summaryLine}</span>}>
        <div className="room-run-group room-run-group--activity">
          <div className="room-chat-tools">
            <div className="thread-activity-list">
              {parsedList.map(({ card, parsed }) => {
                const statusKey = statusKeys[card.status as keyof typeof statusKeys];
                const statusLabel = statusKey ? t(statusKey) : card.status;
                const rowStatus = card.status === "approved" || card.status === "answered"
                  ? "complete"
                  : card.status === "rejected"
                    ? "rejected"
                    : "canceled";
                const title = `${statusLabel}${parsed.partner ? ` · ${parsed.partner.name}` : ""}${parsed.reason ? ` · ${parsed.reason}` : ""}`;
                return (
                  <div key={card.cardId} data-card-id={card.cardId} data-card-status={card.status}>
                    <ActivityRow
                      status={rowStatus}
                      icon={parsed.partner ? (
                        <PartnerAvatar seed={parsed.partner.id} fallbackName={parsed.partner.name} size={16} animated={false} />
                      ) : undefined}
                      title={title}
                    />
                    <ApprovalParameters parsed={parsed} />
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </Disclosure>
    </div>
  );
}
