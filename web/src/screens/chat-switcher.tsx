import { Fragment, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from "react";
import { MotionMenu, MotionMenuItem, SearchField } from "@olorinm/agent-ui/pages";
import { PartnerAvatar, ProductIcon, TextButton } from "@olorinm/agent-ui/app";
import { pixels } from "./thread-pixels";
import "../onboarding/onboarding.css";

/** One conversation the owner can switch to: a partner (with or without a chat yet), a group, or another channel's session. */
export interface ChatEntry {
  /** Stable across the chat being opened: `agent:<id>` for a partner, `chat:<chatId>` otherwise. */
  key: string;
  title: string;
  /** What the partner is doing, shown under the name in the header, and in its row while it has no message. */
  status?: string | undefined;
  /** The last message, shown under the name in its row. */
  preview?: string | undefined;
  time?: string | undefined;
  /** What the partner waits for from the owner, shown in the row in place of the last message. */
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

// Moving an existing keyed row can release its pointer capture and suppress the browser's click.
// Follow the mouse (including trackpad taps) on the window until release, independent of the row.
export function ThreadButton({ onClick, ...props }: Omit<ButtonHTMLAttributes<HTMLButtonElement>, "onClick"> & { onClick(): void }) {
  const mouse = useRef(false);
  return <button {...props} type="button"
    onPointerDown={event => {
      if (!event.isPrimary || event.button !== 0) return;
      mouse.current = event.pointerType === "mouse" && !event.ctrlKey;
      if (!mouse.current) return;

      const { currentTarget: button, pointerId, clientX, clientY } = event;
      const press = new AbortController();
      const options = { capture: true, signal: press.signal };
      const cancel = () => press.abort();
      let wheel = false;
      window.addEventListener("wheel", () => { wheel = true; }, { ...options, passive: true });
      window.addEventListener("blur", () => { mouse.current = false; cancel(); }, { signal: press.signal });
      window.addEventListener("pointerdown", cancel, options);
      window.addEventListener("pointercancel", cancel, options);
      window.addEventListener("pointerup", up => {
        if (up.pointerId !== pointerId) return;
        cancel();
        if (up.button !== 0 || !button.isConnected || button.disabled) return;
        // A release on the same button is valid even with trackpad drift. Only recover an
        // off-button release when the row moved under a stationary pointer, without scrolling.
        if (button.contains(up.target as Node)) return onClick();
        if (wheel || Math.hypot(up.clientX - clientX, up.clientY - clientY) > 8) return;
        const rect = button.getBoundingClientRect();
        if (clientX < rect.left || clientX >= rect.right || clientY < rect.top || clientY >= rect.bottom) onClick();
      }, options);
    }}
    onClick={event => {
      // Mouse releases were handled above. Keep native keyboard, assistive, touch and pen clicks.
      if (!mouse.current || event.detail === 0) onClick();
    }}
  />;
}

/**
 * The conversations, one row each, with the last message and what is unread; or one partner's profile on top of
 * them, with the way back. It is the side of a wide window and the first page of a narrow one.
 */
export function ChatRoster({ sections, current, onPick, label, searchLabel, emptyLabel, dismissed, addLabel, lead, profile, onProfile, onBack, mode = "full", seats }: {
  /** Places of the starter team that wait for a sign-in, shown after the partners. */
  seats?: readonly RosterSeat[] | undefined;
  /** `strip`: avatars only. `away`: kept out of sight, and out of reach of the keyboard. */
  mode?: "full" | "strip" | "away";
  sections: readonly ChatSection[]; current: string | undefined; onPick(entry: ChatEntry): void;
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
  const query = search.trim().toLowerCase();
  const matches = (entry: ChatEntry) => entry.title.toLowerCase().includes(query);
  const shown = sections.map((section) => ({ ...section, entries: section.entries.filter(matches) }));
  const empty = !!query && shown.every(section => !section.entries.length);
  const hiddenMatches = empty ? dismissed.names.filter(name => name.toLowerCase().includes(query)).length : 0;
  const adds = sections.flatMap((section) => section.action ? [section.action] : []);
  const [adding, setAdding] = useState(false);
  const [hovered, setHovered] = useState<{key:string; ids:string[]}>();
  const threads = (entry: ChatEntry) => {
    const live = entry.threads ?? [];
    // Keep hit targets stable under the pointer. Status and unread marks stay live.
    const order = hovered?.key === entry.key ? hovered.ids : [];
    const rank = new Map(order.map((id,index)=>[id,index]));
    const rows = order.length ? [...live].sort((a,b)=>(rank.get(a.id)??Infinity)-(rank.get(b.id)??Infinity)) : live;
    if (!rows.length) return null;
    return (
      <div className="mau-roster-threads"
        onMouseEnter={()=>setHovered({key:entry.key,ids:live.map(thread=>thread.id)})}
        onMouseLeave={()=>setHovered(undefined)}>
        {rows.map((item) => (
          <div key={item.id} className="mau-roster-item">
            <ThreadButton className="mau-roster-thread" data-thread-row={item.id} data-unread={item.unread || undefined} aria-current={item.current ? "true" : undefined}
              title={item.title} onClick={item.open}>
              <span className="mau-roster-text">
                <span className="mau-roster-thread-name">{item.title}</span>
              </span>
              <span className="mau-roster-meta">
                <ThreadMark state={item.state} label={item.stateLabel} />
              </span>
            </ThreadButton>
            {item.archive && <button type="button" className="mau-roster-info mau-thread-archive" title={item.archive.label}
              aria-label={`${item.archive.label} · ${item.title}`} disabled={item.archive.pending} onClick={item.archive.run}>
              <ProductIcon name="archiveThread" size={17} />
            </button>}
          </div>
        ))}
      </div>
    );
  };
  const row = (entry: ChatEntry) => {
    // Only subtract marks on rows that this list actually shows. On the strip there are none.
    const visible = mode === "full" ? entry.threads?.reduce((sum, item) => sum + item.unread, 0) ?? 0 : 0;
    const unread = entry.unread + Math.max(0, (entry.threadUnread ?? 0) - visible);
    return (
      <Fragment key={entry.key}>
        <div className="mau-roster-item">
          <button type="button" className="mau-roster-row" data-chat-key={entry.key} aria-current={entry.key === current ? "true" : undefined}
            title={entry.title} onClick={() => onPick(entry)}>
            {entry.avatar(40)}
            <span className="mau-roster-text">
              <span className="mau-roster-name">{entry.title}</span>
              <span className="mau-roster-preview">{entry.note ? <span className="mau-roster-note">{entry.note}</span> : entry.preview ?? entry.status}</span>
            </span>
            <span className="mau-roster-meta">{unread ? <i className="mau-thread-dot" role="img" aria-label={String(unread)} /> : null}</span>
          </button>
          {mode === "full" && onProfile?.available(entry) ? <button type="button" className="mau-roster-info" aria-label={`${onProfile.label} · ${entry.title}`}
            title={onProfile.label} onClick={() => onProfile.open(entry)}><ProductIcon name="more" size={18} /></button> : null}
        </div>
        {threads(entry)}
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
  if (profile) return (
    <aside className="mau-roster agent-page-surface" data-view="profile" aria-label={profile.label}>
      <div className="mau-roster-top">
        <button type="button" className="mau-roster-back" onClick={onBack}><ProductIcon name="back" size={18} /><span>{profile.backLabel}</span></button>
      </div>
      {profile.content}
    </aside>
  );
  return (
    <aside className="mau-roster" data-view="list" data-mode={mode} aria-label={label} inert={mode === "away"}>
      {lead}
      <div className="mau-roster-top">
        <SearchField value={search} onChange={setSearch} placeholder={searchLabel} />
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
          {section.entries.map(row)}
          {index === 0 && !query ? seats?.map(seat) : null}
        </section>
      ) : null)}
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
