import { useState } from "react";
import { PartnerAvatar, ProductIcon } from "@olorinm/agent-ui/app";
import { MotionMenu, MotionMenuItem } from "@olorinm/agent-ui/pages";
import type { PartnerThread, ThreadLink } from "../api/client";
import { useI18n } from "../i18n";

interface ThreadSubtitleProps {
  agentId: string;
  thread: PartnerThread | undefined;
  origin: ThreadLink | undefined;
  names: ReadonlyMap<string, string>;
  onOpen(link: ThreadLink): void;
}

/** A partner can own several distinct threads. Only the avatars are grouped. */
export function ThreadSubtitle({ agentId, thread, origin, names, onOpen }: ThreadSubtitleProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const parent = thread ? thread.parent : origin;
  const startedBy = thread?.startedBy;
  const delegated = thread?.delegated ?? [];
  const partners = [...new Set(delegated.map(link => link.agentId))];
  const partnerNames = partners.map(id => names.get(id)).filter(Boolean).join(", ");
  const source = () => {
    if (parent) return t("threads.from", { partner: names.get(parent.agentId) ?? startedBy?.name ?? t("threads.label") });
    if (!startedBy || startedBy.id === agentId) return delegated.length ? "" : names.get(agentId) ?? startedBy?.name;
    if (!startedBy.id) return t("threads.startedByYou");
    return t("threads.startedBy", { partner: names.get(startedBy.id) ?? startedBy.name });
  };
  const label = source();
  const count = delegated.length === 1 ? t("threads.oneChild") : t("threads.children", { count: String(delegated.length) });
  const figures = (
    <span className="mau-thread-avatars" aria-hidden="true">
      {partners.slice(0, 4).map(id => <PartnerAvatar key={id} seed={id} fallbackName={names.get(id) ?? ""} animated={false} size={18} />)}
    </span>
  );
  return (
    <small className="mau-thread-subtitle">
      {thread?.archived && <span>{t("threads.archivedState")}</span>}
      {parent ? (
        <button type="button" className="mau-thread-parent" title={parent.title || label} onClick={() => onOpen(parent)}>{label}</button>
      ) : label && <span className="mau-thread-source" title={label}>{label}</span>}
      {delegated.length === 1 ? (
        <button type="button" className="mau-thread-children" title={delegated[0]!.title ?? partnerNames} onClick={() => onOpen(delegated[0]!)}>
          {figures}{count}
        </button>
      ) : delegated.length > 1 && (
        <MotionMenu open={open} onOpenChange={setOpen} align="start" ariaLabel={count} className="mau-thread-menu"
          trigger={<button type="button" className="mau-thread-children" title={partnerNames}>{figures}{count}<ProductIcon name="expand" size={13} /></button>}>
          {delegated.map((link, index) => {
            const name = names.get(link.agentId) ?? "";
            const title = link.title || t("threads.child", { index: String(index + 1) });
            return (
              <MotionMenuItem key={link.chatId} title={title} label={title} onClick={() => onOpen(link)}>
                <PartnerAvatar seed={link.agentId} fallbackName={name} size={20} animated={false} />
                <span>{title}</span>
                <small>{name}</small>
              </MotionMenuItem>
            );
          })}
        </MotionMenu>
      )}
    </small>
  );
}
