import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, resolve } from "node:path";

function executable(file: string) {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

export function findOnPath(name: string, path = process.env.PATH ?? "", cwd = process.cwd()) {
  for (const directory of path.split(delimiter)) {
    if (!directory) continue;
    const command = resolve(cwd, directory, name);
    if (executable(command)) return command;
  }
}

// Keep discovery local to Mau. Desktop launches often inherit a minimal PATH.
export function findCodex({
  path = process.env.PATH ?? "",
  platform = process.platform,
  applications = ["/Applications", resolve(homedir(), "Applications")],
  cwd = process.cwd(),
} = {}) {
  const executablePath = findOnPath("codex", path, cwd);
  if (executablePath) return { command: executablePath, desktop: false };
  if (platform !== "darwin") return;
  for (const binary of [
    "ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
    "Codex.app/Contents/Resources/codex",
  ]) {
    for (const root of applications) {
      const command = resolve(root, binary);
      if (executable(command)) return { command, desktop: true };
    }
  }
}

// Only named CLI binaries are eligible. Never launch an app bundle's GUI as a CLI.
export function findTool(name: "agy" | "claude", {
  path = process.env.PATH ?? "", cwd = process.cwd(), home = homedir(), platform = process.platform,
  applications = ["/Applications", resolve(home, "Applications")],
  bins = [resolve(home, ".local/bin"), "/opt/homebrew/bin", "/usr/local/bin"],
} = {}) {
  const direct = findOnPath(name, path, cwd);
  if (direct) return direct;
  const subdir = name === "agy" ? ".antigravity/antigravity/bin" : ".claude/local";
  const paths = [...bins, resolve(home, subdir)];
  if (platform === "darwin") {
    for (const root of applications) {
      const resources = resolve(root, name === "agy" ? "Antigravity.app" : "Claude.app", "Contents/Resources");
      paths.push(resources, resolve(resources,"app/bin"), resolve(resources,"bin"));
    }
  }
  return paths.map(dir => resolve(dir,name)).find(executable);
}
