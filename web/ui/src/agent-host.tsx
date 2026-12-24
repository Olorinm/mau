import { useRef, useState } from "react";
import { PendingCard, PendingDetail, type QuestionAnswers } from "./pending-card.js";
import { formContent, formFields, questionPages, type FormField } from "./elicitation.js";

const defaultInteractionLabels = {
  expired: "Request is no longer active",
  invalidForm: "Check the highlighted field.",
  details: "Request details",
  schema: "Requested schema",
  native: "Native request",
  json: "JSON response",
  multiple: "Select all that apply",
  unsupportedUrl: "Unsupported URL scheme",
  completed: "I have completed this step",
  submit: "Submit response",
  decline: "Decline",
  cancel: "Cancel request",
  objectRequired: "Form response must be a JSON object",
};

type Json =
  | null
  | boolean
  | number
  | string
  | Json[]
  | { [key: string]: Json | undefined };
/** Structural subset of Agent Host's Interaction; no runtime or Node dependency. */
export interface HostInteraction {
  kind: "approval" | "questions" | "form" | "url" | "native";
  title: string;
  choices?: Array<{
    id: string;
    label: string;
    scope?: string;
    allows?: boolean;
  }>;
  questions?: Array<{
    id: string;
    title: string;
    options?: Array<{ label: string; description?: string }>;
    multiple?: boolean;
    secret?: boolean;
  }>;
  permissions?: unknown;
  schema?: unknown;
  url?: string;
  native: unknown;
}
export type HostInteractionAnswer =
  | { choice: string }
  | { answers: QuestionAnswers }
  | { action: "accept"; content?: { [key: string]: Json | undefined } }
  | { action: "decline" | "cancel" }
  | { native: Json };
/** Convert only answers from a projected form. Host still owns the native protocol. */
export function answerForm(request: HostInteraction, answers: QuestionAnswers, invalid?: string) {
  const fields = request.kind === "form" && formFields(request.schema);
  if (!fields) throw new Error(invalid ?? "Invalid form");
  return { action: "accept" as const, content: formContent(fields, answers, invalid) };
}

export interface HostInteractionProps {
  /** Stable native/remote call identity; changing it resets all local form state. */
  requestId: string;
  request: HostInteraction;
  disabled?: boolean;
  labels?: Partial<typeof defaultInteractionLabels>;
  onReply(answer: HostInteractionAnswer): void | Promise<unknown>;
}
export function AgentInteraction(props: HostInteractionProps) {
  return <InteractionContent key={props.requestId} {...props} />;
}
/** Every Host request is one PendingCard: questions and forms as pages, the rest as a decision with its details. */
function InteractionContent(props: HostInteractionProps) {
  const request = props.request;
  const labels = { ...defaultInteractionLabels, ...props.labels };
  const disabledReason = props.disabled ? labels.expired : undefined;
  if (request.kind === "questions")
    return (
      <PendingCard
        title={request.title}
        disabledReason={disabledReason}
        questions={(request.questions ?? []).map((q) => ({
          ...q,
          multiSelect: q.multiple,
          options: (q.options ?? []).map((option) => ({ ...option, value: option.label })),
        }))}
        onAnswer={(answers) => props.onReply({ answers })}
        onDecline={() => props.onReply({ action: "decline" })}
      />
    );
  if (request.kind === "approval")
    return (
      <PendingCard kind="approval" title={request.title} disabledReason={disabledReason}
        choices={(request.choices ?? []).map((choice) => ({ id: choice.id, label: choice.label, allows: choice.allows !== false }))}
        onChoose={(choice) => props.onReply({ choice })}>
        <PendingDetail label={labels.details} text={JSON.stringify(request.permissions ?? request.native, null, 2)} />
      </PendingCard>
    );
  if (request.kind === "form") {
    const fields = formFields(request.schema);
    if (fields) {
      const questions = questionPages(fields, labels.multiple);
      if (!questions) return <StructuredForm {...props} fields={fields} />;
      return <PendingCard
        title={request.title}
        questions={questions}
        allowSkip={fields.every(field => !field.required)}
        disabledReason={disabledReason}
        declineLabel={fields.some(field => field.required) ? labels.decline : undefined}
        onDecline={() => props.onReply({ action: "decline" })}
        onCancel={() => props.onReply({ action: "cancel" })}
        onAnswer={answers => props.onReply({ action: "accept", content: formContent(fields, answers, labels.invalidForm) })}
      />;
    }
  }
  return <NativeInteraction {...props} />;
}
function StructuredForm({ fields, request, labels: overrides, onReply, disabled }: HostInteractionProps & { fields: FormField[] }) {
  const labels = { ...defaultInteractionLabels, ...overrides };
  const form = useRef<HTMLFormElement>(null);
  return <PendingCard kind="notice" title={request.title} disabledReason={disabled ? labels.expired : undefined}
    choices={[{ id: "decline", label: labels.decline }, { id: "cancel", label: labels.cancel }, { id: "accept", label: labels.submit, primary: true }]}
    onChoose={action => {
      if (action === "decline" || action === "cancel") return onReply({ action });
      if (!form.current?.reportValidity()) throw new Error(labels.invalidForm);
      const data = new FormData(form.current);
      const answers = Object.fromEntries(fields.map(field => {
        const values = data.getAll(field.name).map(String);
        return [field.name, field.multiple ? values : values[0] ?? ""];
      }));
      return onReply({ action: "accept", content: formContent(fields, answers, labels.invalidForm) });
    }}>
    <form className="thread-structured-form" ref={form} onSubmit={event => event.preventDefault()}>
      {fields.map(field => {
        const props = { name: field.name, defaultValue: field.initial, disabled, required: field.required && !field.multiple };
        const options = field.options ?? (field.type === "boolean" ? ["true", "false"].map(value => ({ value, label: value })) : undefined);
        return <label key={field.name}>{field.label}
          {field.description && <small>{field.description}</small>}
          {options ? <select {...props} multiple={field.multiple}>
            {!field.multiple && <option value=""></option>}
            {options.map(option => <option value={option.value} key={option.value}>{option.label}</option>)}
          </select> : <input {...props} type={field.type === "string" ? field.format === "email" ? "email" : "text" : "number"}
            minLength={field.minLength} maxLength={field.maxLength} min={field.minimum} max={field.maximum}
            step={field.type === "integer" ? "1" : "any"} />}
        </label>;
      })}
    </form>
  </PendingCard>;
}
/** Explicit JSON fallback retains forms and unknown native replies without inventing fields. */
function NativeInteraction({ request, onReply, disabled, labels: overrides }: HostInteractionProps) {
  const labels = { ...defaultInteractionLabels, ...overrides };
  const [text, setText] = useState("{}");
  const safeUrl = request.url && /^https?:\/\//i.test(request.url) ? request.url : undefined;
  return (
    <PendingCard kind="notice" title={request.title} disabledReason={disabled ? labels.expired : undefined}
      choices={[
        { id: "decline", label: labels.decline },
        { id: "cancel", label: labels.cancel },
        { id: "accept", label: request.kind === "url" ? labels.completed : labels.submit, primary: true,
          disabled: request.kind === "url" && !safeUrl },
      ]}
      onChoose={(action) => {
        if (action === "decline" || action === "cancel") return onReply({ action });
        if (request.kind === "url") return onReply({ action: "accept" });
        const parsed: Json = JSON.parse(text);
        if (request.kind === "native") return onReply({ native: parsed });
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(labels.objectRequired);
        return onReply({ action: "accept", content: parsed });
      }}>
      {request.kind === "url" ? (
        safeUrl ? <a href={safeUrl} target="_blank" rel="noreferrer noopener">{safeUrl}</a> : <p role="alert">{labels.unsupportedUrl}</p>
      ) : (
        <>
          <PendingDetail label={request.kind === "form" ? labels.schema : labels.native}
            text={JSON.stringify(request.schema ?? request.native, null, 2)} />
          <label>
            {labels.json}
            <textarea className="thread-approval-input" aria-label={labels.json} value={text}
              onChange={(event) => setText(event.target.value)} disabled={disabled} />
          </label>
        </>
      )}
    </PendingCard>
  );
}

export interface HostEvent {
  type: string;
  runId: string;
  text?: string;
}
export interface RunView<E extends HostEvent = HostEvent> {
  runId: string;
  sequence: number;
  text: string;
  reasoning: string;
  events: E[];
}
export function createRunView<E extends HostEvent = HostEvent>(
  runId: string,
): RunView<E> {
  return { runId, sequence: 0, text: "", reasoning: "", events: [] };
}
/** Ordered service-event projection. Native events remain available to product renderers. */
export function appendRunEvent<E extends HostEvent>(
  state: RunView<E>,
  item: { sequence: number; event: E },
): RunView<E> {
  if (item.event.runId !== state.runId) throw new Error("run_event_mismatch");
  if (item.sequence <= state.sequence) return state;
  return {
    ...state,
    sequence: item.sequence,
    events: [...state.events, item.event],
    text:
      item.event.type === "assistant.delta"
        ? state.text + (item.event.text ?? "")
        : item.event.type === "model.response" ? item.event.text ?? state.text : state.text,
    reasoning:
      item.event.type === "reasoning.delta"
        ? state.reasoning + (item.event.text ?? "")
        : state.reasoning,
  };
}

export {timeline as processTimeline} from "./process-plan.js";
export { projectHostMessage, projectHostInteraction, placeHostInteraction } from "./agent-host-message.js";
