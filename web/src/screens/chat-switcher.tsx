import { Fragment, useState, type ReactNode } from "react";
import { MotionMenu, MotionMenuItem, SearchField } from "@olorinm/agent-ui/pages";
import { ProductIcon, TextButton } from "@olorinm/agent-ui/app";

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
  /** The partner's threads that are hot: listed under its row, and folded away by the owner. */
  threads?: readonly ThreadRow[] | undefined;
}
/** One thread under its partner: its title, the owner's last words in it, and how it stands. */
export interface ThreadRow {
  id: string;
  title: string;
  last?: string | undefined;
  state: "running" | "approval" | "unread" | "idle";
  stateLabel: string;
  unread: boolean;
  current: boolean;
  open(): void;
}
export interface ChatSection {
  id: string;
  title: string;
  entries: ChatEntry[];
  action?: { label: string; onSelect(): void } | undefined;
  /** Entries put away from the section (dismissed partners): one row at its end opens them, each with its action. */
  archived?: { label: string; entries: ChatEntry[]; action: { label: string; pending?: boolean; onSelect(entry: ChatEntry): void } } | undefined;
}

/**
 * The conversations, one row each, with the last message and what is unread; or one partner's profile on top of
 * them, with the way back. It is the side of a wide window and the first page of a narrow one.
 */
export function ChatRoster({ sections, current, onPick, label, searchLabel, emptyLabel, addLabel, lead, profile, onProfile, onBack, mode = "full" }: {
  /** `strip`: avatars only. `away`: kept out of sight, and out of reach of the keyboard. */
  mode?: "full" | "strip" | "away";
  sections: readonly ChatSection[]; current: string | undefined; onPick(entry: ChatEntry): void;
  label: string; searchLabel: string; emptyLabel: string;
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
  const shown = sections.map((section) => ({ ...section, entries: section.entries.filter(matches),
    archived: section.archived && { ...section.archived, entries: section.archived.entries.filter(matches) } }));
  // Sections whose put-away entries are listed; a search that finds one lists them too.
  const [opened, setOpened] = useState<readonly string[]>([]);
  const adds = sections.flatMap((section) => section.action ? [section.action] : []);
  const [adding, setAdding] = useState(false);
  const threads = (entry: ChatEntry) => {
    const rows = entry.threads ?? [];
    if (!rows.length) return null;
    return (
      <div className="mau-roster-threads">
        {rows.map((item) => (
          <button key={item.id} type="button" className="mau-roster-thread" data-thread-row={item.id} aria-current={item.current ? "true" : undefined}
            title={item.title} onClick={item.open}>
            <span className="mau-roster-text">
              <span className="mau-roster-thread-name">{item.title}</span>
              <span className="mau-roster-preview">{item.last}</span>
            </span>
            <span className="mau-roster-meta">
              <ThreadMark state={item.state} label={item.stateLabel} />
            </span>
          </button>
        ))}
      </div>
    );
  };
  const row = (entry: ChatEntry, trailing?: ReactNode) => (
    <Fragment key={entry.key}>
    <div className="mau-roster-item" data-trailing={trailing ? "" : undefined}>
      <button type="button" className="mau-roster-row" data-chat-key={entry.key} aria-current={entry.key === current ? "true" : undefined}
        title={entry.title} onClick={() => onPick(entry)}>
        {entry.avatar(40)}
        <span className="mau-roster-text">
          <span className="mau-roster-name">{entry.title}</span>
          <span className="mau-roster-preview">{entry.note ? <span className="mau-roster-note">{entry.note}</span> : entry.preview ?? entry.status}</span>
        </span>
        {trailing ? null : <span className="mau-roster-meta">{entry.unread ? <i className="mau-thread-dot" role="img" aria-label={String(entry.unread)} /> : null}</span>}
      </button>
      {trailing ?? (mode === "full" && onProfile?.available(entry) ? <button type="button" className="mau-roster-info" aria-label={`${onProfile.label} · ${entry.title}`}
        title={onProfile.label} onClick={() => onProfile.open(entry)}><ProductIcon name="more" size={18} /></button> : null)}
    </div>
    {trailing ? null : threads(entry)}
    </Fragment>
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
      {shown.map((section, index) => section.entries.length || section.archived?.entries.length || (index === 0 && adds.length && !query) ? (
        <section key={section.id} aria-label={section.title}>
          <h3>
            <span>{section.title} · {section.entries.length}</span>
            {/* One button adds whatever the list can hold: a partner, a group. */}
            {index === 0 && adds.length === 1 ? <button type="button" aria-label={adds[0]!.label} title={adds[0]!.label} onClick={adds[0]!.onSelect}>+</button>
              : index === 0 && adds.length ? (
                <MotionMenu open={adding} onOpenChange={setAdding} side="bottom" align="end" size="compact" ariaLabel={addLabel}
                  trigger={<button type="button" data-roster-add aria-label={addLabel} title={addLabel}>+</button>}>
                  {adds.map((action) => <MotionMenuItem key={action.label} onClick={action.onSelect}>{action.label}</MotionMenuItem>)}
                </MotionMenu>
              ) : null}
          </h3>
          {section.entries.map((entry) => row(entry))}
          {section.archived?.entries.length ? (() => {
            const archived = section.archived, open = opened.includes(section.id) || !!query;
            return <>
              <button type="button" className="mau-roster-archive" aria-expanded={open}
                onClick={() => setOpened((ids) => ids.includes(section.id) ? ids.filter((id) => id !== section.id) : [...ids, section.id])}>
                <ProductIcon name="next" size={12} />
                <span>{archived.label} · {archived.entries.length}</span>
              </button>
              {open ? archived.entries.map((entry) => row(entry,
                <TextButton className="mau-roster-restore" disabled={archived.action.pending} aria-label={`${archived.action.label} · ${entry.title}`}
                  onClick={() => archived.action.onSelect(entry)}>{archived.action.label}</TextButton>)) : null}
            </>;
          })() : null}
        </section>
      ) : null)}
      {query && shown.every((section) => !section.entries.length && !section.archived?.entries.length) ? <p className="mau-muted mau-roster-empty">{emptyLabel}</p> : null}
    </aside>
  );
}


/**
 * How a thread stands, as one small mark at a row's end: a dot when there is something for the owner (an approval, a
 * question, a reply not read), the working mark while a reply is being made.
 */
export function ThreadMark({ state, label }: { state: ThreadRow["state"]; label: string }) {
  if (state === "running") return <span className="mau-thread-mark" role="img" aria-label={label} title={label}><i /><i /><i /><i /></span>;
  if (state === "approval" || state === "unread") return <i className="mau-thread-dot" role="img" aria-label={label} title={label || undefined} />;
  return null;
}
