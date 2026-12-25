import { createContext, useContext, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import { Check, ChevronLeft, ChevronRight, X } from "lucide-react";
import { ChatButton as Button, useChatLabels } from "./provider.js";
import { Disclosure } from "./disclosure.js";
export type PendingActionResult = void | Promise<unknown>;
export type QuestionAnswers = Record<string, string | string[]>;
export interface QuestionPage {
  id: string;
  title: string;
  description?: string;
  multiSelect?: boolean;
  secret?: boolean;
  allowCustom?: boolean;
  /** A separate schema field keeps a write-in distinct even if it matches an option value. */
  customId?: string;
  customPlaceholder?: string;
  initial?: string | string[];
  requireSelection?: boolean;
  minSelections?: number;
  maxSelections?: number;
  options: Array<{ value: string; label: string; description?: string }>;
}
/** A decision of an approval or notice card. `allows` marks the choices that let the request go ahead. */
export interface PendingChoice {
  id: string;
  label: string;
  allows?: boolean;
  primary?: boolean;
  disabled?: boolean;
}
/** Where a docked card stands among what waits for the owner; set by the conversation's queue. */
export interface PendingPosition {
  index: number;
  total: number;
  previous(): void;
  next(): void;
}
export const PendingPositionContext = createContext<PendingPosition | null>(null);

function answerPresent(value: string | string[] | undefined): boolean {
  return Array.isArray(value) ? value.length > 0 : Boolean(value?.trim());
}
type Shared = {
  title?: ReactNode;
  disabledReason?: string;
};
type QuestionProps = Shared & {
  kind?: "questions";
  allowSkip?: boolean;
  declineLabel?: string;
  submitLabel?: string;
  onCancel?(): PendingActionResult;
} & ({
  questions: QuestionPage[];
  onAnswer(answer: QuestionAnswers): PendingActionResult;
  onDecline(): PendingActionResult;
} | {
  // A single direct reply has caller-owned delivery and retry. A typed "0" is distinct from selecting option "0".
  questions: [QuestionPage];
  pending: boolean;
  error?: ReactNode;
  onDecline?(): void;
  /** A click on an option is the answer: guided steps that fill the composer. */
  immediate?: boolean;
  onChoose(value: string): void;
  onWrite(text: string): void;
});
/** An approval shows what would run; a notice says what to do elsewhere. Neither has a dismiss: only a named choice ends it. */
type DecisionProps = Shared & {
  kind: "approval" | "notice";
  title: ReactNode;
  children?: ReactNode;
  choices: PendingChoice[];
  onChoose(id: string): PendingActionResult;
  /** Caller-owned delivery: its pending state and error replace the card's own. */
  pending?: boolean;
  error?: ReactNode;
};
export type PendingCardProps = QuestionProps | DecisionProps;

/**
 * The one card for everything that waits for the owner: a one-line header, a body, and a footer whose buttons sit
 * at the bottom right. Questions, forms, approvals, hand-overs and notices differ only in the body.
 */
export function PendingCard(props: PendingCardProps) {
  return props.kind === "approval" || props.kind === "notice" ? <DecisionCard {...props} /> : <QuestionCard {...props as QuestionProps} />;
}

function useResolution(disabled: boolean) {
  const lock = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const run = (resolve: () => PendingActionResult) => {
    if (disabled || lock.current) return;
    lock.current = true;
    setPending(true);
    setError("");
    Promise.resolve()
      .then(resolve)
      .catch((reason: unknown) => {
        lock.current = false;
        setPending(false);
        setError(reason instanceof Error ? reason.message : String(reason));
      });
  };
  return { pending, error, run };
}

function PendingFooter({ error, children }: { error?: ReactNode; children: ReactNode }) {
  return <div className="pending-card-footer">
    {error ? <div className="pending-card-error">{error}</div> : null}
    {children}
  </div>;
}

function PendingShell(props: {
  kind: string;
  title: ReactNode;
  description?: ReactNode;
  nav?: ReactNode;
  onDismiss?: (() => void) | undefined;
  dismissLabel?: string;
  busy: boolean;
  disabled: boolean;
  onEscape?: (() => void) | undefined;
  children?: ReactNode;
  footer?: ReactNode;
  error?: ReactNode;
  disabledReason?: string | undefined;
}) {
  const { t } = useChatLabels();
  const position = useContext(PendingPositionContext);
  return (
    <section
      className={clsx("thread-question-card", props.busy ? "is-resolving" : null)}
      data-kind={props.kind}
      aria-busy={props.busy || undefined}
      onKeyDown={event => {
        if (event.key !== "Escape" || !props.onEscape || event.nativeEvent.isComposing || event.defaultPrevented) return;
        event.preventDefault();
        event.stopPropagation();
        props.onEscape();
      }}
    >
      <div className="thread-question-card-header">
        <div className="thread-question-card-title">
          {props.title}
          {props.description ? <div className="thread-question-card-description">{props.description}</div> : null}
        </div>
        <div className="thread-question-card-nav">
          {props.nav}
          {position && position.total > 1 ? (
            <span className="pending-card-queue" aria-label={t("pending.queueAria")}>
              <button type="button" onClick={position.previous} aria-label={t("pending.previous")}>
                <ChevronLeft size={16} strokeWidth={2.1} />
              </button>
              <span>{position.index + 1} / {position.total}</span>
              <button type="button" onClick={position.next} aria-label={t("pending.next")}>
                <ChevronRight size={16} strokeWidth={2.1} />
              </button>
            </span>
          ) : null}
          {props.onDismiss && !props.disabledReason ? (
            <button type="button" aria-label={props.dismissLabel} title={props.dismissLabel}
              disabled={props.disabled} onClick={props.onDismiss}><X size={16} /></button>
          ) : null}
        </div>
      </div>
      {props.children}
      {props.footer && !props.disabledReason ? (
        <PendingFooter error={props.error}>{props.footer}</PendingFooter>
      ) : props.error}
      {props.disabledReason ? <div className="thread-question-card-expired">{props.disabledReason}</div> : null}
    </section>
  );
}

/** What an approval would run or send: shown whole when it is short, folded under `label` when it is long. */
export function PendingDetail({ text, label }: { text: string; label: string }) {
  if (!text.trim()) return null;
  const body = <pre className="pending-card-code">{text}</pre>;
  return text.length <= 150 && text.split("\n").length <= 5 ? body : <Disclosure summary={label}>{body}</Disclosure>;
}

function ResolutionError({ message }: { message: string }) {
  return message ? <div className="thread-approval-error" role="alert">{message}</div> : null;
}

function DecisionCard(props: DecisionProps) {
  const { t } = useChatLabels();
  const owned = props.pending !== undefined;
  const resolution = useResolution(Boolean(props.disabledReason) || Boolean(props.pending));
  const busy = owned ? Boolean(props.pending) : resolution.pending;
  const disabled = Boolean(props.disabledReason) || busy;
  const allowing = props.kind === "approval" ? props.choices.filter(choice => choice.allows !== false) : [];
  const [scope, setScope] = useState(allowing[0]?.id ?? "");
  const choose = (id: string) => owned ? void props.onChoose(id) : resolution.run(() => props.onChoose(id));
  // One primary decision. An approval offers its scopes (once, this session, always) beside it, not as more buttons.
  const others = props.kind === "approval" ? props.choices.filter(choice => choice.allows === false) : props.choices.filter(choice => !choice.primary);
  const primary = props.kind === "approval" ? allowing.find(choice => choice.id === scope) ?? allowing[0] : props.choices.find(choice => choice.primary);
  const footer = props.choices.length ? <>
    {allowing.length > 1 ? (
      <select className="pending-card-scope" aria-label={t("pending.scope")} value={primary?.id} disabled={disabled}
        onChange={event => setScope(event.target.value)}>
        {allowing.map(choice => <option key={choice.id} value={choice.id}>{choice.label}</option>)}
      </select>
    ) : null}
    {others.map(choice => (
      <Button key={choice.id} disabled={disabled || choice.disabled} onClick={() => choose(choice.id)}>{choice.label}</Button>
    ))}
    {primary ? (
      <Button variant="primary" disabled={disabled || primary.disabled} onClick={() => choose(primary.id)}>
        {busy ? t("activity.submitting") : allowing.length > 1 ? t("pending.allow") : primary.label}
      </Button>
    ) : null}
  </> : null;
  const error = props.error || resolution.error ? <>{props.error}<ResolutionError message={resolution.error} /></> : undefined;
  return (
    <PendingShell kind={props.kind} title={props.title} busy={busy} disabled={disabled} footer={footer}
      disabledReason={props.disabledReason}
      error={error}>
      {props.children ? <div className="pending-card-body">{props.children}</div> : null}
    </PendingShell>
  );
}

function QuestionCard(props: QuestionProps) {
  const { t } = useChatLabels();
  const direct = "onChoose" in props ? props : undefined;
  const questions = props.questions;
  const [pageIndex, setPageIndex] = useState(0);
  const [answers, setAnswers] = useState<QuestionAnswers>(() =>
    Object.fromEntries(questions.filter(q => q.initial !== undefined).map(q => [q.id, q.initial!])),
  );
  const [skippedQuestions, setSkippedQuestions] = useState<Record<string, boolean>>({});
  const [customAnswers, setCustomAnswers] = useState<Record<string, string>>({});
  const page = questions[Math.min(pageIndex, Math.max(questions.length - 1, 0))];
  const options = page?.options ?? [];
  const currentValue = page ? (answers[page.id] ?? "") : "";
  const currentAnswer = Array.isArray(currentValue) ? currentValue.join(", ") : currentValue;
  const optionValues = options.map((option) => option.value || option.label);
  const currentAnswerIsCustom = Boolean(page && currentAnswer && !page.multiSelect && !optionValues.includes(currentAnswer));
  const currentCustomAnswer = page?.customId
    ? String(answers[page.customId] ?? "")
    : page ? (customAnswers[page.id] ?? (currentAnswerIsCustom ? currentAnswer : ""))
    : "";
  const currentSelections = Array.isArray(currentValue) ? currentValue : [];
  const hasMultipleQuestions = questions.length > 1;
  const canGoBack = pageIndex > 0;
  const canGoForward = pageIndex < questions.length - 1;
  const questionIsDone = (question: QuestionPage, nextAnswers = answers, nextSkipped = skippedQuestions) => {
    if (props.allowSkip !== false && nextSkipped[question.id]) return true;
    const value = nextAnswers[question.id];
    const other = question.customId && answerPresent(nextAnswers[question.customId]);
    if (question.multiSelect && question.minSelections !== undefined) {
      return (Array.isArray(value) ? value.length : 0) >= question.minSelections;
    }
    return answerPresent(value) || Boolean(other && !question.requireSelection);
  };
  const firstIncompleteQuestionIndex = (nextAnswers = answers, nextSkipped = skippedQuestions) =>
    questions.findIndex((question) => !questionIsDone(question, nextAnswers, nextSkipped));
  const resolution = useResolution(Boolean(props.disabledReason) || Boolean(direct?.pending));
  const pending = direct?.pending ?? resolution.pending;
  const disabled = Boolean(props.disabledReason) || pending;
  const runResolution = resolution.run;
  const answerCurrentQuestion = (value: string) => {
    if (disabled || !page) return;
    setAnswers((current) => ({ ...current, [page.id]: value }));
    setSkippedQuestions((current) => ({ ...current, [page.id]: false }));
  };
  const finish = (nextAnswers: QuestionAnswers) => {
    if ("onAnswer" in props) runResolution(() => Object.keys(nextAnswers).length ? props.onAnswer(nextAnswers) : props.onDecline());
  };
  const advanceOrSubmit = (nextAnswers: QuestionAnswers) => {
    if (hasMultipleQuestions && canGoForward) {
      setPageIndex((current) => Math.min(questions.length - 1, current + 1));
      return;
    }
    const incompleteIndex = firstIncompleteQuestionIndex(nextAnswers);
    if (hasMultipleQuestions && incompleteIndex >= 0) {
      setPageIndex(incompleteIndex);
      return;
    }
    finish(nextAnswers);
  };
  const chooseOption = (option: { value: string; label: string }) => {
    if (disabled || !page) return;
    const value = option.value || option.label;
    if (direct?.immediate) return direct.onChoose(value);
    if (page.multiSelect) {
      const selected = currentSelections.includes(value);
      const nextSelections = selected ? currentSelections.filter((item) => item !== value) : [...currentSelections, value];
      setAnswers({ ...answers, [page.id]: nextSelections });
      setSkippedQuestions((current) => ({ ...current, [page.id]: false }));
      return;
    }
    setCustomAnswers((current) => ({ ...current, [page.id]: "" }));
    const nextAnswers = { ...answers, [page.id]: value };
    const supplement = page.customId && page.requireSelection;
    if (page.customId && !supplement) delete nextAnswers[page.customId];
    setAnswers(nextAnswers);
    setSkippedQuestions((current) => ({ ...current, [page.id]: false }));
    // Earlier questions move on by themselves; the last one waits for Submit.
    if (!supplement && canGoForward) setPageIndex(pageIndex + 1);
  };
  const skipCurrentQuestion = () => {
    if (disabled || !page) return;
    const nextAnswers = { ...answers };
    delete nextAnswers[page.id];
    if (page.customId) delete nextAnswers[page.customId];
    const nextSkipped = { ...skippedQuestions, [page.id]: true };
    setAnswers(nextAnswers);
    setSkippedQuestions(nextSkipped);
    setCustomAnswers((current) => ({ ...current, [page.id]: "" }));
    if (hasMultipleQuestions && canGoForward) {
      setPageIndex((current) => Math.min(questions.length - 1, current + 1));
      return;
    }
    const incompleteIndex = firstIncompleteQuestionIndex(nextAnswers, nextSkipped);
    if (incompleteIndex >= 0) {
      setPageIndex(incompleteIndex);
      return;
    }
    finish(nextAnswers);
  };
  const written = options.length ? currentCustomAnswer.trim() : "";
  const canMoveOn = page && (questionIsDone(page) || (!page.customId && Boolean(written)));
  const moveOn = () => {
    if (disabled || !page || !canMoveOn) return;
    if (direct) return written || !options.length ? direct.onWrite(written || currentAnswer.trim()) : direct.onChoose(currentAnswer);
    if (page.customId || !written) {
      advanceOrSubmit(answers);
      return;
    }
    const value = page.multiSelect ? [...new Set([...currentSelections, written])] : written;
    const nextAnswers = { ...answers, [page.id]: value };
    setAnswers(nextAnswers);
    setSkippedQuestions((current) => ({ ...current, [page.id]: false }));
    if (page.multiSelect) setCustomAnswers((current) => ({ ...current, [page.id]: "" }));
    advanceOrSubmit(nextAnswers);
  };
  // Skip leaves this question out where each can be left out, and otherwise declines everything that was asked.
  const skipsOne = hasMultipleQuestions && props.allowSkip !== false;
  const decline = props.onDecline;
  const dismiss = props.onCancel ?? decline;
  const resolveDismiss = dismiss ? () => direct ? dismiss() : runResolution(dismiss) : undefined;
  const showsSubmit = !(direct?.immediate && page?.allowCustom === false);
  const footer = decline || showsSubmit ? <>
    {decline ? <Button className="thread-question-skip" disabled={disabled}
      onClick={skipsOne ? skipCurrentQuestion : "onAnswer" in props ? () => runResolution(props.onDecline) : decline}>
      {props.declineLabel ?? (skipsOne || !hasMultipleQuestions ? t("activity.skip") : t("activity.skipAll"))}
    </Button> : null}
    {showsSubmit ? <Button variant="primary" disabled={!canMoveOn || disabled} onClick={moveOn}>
      {pending ? t("activity.submitting") : canGoForward ? t("activity.continue") : props.submitLabel ?? t("activity.submit")}
    </Button> : null}
  </> : null;
  const nav = hasMultipleQuestions ? (
    <span className="pending-card-queue" aria-label={t("activity.questionPaginationAria")}>
      <button type="button" disabled={!canGoBack || disabled}
        onClick={() => setPageIndex((current) => Math.max(0, current - 1))} aria-label={t("activity.prevQuestion")}>
        <ChevronLeft size={16} strokeWidth={2.1} />
      </button>
      <span>{pageIndex + 1} / {questions.length}</span>
      <button type="button" disabled={!canGoForward || disabled}
        onClick={() => setPageIndex((current) => Math.min(questions.length - 1, current + 1))} aria-label={t("activity.nextQuestion")}>
        <ChevronRight size={16} strokeWidth={2.1} />
      </button>
    </span>
  ) : null;
  const showWrite = !(direct?.immediate && page?.allowCustom === false || options.length && page?.allowCustom === false);
  const inlineFooter = Boolean(footer && !props.disabledReason && showWrite && (options.length || page?.secret));
  const error = direct?.error || resolution.error ? <>{direct?.error}<ResolutionError message={resolution.error} /></> : undefined;
  return (
    <PendingShell kind="questions" title={page?.title || props.title} description={page?.description} nav={nav}
      busy={pending} disabled={disabled} disabledReason={props.disabledReason} onEscape={resolveDismiss}
      {...(resolveDismiss && !direct?.immediate ? { onDismiss: resolveDismiss, dismissLabel: t("activity.skipAll") } : {})}
      footer={inlineFooter ? undefined : footer}
      error={inlineFooter ? undefined : error}>
      <div className="thread-question-options">
        {options.map((option, index) => {
          const value = option.value || option.label;
          const selected = page?.multiSelect ? currentSelections.includes(value) : currentAnswer === value;
          return (
            <button
              className={clsx("thread-question-option", selected ? "selected" : null)}
              key={`${option.value}-${index}`}
              type="button"
              aria-pressed={selected}
              title={option.description || undefined}
              disabled={disabled || (!selected && currentSelections.length >= (page?.maxSelections ?? Infinity))}
              onClick={() => chooseOption(option)}
            >
              <span className="thread-question-option-index">{index + 1}</span>
              <span className="thread-question-option-label">{option.label}</span>
              {selected ? <Check className="thread-question-option-check" size={16} aria-hidden="true" /> : null}
            </button>
          );
        })}
      </div>
      {!showWrite ? null : <div className="thread-question-write">
        {options.length && !(page?.customId && page.requireSelection) ? (
          <span className="thread-question-option-index">{options.length + 1}</span>
        ) : null}
        {!options.length && !page?.secret ? (
          <textarea rows={3} value={currentAnswer} disabled={disabled} onChange={(event) => answerCurrentQuestion(event.target.value)}
            aria-label={page?.title || (typeof props.title === "string" ? props.title : undefined)} placeholder={t("activity.answerPlaceholder")} />
        ) : (
          <input
            type={page?.secret ? "password" : "text"}
            autoComplete={page?.secret ? "new-password" : "off"}
            value={options.length ? currentCustomAnswer : currentAnswer}
            disabled={disabled}
            onChange={(event) => {
              const value = event.target.value;
              if (page?.customId) {
                const next = { ...answers, [page.customId]: value };
                if (!value.trim()) delete next[page.customId];
                if (!page.multiSelect && !page.requireSelection && value.trim()) delete next[page.id];
                setAnswers(next);
              } else if (options.length && page) {
                setCustomAnswers((current) => ({ ...current, [page.id]: value }));
                if (value && !page.multiSelect) answerCurrentQuestion("");
              }
              else answerCurrentQuestion(value);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing && canMoveOn) {
                event.preventDefault();
                moveOn();
              }
            }}
            aria-label={page?.title || (typeof props.title === "string" ? props.title : undefined)}
            placeholder={options.length ? page?.customPlaceholder || t("activity.customAnswerPlaceholder") : t("activity.answerPlaceholder")}
          />
        )}
        {inlineFooter ? <PendingFooter error={error}>{footer}</PendingFooter> : null}
      </div>}
    </PendingShell>
  );
}
