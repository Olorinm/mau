import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("keeps test setup shared, cross-layer dependencies explicit and waits observable", () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const violations: string[] = [];
  const builds: string[] = [];
  for (const relative of readdirSync(root, { recursive: true, encoding: "utf8" })) {
    const path = relative.replaceAll("\\", "/");
    if (path === "unit/test-hygiene.test.ts" || !/\.[cm]?[jt]sx?$/.test(path)) continue;
    const source = readFileSync(root + relative, "utf8");
    builds.push(...Array.from(source.matchAll(/\btsc\b/g), () => path));
    const forbid = (reason: string, pattern: RegExp) => {
      const match = pattern.exec(source);
      if (match) violations.push(`${path}:${source.slice(0, match.index).split("\n").length} ${reason}`);
    };
    forbid("wait for an observable change or use a virtual clock", /\b(?:waitForTimeout\s*\(|settle\s*\(\s*[\d_])/);
    forbid("drive the ledger through the Host or public API", /\b(?:insert(?:\s+or\s+\w+)?\s+into|replace\s+into|update|delete\s+from)\s+["`\[]?ledger_/i);
    forbid("use a per-test output directory", /\/tmp\/[^\n"'`]*\.(?:png|jpe?g|webp)\b/i);
    if (!path.startsWith("browser/")) forbid("launch browsers only in the browser layer", /\.launch(?:PersistentContext)?\s*\(/);
  }
  expect(violations).toEqual([]);
  // One compiler invocation in the project setup, no per-test exceptions.
  expect(builds).toEqual(["fixtures/cli-build.ts"]);
});
