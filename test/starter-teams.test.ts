import { afterEach, expect, it, vi } from "vitest";
import { StarterTeams, loginInput } from "../src/starter-teams.js";

const { execute, desktop } = vi.hoisted(() => ({
  execute: vi.fn(),
  desktop: vi.fn(),
}));
vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  execFile: (file: string, args: string[], opts: unknown, done: (error: Error | null) => void) => {
    execute(file, args, opts);
    done(null);
  },
}));
vi.mock("../src/cli/codex.js", () => ({ findCodex: desktop }));
vi.mock("../src/cli/preflight.js", () => ({
  preflight: async () => ({
    kernels: ["agy", "claude", "codex"].map(kernel => ({ kernel, installed: false, auth: "unknown", modelSource: "unknown" })),
  }),
}));

const local = () => new StarterTeams(
  { get: () => undefined } as never, { profiles: () => [] } as never, {} as never,
  { agents: () => [], create: vi.fn() }, () => false, true, true, "owner",
);
afterEach(() => {
  vi.restoreAllMocks();
  execute.mockReset();
  desktop.mockReset();
});

it.each([
  ["claude", "curl -fsSL https://claude.ai/install.sh | bash && claude auth login"],
  ["codex", "npm install -g @openai/codex && codex login"],
])("uses the same allowlisted %s command for display and execution", async (kernel, command) => {
  const starter = local();
  vi.spyOn(starter, "canOpenTerminal").mockReturnValue(true);
  const plan = await starter.plan("owner");
  expect(plan.report.kernels.find(k => k.kernel === kernel)).toMatchObject({ installCommand: command });
  expect(plan.report.kernels.find(k => k.kernel === "agy")).not.toHaveProperty("installCommand");
  expect(execute).not.toHaveBeenCalled();
  await expect(starter.openLoginTerminal("owner", { kernel, install: true }, true)).resolves.toEqual({ opened: true, kernel, command });
  expect(execute).toHaveBeenCalledExactlyOnceWith("/usr/bin/osascript", expect.arrayContaining([command]), { timeout: 10000 });
});

it("rejects arbitrary commands, unsupported installation, remote owners and unconfirmed requests", async () => {
  const starter = local();
  for (const input of [
    { kernel: "agy", install: true }, { kernel: "claude", command: "anything" },
    { kernel: "codex", install: "yes" }, { kernel: "other", install: true },
  ]) expect(loginInput.safeParse(input).success).toBe(false);
  const body = { kernel: "claude", install: true };
  await expect(starter.openLoginTerminal("other", body, true)).rejects.toThrow("terminal_open_unsupported");
  await expect(starter.openLoginTerminal("owner", body, false)).rejects.toThrow("human_confirmation_required");
  expect(execute).not.toHaveBeenCalled();
});

it("keeps login-only commands separate and quotes a bundled Codex executable", async () => {
  const starter = local();
  vi.spyOn(starter, "canOpenTerminal").mockReturnValue(true);
  await starter.openLoginTerminal("owner", { kernel: "claude" }, true);
  expect(execute.mock.calls[0]?.[1].at(-1)).toBe("claude auth login");
  desktop.mockReturnValue({ desktop: true, command: "/Applications/Example App/Codex" });
  await starter.openLoginTerminal("owner", { kernel: "codex" }, true);
  expect(execute.mock.calls[1]?.[1]).toContainEqual(expect.stringContaining("quoted form of item 1"));
  expect(execute.mock.calls[1]?.[1].at(-1)).toBe("/Applications/Example App/Codex");
});
