import { useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import { Check, ChevronLeft, ChevronRight, X } from "lucide-react";
import { ChatButton as Button, useChatLabels } from "./provider.js";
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
function answerPresent(value: string | string[] | undefined): boolean {
  return Array.isArray(value) ? value.length > 0 : Boolean(value?.trim());
}
type QuestionFormProps = {
  title?: string;
  disabledReason?: string;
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
  immediate?: boolean;
  onChoose(value: string): void;
  onWrite(text: string): void;
});
export function QuestionForm(props: QuestionFormProps) {
  const { t } = useChatLabels();
  const direct = "onChoose" in props ? props : undefined;
  const questions = props.questions;
  const [pageIndex, setPageIndex] = useState(0);
  const [answers, setAnswers] = useState<QuestionAnswers>(() =>
    Object.fromEntries(questions.filter(q => q.initial !== undefined).map(q => [q.id, q.initial!])),
  );
  const [skippedQuestions, setSkippedQuestions] = useState<
    Record<string, boolean>
  >({});
  const [customAnswers, setCustomAnswers] = useState<Record<string, string>>(
    {},
  );
  const [resolutionPending, setResolutionPending] = useState(false);
  const page =
    questions[Math.min(pageIndex, Math.max(questions.length - 1, 0))];
  const options = page?.options ?? [];
  const currentValue = page ? (answers[page.id] ?? "") : "";
  const currentAnswer = Array.isArray(currentValue)
    ? currentValue.join(", ")
    : currentValue;
  const optionValues = options.map((option) => option.value || option.label);
  const currentAnswerIsCustom = Boolean(
    page &&
      currentAnswer &&
      !page.multiSelect &&
      !optionValues.includes(currentAnswer),
  );
  const currentCustomAnswer = page?.customId
    ? String(answers[page.customId] ?? "")
    : page ? (customAnswers[page.id] ?? (currentAnswerIsCustom ? currentAnswer : ""))
    : "";
  const currentSelections = Array.isArray(currentValue) ? currentValue : [];
  const hasMultipleQuestions = questions.length > 1;
  const canGoBack = pageIndex > 0;
  const canGoForward = pageIndex < questions.length - 1;
  const questionIsDone = (
    question: QuestionPage,
    nextAnswers = answers,
    nextSkipped = skippedQuestions,
  ) => {
    if (props.allowSkip !== false && nextSkipped[question.id]) return true;
    const value = nextAnswers[question.id];
    const other = question.customId && answerPresent(nextAnswers[question.customId]);
    if (question.multiSelect && question.minSelections !== undefined) {
      return (Array.isArray(value) ? value.length : 0) >= question.minSelections;
    }
    return answerPresent(value) || Boolean(other && !question.requireSelection);
  };
  const firstIncompleteQuestionIndex = (
    nextAnswers = answers,
    nextSkipped = skippedQuestions,
  ) =>
    questions.findIndex(
      (question) => !questionIsDone(question, nextAnswers, nextSkipped),
    );
  const pending = direct?.pending ?? resolutionPending;
  const disabled = Boolean(props.disabledReason) || pending;
  const resolutionLock = useRef(false);
  const [resolutionError, setResolutionError] = useState("");
  const runResolution = (resolve: () => PendingActionResult) => {
    if (disabled || resolutionLock.current) return;
    resolutionLock.current = true;
    setResolutionPending(true);
    setResolutionError("");
    Promise.resolve()
      .then(resolve)
      .catch((error: unknown) => {
        resolutionLock.current = false;
        setResolutionPending(false);
        setResolutionError(
          error instanceof Error ? error.message : String(error),
        );
      });
  };
  const answerCurrentQuestion = (value: string) => {
    if (disabled) return;
    if (!page) return;
    setAnswers((current) => ({ ...current, [page.id]: value }));
    setSkippedQuestions((current) => ({ ...current, [page.id]: false }));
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
    if ("onAnswer" in props) runResolution(() => Object.keys(nextAnswers).length ? props.onAnswer(nextAnswers) : props.onDecline());
  };
  const chooseOption = (option: { value: string; label: string }) => {
    if (disabled) return;
    if (!page) return;
    const value = option.value || option.label;
    if (direct?.immediate) return direct.onChoose(value);
    if (page.multiSelect) {
      const selected = currentSelections.includes(value);
      const nextSelections = selected
        ? currentSelections.filter((item) => item !== value)
        : [...currentSelections, value];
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
    if (!supplement && canGoForward) setPageIndex(pageIndex + 1);
  };
  const skipCurrentQuestion = () => {
    if (disabled) return;
    if (!page) return;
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
    const incompleteIndex = firstIncompleteQuestionIndex(
      nextAnswers,
      nextSkipped,
    );
    if (incompleteIndex >= 0) {
      setPageIndex(incompleteIndex);
      return;
    }
    if ("onAnswer" in props) runResolution(() => Object.keys(nextAnswers).length ? props.onAnswer(nextAnswers) : props.onDecline());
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
  const actions = props.disabledReason ? null : (
    <span className="thread-question-actions">
      {decline ? <button
        type="button"
        className="thread-question-skip"
        disabled={disabled}
        onClick={skipsOne ? skipCurrentQuestion : "onAnswer" in props ? () => runResolution(props.onDecline) : decline}
      >
        {props.declineLabel ?? (skipsOne || !hasMultipleQuestions ? t("activity.skip") : t("activity.skipAll"))}
      </button> : null}
      {direct?.immediate && page?.allowCustom === false ? null : <Button variant="primary" disabled={!canMoveOn || disabled} onClick={moveOn}>
        {pending ? t("activity.submitting") : canGoForward ? t("activity.continue") : props.submitLabel ?? t("activity.submit")}
      </Button>}
    </span>
  );
  return (
    <section
      className={clsx(
        "thread-question-card",
        pending ? "is-resolving" : null,
      )}
      aria-busy={pending || undefined}
      onKeyDown={event => {
        if (event.key !== "Escape" || !dismiss || event.nativeEvent.isComposing || event.defaultPrevented) return;
        event.preventDefault();
        event.stopPropagation();
        if (direct) dismiss(); else runResolution(dismiss);
      }}
    >
      <div className="thread-question-card-header">
        <div className="thread-question-card-title">
          {page?.title || props.title}
          {page?.description && <div className="thread-question-card-description">{page.description}</div>}
        </div>
        <div className="thread-question-card-nav" aria-label={t("activity.questionPaginationAria")}>
          {hasMultipleQuestions ? (
            <>
              <button
                type="button"
                disabled={!canGoBack || disabled}
                onClick={() => setPageIndex((current) => Math.max(0, current - 1))}
                aria-label={t("activity.prevQuestion")}
              >
                <ChevronLeft size={16} strokeWidth={2.1} />
              </button>
              <span>
                {pageIndex + 1} / {questions.length}
              </span>
              <button
                type="button"
                disabled={!canGoForward || disabled}
                onClick={() => setPageIndex((current) => Math.min(questions.length - 1, current + 1))}
                aria-label={t("activity.nextQuestion")}
              >
                <ChevronRight size={16} strokeWidth={2.1} />
              </button>
            </>
          ) : null}
          {dismiss && !props.disabledReason && !direct?.immediate ? (
            <button type="button" aria-label={t("activity.skipAll")} title={t("activity.skipAll")}
              disabled={disabled} onClick={() => direct ? dismiss() : runResolution(dismiss)}><X size={16} /></button>
          ) : null}
        </div>
      </div>
      <div className="thread-question-options">
        {options.map((option, index) => {
          const value = option.value || option.label;
          const selected = page?.multiSelect
            ? currentSelections.includes(value)
            : currentAnswer === value;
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
      {direct?.immediate && !decline && page?.allowCustom === false ? null : <div className="thread-question-write">
        {options.length && page?.allowCustom !== false && !(page?.customId && page.requireSelection) ? (
          <span className="thread-question-option-index">{options.length + 1}</span>
        ) : null}
        {options.length && page?.allowCustom === false ? <span className="thread-question-write-rest" /> : !options.length && !page?.secret ? (
          <textarea rows={3} value={currentAnswer} disabled={disabled} onChange={(event) => answerCurrentQuestion(event.target.value)}
            aria-label={page?.title || props.title} placeholder={t("activity.answerPlaceholder")} />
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
            aria-label={page?.title || props.title}
            placeholder={options.length ? page?.customPlaceholder || t("activity.customAnswerPlaceholder") : t("activity.answerPlaceholder")}
          />
        )}
        {actions}
      </div>}
      {direct?.error}
      {resolutionError ? (
        <div className="thread-approval-error" role="alert">
          {resolutionError}
        </div>
      ) : null}
      {props.disabledReason ? (
        <div className="thread-question-card-expired">
          {props.disabledReason}
        </div>
      ) : null}
    </section>
  );
}
