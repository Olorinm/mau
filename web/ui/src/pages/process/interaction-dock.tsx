import { createContext, useContext, type ReactNode } from "react";
import { createPortal } from "react-dom";

/**
 * Where a conversation keeps what waits for its owner: one place above the composer. A question asked inside a run
 * is shown there instead of among the messages, which keep a line that says the run is waiting.
 */
const InteractionDockContext = createContext<HTMLElement | null>(null);

export function InteractionDockProvider(props: { slot: HTMLElement | null; children: ReactNode }) {
  return <InteractionDockContext.Provider value={props.slot}>{props.children}</InteractionDockContext.Provider>;
}

/** Shows `children` in the conversation's dock; `null` where the conversation has none, for the caller to show them in place. */
export function useInteractionDock(): ((children: ReactNode) => ReactNode) | null {
  const slot = useContext(InteractionDockContext);
  return slot ? (children) => createPortal(children, slot) : null;
}
