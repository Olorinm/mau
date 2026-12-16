// Extracted from web/src/components/rooms/room-composer.tsx at 8b365ed. See source-manifest.json for boundary changes.
import {
  useLayoutEffect,
  useRef,
  type ReactNode,
  type ChangeEvent,
  type ClipboardEvent as ReactClipboardEvent,
  type KeyboardEvent,
  type RefObject,
} from "react";
import {
  ChevronsDownUp, Clock, Globe, Image as ImageIcon, Lightbulb, ListChecks,
  MessageCircleQuestion, Network, Rocket, Square, SquarePen,
  Terminal, Timer, Trash2, X, type LucideIcon,
} from "lucide-react";
import type { AttachmentView } from "./view-model";
import { useI18n } from "./i18n";
import {
  attachmentIcon,
  attachmentImagePreviewUrl,
  formatAttachmentMeta,
} from "./view-model";
import { ProductIcon, ThreadIcon } from "../../app/index";
import { MotionPopover } from "../ui/popover";
import { Tooltip } from "../../app/index";

export type MentionOption =
  | {
      id: "all";
      kind: "all";
      label: string;
      detail: string;
    }
  | {
      id: string;
      kind: "member";
      label: string;
      avatar?: ReactNode;
    };

export interface CommandOption {
  id: string;
  name: string;
  description?: string;
}

export function RoomComposer(props: {
  inputRef: RefObject<HTMLTextAreaElement | null>;
  autoFocus?: boolean;
  fileInputRef: RefObject<HTMLInputElement | null>;
  roomTitle: string;
  onPreviewClip?: (id: string) => void;
  footerMeter?: ReactNode;
  draft: string;
  attachments: AttachmentView[];
  replyPreview?: { senderName?: string; text: string; attachments?: ReactNode };
  placeholder?: string;
  disabled?: boolean;
  attachmentsEnabled?: boolean;
  mentionsEnabled?: boolean;
  canSend: boolean;
  mentionOpen: boolean;
  mentionOptions: MentionOption[];
  activeMentionIndex: number;
  onDraftChange(value: string, cursor: number): void;
  onAttachmentInputChange(event: ChangeEvent<HTMLInputElement>): void;
  onOpenAttachmentPicker(): void;
  onRemoveAttachment(attachmentId: string): void;
  onCancelReply(): void;
  onPaste(event: ReactClipboardEvent<HTMLTextAreaElement>): void;
  onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): void;
  onCompositionStart(): void;
  onCompositionEnd(): void;
  onOpenMention(): void;
  onMentionOpenChange(open: boolean): void;
  onSelectMention(option: MentionOption): void;
  onHoverMention(index: number): void;
  /** Slash commands: listed while the draft is "/" plus part of a name. */
  selectedCommand?: string;
  onRemoveCommand?(): void;
  commandOpen?: boolean;
  commandOptions?: CommandOption[];
  activeCommandIndex?: number;
  onSelectCommand?(id: string): void;
  onHoverCommand?(index: number): void;
  onCommandOpenChange?(open: boolean): void;
  /** While a reply runs, an empty draft turns the send button into stop. */
  running?: boolean;
  onStop?(): void;
  onSend(): void;
}) {
  const { t } = useI18n();
  const composerRef = useRef<HTMLDivElement | null>(null);
  function handleChange(event: ChangeEvent<HTMLTextAreaElement>) {
    props.onDraftChange(event.target.value, event.target.selectionStart);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Escape" && props.replyPreview && !props.mentionOpen) {
      event.preventDefault();
      props.onCancelReply();
      return;
    }
    props.onKeyDown(event);
  }

  return (
    <section
      className="room-composer"
      aria-label={
        props.placeholder ?? t("rooms.sendTo", { name: props.roomTitle })
      }
    >
      <div
        ref={composerRef}
        className="opengrove-composer room-composer-og"
        data-sending="false"
        data-skill="false"
      >
        <MotionPopover
          open={props.mentionOpen}
          onOpenChange={props.onMentionOpenChange}
          anchorRef={composerRef}
          side="top"
          sideOffset={4}
          align="start"
          className="rooms-mention-menu"
          role="listbox"
          ariaLabel={t("rooms.mentionMenuLabel")}
          onOpenAutoFocus={(event) => event.preventDefault()}
          onFocusOutside={(event) => event.preventDefault()}
          onInteractOutside={(event) => {
            const target = event.target;
            if (
              target instanceof Node &&
              composerRef.current?.contains(target)
            ) {
              event.preventDefault();
            }
          }}
        >
          <MentionMenuContent
            options={props.mentionOptions}
            activeIndex={props.activeMentionIndex}
            onSelect={props.onSelectMention}
            onHover={props.onHoverMention}
          />
        </MotionPopover>
        <MotionPopover
          open={!!props.commandOpen}
          onOpenChange={(open) => props.onCommandOpenChange?.(open)}
          anchorRef={composerRef}
          side="top"
          sideOffset={4}
          align="start"
          className="rooms-mention-menu rooms-command-menu"
          role="listbox"
          ariaLabel={t("chat.slashCommands")}
          onOpenAutoFocus={(event) => event.preventDefault()}
          onFocusOutside={(event) => event.preventDefault()}
          onInteractOutside={(event) => {
            const target = event.target;
            if (
              target instanceof Node &&
              composerRef.current?.contains(target)
            ) {
              event.preventDefault();
            }
          }}
        >
          <CommandMenuContent
            options={props.commandOptions ?? []}
            activeIndex={props.activeCommandIndex ?? 0}
            onSelect={(id) => props.onSelectCommand?.(id)}
            onHover={(index) => props.onHoverCommand?.(index)}
          />
        </MotionPopover>
        {props.replyPreview ? (
          <div className="room-composer-reply">
            {props.replyPreview.attachments}
            <div className="room-composer-reply-copy">
              <strong>
                {t("rooms.replyingTo", {
                  name: props.replyPreview.senderName ?? "",
                })}
              </strong>
              <span title={props.replyPreview.text}>
                {props.replyPreview.text}
              </span>
            </div>
            <Tooltip content={t("rooms.cancelReply")}>
              <button
                className="room-composer-reply-close"
                type="button"
                onClick={props.onCancelReply}
                aria-label={t("rooms.cancelReply")}
              >
                <ProductIcon name="close" size={13} />
              </button>
            </Tooltip>
          </div>
        ) : null}
        {props.attachments.length ? (
          <RoomAttachmentBar
            attachments={props.attachments}
            onPreviewClip={props.onPreviewClip}
            onRemoveAttachment={props.onRemoveAttachment}
          />
        ) : null}
        <div className="opengrove-question-line" data-skill="false">
          {props.selectedCommand ? (
            <button
              type="button"
              className="rooms-command-prefix"
              disabled={props.disabled}
              aria-label={t("composer.removeCommand", { name: props.selectedCommand })}
              title={t("composer.removeCommand", { name: props.selectedCommand })}
              onMouseDown={(event) => event.preventDefault()}
              onClick={props.onRemoveCommand}
            >
              <CommandIcon name={props.selectedCommand} />
              <X size={15} aria-hidden="true" />
              <strong>{props.selectedCommand}</strong>
            </button>
          ) : null}
          <textarea
            ref={props.inputRef}
            autoFocus={props.autoFocus}
            className="opengrove-question"
            rows={1}
            value={props.draft}
            disabled={props.disabled}
            // On macOS WebKit an empty placeholder can hide the native caret until the first keystroke.
            placeholder={props.selectedCommand ? " " :
              props.placeholder ?? t("rooms.sendTo", { name: props.roomTitle })
            }
            aria-label={
              props.placeholder ?? t("rooms.sendTo", { name: props.roomTitle })
            }
            aria-expanded={props.mentionOpen || !!props.commandOpen}
            aria-haspopup="listbox"
            spellCheck={false}
            onChange={handleChange}
            onPaste={props.onPaste}
            onKeyDown={handleKeyDown}
            onCompositionStart={props.onCompositionStart}
            onCompositionEnd={props.onCompositionEnd}
          />
        </div>
        <div className="opengrove-composer-footer">
          <div className="opengrove-composer-footer-left">
            <input
              ref={props.fileInputRef}
              className="opengrove-file-input"
              type="file"
              multiple
              onChange={props.onAttachmentInputChange}
            />
            <Tooltip content={t("rooms.mentionMember")}>
              <button
                className="opengrove-action opengrove-composer-at"
                type="button"
                onClick={props.onOpenMention}
                disabled={props.disabled || props.mentionsEnabled === false}
                aria-label={t("rooms.mentionMember")}
              >
                <ProductIcon name="mention" size={18} />
              </button>
            </Tooltip>
            <Tooltip content={t("rooms.uploadAttachment")}>
              <button
                className="opengrove-action opengrove-composer-plus"
                type="button"
                onClick={props.onOpenAttachmentPicker}
                disabled={props.disabled || props.attachmentsEnabled === false}
                aria-label={t("rooms.uploadAttachment")}
              >
                <ProductIcon name="add" size={20} />
              </button>
            </Tooltip>
          </div>
          <div className="opengrove-composer-footer-right">
            {props.footerMeter}
            {props.running && !props.canSend ? (
              <Tooltip content={t("composer.stop")}>
                <button
                  className="opengrove-action opengrove-primary opengrove-send"
                  type="button"
                  data-running="true"
                  onClick={props.onStop}
                  disabled={!props.onStop}
                  aria-label={t("composer.stop")}
                >
                  <Square size={13} fill="currentColor" strokeWidth={0} />
                </button>
              </Tooltip>
            ) : (
              <Tooltip content={t("composer.send")}>
                <button
                  className="opengrove-action opengrove-primary opengrove-send"
                  type="button"
                  onClick={props.onSend}
                  disabled={!props.canSend}
                  aria-label={t("composer.send")}
                >
                  <ProductIcon name="send" size={17} />
                </button>
              </Tooltip>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}

function RoomAttachmentBar(props: {
  onPreviewClip?: (id: string) => void;
  attachments: AttachmentView[];
  onRemoveAttachment(attachmentId: string): void;
}) {
  const { t } = useI18n();
  return (
    <div className="attachment-bar room-attachment-bar">
      {props.attachments.map((attachment) => {
        const Icon = attachmentIcon(attachment);
        const preview = !!props.onPreviewClip && attachment.kind === "text" && attachment.id.startsWith("clip:");
        if (attachment.kind === "image" || preview) {
          const previewUrl = attachmentImagePreviewUrl(attachment);
          return (
            <div
              className="opengrove-attachment"
              key={attachment.id}
              data-kind={attachment.kind}
              data-clip={props.onPreviewClip ? true : undefined}
              aria-label={attachment.name}
            >
              {preview ? <Tooltip content={attachment.description ?? attachment.name}>
                <button type="button" className="mau-clip-view" aria-label={attachment.name} onClick={()=>props.onPreviewClip?.(attachment.id)}>
                  <Icon size={17} /><span>{attachment.name}<small>{attachment.description?.split(" · ")[0]}</small></span>
                </button>
              </Tooltip> : previewUrl ? (
                <img
                  className="opengrove-attachment-thumb"
                  src={previewUrl}
                  alt=""
                />
              ) : (
                <span
                  className="opengrove-attachment-image-fallback"
                  aria-hidden="true"
                >
                  <ImageIcon size={18} />
                </span>
              )}
              <Tooltip
                content={t("composer.removeAttachment", {
                  name: attachment.name,
                })}
              >
                <button
                  className="opengrove-action opengrove-icon opengrove-attachment-remove"
                  type="button"
                  onClick={() => props.onRemoveAttachment(attachment.id)}
                  aria-label={t("composer.removeAttachment", {
                    name: attachment.name,
                  })}
                >
                  <ProductIcon name="close" size={12} />
                </button>
              </Tooltip>
            </div>
          );
        }
        return (
          <div
            className="opengrove-attachment"
            key={attachment.id}
            data-kind={attachment.kind}
          >
            <span className="opengrove-attachment-icon" aria-hidden="true">
              <Icon size={22} />
            </span>
            <span className="opengrove-attachment-name" title={attachment.name}>
              {attachment.name}
            </span>
            <span className="opengrove-attachment-meta">
              {formatAttachmentMeta(attachment)}
            </span>
            <Tooltip
              content={t("composer.removeAttachment", {
                name: attachment.name,
              })}
            >
              <button
                className="opengrove-action opengrove-icon opengrove-attachment-remove"
                type="button"
                onClick={() => props.onRemoveAttachment(attachment.id)}
                aria-label={t("composer.removeAttachment", {
                  name: attachment.name,
                })}
              >
                <ProductIcon name="close" size={12} />
              </button>
            </Tooltip>
          </div>
        );
      })}
    </div>
  );
}

const commandIcons = new Map<string, LucideIcon | typeof ThreadIcon>([
  ["new", SquarePen], ["thread", ThreadIcon], ["clear", Trash2],
  ["goal", Timer], ["compact", ChevronsDownUp], ["schedule", Clock],
  ["browser", Globe], ["plan", ListChecks], ["grill-me", MessageCircleQuestion],
  ["teamwork", Network], ["learn", Lightbulb], ["boost", Rocket],
]);

function CommandIcon({ name }: { name: string }) {
  const Icon = commandIcons.get(name.toLowerCase()) ?? Terminal;
  return <Icon size={15} strokeWidth={1.7} aria-hidden="true" />;
}

function CommandMenuContent(props: {
  options: CommandOption[];
  activeIndex: number;
  onSelect(id: string): void;
  onHover(index: number): void;
}) {
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  useLayoutEffect(() => {
    optionRefs.current[props.activeIndex]?.scrollIntoView({
      block: "nearest",
      inline: "nearest",
    });
  }, [props.activeIndex, props.options.length]);
  return (
    <div className="rooms-mention-list">
      {props.options.map((option, index) => (
        <button
          key={option.id}
          ref={(element) => {
            optionRefs.current[index] = element;
          }}
          className="rooms-command-option"
          aria-label={"/" + option.name}
          title={option.description}
          data-active={props.activeIndex === index ? "true" : "false"}
          type="button"
          role="option"
          aria-selected={props.activeIndex === index}
          onMouseEnter={() => props.onHover(index)}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => props.onSelect(option.id)}
        >
          <CommandIcon name={option.name} />
          <strong>{option.name}</strong>
          {option.description ? <small>{option.description}</small> : null}
        </button>
      ))}
    </div>
  );
}

function MentionMenuContent(props: {
  options: MentionOption[];
  activeIndex: number;
  onSelect(option: MentionOption): void;
  onHover(index: number): void;
}) {
  const { t } = useI18n();
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const allOption = props.options.find(
    (option): option is Extract<MentionOption, { kind: "all" }> =>
      option.kind === "all",
  );
  const allIndex = allOption ? props.options.indexOf(allOption) : -1;
  const memberOptions = props.options
    .map((option, index) => ({ option, index }))
    .filter(
      (
        item,
      ): item is {
        option: Extract<MentionOption, { kind: "member" }>;
        index: number;
      } => item.option.kind === "member",
    );

  useLayoutEffect(() => {
    if (props.activeIndex < 0 || props.activeIndex >= props.options.length)
      return;
    optionRefs.current[props.activeIndex]?.scrollIntoView({
      block: "nearest",
      inline: "nearest",
    });
  }, [props.activeIndex, props.options.length]);

  return (
    <>
      {allOption ? (
        <button
          ref={(element) => {
            optionRefs.current[allIndex] = element;
          }}
          className="rooms-mention-option all"
          data-active={props.activeIndex === allIndex ? "true" : "false"}
          type="button"
          role="option"
          aria-selected={props.activeIndex === allIndex}
          onMouseEnter={() => props.onHover(allIndex)}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => props.onSelect(allOption)}
        >
          <span className="rooms-mention-all-icon" aria-hidden="true">
            <ProductIcon name="mention" size={22} />
          </span>
          <span>
            <strong>{t("mountedApp.mentionAll")}</strong>
            <small>{allOption.detail}</small>
          </span>
        </button>
      ) : null}
      <div className="rooms-mention-section-title">
        {t("rooms.mentionSectionMembers")}
      </div>
      <div className="rooms-mention-list">
        {memberOptions.map(({ option, index }) => {
          return (
            <button
              key={option.id}
              ref={(element) => {
                optionRefs.current[index] = element;
              }}
              className="rooms-mention-option"
              data-active={props.activeIndex === index ? "true" : "false"}
              type="button"
              role="option"
              aria-selected={props.activeIndex === index}
              onMouseEnter={() => props.onHover(index)}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => props.onSelect(option)}
            >
              {option.avatar}
              <span>
                <strong>{option.label}</strong>
              </span>
            </button>
          );
        })}
        {memberOptions.length === 0 ? (
          <div className="rooms-mention-empty">
            {t("rooms.noMatchingMembers")}
          </div>
        ) : null}
      </div>
    </>
  );
}
