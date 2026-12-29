import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { SelfUpdate } from "../../../src/cli/self-update.js";

it("offers only complete changed runtime builds, ignoring web, map and timestamp changes", () => {
  const root = mkdtempSync(join(tmpdir(), "source-build-"));
  try {
    mkdirSync(join(root, "dist/cli"), { recursive: true });
    mkdirSync(join(root, "web/dist"), { recursive: true });
    const write = (path: string, content: string) => writeFileSync(join(root, path), content);
    const build = () => execFileSync(process.execPath, [resolve("scripts/build-stamp.mjs")], { cwd: root });
    write("package.json", '{"version":"1.0.0"}');
    write("package-lock.json", "{}");
    write("dist/cli/local.js", "old");
    build();
    const update = new SelfUpdate(root);
    expect(update.runningBuild?.buildId).toMatch(/^[a-f0-9]{64}$/);
    write("web/dist/version.json", '{"buildId":"web"}');
    write("dist/cli/local.js.map", "new map");
    build();
    expect(update.sourceTarget()).toBeUndefined();
    write("dist/cli/local.js", "new");
    execFileSync(process.execPath, [resolve("scripts/build-stamp.mjs"), "--begin"], { cwd: root });
    expect(update.sourceTarget()).toBeUndefined();
    write("dist/build.json", "{");
    expect(update.sourceTarget()).toBeUndefined();
    build();
    expect(update.sourceTarget()?.buildId).toBe(new SelfUpdate(root).runningBuild?.buildId);
    expect(update.sourceTarget()?.buildId).not.toBe(update.runningBuild?.buildId);
    expect(new SelfUpdate(root).sourceTarget()).toBeUndefined();
  } finally { rmSync(root, { recursive: true, force: true }); }
});
