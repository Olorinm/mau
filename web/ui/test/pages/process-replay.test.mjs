import assert from "node:assert/strict";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { readFileSync } from "node:fs";
import { projectHostMessage } from "../../dist/agent-host.js";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { RunMessage, createActivityModel, createRunModel } from "../../dist/pages/index.js";
import { presentationLabels } from "../../src/pages/presentation/labels.ts";

const tr = (key, values = {}) =>
  (presentationLabels["zh-CN"][key] ?? key).replace(/\{(\w+)\}/g, (_, name) => String(values[name] ?? ""));
const model = createActivityModel(tr);
const surface = createRunModel(tr, model);

test("458 anonymized runs preserve edit paths, diffs, stage order and readable titles", () => {
  const runs = JSON.parse(gunzipSync(readFileSync(new URL("./fixtures/process-458.json.gz", import.meta.url))));
  assert.equal(runs.length, 458);
  let redacted = 0,
    paired = 0,
    successful = 0;
  let edits = 0,
    diffs = 0,
    count = 0,
    fallback = 0,
    stages = 0,
    mixed = 0;
  for (const [index, run] of runs.entries()) {
    const parts = projectHostMessage(run.events, { answer: run.answer });
    const { processGroups } = surface.splitAssistantPartsForSurface(parts, String(index));
    if (run.kernel === "agy" && parts.some((part) => part.type === "note")) {
      redacted++;
      const answer = parts
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("");
      for (const note of parts.filter((part) => part.type === "note")) assert.ok(!answer.includes(note.text));
    }
    const bridgeIds = new Set(run.events.filter((e) => e.tool?.startsWith("Run mcp_agent-host_")).map((e) => e.callId));
    paired += bridgeIds.size;
    assert.equal(
      parts.some((p) => p.type === "tool" && p.toolId?.startsWith("Run mcp_agent-host_")),
      false,
    );
    const entries = surface.processGroupsToActivityEntries(processGroups);
    count += entries.length;
    if (index === 402) {
      // The 197 original Codex tools plus restored legacy notifications.
      assert.equal(new Set(run.events.filter((e) => e.type === "native.tool").map((e) => e.callId)).size, 197);
      assert.equal(entries.length, 203);
    }
    if (run.status === "completed") {
      successful++;
      const html = renderToStaticMarkup(createElement(RunMessage, { status: "done", id: String(index), parts }));
      const heading = html.match(/class="og-disclosure-summary">([\s\S]*?)<\/button>/)?.[1] ?? "";
      assert.doesNotMatch(heading, /含异常退出|个错误|\d+ errors?|abnormal exit|external action failed/i);
    }
    for (const { item } of entries) {
      const kind = model.activityItemKind(item);
      const title = model.activityItemTitle(item);
      assert.ok(title.trim());
      assert.doesNotMatch(title, /""|''|\n|�|action: list|sessionId:|mcp_agent-host_/);
      if (item.type === "tool") {
        assert.equal(item.call?.detail, undefined);
        assert.equal(item.result?.detail, undefined);
      }
      if (kind === "edit") {
        edits++;
        const paths = model.editActivityInfo(item).fullPaths;
        assert.equal(new Set(paths).size, 1);
        assert.equal(paths.length, 1);
        if (model.editDiffFromItem(item)) diffs++;
      }
      if (kind === "tool") fallback++;
    }
    const nodes = model.buildActivityRenderNodes(entries);
    assert.deepEqual(
      nodes.flatMap((node) => (node.type === "stage" ? node.entries : [node.entry])),
      entries,
    );
    for (const node of nodes)
      if (node.type === "stage") {
        stages++;
        const kinds = new Set(node.entries.map((entry) => model.activityItemKind(entry.item)));
        if (kinds.size > 1) mixed++;
        assert.equal(new Set(node.entries.map((entry) => entry.groupKey)).size, 1);
        assert.equal(kinds.has("edit") || kinds.has("collab"), false);
      }
  }
  assert.deepEqual({ count, stages, mixed }, { count: 5355, stages: 519, mixed: 266 });
  assert.deepEqual({ successful, redacted, paired }, { successful: 450, redacted: 50, paired: 26 });
  assert.equal(diffs, 279);
  assert.equal(edits, 284);
  assert.ok(count > 5000 && fallback / count < 0.01);
  assert.ok(mixed > 0);
});

test("mixed stages stop at edits and collaboration, prefer Claude's summary and preserve details", () => {
  const call = (id, tool, input = {}) => [
    { type: "tool.started", tool, callId: id, input },
    { type: "tool.finished", tool, callId: id, result: { success: true } },
  ];
  const events = [
    ...call("a", "session_search", { action: "list", limit: 4 }),
    ...call("b", "Bash", { command: "pwd" }),
    { type: "tool.summary", callIds: ["a", "b"], summary: "检查会话" },
    ...call("c", "partners", { action: "roster" }),
    ...call("d", "Read"),
    ...call("e", "proactive_work"),
    ...call("f", "Edit", { file_path: "src/f.ts" }),
    {
      type: "native.tool",
      callId: "g",
      phase: "finished",
      native: { type: "commandExecution", command: "grep text", exitCode: 1 },
    },
  ];
  const parts = projectHostMessage(events, { answer: "Done." });
  const { processGroups } = surface.splitAssistantPartsForSurface(parts, "sample");
  const entries = surface.processGroupsToActivityEntries(processGroups);
  const nodes = model.buildActivityRenderNodes(entries);
  assert.deepEqual(
    nodes.map((x) => x.type),
    ["stage", "item", "stage", "item", "item"],
  );
  assert.equal(model.stageTitle(nodes[0].entries.map((x) => x.item)), "检查会话");
  assert.match(model.activityItemOpened(entries.at(-1).item), /exit 1/);
  const html = renderToStaticMarkup(
    createElement(RunMessage, {
      id: "sample",
      parts,
      status: "done",
      plan: [
        { title: "A", status: "completed" },
        { title: "B", status: "pending" },
      ],
    }),
  );
  assert.match(html, /1\/2 steps/);
  assert.doesNotMatch(html, /✓|action: list|abnormal exit|1 error/);
});

test("a one-line replacement retains context without deleting unchanged lines", () => {
  const native = {
    sessionUpdate: "tool_call_update",
    kind: "edit",
    status: "completed",
    title: "edit_file",
    rawInput: { Path: "src/main.ts", Target: "not/a/file" },
    rawOutput: {},
    content: [{ type: "diff", path: "src/main.ts", oldText: "start\nbefore\nend", newText: "start\nafter\nend" }],
  };
  const [item] = model.buildActivityItems(
    projectHostMessage([{ type: "native.tool", phase: "finished", callId: "diff", native }]),
  );
  assert.deepEqual(model.editActivityInfo(item).fullPaths, ["src/main.ts"]);
  assert.deepEqual(
    model.editDiffFromItem(item).map((x) => x.kind),
    ["context", "del", "add", "context"],
  );
});

test("a finished process uses the same concise summary before and after opening", () => {
  const render = props => renderToStaticMarkup(createElement(RunMessage, { id: "summary", parts: [], status: "done", ...props }));
  const parts = projectHostMessage([{ type: "native.tool", callId: "cmd", phase: "finished",
    native: { type: "commandExecution", command: "pwd", exitCode: 0 } }]);
  for (const [props, expected] of [
    [{}, "Process"],
    [{ duration: "12s" }, "12s"],
    [{ duration: "45s", processSummary: { plan: { done: 3, total: 3 } } }, "45s · ✓ 3/3 steps"],
    [{ duration: "233s", processSummary: { plan: { done: 1, total: 3 } } }, "233s · 1/3 steps"],
    [{ duration: "18s", processSummary: { rejected: true } }, "18s · Declined"],
    [{ status: "interrupted", statusText: "Cancelled", duration: "10s" }, "Cancelled · 10s"],
    [{ status: "interrupted", statusText: "Interrupted, awaiting confirmation" }, "Interrupted, awaiting confirmation"],
    [{ status: "failed", statusText: "Model refused the request" }, "Model refused the request"],
    [{ status: "failed", statusText: "Execution failed", duration: "5s" }, "Execution failed · 5s"],
  ]) {
    for (const state of [{ placeholder: {} }, { parts }]) {
      const html = render({ ...props, ...state });
      assert.ok(html.includes(`<span>${expected}</span>`), html);
      assert.doesNotMatch(html, /Processed/);
    }
  }
});

test("parallel in-progress steps each have a paw while the turn runs", () => {
  const plan = ["in_progress", "in_progress", "pending"].map((status, i) => ({ status, title: "Step " + i }));
  const html = renderToStaticMarkup(createElement(RunMessage, { id: "parallel", status: "running", parts: [], plan }));
  assert.equal(html.match(/class="mau-paw"/g)?.length, 2);
  assert.equal(html.match(/data-state="in_progress"/g)?.length, 2);
});
