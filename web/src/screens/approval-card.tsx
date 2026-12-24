import { PendingCard, PendingDetail, type PendingChoice, type ToolPart } from "@olorinm/agent-ui";
import { SharedChatProvider, useInteractionDock } from "@olorinm/agent-ui/pages";
import { PartnerAvatar } from "@olorinm/agent-ui/app";
import type { Card, LedgerClient, PendingAnswer } from "../api/ledger";
import type { PartnerRef } from "../api/http";
import { deniesApproval, errorMessage, localizeApprovalChoices, useI18n, type Translate } from "../i18n";
import { InlineError } from "./inline-error";

const SHELL_LINE = /^(?:\/(?:usr\/|opt\/|bin\/|sbin\/)|\$\s|(?:bash|zsh|sh|env|sudo|git|gh|npm|npx|pnpm|yarn|node|python3?|pip3?|curl|wget|docker|kubectl|[a-z][a-z0-9_-]*cli|agent-browser|sqlite3|rg|grep|awk|sed|cat|ls|find|rm|cp|mv|mkdir|chmod|chown|tar|ssh|scp)\b)/;

/** Whether a ledger card is a partner/operation approval: a queued card while it waits, a process step once it is decided. */
export function isDockedApprovalCard(card: Card | undefined): card is Card {
  if (!card || card.source !== "product") return false;
  if (card.display?.scheduleConfirmation) return false;
  return Boolean(card.display?.partnerApproval) || card.kind === "approval" || card.kind === "connector_approval";
}

export interface ParsedApproval {
  partner?: PartnerRef | undefined;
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
        title: t("approvals.dock.title"),
        reason: approval.summary,
        connection: approval.connection,
        ...(approval.arguments ? { codeText: formatCodePayload(approval.arguments) } : {}),
      };
    }
    const split = approval.command ? { reason: approval.summary, command: approval.command } : splitLegacySummary(approval.summary);
    return {
      partner: approval.partner,
      title: t("approvals.dock.title"),
      reason: split.reason || t("approvals.dock.command"),
      ...(split.command ? { codeText: split.command } : {}),
    };
  }
  const split = splitLegacySummary(card.text);
  return {
    title: t("approvals.dock.title"),
    reason: split.reason || t("approvals.dock.command"),
    ...(split.command ? { codeText: split.command } : {}),
  };
}

export function ApprovalTitle({ parsed, onOpen }: { parsed: ParsedApproval; onOpen?: (() => void) | undefined }) {
  const name = parsed.partner?.name;
  const summary = parsed.reason || parsed.title;
  const label = [name, summary].filter(Boolean).join(" · ");
  return <div className="mau-approval-title" title={label}>
    {parsed.partner && <PartnerAvatar seed={parsed.partner.id} fallbackName={name!} size={18} animated={false} />}
    {name && onOpen ? <button type="button" className="mau-approval-partner-link" onClick={onOpen}>{name}</button> : name}
    <span>{name ? " · " : ""}{summary}</span>
  </div>;
}

/** A waiting partner or connector approval: one queued card with what would run, and Reject / Allow at the bottom right. */
export function LedgerApproval({ client, chatId, card, answer, onOpenPartner }: {
  client: LedgerClient;
  chatId: string;
  card: Card;
  answer: PendingAnswer | undefined;
  onOpenPartner: (agentId: string | undefined) => (() => void) | undefined;
}) {
  const { t } = useI18n();
  const dock = useInteractionDock("card:" + card.cardId);
  const parsed = parseApprovalCard(t, card);
  const labels = card.display?.partnerApproval?.connection !== undefined
    ? [t("card.partnerApproval.approve"), t("card.partnerApproval.reject")]
    : [];
  const choices: PendingChoice[] = localizeApprovalChoices(t, card.choices.map((choice, index) => {
    const label = labels[index] ?? choice.label;
    return { id: choice.choiceId, label, allows: choice.style !== "danger" && !deniesApproval(label) };
  }));
  const failed = answer && (answer.state === "failed" || answer.state === "rejected") ? answer : undefined;
  const body = (
    <SharedChatProvider>
      <PendingCard kind="approval" key={card.cardId} title={<ApprovalTitle parsed={parsed} onOpen={onOpenPartner(parsed.partner?.id)} />}
        choices={choices} pending={answer?.state === "sending"}
        {...(answer?.state === "stale" ? { disabledReason: t("card.answeredElsewhere") } : {})}
        error={failed ? <InlineError message={errorMessage(t, failed.error ?? "request_failed")}
          onRetry={failed.state === "failed" ? () => void client.answerCard(chatId, card.cardId, failed.body).catch(() => undefined) : undefined}
          onDismiss={() => client.dismissAnswer(chatId, card.cardId)} /> : undefined}
        onChoose={(choiceId) => void client.answerCard(chatId, card.cardId, { choiceId }).catch(() => undefined)}>
        {parsed.codeText ? <PendingDetail label={t(parsed.connection ? "approvals.dock.arguments" : "approvals.dock.command")} text={parsed.codeText} /> : null}
      </PendingCard>
    </SharedChatProvider>
  );
  return dock ? dock(<div data-card-id={card.cardId}>{body}</div>) : body;
}

/** A decided partner or connector approval as a step of its turn: "Allowed · partner · what it did", opening to what ran. */
export function approvalStep(t: Translate, card: Card): ToolPart {
  const parsed = parseApprovalCard(t, card);
  // An approval nobody answered in time reads as timed out; one withdrawn because the partner's call ended, as stopped.
  const status = card.status === "approved" || card.status === "answered" ? "approved" : card.status === "canceled" ? "canceled" : "rejected";
  const said = [parsed.partner?.name, parsed.reason || parsed.title, parsed.connection].filter(Boolean).join(" · ");
  return {
    id: "card:" + card.cardId, type: "tool", phase: "approval", toolId: "interaction", title: said, status,
    error: card.status === "expired" ? "approval request timed out" : "",
    input: { params: { description: said, ...(parsed.codeText ? { command: parsed.codeText } : {}) } },
    approvalId: card.cardId, approvalStatus: status, approvalReason: said,
    questionId: "", questionStatus: "", questionPrompt: "",
  };
}
