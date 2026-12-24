import { AlarmClock } from "lucide-react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { mauApi, type ThreadHit } from "../api/client";
import type { Session } from "../api/session";
import { useI18n } from "../i18n";
import { Fragment, useState, useEffect, useRef, type ButtonHTMLAttributes, type ReactNode } from "react";
import { MotionMenu, MotionMenuItem, SearchField } from "@olorinm/agent-ui/pages";
import { ThreadIcon, PartnerAvatar, ProductIcon, TextButton } from "@olorinm/agent-ui/app";
import { pixels } from "./thread-pixels";
import "../onboarding/onboarding.css";

/** One conversation the owner can switch to: a partner (with or without a chat yet), a group, or another channel's session. */
export interface ChatEntry {
  alarm?: "active" | "paused" | undefined;
  /** Stable across the chat being opened: `agent:<id>` for a partner, `chat:<chatId>` otherwise. */
  key: string;
  title: string;
  /** Conversation status in the header. Groups and channels also use it as a fallback preview. */
  status?: string | undefined;
  /** The last message for a group or channel. */
  preview?: string | undefined;
  time?: string | undefined;
  /** Only a request for attention gets a second line under a partner. */
  note?: string | undefined;
  unread: number;
  avatar(size: number): ReactNode;
  /** All thread replies, including sessions outside the current page. */
  threadUnread?: number;
  threads?: readonly ThreadRow[] | undefined;
}
/** A place in the team that no signed-in kernel fills yet: it is not a partner, and says what would make it one. */
export interface RosterSeat {
  key: string;
  name: string;
  /** What fills it: 登录 Codex 激活. */
  note: string;
  /** The seed its figure is drawn from, asleep. */
  seed: string;
  onSelect(): void;
}
/** One thread under its partner: its title and how it stands. */
export interface ThreadRow {
  alarm?: "active" | "paused" | undefined;
  id: string;
  title: string;
  state: "sleep" | "running" | "approval" | "unread" | "idle";
  stateLabel: string;
  unread: number;
  current: boolean;
  open(): void;
  archive?: { label: string; pending: boolean; run(): void };
}
export interface ChatSection {
  id: string;
  title: string;
  entries: ChatEntry[];
  action?: { label: string; onSelect(): void } | undefined;
}

// Only inline entries can scroll out from under a press as new messages arrive.
// Sidebar buttons use native clicks without installing global listeners on every press.
export function ThreadButton({ onClick, ...props }: Omit<ButtonHTMLAttributes<HTMLButtonElement>, "onClick"> & { onClick(): void }) {
  return <button {...props} type="button" onClick={onClick}
    onPointerDown={event => {
      if (!event.isPrimary || event.button !== 0 || event.pointerType !== "mouse" || event.ctrlKey) return;

      const { currentTarget: button, pointerId, clientX, clientY } = event;
      const scroller = button.closest(".room-message-stream");
      const scrollTop = scroller?.scrollTop;
      const press = new AbortController();
      const options = { capture: true, signal: press.signal };
      const cancel = () => press.abort();
      let wheel = false;
      window.addEventListener("wheel", () => { wheel = true; }, { ...options, passive: true });
      window.addEventListener("blur", cancel, { signal: press.signal });
      window.addEventListener("pointerdown", cancel, options);
      window.addEventListener("pointercancel", cancel, options);
      window.addEventListener("pointerup", up => {
        if (up.pointerId !== pointerId) return;
        cancel();
        if (up.button !== 0 || !button.isConnected || button.disabled || button.contains(up.target as Node)) return;
        if (Math.hypot(up.clientX - clientX, up.clientY - clientY) > 8) return;
        // Inertial wheel events can continue at a scroll boundary without moving the list.
        if (wheel && scroller?.scrollTop !== scrollTop) return;
        const rect = button.getBoundingClientRect();
        if (clientX < rect.left || clientX >= rect.right || clientY < rect.top || clientY >= rect.bottom) onClick();
      }, options);
    }}
  />;
}

// A working thread can jump to the top while the pointer is already over a title, before
// pointerdown. Hold only the order until the pointer leaves. Status, titles and actions stay live.
function RosterThreads({ rows }: { rows: readonly ThreadRow[] }) {
  const [order, setOrder] = useState<Map<string, number>>();
  const visible = order ? [...rows].sort((a, b) => (order.get(a.id) ?? order.size) - (order.get(b.id) ?? order.size)) : rows;
  return (
    <div className="mau-roster-threads"
      onPointerEnter={event => {
        if (event.pointerType === "mouse") setOrder(new Map(rows.map((row, index) => [row.id, index])));
      }}
      onPointerLeave={() => setOrder(undefined)}>
      {visible.map((item) => (
        <div key={item.id} className="mau-roster-item">
          <button type="button" className="mau-roster-thread" data-thread-row={item.id} data-unread={item.unread || undefined} aria-current={item.current ? "true" : undefined}
            title={item.title} onClick={item.open}>
            <span className="mau-roster-text">
              <span className="mau-roster-thread-name">{item.title}</span>
            </span>
            <span className="mau-roster-meta">
              {item.alarm && <AlarmClock className="mau-alarm" data-state={item.alarm} size={14} />}
              <ThreadMark state={item.state} label={item.stateLabel} />
            </span>
          </button>
          {item.archive && <button type="button" className="mau-roster-info mau-thread-archive" title={item.archive.label}
            aria-label={`${item.archive.label} · ${item.title}`} disabled={item.archive.pending} onClick={item.archive.run}>
            <ProductIcon name="archiveThread" size={17} />
          </button>}
        </div>
      ))}
    </div>
  );
}

/**
 * The conversations, one row each, with the last message and what is unread; or one partner's profile on top of
 * them, with the way back. It is the side of a wide window and the first page of a narrow one.
 */
export function ChatRoster({ session, onTopic, partnerName, compactChat, sections, current, onPick, label, searchLabel, emptyLabel, dismissed, addLabel, lead, profile, onProfile, onBack, mode = "full", seats }: {
  session: Session; onTopic(thread: ThreadHit): void; partnerName(id: string): string; compactChat: boolean;
  /** Places of the starter team that wait for a sign-in, shown after the partners. */
  seats?: readonly RosterSeat[] | undefined;
  /** `strip`: avatars only. `away`: kept out of sight, and out of reach of the keyboard. */
  mode?: "full" | "strip" | "away";
  sections: readonly ChatSection[]; current: string | undefined; onPick(entry: ChatEntry, search?: boolean): void;
  label: string; searchLabel: string; emptyLabel: string;
  dismissed: { names: string[]; matches(count: number): string; label: string; open(): void };
  /** What the one button that adds a partner or a group is called. */
  addLabel: string;
  /** What stands above the search of the list: the mark and the account on a narrow screen. */
  lead?: ReactNode;
  /** A partner's profile, shown in place of the list. */
  profile?: { label: string; backLabel: string; content: ReactNode } | undefined;
  /** Opens a partner's profile from its row. */
  onProfile?: { label: string; available(entry: ChatEntry): boolean; open(entry: ChatEntry): void } | undefined;
  onBack?(): void;
}) {
  const [search, setSearch] = useState("");
  const zh = useI18n().language === "zh-CN";
  const [floating, setFloating] = useState(false);
  const root = useRef<HTMLElement>(null);
  const close = () => { setFloating(false); setSearch(""); };
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      if (event.key === "Escape" && floating) { event.preventDefault(); close(); return; }
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== "k") return;
      event.preventDefault();
      setFloating(mode !== "full" || !!profile || compactChat);
      requestAnimationFrame(() => {
        const input = root.current?.querySelector("input");
        input?.focus(); input?.select();
      });
    };
    const outside = (e: PointerEvent) => { if (floating && !root.current?.contains(e.target as Node)) close(); };
    window.addEventListener("keydown", key);
    window.addEventListener("pointerdown", outside);
    return () => { window.removeEventListener("keydown", key); window.removeEventListener("pointerdown", outside); };
  }, [mode, floating, !!profile, compactChat]);
  const query = search.trim().toLowerCase();
  const [term, setTerm] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setTerm(query), 150);
    return () => clearTimeout(timer);
  }, [query]);
  const hits = useInfiniteQuery({
    queryKey: ["thread-search", session.owner, term], enabled: !!term && term === query,
    initialPageParam: "",
    queryFn: ({ pageParam }) => mauApi(session.token).findThreads({ q: term }, pageParam),
    getNextPageParam: page => page.earlier ?? undefined,
  });
  const shown = sections.map(section => ({ ...section, entries: !query ? section.entries :
    section.id !== "agents" ? [] : section.entries.filter(entry => entry.title.toLowerCase().includes(query)) }));
  const results = term === query && query ? hits.data?.pages.flatMap(page => page.data) ?? [] : [];
  const historical = (hit: ThreadHit) => !!(hit.archived || hit.hidden);
  const choose = (entry: ChatEntry) => { close(); onPick(entry, !!query); };
  const open = (hit: ThreadHit) => { close(); onTopic(hit); };
  const empty = term === query && hits.isSuccess && !results.length && !!query && shown.every(section => !section.entries.length);
  const hiddenMatches = empty ? dismissed.names.filter(name => name.toLowerCase().includes(query)).length : 0;
  const adds = sections.flatMap((section) => section.action ? [section.action] : []);
  const [adding, setAdding] = useState(false);
  const row = (entry: ChatEntry) => {
    // Only subtract marks on rows that this list actually shows. On the strip there are none.
    const visible = mode === "full" ? entry.threads?.reduce((sum, item) => sum + item.unread, 0) ?? 0 : 0;
    const partner = entry.key.startsWith("agent:");
    const subtitle = entry.note ? <span className="mau-roster-note">{entry.note}</span> : partner ? undefined : entry.preview ?? entry.status;
    const unread = entry.unread + Math.max(0, (entry.threadUnread ?? 0) - visible);
    return (
      <Fragment key={entry.key}>
        <div className="mau-roster-item">
          <button type="button" className="mau-roster-row" data-chat-key={entry.key} data-partner={partner || undefined} aria-current={entry.key === current ? "true" : undefined}
            title={entry.title} onClick={() => choose(entry)}>
            {entry.avatar(40)}
            <span className="mau-roster-text">
              <span className="mau-roster-name">{entry.title}</span>
              {subtitle && <span className="mau-roster-preview">{subtitle}</span>}
            </span>
            <span className="mau-roster-meta">{entry.alarm && <AlarmClock className="mau-alarm" data-state={entry.alarm} size={14} />}{unread ? <i className="mau-thread-dot" role="img" aria-label={String(unread)} /> : null}</span>
          </button>
          {mode === "full" && onProfile?.available(entry) ? <button type="button" className="mau-roster-info" aria-label={`${onProfile.label} · ${entry.title}`}
            title={onProfile.label} onClick={() => onProfile.open(entry)}><ProductIcon name="more" size={18} /></button> : null}
        </div>
        {entry.threads?.length ? <RosterThreads rows={entry.threads} /> : null}
      </Fragment>
    );
  };
  const seat = (item: RosterSeat) => (
    <div key={item.key} className="mau-roster-item mau-roster-seat">
      <button type="button" className="mau-roster-row" aria-haspopup="dialog" title={item.note} onClick={item.onSelect}>
        <span className="mau-roster-seat-figure" style={{ width: 40, height: 40 }}><PartnerAvatar seed={item.seed} fallbackName={item.name} size={40} state="offline" animated={false} /></span>
        <span className="mau-roster-text">
          <span className="mau-roster-name">{item.name}</span>
          <span className="mau-roster-preview">{item.note}</span>
        </span>
      </button>
    </div>
  );
  if (profile && !floating) return (
    <aside className="mau-roster agent-page-surface" data-view="profile" aria-label={profile.label}>
      <div className="mau-roster-top">
        <button type="button" className="mau-roster-back" onClick={onBack}><ProductIcon name="back" size={18} /><span>{profile.backLabel}</span></button>
      </div>
      {profile.content}
    </aside>
  );
  return (
    <aside ref={root} className="mau-roster" data-view="list" data-mode={floating ? "full" : mode}
      data-search-overlay={floating || undefined} aria-label={label} inert={!floating && mode === "away"}>
      {lead}
      <div className="mau-roster-top" onKeyDown={event => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Escape") close();
        if (event.key !== "Enter" || !query) return;
        event.preventDefault();
        const entry = shown.flatMap(group => group.entries)[0];
        const first = results.find(hit => !historical(hit)) ?? results[0];
        if (entry) choose(entry);
        else if (first) open(first);
      }}>
        <SearchField value={search} onChange={setSearch} placeholder={searchLabel} />
        {!query && <kbd className="mau-search-key">⌘ K</kbd>}
      </div>
      {shown.map((section, index) => section.entries.length || (index === 0 && adds.length && !query) ? (
        <section key={section.id} aria-label={section.title}>
          <h3>
            <span>{section.title} · {section.entries.length}</span>
            {/* One button adds whatever the list can hold: a partner, a group. */}
            {index === 0 && adds.length === 1 ? <button type="button" aria-label={adds[0]!.label} title={adds[0]!.label} onClick={adds[0]!.onSelect}><ProductIcon name="add" size={14} /></button>
              : index === 0 && adds.length ? (
                <MotionMenu open={adding} onOpenChange={setAdding} side="bottom" align="end" size="compact" ariaLabel={addLabel}
                  trigger={<button type="button" data-roster-add aria-label={addLabel} title={addLabel}><ProductIcon name="add" size={14} /></button>}>
                  {adds.map((action) => <MotionMenuItem key={action.label} onClick={action.onSelect}>{action.label}</MotionMenuItem>)}
                </MotionMenu>
              ) : null}
          </h3>
          {section.entries.map(entry => row(query ? { ...entry, threads: undefined } : entry))}
          {index === 0 && !query ? seats?.map(seat) : null}
        </section>
      ) : null)}
      {query && [false, true].map(history => {
        const subset = results.filter(hit => historical(hit) === history);
        if (!subset.length) return null;
        return <section className="mau-topic-hits" key={String(history)}>
          <h3><span>{history ? zh ? "历史话题" : "Past threads" : zh ? "活跃话题" : "Active threads"} · {subset.length}</span></h3>
          {subset.map(hit => <button key={hit.id} type="button" data-hit={hit.id} className="mau-topic-hit" onClick={() => open(hit)}>
            <ThreadIcon size={17} />
            <span><strong>{hit.title}</strong><small>{partnerName(hit.agentId)}</small></span>
            {hit.archived && <em>{zh ? "已归档" : "Archived"}</em>}
          </button>)}
        </section>;
      })}
      {query && term === query && (hits.isError || hits.hasNextPage) && <TextButton disabled={hits.isFetching}
        onClick={() => hits.isError && !hits.isFetchNextPageError ? hits.refetch() : hits.fetchNextPage()}>
        {hits.isError ? zh ? "重试" : "Retry" : zh ? "更多话题" : "More threads"}
      </TextButton>}
      {empty ? <div className="mau-muted mau-roster-empty">
        {emptyLabel}
        {hiddenMatches > 0 && <div>{dismissed.matches(hiddenMatches)} · <TextButton onClick={dismissed.open}>{dismissed.label}</TextButton></div>}
      </div> : null}
    </aside>
  );
}


/**
 * How a thread stands, as one small mark at a row's end: a dot when there is something for the owner (an approval, a
 * question, a reply not read), the working mark while a reply is being made.
 */
export function ThreadMark({ state, label }: { state: ThreadRow["state"]; label: string }) {
  if (state === "running" || state==="sleep") return <span className="mau-thread-mark" role="img" aria-label={label} title={label}>{pixels[state]}</span>;
  if (state === "approval" || state === "unread") return <i className="mau-thread-dot" role="img" aria-label={label} title={label || undefined} />;
  return null;
}
