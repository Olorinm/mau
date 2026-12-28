import { createContext, useContext, type ReactNode } from "react";

const PortalContainer = createContext<HTMLElement | null | undefined>(undefined);

/** Keep overlays in the embedding application's theme and style boundary. */
export function PortalProvider({ container, children }: {
  container: HTMLElement | null;
  children: ReactNode;
}) {
  return <PortalContainer.Provider value={container}>{children}</PortalContainer.Provider>;
}

export function usePortalContainer() {
  return useContext(PortalContainer);
}

/** Radix handles Escape in capture, before a Base UI menu gets to dismiss itself. */
export function keepOpenForMenu(container: HTMLElement | null) {
  return (event: KeyboardEvent) => {
    if (container?.querySelector('[role="listbox"][data-open], [role="menu"][data-open]')) event.preventDefault();
  };
}
