import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { existingMauBundle, installMauBundle } from "../../../src/cli/macos-bundle.js";

it("preserves ordinary directories, unrelated bundles and symlinks at a requested app destination", () => {
  const root = mkdtempSync(join(tmpdir(), "mau-install-"));
  try {
    const folder = join(root, "Applications"), unrelated = join(root, "Other.app"), link = join(root, "Link.app");
    mkdirSync(folder); mkdirSync(unrelated); symlinkSync(unrelated, link);
    writeFileSync(join(unrelated, "keep"), "existing");
    for (const target of [folder, unrelated, link]) {
      expect(() => existingMauBundle(target)).toThrow();
      expect(() => installMauBundle(join(root, "source"), target)).toThrow();
    }
    expect(readFileSync(join(unrelated, "keep"), "utf8")).toBe("existing");
    expect(existingMauBundle(join(root, "New.app"))).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
