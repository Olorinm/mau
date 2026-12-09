import { useRef, useState } from "react";
import clsx from "clsx";
import { ChevronLeft, ChevronRight } from "lucide-react";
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
  options: Array<{ value: string; label: string; description?: string }>;
}
function answerPresent(value: string | string[] | undefined): boolean {
  return Array.isArray(value) ? value.length > 0 : Boolean(value?.trim());
}
export function QuestionForm(props: {
  questions: QuestionPage[];
  title?: string;
  disabledReason?: string;
  allowSkip?: boolean;
  onAnswer(answer: QuestionAnswers): PendingActionResult;
  onDecline(): PendingActionResult;
}) {
  const { t } = useChatLabels();
  const questions = props.questions;
  const [pageIndex, setPageIndex] = useState(0);
  const [answers, setAnswers] = useState<QuestionAnswers>({});
  const [skippedQuestions, setSkippedQuestions] = useState<
    Record<string, boolean>
  >({});
  const [customAnswers, setCustomAnswers] = useState<Record<string, string>>(
    {},
  );
  const [, setCustomAnswerOpen] = useState<
    Record<string, boolean>
  >({});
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
  const currentCustomAnswer = page
    ? (customAnswers[page.id] ?? (currentAnswerIsCustom ? currentAnswer : ""))
    : "";
  const currentSelections = Array.isArray(currentValue) ? currentValue : [];
  const currentAnswered = currentAnswer.trim().length > 0;
  const hasMultipleQuestions = questions.length > 1;
  const canGoBack = pageIndex > 0;
  const canGoForward = pageIndex < questions.length - 1;
  const questionIsDone = (
    question: { id: string },
    nextAnswers = answers,
    nextSkipped = skippedQuestions,
  ) =>
    answerPresent(nextAnswers[question.id]) ||
    Boolean(nextSkipped[question.id]);
  const firstIncompleteQuestionIndex = (
    nextAnswers = answers,
    nextSkipped = skippedQuestions,
  ) =>
    questions.findIndex(
      (question) => !questionIsDone(question, nextAnswers, nextSkipped),
    );
  const disabled = Boolean(props.disabledReason) || resolutionPending;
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
    runResolution(() => props.onAnswer(nextAnswers));
  };
  const submitAnswers = (nextAnswers = answers) => {
    if (disabled) return;
    if (!questions.length) {
      runResolution(() => props.onAnswer({}));
      return;
    }
    const complete = questions.every((question) =>
      questionIsDone(question, nextAnswers),
    );
    if (!complete) return;
    const output = { ...nextAnswers };
    if (page && !options.length) {
      output[page.id] = currentAnswer;
    }
    runResolution(() => props.onAnswer(output));
  };
  const chooseOption = (option: { value: string; label: string }) => {
    if (disabled) return;
    if (!page) return;
    const value = option.value || option.label;
    setCustomAnswerOpen((current) => ({ ...current, [page.id]: false }));
    if (page.multiSelect) {
      const selected = currentSelections.includes(value);
      const nextSelections = selected
        ? currentSelections.filter((item) => item !== value)
        : [...currentSelections, value];
      setAnswers({ ...answers, [page.id]: nextSelections });
      setSkippedQuestions((current) => ({ ...current, [page.id]: false }));
      return;
    }
    const nextAnswers = { ...answers, [page.id]: value };
    setAnswers(nextAnswers);
    setSkippedQuestions((current) => ({ ...current, [page.id]: false }));
    advanceOrSubmit(nextAnswers);
  };
  const submitCustomAnswer = () => {
    if (disabled) return;
    if (!page) return;
    const value = currentCustomAnswer.trim();
    if (!value) return;
    if (page.multiSelect) {
      const nextSelections = currentSelections.includes(value)
        ? currentSelections
        : [...currentSelections, value];
      const nextAnswers = { ...answers, [page.id]: nextSelections };
      setAnswers(nextAnswers);
      setSkippedQuestions((current) => ({ ...current, [page.id]: false }));
      setCustomAnswers((current) => ({ ...current, [page.id]: "" }));
      setCustomAnswerOpen((current) => ({ ...current, [page.id]: false }));
      return;
    }
    const nextAnswers = { ...answers, [page.id]: value };
    setAnswers(nextAnswers);
    setSkippedQuestions((current) => ({ ...current, [page.id]: false }));
    setCustomAnswerOpen((current) => ({ ...current, [page.id]: false }));
    advanceOrSubmit(nextAnswers);
  };
  const skipCurrentQuestion = () => {
    if (disabled) return;
    if (!page) return;
    const nextAnswers = { ...answers };
    delete nextAnswers[page.id];
    const nextSkipped = { ...skippedQuestions, [page.id]: true };
    setAnswers(nextAnswers);
    setSkippedQuestions(nextSkipped);
    setCustomAnswers((current) => ({ ...current, [page.id]: "" }));
    setCustomAnswerOpen((current) => ({ ...current, [page.id]: false }));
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
    runResolution(() => props.onAnswer(nextAnswers));
  };
  // One line takes what the owner writes instead of choosing; nothing has to be opened first. The button beside it
  // moves on with what is written or chosen: to the next question, or to the partner after the last one.
  const written = currentCustomAnswer.trim();
  const moveOn = () => {
    if (disabled || !page) return;
    if (written) { submitCustomAnswer(); if (!page.multiSelect) return; }
    const nextAnswers = written && page.multiSelect
      ? { ...answers, [page.id]: currentSelections.includes(written) ? currentSelections : [...currentSelections, written] }
      : answers;
    if (hasMultipleQuestions && canGoForward) { setPageIndex((current) => Math.min(questions.length - 1, current + 1)); return; }
    submitAnswers(nextAnswers);
  };
  const canMoveOn = Boolean(written) || currentAnswered;
  const writeIn = (value: string) => {
    if (!page) return;
    if (options.length) setCustomAnswers((current) => ({ ...current, [page.id]: value }));
    else answerCurrentQuestion(value);
  };
  // Skip leaves this question out where each can be left out, and otherwise declines everything that was asked.
  const skipsOne = hasMultipleQuestions && props.allowSkip !== false;
  const actions = props.disabledReason ? null : (
    <span className="thread-question-actions">
      <button
        type="button"
        className="thread-question-skip"
        disabled={disabled}
        onClick={skipsOne ? skipCurrentQuestion : () => runResolution(props.onDecline)}
      >
        {skipsOne || !hasMultipleQuestions ? t("activity.skip") : t("activity.skipAll")}
      </button>
      <Button variant="primary" disabled={!canMoveOn || disabled} onClick={moveOn}>
        {resolutionPending ? t("activity.submitting") : canGoForward ? t("activity.continue") : t("activity.submit")}
      </Button>
    </span>
  );
  return (
    <section
      className={clsx(
        "thread-question-card",
        resolutionPending ? "is-resolving" : null,
      )}
      aria-busy={resolutionPending || undefined}
    >
      <div className="thread-question-card-header">
        <div className="thread-question-card-title">
          {page?.title || props.title}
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
        </div>
      </div>
      <div className="thread-question-options">
        {options.map((option, index) => {
          const value = option.value || option.label;
          const selected = page?.multiSelect
            ? currentSelections.includes(value)
            : currentAnswer === option.value || currentAnswer === option.label;
          return (
            <button
              className={clsx("thread-question-option", selected ? "selected" : null)}
              key={`${option.value}-${index}`}
              type="button"
              aria-pressed={page?.multiSelect ? selected : undefined}
              title={option.description || undefined}
              disabled={disabled}
              onClick={() => chooseOption(option)}
            >
              <span className="thread-question-option-index">{index + 1}</span>
              <span className="thread-question-option-label">{option.label}</span>
            </button>
          );
        })}
        <div className="thread-question-write">
          {options.length && page?.allowCustom !== false ? (
            <span className="thread-question-option-index">{options.length + 1}</span>
          ) : null}
          {options.length && page?.allowCustom === false ? <span className="thread-question-write-rest" /> : (
            <input
              type={page?.secret ? "password" : "text"}
              autoComplete={page?.secret ? "new-password" : "off"}
              value={options.length ? currentCustomAnswer : currentAnswer}
              disabled={disabled}
              onChange={(event) => writeIn(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.nativeEvent.isComposing && canMoveOn) {
                  event.preventDefault();
                  moveOn();
                }
              }}
              aria-label={page?.title || props.title}
              placeholder={options.length ? t("activity.customAnswerPlaceholder") : t("activity.answerPlaceholder")}
            />
          )}
          {actions}
        </div>
      </div>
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
