/** Additional kernels supported by partner profiles. The main kernel may be any kernel the Host runs. */
export const PARTNER_KERNELS = ["codex", "claude", "agy", "dsh", "pi", "opencode", "kimi", "hermes", "openclaw"] as const;
export type PartnerKernel = typeof PARTNER_KERNELS[number];
