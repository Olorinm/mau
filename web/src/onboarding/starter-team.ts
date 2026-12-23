/**
 * The starter team: three partners whose models differ, so that a delegated task and a `/discuss` show what several
 * models are for. Which model a seat runs on is resolved against the kernels that are signed in on this computer
 * (`mau doctor`), and the page always says which one that is.
 */
export type StarterRole = "leader" | "advisor" | "engineer";
export type KernelId = "agy" | "claude" | "codex" | "pi" | "hermes" | "opencode";

export interface KernelInfo {
  status?: "missing" | "signedOut" | "timeout" | "checking" | "unknown" | "ready";
  id: KernelId;
  /** The product the owner signs in to. */
  product: string;
  model: string;
  /** What signs it in, run in a terminal. */
  login: string;
  installCommand?: string;
}
export const starterKernels: Record<KernelId, KernelInfo> = {
  agy: { id: "agy", product: "Antigravity", model: "gemini-4-neon", login: "agy login" },
  claude: { id: "claude", product: "Claude", model: "opus-5.5", login: "claude auth login" },
  codex: { id: "codex", product: "Codex", model: "gpt-6.3-astra", login: "codex login" },
  pi: { id: "pi", product: "Pi", model: "default", login: "pi" },
  hermes: { id: "hermes", product: "Hermes", model: "default", login: "hermes model" },
  opencode: { id: "opencode", product: "OpenCode", model: "default", login: "opencode auth login" },
};

export interface StarterSeatSpec {
  role: StarterRole;
  /** The seed its pixel figure is drawn from, and the figure itself. */
  seed: string;
  figure: string;
  name: [zh: string, en: string];
  /** A few words under the name. */
  tagline: [zh: string, en: string];
  /** What it says of itself in a speech bubble when the pointer is on it: one cheeky line. */
  quip: [zh: string, en: string];
  /** The partner's `duty` (at most 200 characters): what the others read to decide who gets which work. */
  duty: [zh: string, en: string];
  /** The kernels this seat prefers, best first. */
  prefers: readonly KernelId[];
}

export const starterSeats: readonly StarterSeatSpec[] = [
  {
    role: "leader", seed: "starter:leader", figure: "cat:0",
    name: ["Leader", "Leader"],
    tagline: ["表达 · 审美 · 调度", "Writing · taste · orchestration"],
    quip: ["写文案和派活找我", "Words and who-does-what: me"],
    duty: [
      "负责和你对话、拆解任务并分派给合适的伙伴；擅长文字表达、文案润色、长上下文与多模态综合，以及界面与视觉审美。需要深度推理找顾问，需要动手实现找工程师。",
      "Talks with you, breaks work down and hands it to the right partner. Strong at writing and polish, long-context and multimodal synthesis, and visual taste. Sends deep reasoning to the Advisor and hands-on work to the Engineer.",
    ],
    prefers: ["agy", "claude", "codex"],
  },
  {
    role: "advisor", seed: "starter:advisor", figure: "owl:0",
    name: ["顾问", "Advisor"],
    tagline: ["架构 · 推理 · 把关", "Design · reasoning · review"],
    quip: ["我负责挑刺把关", "I poke holes in plans"],
    duty: [
      "负责系统架构、深度逻辑推理和复杂方案的取舍；在 /discuss 里做独立的批判性评审，指出风险、漏洞和更简单的做法。不负责日常执行。",
      "Owns system architecture, deep reasoning and hard design trade-offs. In /discuss gives an independent critical review: risks, gaps and simpler options. Does not do day-to-day execution.",
    ],
    prefers: ["claude", "agy", "codex"],
  },
  {
    role: "engineer", seed: "starter:engineer", figure: "fox:0",
    name: ["工程师", "Engineer"],
    tagline: ["实现 · 调试 · 脚本", "Build · debug · scripts"],
    quip: ["代码排错归我", "Bugs are mine"],
    duty: [
      "负责代码实现、代码库调查、调试与测试，以及数据处理和脚本执行。拿到明确任务后直接动手，并用可验证的结果回报。",
      "Owns implementation, codebase investigation, debugging and testing, plus data and script work. Takes a clear task, does it, and reports back with results that can be checked.",
    ],
    prefers: ["codex", "claude", "agy"],
  },
];

export interface StarterSeat extends StarterSeatSpec {
  /** The kernel it runs on now; none: the seat waits for a sign-in. */
  kernel?: KernelInfo;
  /** The kernel it would rather run on, when that one is not signed in. */
  wants?: KernelInfo;
  /** `active`: on its preferred kernel. `fallback`: on another one for now. `waiting`: not created until a kernel is signed in. */
  state: "active" | "fallback" | "waiting";
}

export const modelTag = (kernel: KernelInfo) => `${kernel.id} · ${kernel.model}`;
