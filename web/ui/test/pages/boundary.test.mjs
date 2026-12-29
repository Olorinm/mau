import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile, readdir } from "node:fs/promises";
import ts from "typescript";
async function files(dir) {
  return (
    await Promise.all(
      (await readdir(dir, { withFileTypes: true })).map((item) =>
        item.isDirectory()
          ? files(`${dir}/${item.name}`)
          : `${dir}/${item.name}`,
      ),
    )
  ).flat();
}
test("public package has no product protocol, transport, storage or backend dependencies", async () => {
  const manifest = JSON.parse(await readFile("package.json", "utf8"));
  assert.ok(
    !Object.keys(manifest.dependencies).some((name) =>
      /opengrove|agent-host|agent-router|agent-environment|matrix|zod|react-query|react-router/.test(
        name,
      ),
    ),
  );
  const forbidden = new Set([
    "fetch",
    "XMLHttpRequest",
    "WebSocket",
    "EventSource",
    "localStorage",
    "sessionStorage",
    "indexedDB",
  ]);
  for (const path of (await files("src")).filter((path) =>
    /\.[jt]sx?$/.test(path),
  )) {
    const source = await readFile(path, "utf8");
    const tree = ts.createSourceFile(
      path,
      source,
      ts.ScriptTarget.Latest,
      true,
    );
    function visit(node) {
      if (ts.isIdentifier(node))
        assert.ok(!forbidden.has(node.text), `${path}: ${node.text}`);
      if (ts.isStringLiteral(node))
        assert.ok(
          !/^(?:@opengrove\/|#protocol|@olorinm\/agent-(?:host|router|environment))|\/(?:auth\/session|ask\/stream|_mau|_agent-router)|x-opengrove-token|opengrove-desktop:/.test(
            node.text,
          ),
          `${path}: ${node.text}`,
        );
      ts.forEachChild(node, visit);
    }
    visit(tree);
  }
  const entry = await readFile("dist/pages/index.d.ts", "utf8");
  assert.doesNotMatch(
    entry,
    /mountFrontend|FrontendOptions|apiBase|passwordLogin|import .*style\.css/,
  );
});
