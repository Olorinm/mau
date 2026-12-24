import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { PendingPositionContext } from "../../pending-card";

/**
 * Where a conversation keeps what waits for its owner: one queue above the composer that shows one card at a time.
 * Each waiting question, approval or notice registers under a key; the messages keep a line that opens its card.
 */
interface PendingQueue {
  slot: HTMLElement;
  keys: readonly string[];
  current: string | undefined;
  register(key: string): () => void;
  activate(key: string): void;
}
const PendingQueueContext = createContext<PendingQueue | null>(null);

export function InteractionDockProvider(props: { slot: HTMLElement | null; children: ReactNode }) {
  const [keys, setKeys] = useState<readonly string[]>([]);
  const [chosen, setChosen] = useState<string>();
  const register = useCallback((key: string) => {
    setKeys(current => current.includes(key) ? current : [...current, key]);
    return () => setKeys(current => current.filter(item => item !== key));
  }, []);
  const current = chosen !== undefined && keys.includes(chosen) ? chosen : keys[0];
  const value = useMemo(() => props.slot ? { slot: props.slot, keys, current, register, activate: setChosen } : null,
    [props.slot, keys, current, register]);
  return <PendingQueueContext.Provider value={value}>{props.children}</PendingQueueContext.Provider>;
}

/**
 * Queues `key` while it is given and returns where to show its card: in the queue above the composer, only while it
 * is the card in front. `null` where the conversation has none, for the caller to show the card in place.
 */
export function useInteractionDock(key: string | undefined): ((children: ReactNode) => ReactNode) | null {
  const queue = useContext(PendingQueueContext);
  const register = queue?.register;
  useLayoutEffect(() => key && register ? register(key) : undefined, [key, register]);
  if (!queue || key === undefined) return null;
  return (children) => {
    if (queue.current !== key) return null;
    const index = queue.keys.indexOf(key), total = queue.keys.length;
    const position = {
      index, total,
      previous: () => queue.activate(queue.keys[(index - 1 + total) % total]!),
      next: () => queue.activate(queue.keys[(index + 1) % total]!),
    };
    return createPortal(
      <PendingPositionContext.Provider value={position}>
        <div className="thread-question-docked" data-pending-key={key}>{children}</div>
      </PendingPositionContext.Provider>,
      queue.slot,
      key,
    );
  };
}

/** Brings a queued card to the front: what a waiting line in the messages does when clicked. */
export function usePendingQueue(): ((key: string) => void) | null {
  return useContext(PendingQueueContext)?.activate ?? null;
}
