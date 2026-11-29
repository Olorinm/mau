/** Additional kernels supported by partner profiles. The main kernel may be any kernel the Host runs. */
export const PARTNER_KERNELS = ["codex", "claude", "agy", "dsh", "pi", "opencode", "kimi", "hermes", "openclaw"] as const;
export type PartnerKernel = typeof PARTNER_KERNELS[number];

/** Agent Kit alpha.19 expects an explicit network selection on both create and resume. */
export const MODEL_SERVICES = ["openai", "anthropic", "google", "deepseek", "google-account"] as const;

/** Codex reports the shell commands that connector CLIs in the environment relay through. */
export const shellRelay = (kernel: string | undefined) => kernel === "codex";
