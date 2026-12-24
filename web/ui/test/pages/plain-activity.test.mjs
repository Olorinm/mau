import assert from "node:assert/strict";
import { test } from "node:test";
import { rm } from "node:fs/promises";
import { projectHostMessage, projectHostInteraction, placeHostInteraction } from "../../dist/agent-host.js";

/** The activity model with the labels of one language, built from the sources. */
async function models() {
  const { build } = await import("esbuild");
  const files = [".plain-model-" + process.pid + ".mjs", ".plain-labels-" + process.pid + ".mjs"];
  await build({ entryPoints: ["src/pages/process/activity-model.ts"], outfile: files[0], bundle: true, platform: "node", format: "esm", packages: "external", loader: { ".css": "empty" } });
  await build({ entryPoints: ["src/pages/presentation/labels.ts"], outfile: files[1], bundle: true, platform: "node", format: "esm" });
  try {
    const { createActivityModel } = await import("../../" + files[0]);
    const { presentationLabels } = await import("../../" + files[1]);
    return Object.fromEntries(["zh-CN", "en"].map((language) => [language, createActivityModel((key, values = {}) =>
      (presentationLabels[language][key] ?? key).replace(/\{(\w+)\}/g, (_, name) => String(values[name] ?? "")))]));
  } finally { for (const file of files) await rm(file, { force: true }); }
}

// Tool events as each kernel's Host reports them (shapes taken from recorded runs).
let seq = 0;
const claude = (name, input) => { const id = "toolu_" + ++seq; return [
  { type: "native.tool", runId: "run", phase: "started", callId: id, tool: name, native: { type: "tool_use", id, name, input, caller: { type: "direct" } } },
  { type: "native.tool", runId: "run", phase: "finished", callId: id, native: { tool_use_id: id, type: "tool_result", content: "ok", is_error: false } }]; };
const codex = (command, commandActions) => { const id = "exec-" + ++seq, item = (status) => ({ type: "commandExecution", id, command: `/bin/sh -lc ${JSON.stringify(command)}`,
  cwd: "/repo", status, commandActions, aggregatedOutput: status === "completed" ? "ok" : null, exitCode: status === "completed" ? 0 : null });
  return [{ type: "native.tool", runId: "run", phase: "started", callId: id, native: item("inProgress") }, { type: "native.tool", runId: "run", phase: "finished", callId: id, native: item("completed") }]; };
const acp = (kind, title, args, path) => { const id = "call_" + ++seq, update = (sessionUpdate, status) => ({ sessionUpdate, toolCallId: id, name: title, title, args, status, kind,
  ...(path ? { locations: [{ path }] } : {}), rawInput: args, id });
  return [{ type: "native.tool", runId: "run", phase: "started", callId: id, tool: title, native: update("tool_call", "in_progress") },
    { type: "native.tool", runId: "run", phase: "finished", callId: id, tool: title, native: update("tool_call_update", "completed") }]; };
const product = (tool, input, result) => { const id = "run:tool:" + ++seq; return [{ type: "tool.started", runId: "run", callId: id, tool, input },
  { type: "tool.finished", runId: "run", callId: id, tool, result: { success: true, contentItems: [{ type: "inputText", text: JSON.stringify(result) }] } }]; };
const items = (model, events) => model.buildActivityItems(projectHostMessage(events.flat(), { active: false }).filter((part) => part.type === "tool"));
const titles = (model, events) => items(model, events).map((item) => model.activityItemTitle(item));

test("a Claude command is named by the sentence Claude wrote for it", async () => {
  const { "zh-CN": zh, en } = await models();
  const events = [claude("Bash", { command: "cd /repo && git status -sb && git log --oneline | head -30", description: "查看仓库状态、分支和改动范围" })];
  const [item] = items(zh, events);
  assert.equal(zh.activityItemKind(item), "command");
  assert.equal(zh.activityItemTitle(item), "查看仓库状态、分支和改动范围");
  assert.equal(en.activityItemTitle(items(en, events)[0]), "查看仓库状态、分支和改动范围");
  // Without a description the row names the programs the command ran, not the command.
  assert.deepEqual(titles(zh, [claude("Bash", { command: "cd /repo && git status -sb && git log --oneline | head -30" })]), ["已运行 git status、git log、head"]);
});

test("a failed attempt keeps its command title, stage summary and retry counts", async () => {
  const { "zh-CN": zh, en } = await models();
  const command = "python3 - <<'PY'\nprint(data['price'])\nPY";
  const description = "检查价格字段";
  const failed = claude("Bash", { command, description });
  Object.assign(failed[1].native, { is_error: true, content: "", exit_code: 1, error: "KeyError: price" });
  const retry = claude("Bash", { command: "pwd" });
  const group = items(zh, [failed, retry]);
  assert.equal(zh.activityItemStatus(group[0]), "error");
  assert.equal(zh.activityItemTitle(group[0]), description);
  assert.equal(zh.stageTitle(group), "已运行 2 条命令");
  assert.equal(zh.summarizeActivityItems(group), "已运行 2 条命令");
  assert.equal(en.summarizeActivityItems(group), "Ran 2 commands");
  const summary = { type: "tool.summary", callIds: [failed[0].callId, retry[0].callId], summary: "核对价格" };
  assert.equal(zh.stageTitle(items(zh, [failed, retry, summary])), summary.summary);
  delete failed[0].native.input.description;
  const [plain] = items(zh, failed);
  assert.equal(zh.activityItemTitle(plain), "已运行 python3 脚本");
  assert.equal(en.activityItemTitle(plain), "Ran a python3 script");
});

test("opening a failed command includes the exit code, output and complete diagnostic once", async () => {
  const { "zh-CN": zh } = await models();
  const error = "Traceback\n" + "x".repeat(240) + "\nKeyError: price";
  const [start, end] = codex("python3 check.py", [{ type: "unknown" }]);
  Object.assign(end.native, { status: "failed", exitCode: 3, error });
  for (const output of ["", "started", "started\n" + error, "x".repeat(32000) + error]) {
    end.native.aggregatedOutput = output;
    const [item] = items(zh, [start, end]);
    const detail = zh.activityItemOpened(item);
    assert.ok(detail.startsWith("/repo $ python3 check.py\n\nexit 3\n\n"));
    assert.ok(detail.includes(output.slice(0, 32000)));
    assert.ok(detail.endsWith(error));
    assert.equal(detail.split(error).length, 2);
  }
});

test("a command without a description is named by the programs it ran", async () => {
  const { "zh-CN": zh, en } = await models();
  const cases = [
    ["git rev-parse main feat/coupon && git diff main...feat/coupon && git show feat/coupon:billing.py && git diff --stat", "已运行 git rev-parse、git diff、git show", "Ran git rev-parse, git diff, git show"],
    // What is inside quotes is not a separator, and an option before the subcommand is not the subcommand.
    ["git -C /repo ls-tree -r --name-only feat/coupon && git grep -n -E 'order_total|优惠券|coupon' feat/coupon", "已运行 git ls-tree、git grep", "Ran git ls-tree, git grep"],
    ["PYTHONDONTWRITEBYTECODE=1 python3 - <<'PY'\nfrom billing import order_total\nprint(order_total([], None))\nPY", "已运行 python3 脚本", "Ran a python3 script"],
    ["python3 -B -m unittest discover -s /repo -v", "已运行 python3 -m unittest", "Ran python3 -m unittest"],
    ["ls -la /repo; npm test; cargo build; make; echo done", "已运行 ls、npm test、cargo build 等 5 个", "Ran ls, npm test, cargo build and 2 more"],
  ];
  for (const [command, chinese, english] of cases) {
    assert.deepEqual(titles(zh, [codex(command, [{ type: "unknown", command }])]), [chinese]);
    assert.deepEqual(titles(en, [codex(command, [{ type: "unknown", command }])]), [english]);
  }
});

test("Codex's own reading of a command decides what the row says", async () => {
  const { "zh-CN": zh } = await models();
  const read = items(zh, [codex("sed -n 1,40p billing.py", [{ type: "read", command: "sed -n 1,40p billing.py", name: "billing.py", path: "/repo/billing.py" }])])[0];
  assert.equal(zh.activityItemKind(read), "read");
  assert.equal(zh.activityItemTitle(read), "已读取 billing.py");
  const listed = items(zh, [codex("rg --files -g '*.py'", [{ type: "listFiles", command: "rg --files -g '*.py'", path: null }])])[0];
  assert.equal(zh.activityItemKind(listed), "read");
  const searched = items(zh, [codex("rg -n order_total src", [{ type: "search", command: "rg -n order_total src", query: "order_total", path: "src" }])])[0];
  assert.equal(zh.activityItemKind(searched), "search");
  assert.match(zh.activityItemTitle(searched), /order_total/);
  // A command Codex could not classify is a command, whatever it starts with.
  const unknown = items(zh, [codex("cat a.py && python3 -m unittest", [{ type: "unknown", command: "cat a.py && python3 -m unittest" }])])[0];
  assert.equal(zh.activityItemKind(unknown), "command");
});

test("an ACP call is read by the kind and the location its agent gave", async () => {
  const { "zh-CN": zh } = await models();
  const events = [
    acp("read", "File repos/demo/billing.py", { Path: "/home/user/workspace/repos/demo/billing.py" }, "/home/user/workspace/repos/demo/billing.py"),
    acp("execute", "python3 -B -m unittest discover -s /repo -v", { CommandLine: "python3 -B -m unittest discover -s /repo -v", WaitMsBeforeAsync: 1000 }),
    // OpenCode names every call but a command by its tool; the path is in the locations alone.
    acp("read", "read", { filePath: "src/app.ts" }, "/repo/src/app.ts"),
    acp("edit", "edit", { filePath: "src/app.ts" }, "/repo/src/app.ts"),
    acp("search", "grep", { pattern: "order_total" }),
  ];
  const shown = items(zh, events);
  assert.deepEqual(shown.map((item) => zh.activityItemKind(item)), ["read", "command", "read", "edit", "search"]);
  assert.equal(zh.activityItemTitle(shown[0]), "已读取 billing.py");
  assert.equal(zh.activityItemTitle(shown[1]), "已运行 python3 -m unittest");
  assert.equal(zh.activityItemTitle(shown[2]), "已读取 app.ts");
});

test("what a kernel does for itself is not a row, and one call is one row", async () => {
  const { "zh-CN": zh } = await models();
  const ask = { action: "message", to: "reviewer", intent: "ask", text: "请做合并前审查。" };
  const events = [
    claude("ToolSearch", { query: "select:mcp__agent_host__partners", max_results: 3 }),
    claude("Bash", { command: "git diff main...feat/coupon", description: "导出待审的完整改动" }),
    // Claude reports the product tool it calls through MCP, and the Host reports the same call as the product's own.
    claude("mcp__agent_host__partners", ask), product("partners", ask, { status: "sent", to: "reviewer" }),
  ];
  assert.deepEqual(titles(zh, events), ["导出待审的完整改动", "询问 reviewer"]);
  // A product tool the Host did not report stays visible under the name its kernel gave.
  assert.equal(items(zh, [claude("mcp__agent_host__memory", { action: "read" })]).length, 1);
});

test("an opened row is what was run and what it printed, or what was written", async () => {
  const { "zh-CN": zh } = await models();
  const opened = (events) => items(zh, events).map((item) => zh.activityItemOpened(item));
  assert.deepEqual(opened([codex("git status", [{ type: "unknown", command: "git status" }])]), ["/repo $ git status\n\nok"]);
  assert.deepEqual(opened([claude("Bash", { command: "npm test", description: "跑测试" })]), ["$ npm test\n\nok"]);
  const ask = { action: "message", to: "reviewer", intent: "ask", text: "请做合并前审查。" };
  assert.deepEqual(opened([product("partners", ask, { status: "sent", to: "reviewer" })]), ["请做合并前审查。"]);
  // A call that ran nothing and told nobody anything opens as the caller's record of it, which is not this.
  assert.deepEqual(opened([claude("Read", { file_path: "/repo/a.py" })]), [""]);
});

test("the summary of a run counts what was done, each kind once", async () => {
  const { "zh-CN": zh, en } = await models();
  const ask = { action: "message", to: "reviewer", intent: "ask", text: "请做合并前审查。" };
  const events = [
    acp("read", "read", { filePath: "a.py" }, "/repo/a.py"), acp("read", "read", { filePath: "b.py" }, "/repo/b.py"),
    claude("Bash", { command: "npm test", description: "跑测试" }), claude("Bash", { command: "git commit -m x", description: "提交" }),
    product("partners", ask, { status: "sent", to: "reviewer" }),
  ];
  assert.equal(zh.summarizeActivityItems(items(zh, events), { includeReasoning: false }), "已探索 2 个文件 · 已运行 2 条命令 · 询问 reviewer");
  assert.equal(en.summarizeActivityItems(items(en, events), { includeReasoning: false }), "Explored 2 files · Ran 2 commands · Asked reviewer");
});

test("a command's result stays with the step it began when the partner spoke in between", async () => {
  const { build } = await import("esbuild");
  const file = ".plain-run-" + process.pid + ".mjs";
  await build({ entryPoints: ["src/pages/process/run-model.ts"], outfile: file, bundle: true, platform: "node", format: "esm", packages: "external", loader: { ".css": "empty" } });
  try {
    const { "zh-CN": zh } = await models();
    const { createRunModel } = await import("../../" + file);
    const run = createRunModel((key) => key, zh);
    const [started, finished] = codex("git status", [{ type: "unknown", command: "git status" }]);
    const parts = projectHostMessage([started, { type: "assistant.delta", runId: "run", text: "先看一下。" }, finished, {...started, callId: "next"}], { active: true });
    const { processGroups } = run.splitAssistantPartsForSurface(parts, "message");
    // One step, whole in the group its call opened: nothing of it is left after what was said.
    assert.deepEqual(processGroups.map((group) => group.type === "activity" ? group.parts.map((part) => part.phase) : group.type), [["call", "result"], "note", ["call"]]);
    const [entry] = run.processGroupsToActivityEntries(processGroups);
    assert.equal(zh.activityItemOpened(entry.item), "/repo $ git status\n\nok");
  } finally { await rm(file, { force: true }); }
});

test("partner bridge records match one Host invocation and preserve independent failures", async () => {
  const { "zh-CN": zh } = await models();
  const ask = { action: "message", to: "reviewer", intent: "ask", text: "Review this change." };
  const failed = (to) => {
    const [call, result] = claude("mcp__agent_host__partners", { ...ask, to });
    result.native.is_error = true;
    return [call, result];
  };
  const bridge = claude("mcp__agent_host__partners", ask);
  const host = product("partners", { text: ask.text, intent: "ask", to: "reviewer", action: "message" }, { status: "sent" });
  assert.deepEqual(titles(zh, [failed("advisor"), failed("reviewer"), bridge, host]),
    ["没能询问 advisor", "没能询问 reviewer", "询问 reviewer"]);
  assert.deepEqual(titles(zh, [bridge, claude("mcp__agent_host__partners", ask), host]), ["询问 reviewer", "询问 reviewer"]);
  const id = host[0].callId;
  const native = phase => ({ type: "native.tool", runId: "run", phase, callId: id, tool: "partners",
    native: { type: "dynamicToolCall", id, tool: "partners", arguments: ask, ...(phase === "finished" ? host[1].result : {}) } });
  assert.deepEqual(titles(zh, [native("started"), host, native("finished")]), ["询问 reviewer"]);
});

test("Codex command details retain streamed output when the final item omits it", async () => {
  const { "zh-CN": zh } = await models();
  const [start, end] = codex("pwd", [{ type: "unknown", command: "pwd" }]);
  const delta = text => ({ type: "native.notification", runId: "run",
    notification: { method: "item/commandExecution/outputDelta", params: { itemId: start.callId, delta: text } } });
  for (const value of [null, "", undefined, "final output"]) {
    end.native.aggregatedOutput = value;
    const [item] = items(zh, [start, delta("/re"), delta("po"), end]);
    assert.equal(zh.activityItemOpened(item), "/repo $ pwd\n\n" + (value || "/repo"));
  }
});

// Approval requests as each kernel sends them (shapes taken from recorded runs).
const codexAsk = (itemId, command) => ({ kind: "approval", title: command, native: { method: "item/commandExecution/requestApproval",
  params: { kind: "command", itemId, command, cwd: "/repo", commandActions: [{ type: "unknown", command }] } } });
const claudeAsk = (toolUseID, input) => ({ kind: "approval", title: "Bash", native: { method: "permission",
  params: { name: "Bash", input, displayName: "Bash", description: input.description, toolUseID } } });
const placed = (events, id, request, status) => { const parts = projectHostMessage(events.flat(), { active: false, answer: "done" });
  placeHostInteraction(parts, projectHostInteraction(id, request, { status })); return parts; };

test("an approval that is over is not a record of its own: the step it was about says how it ended", async () => {
  const { "zh-CN": zh, en } = await models();
  const ran = codex("lsof -a -p 65819 -d txt -Fn | grep -Fxq n/App && kill -TERM 65819 && sleep 1 && open -a /App", [{ type: "unknown" }]);
  const command = ran[0].native.command, step = ran[0].callId;
  const allowed = placed([ran], "a1", codexAsk(step, command), "approved");
  assert.deepEqual(allowed.filter((part) => part.phase === "approval"), []);
  assert.equal(allowed.at(-1).text, "done");
  assert.deepEqual(zh.buildActivityItems(allowed.filter((part) => part.type === "tool")).map(zh.activityItemTitle), ["已运行 lsof、grep、kill 等 5 个"]);

  const asked = [{ type: "native.tool", runId: "run", phase: "started", callId: step, native: ran[0].native }];
  for (const [status, zhTitle, enTitle] of [["rejected", "已拒绝 · lsof、grep、kill 等 5 个", "Declined · lsof, grep, kill and 2 more"], ["canceled", "已停止 · lsof、grep、kill 等 5 个", "Stopped · lsof, grep, kill and 2 more"]]) {
    const parts = placed([asked], "a2", codexAsk(step, command), status).filter((part) => part.type === "tool");
    assert.deepEqual(parts.map((part) => part.phase), ["call"]);
    assert.deepEqual(zh.buildActivityItems(parts).map(zh.activityItemTitle), [zhTitle]);
    assert.deepEqual(en.buildActivityItems(parts).map(en.activityItemTitle), [enTitle]);
  }

  const input = { command: "cd /repo && git status -sb && git branch -a", description: "查看仓库状态和分支差异" };
  const use = claude("Bash", input).slice(0, 1);
  for (const [status, prefix] of [["rejected", "已拒绝"], ["canceled", "已停止"]]) {
    const refused = placed([use], "a3", claudeAsk(use[0].callId, input), status).filter((part) => part.type === "tool");
    assert.deepEqual(zh.buildActivityItems(refused).map(zh.activityItemTitle), [prefix + " · " + input.description]);
  }
});

test("an approval without its step is one row before the answer, in the words of a step; a waiting one names its command once", async () => {
  const { "zh-CN": zh } = await models();
  const command = "/bin/zsh -lc \"osascript -e 'tell application id \\\"com.example.app\\\" to quit' && open -a /Applications/App.app\"";
  const parts = placed([], "a1", codexAsk("exec-gone", command), "approved");
  assert.deepEqual(parts.map((part) => part.type === "tool" ? part.phase : part.type), ["approval", "text"]);
  const [item] = zh.buildActivityItems(parts.filter((part) => part.type === "tool"));
  assert.equal(zh.activityItemTitle(item), "已确认 · osascript、open");
  assert.equal(zh.activityItemOpened(item), "/repo $ osascript -e 'tell application id \"com.example.app\" to quit' && open -a /Applications/App.app");

  const input = { command: "cd /repo && git status -sb", description: "查看仓库状态" };
  const waiting = placed([], "a2", claudeAsk("toolu_gone", input), "pending");
  assert.deepEqual(waiting.map((part) => part.type === "tool" ? part.phase : part.type), ["text", "approval"]);
  const [card] = zh.buildActivityItems(waiting.filter((part) => part.type === "tool"));
  assert.equal(zh.activityItemTitle(card), "等待确认 · 查看仓库状态");
  assert.equal(zh.activityItemDetailDisplay(card, { full: true }).label, "cd /repo && git status -sb");
});
