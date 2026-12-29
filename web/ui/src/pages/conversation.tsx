import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import type { ChatComposer } from "../index";
import { useRoomComposerKeyboard } from "./presentation/use-room-composer-keyboard";
import { RoomChatSurface } from "./presentation/room-chat-surface";
import { RoomMessageStream } from "./presentation/room-message-stream";
import type { MentionOption } from "./presentation/room-composer";
import type { MenuAction } from "./shell";

/** Display values, with no account, transport or kernel event schema. */
export interface MessageView {
  id: string;
  role: string;
  title?: ReactNode;
  avatar?: ReactNode;
  subtitle?: ReactNode;
  status?: ReactNode;
  state?: string;
  content?: ReactNode;
  /** Complete assistant body with its own bubbles (for example RunMessage). */
  body?: ReactNode;
  activity?: ReactNode;
  attachments?: ReactNode;
  actions?: ReactNode;
  menuActions?: readonly MenuAction[];
  dateLabel?: ReactNode;
  dateKey?: string;
  copyText?: string;
  /** Follows a message from the same sender: no avatar or author line, a tighter gap. */
  continued?: boolean;
  reply?: { senderName?: string; text: string };
  onAuthorClick?(): void;
  onMention?(): void;
  segments?: readonly { id: string; text: string }[];
  deletePending?: boolean;
  onReply?(segment: { id: string; text: string }): void;
  onDelete?(): void;
  onDownload?(): void;
  downloadPending?: boolean;
}
export interface ComposerAttachment {
  id: string;
  name: string;
  kind?: "image" | "text" | "file";
  previewUrl?: string;
  detail?: string;
  onRemove(): void;
}
export interface ComposerMention {
  id: string;
  label: string;
  /** "all" is the room-wide mention (@all) offered in groups, as in OpenGrove rooms. */
  kind?: "member" | "all";
  avatar?: ReactNode;
  detail?: ReactNode;
  onSelect(): void;
}
/** A slash command offered when the draft is "/" followed by part of its name. */
export interface ComposerCommand {
  id: string;
  /** Typed after "/", for example "new". */
  name: string;
  description?: string;
  /** Only local commands intercept submission. Native commands go to the partner as plain text. */
  onSubmit?(args: string): void;
}
export type ConversationComposer = Omit<ComponentProps<typeof ChatComposer>, "attachments"> & {
  sendDisabled?: boolean;
  footerMeter?: ReactNode;
  onPreviewClip?(id: string): void;
  onLongText?(text: string): void;
  onAttachmentClick?(): void;
  onFiles?(files: File[]): void;
  attachments?: readonly ComposerAttachment[];
  mentions?: readonly ComposerMention[];
  onMentionClick?(): void;
  commands?: readonly ComposerCommand[];
  reply?: { title: string; text: string; attachments?: ReactNode; onCancel(): void };
};

/** State adapter for the extracted room components. It contains no alternative page markup. */
export function Conversation({
  header,
  messages,
  dock,
  replacement,
  composer,
  empty,
  notice,
  trailing,
  conversationId,
  onReachStart,
  onScrollSample,
}: {
  conversationId?: string;
  header?: ReactNode;
  messages: readonly MessageView[];
  dock?: ReactNode;
  replacement?: ReactNode;
  composer: ConversationComposer;
  empty?: ReactNode;
  notice?: ReactNode;
  trailing?: ReactNode;
  /**
   * There is more before the first message: called when the reader comes near the top, and again once what it
   * loaded is shown. Left out when the conversation begins with its first message.
   */
  onReachStart?(): unknown;
  onScrollSample?(stream: HTMLElement, source: "commit" | "resize" | "scroll", from: number, to: number,
    end: number, atEnd: boolean, moved: number): void;
}) {
  const input = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const stream = useRef<HTMLElement>(null);
  const [mentionOpen, setMentionOpen] = useState(false);
  const [activeMention, setActiveMention] = useState(0);
  const mentions: MentionOption[] = (composer.mentions ?? []).map((item) =>
    item.kind === "all"
      ? { id: "all", kind: "all", label: item.label, detail: typeof item.detail === "string" ? item.detail : "" }
      : { id: item.id, kind: "member", label: item.label, avatar: item.avatar },
  );
  // "/" plus part of a name lists the matching commands; Escape hides the list until the draft changes.
  const [hiddenFor, setHiddenFor] = useState<string>();
  const [activeCommand, setActiveCommand] = useState(0);
  // Keep "/name args" in the per-chat draft, but show a removable name before the editable text.
  const available = composer.commands ?? [];
  const slash = /^\/(\S*)(?: ([\s\S]*))?$/.exec(composer.value);
  const query = slash?.[1]?.toLowerCase() ?? "";
  const args = slash?.[2];
  const exact = query ? available.find(item => item.name.toLowerCase() === query) : undefined;
  const selected = args !== undefined ? exact : undefined;
  const draft = selected ? args ?? "" : composer.value;
  const commands = slash && args === undefined
    ? available.filter(item => item.name.toLowerCase().startsWith(query))
    : [];
  const commandOpen = commands.length > 0 && hiddenFor !== composer.value;
  const commandUsed = useRef(false);
  useEffect(() => {
    if (!commandOpen) return;
    return () => {
      window.dispatchEvent(new CustomEvent("mau:surface-close", {detail:{ action:"slash_menu_close", used:commandUsed.current }}));
      commandUsed.current = false;
    };
  }, [commandOpen]);
  const selectCommand = (command: ComposerCommand) => {
    commandUsed.current = true;
    composer.onChange("/" + command.name + " ");
    setActiveCommand(0);
    setHiddenFor(undefined);
    input.current?.focus();
  };
  const removeCommand = () => {
    composer.onChange(draft);
    input.current?.focus();
  };
  const submit = () => {
    if (composer.disabled || composer.sendDisabled || !(composer.value.trim() || composer.attachments?.length)) return;
    // The send button can also be used to complete a prefix on touch devices.
    if (commandOpen && !exact) {
      selectCommand(commands[Math.min(activeCommand, commands.length - 1)]!);
      return;
    }
    if (commandOpen) commandUsed.current = true;
    if (exact?.onSubmit) exact.onSubmit(args?.trim() ?? "");
    else composer.onSend();
  };
  const selectMention = (option: MentionOption) => {
    composer.mentions?.find((item) => (option.kind === "all" ? item.kind === "all" : item.id === option.id))?.onSelect();
    setMentionOpen(false);
    input.current?.focus();
  };
  useLayoutEffect(() => {
    const element = input.current;
    if (!element) return;
    // Measuring at "auto" makes the stream taller for a moment, and the browser scrolls it back to fit.
    const scroller = stream.current, top = scroller?.scrollTop;
    const end = scroller ? scroller.scrollHeight - scroller.clientHeight : 0;
    // A dock may have closed in this commit, clamping the old bottom before ResizeObserver runs.
    if (top === end && held.current.atEnd) held.current.top = top;
    element.style.height = "auto";
    element.style.height = `${Math.min(element.scrollHeight, 130)}px`;
    if (scroller && top !== undefined && top >= 0 && top <= end && scroller.scrollTop !== top) scroller.scrollTop = top;
  }, [composer.value]);
  // Where the reader is in the stream: at its end, or at a message that stood at a known place. Another conversation
  // shows its end, and so does a message the reader has just sent. Anything else leaves a reader who is not at the end
  // at the message they were reading: messages put before the first one or between the others, and whatever takes its
  // height after it is shown. `top` is where the stream was scrolled to when that place was last known: what the
  // stream has scrolled since is the reader's doing, and whatever else moved the message is undone. The browser's own
  // scroll anchoring is off for the stream (`overflow-anchor`), so nothing else scrolls it.
  const first = messages[0]?.id, last = messages.at(-1);
  const held = useRef<{ conversationId?: string | undefined; last?: string | undefined; atEnd: boolean; top: number; anchor?: { id: string; node: HTMLElement; offset: number } | undefined }>({ atEnd: true, top: 0 });
  const bounce = useRef<number | null>(null);
  const offsetOf = (element: HTMLElement, anchor: { id: string; node: HTMLElement }) => {
    // Prefer the exact row the reader saw. After a remount only an unambiguous ID can restore it.
    let node = anchor.node;
    if (!element.contains(node) || node.dataset.roomMessageId !== anchor.id) {
      const matches = element.querySelectorAll<HTMLElement>(`[data-room-message-id="${CSS.escape(anchor.id)}"]`);
      if (matches.length !== 1) return undefined;
      node = matches[0]!;
    }
    return node.getBoundingClientRect().top - element.getBoundingClientRect().top;
  };
  /**
   * Take where the reader is: whether at the end, and the first message that begins in view. One that only reaches
   * into view from above would move what is read below it when it takes its height; it is the place only when no
   * message begins in view.
   */
  const look = (element: HTMLElement) => {
    const top = element.getBoundingClientRect().top, nodes = [...element.querySelectorAll<HTMLElement>("[data-room-message-id]")];
    const begins = (item: HTMLElement) => { const at = item.getBoundingClientRect().top; return at >= top && at < top + element.clientHeight; };
    const node = nodes.find(begins) ?? nodes.find((item) => item.getBoundingClientRect().bottom > top);
    const id = node?.getAttribute("data-room-message-id");
    held.current = { ...held.current, atEnd: element.scrollHeight - element.scrollTop - element.clientHeight <= 2, top: element.scrollTop,
      anchor: node && id ? { id, node, offset: node.getBoundingClientRect().top - top } : undefined };
  };
  /**
   * Put the reader back where they were: at the end, or at the message they were reading, moved by what they scrolled
   * since. Messages take their height over several frames, between two scroll events as well, so the place is taken
   * anew only when the reader has scrolled or its message is gone: taken as the stream stands, it would be a place
   * the reader never went to, at a message that has not taken its height yet. A stream that became shorter than where
   * it was scrolled to is scrolled back by the browser, which is not the reader's doing either.
   */
  const keep = (element: HTMLElement, source: "commit" | "resize") => {
    const { atEnd, anchor, top } = held.current, end = Math.max(0, element.scrollHeight - element.clientHeight);
    const from = element.scrollTop, moved = from - Math.min(top, end);
    // Past an edge the browser is rubber-banding: it settles by itself.
    if (from < 0 || from > end) {
      if (atEnd && from > end) bounce.current ??= end;
      onScrollSample?.(element, source, from, from, end, atEnd, moved);
      return;
    }
    // A growing stream can put the same overshoot inside its new bounds mid-gesture.
    if (bounce.current !== null && end > bounce.current && from >= bounce.current - 2) return;
    if (atEnd && moved <= -1) return look(element);
    const at = !atEnd && anchor ? { ...anchor, offset: anchor.offset - moved } : undefined, now = at ? offsetOf(element, at) : undefined;
    const to = atEnd ? end : now !== undefined ? from + now - at!.offset : from;
    if (Math.abs(to - from) >= 1) {
      element.scrollTop = to;
      onScrollSample?.(element, source, from, element.scrollTop, end, atEnd, moved);
    }
    held.current = { ...held.current, top: element.scrollTop, anchor: at };
    if (Math.abs(moved) >= 1 || (!atEnd && now === undefined)) look(element);
  };
  const loading = useRef(false);
  const reach = useRef(onReachStart);
  reach.current = onReachStart;
  const nearStart = () => {
    const element = stream.current;
    if (!element || !reach.current || loading.current || element.scrollTop > 160) return;
    loading.current = true;
    // Once what was loaded is shown, the top may still be near: go on. A failure waits for the reader to come back.
    void Promise.resolve().then(() => reach.current?.()).then(() => { loading.current = false; requestAnimationFrame(nearStart); }, () => { loading.current = false; });
  };
  useLayoutEffect(() => {
    const element = stream.current;
    if (!element) return;
    const before = held.current, toEnd = before.conversationId !== conversationId || (last?.role === "user" && last.id !== before.last);
    held.current = { ...before, conversationId, last: last?.id, ...(toEnd ? { atEnd: true, top: element.scrollTop } : {}) };
    if (toEnd) bounce.current = null;
    keep(element, "commit");
    nearStart();
  }, [messages.length, conversationId, first, last?.id]);
  useEffect(() => {
    const element = stream.current;
    if (!element) return;
    // Content can grow under a rubber band. If WebKit settles at the old edge,
    // finish the missed resize only after scrolling stops. Scrolling up cancels it.
    let settleTimer = 0;
    const settled = () => {
      clearTimeout(settleTimer);
      settleTimer = 0;
      const edge = bounce.current;
      if (edge === null) return;
      const top = element.scrollTop, end = Math.max(0, element.scrollHeight - element.clientHeight);
      if (top < 0 || top > end) return;
      bounce.current = null;
      if (end > edge && Math.abs(top - edge) <= 2) {
        held.current = { ...held.current, atEnd: true, top };
        keep(element, "resize");
      }
    };
    const deferResize = () => {
      clearTimeout(settleTimer);
      settleTimer = window.setTimeout(settled, 150);
    };
    // A scroll is the reader's: note where it went, never answer it with another scroll.
    const scrolled = () => {
      const end = Math.max(0, element.scrollHeight - element.clientHeight);
      const { top, atEnd } = held.current, to = element.scrollTop, moved = to - Math.min(top, end);
      if (to > end && atEnd) bounce.current ??= end;
      if (bounce.current !== null) {
        if (to < bounce.current - 2) bounce.current = null;
        else if (to <= end) deferResize();
      }
      if (to >= 0 && to <= end && Math.abs(moved) >= 1) look(element);
      onScrollSample?.(element, "scroll", top, to, end, held.current.atEnd, moved);
      nearStart();
    };
    // Messages take their height after they are shown (a rendered answer, an image): the reader stays where they were.
    const resized = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(() => { keep(element, "resize"); nearStart(); });
    resized?.observe(element);
    // Padding can change when the first row switches between a date and a user message.
    for (const child of element.children) resized?.observe(child, { box: "border-box" });
    element.addEventListener("scroll", scrolled, { passive: true });
    element.addEventListener("scrollend", settled, { passive: true });
    return () => {
      element.removeEventListener("scroll", scrolled);
      element.removeEventListener("scrollend", settled);
      clearTimeout(settleTimer);
      bounce.current = null;
      resized?.disconnect();
    };
  }, [conversationId, messages.length === 0]);
  // More became loadable while the reader was already at the top.
  useEffect(() => { nearStart(); }, [!!onReachStart]);
  const keyboard = useRoomComposerKeyboard<MentionOption | ComposerCommand>({
    mentionMenu: commandOpen
      ? { open: true, activeIndex: Math.min(activeCommand, commands.length - 1) }
      : { open: mentionOpen, activeIndex: activeMention },
    mentionOptions: commandOpen ? commands : mentions,
    moveMentionSelection: (delta) => {
      const length = commandOpen ? commands.length : mentions.length;
      (commandOpen ? setActiveCommand : setActiveMention)((index) =>
        length ? (index + delta + length) % length : 0,
      );
    },
    applyMention: (value) =>
      commandOpen
        ? selectCommand(value as ComposerCommand)
        : selectMention(value as MentionOption),
    sendDraft: submit,
  });
  return (
    <>
      {header}
      <RoomChatSurface
        streamRef={stream}
        dock={dock}
        replacement={replacement}
        composer={{
          inputRef: input,
          autoFocus: composer.textareaProps?.autoFocus,
          fileInputRef: fileInput,
          roomTitle: "",
          placeholder: composer.placeholder,
          draft,
          footerMeter: composer.footerMeter,
          onPreviewClip: composer.onPreviewClip,
          selectedCommand: selected?.name,
          onRemoveCommand: removeCommand,
          disabled: composer.disabled,
          canSend:
            !composer.disabled && !composer.sendDisabled &&
            !!(composer.value.trim() || composer.attachments?.length),
          attachments: (composer.attachments ?? []).map((item) => ({
            id: item.id,
            name: item.name,
            kind: item.kind ?? "file",
            previewUrl: item.previewUrl,
            description: item.detail,
          })),
          replyPreview: composer.reply
            ? { senderName: composer.reply.title, text: composer.reply.text, attachments: composer.reply.attachments }
            : undefined,
          mentionsEnabled:
            !!composer.mentions?.length || !!composer.onMentionClick,
          attachmentsEnabled:
            !!composer.onAttachmentClick || !!composer.onFiles,
          mentionOpen,
          mentionOptions: mentions,
          activeMentionIndex: activeMention,
          commandOpen,
          commandOptions: commands.map(({ id, name, description }) => ({ id, name, description })),
          activeCommandIndex: Math.min(activeCommand, commands.length - 1),
          onSelectCommand: (id) => {
            const command = commands.find((item) => item.id === id);
            if (command) selectCommand(command);
          },
          onHoverCommand: setActiveCommand,
          onCommandOpenChange: (open) => {
            if (!open) setHiddenFor(composer.value);
          },
          running: !!composer.running,
          onStop: composer.onStop,
          onDraftChange: (value, cursor) => {
            composer.onChange(selected ? "/" + selected.name + " " + value : value);
            setHiddenFor(undefined);
            setActiveCommand(0);
            // Typing "@" opens the member picker, as in OpenGrove rooms.
            if (composer.mentions?.length && value[cursor - 1] === "@") {
              setActiveMention(0);
              setMentionOpen(true);
            }
          },
          onOpenAttachmentPicker: () =>
            composer.onAttachmentClick
              ? composer.onAttachmentClick()
              : fileInput.current?.click(),
          onAttachmentInputChange: (event) => {
            composer.onFiles?.(Array.from(event.currentTarget.files ?? []));
            event.currentTarget.value = "";
          },
          onRemoveAttachment: (id) =>
            composer.attachments?.find((item) => item.id === id)?.onRemove(),
          onCancelReply: () => composer.reply?.onCancel(),
          onPaste: (event) => {
            const text = event.clipboardData.getData("text/plain");
            if (composer.onLongText && !composer.disabled && !event.clipboardData.files.length
                && (Array.from(text.slice(0, 6002)).length > 3000 || text.split(/\r\n?|\n/, 40).length >= 40)) {
              event.preventDefault();
              composer.onLongText(text);
              return;
            }
            const files = Array.from(event.clipboardData.files);
            if (files.length && composer.onFiles && !composer.disabled) {
              event.preventDefault();
              composer.onFiles(files);
            }
          },
          onCompositionStart: keyboard.onCompositionStart,
          onCompositionEnd: keyboard.onCompositionEnd,
          onOpenMention: () => {
            if (composer.mentions?.length) {
              setActiveMention(0);
              setMentionOpen((open) => !open);
            } else composer.onMentionClick?.();
          },
          onMentionOpenChange: setMentionOpen,
          onHoverMention: setActiveMention,
          onSelectMention: selectMention,
          onKeyDown: (event) => {
            if (selected && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229 &&
                (event.key === "Escape" || (event.key === "Backspace" &&
                  event.currentTarget.selectionStart === 0 && event.currentTarget.selectionEnd === 0))) {
              event.preventDefault();
              removeCommand();
              return;
            }
            if (event.key === "Escape" && commandOpen) {
              event.preventDefault();
              setHiddenFor(composer.value);
              return;
            }
            if (event.key === "Escape" && mentionOpen) {
              event.preventDefault();
              setMentionOpen(false);
              return;
            }
            keyboard.onKeyDown(event);
          },
          onSend: submit,
        }}
      >
        {notice}
        <RoomMessageStream
          messages={messages}
          empty={empty}
          trailing={trailing}
        />
      </RoomChatSurface>
    </>
  );
}
