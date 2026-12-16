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

// Keep discovery local to Mau. Desktop launches often inherit a minimal PATH.
export function findCodex({
  path = process.env.PATH ?? "",
  platform = process.platform,
  applications = ["/Applications", resolve(homedir(), "Applications")],
  cwd = process.cwd(),
} = {}) {
  for (const directory of path.split(delimiter)) {
    if (!directory) continue;
    const command = resolve(cwd, directory, "codex");
    if (executable(command)) return { command, desktop: false };
  }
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
