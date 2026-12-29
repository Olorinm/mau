import { expect, it } from "vitest";
import { modelCatalog, resultPage, toolFailure, visibleResult } from "../../src/tool-output.js";

it("projects large catalogs after authorization and keeps the owner policy and exact-name schema", () => {
  const tool = { name: "x__read", risk: "read", description: "x".repeat(300) + " The owner does not allow: deletion.",
    inputSchema: { type: "object", description: "s".repeat(9000) } };
  const value = { status: "completed", tools: [tool, { name: "x__read_other" }] };
  expect(modelCatalog(value)).toMatchObject({ tools: [
    { name: tool.name, risk: "read", policy: "The owner does not allow: deletion." }, { name: "x__read_other" },
  ] });
  expect(JSON.stringify(modelCatalog(value))).not.toContain("inputSchema");
  expect(modelCatalog(value, tool.name)).toEqual({ status: "completed", tools: [tool] });
  expect(modelCatalog(value, "hidden")).toMatchObject({ tools: [] });
  const small = { tools: [{ name: "x__read", inputSchema: {} }] };
  expect(modelCatalog(small)).toEqual(small);
});

it("preserves identifiers, shell bytes and unknown outcomes", () => {
  const raw = { output: '{"id":9876543210123456789}' };
  expect(visibleResult(raw, true)).toEqual(raw);
  expect(visibleResult({ output: "[1,2]" }, true)).toEqual({ output: [1, 2] });
  expect(visibleResult({ output: "[1,2]" }, true, true)).toEqual({ output: "[1,2]" });
  expect(visibleResult({ status: "uncertain", error: "request_failed" }, true)).toMatchObject({ isError: true, outcome: "unknown" });
  expect(JSON.stringify(toolFailure("connected_apps", new Error("private data")))).not.toContain("private data");
});

it("round trips UTF-8 and escaped JSON without nesting fallback references", () => {
  const text = JSON.stringify({ text: '龙🌍"\\\n'.repeat(20000) });
  let seen = "", offset = 0;
  while (offset < Buffer.byteLength(text)) {
    const page = resultPage(text, offset);
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(100_000);
    seen += page.text;
    if (!page.nextOffset) break;
    expect(page.nextOffset).toBeGreaterThan(offset);
    offset = page.nextOffset;
  }
  expect(seen).toEqual(text);
});
