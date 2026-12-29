import assert from "node:assert/strict";
import {test} from "node:test";
import {projectHostMessage, projectHostInteraction} from "../dist/agent-host.js";
const native = (id, phase, item) => ({type: "native.tool", runId: "run", callId: id, phase, native: item});
test("preserves native IDs, concurrent same-name calls, output and failure instead of merging by tool name", () => {
 const parts = projectHostMessage([
  {type: "tool.started", runId: "run", callId: "a", tool: "search", input: {query: "a"}},
  {type: "tool.started", runId: "run", callId: "b", tool: "search", input: {query: "b"}},
  {type: "tool.finished", runId: "run", callId: "b", tool: "search", result: {success: false, error: "denied"}},
  {type: "tool.finished", runId: "run", callId: "a", tool: "search", result: {success: true, output: "found"}},
 ]);
 assert.deepEqual(parts.filter(p=>p.phase === "call").map(p=>[p.callId,p.status]), [["a","complete"],["b","error"]]);
 assert.equal(parts.find(p=>p.id === "b:result").input.query, "b");
 assert.equal(parts.find(p=>p.id === "a:result").result.output, "found");
});
test("publishes live command output, preserves finished native payload and commentary order", () => {
 const events = [native("cmd", "started", {id: "cmd", type: "commandExecution", command: "pwd", cwd: "/work"}),
 {type: "native.notification", runId: "run", notification: {method: "item/commandExecution/outputDelta", params: {itemId: "cmd", delta: "/work\n"}}},
 {type: "native.notification", runId: "run", notification: {method: "item/started", params: {item: {id: "note", type: "agentMessage", phase: "commentary"}}}},
 {type: "native.notification", runId: "run", notification: {method: "item/agentMessage/delta", params: {itemId: "note", delta: "Checking"}}}];
 const live = projectHostMessage(events, {active: true});
 assert.equal(live[0].input.aggregatedOutput, "/work\n"); assert.equal(live[1].text, "Checking");
 const complete = projectHostMessage([...events, native("cmd", "finished", {type: "commandExecution", command: "pwd", aggregatedOutput: "/work\n", exitCode: 0})], {answer: "Done"});
 assert.equal(complete[0].status, "complete"); assert.equal(complete.at(-1).text, "Done");
 assert.equal(complete.find(p=>p.phase === "result").result.aggregatedOutput, "/work\n");
});
test("anonymous native calls remain unpaired and partial tool results survive interrupted execution", () => {
 const parts = projectHostMessage([native(undefined, "started", {name: "read"}),native(undefined,"finished",{name:"read",content:"unattributed"}),
 native("pi", "started", {toolName:"read", args:{path:"a"}}),native("pi", "updated",{toolName:"read",partialResult:{output:"partial"}})]);
 assert.notEqual(parts[0].callId, parts[1].callId); assert.equal(parts[0].status, "interrupted");
 const pi = parts.find(p=>p.callId === "pi"); assert.equal(pi.input.path,"a"); assert.equal(pi.result.output,"partial");
});
test("retains approval choice identity/scope and question ids, multiselect and secret fields", () => {
 const request = {kind:"approval", title:"Allow", native:{command:"pwd"}, choices:[{id:"session:opaque",label:"Allow session",scope:"session",allows:true},{id:"no",label:"No",allows:false}]};
 const part = projectHostInteraction("native-call",request,{disabledReason:"Expired"});
 assert.equal(part.approvalId,"native-call"); assert.equal(part.interaction.choices[0].id,"session:opaque"); assert.equal(part.interaction.disabledReason,"Expired");
 const q = projectHostInteraction("q",{kind:"questions",title:"Choose",native:{},questions:[{id:"opaque",title:"Value",secret:true,multiple:true,options:[{label:"x"}]}]});
 assert.equal(q.interaction.questions[0].id,"opaque"); assert.equal(q.interaction.questions[0].secret,true); assert.equal(q.interaction.questions[0].multiSelect,true); assert.equal(q.interaction.allowSkip,true);
 assert.equal(projectHostInteraction("url",{kind:"url",title:"Login",native:{}}),undefined);
});
const note = (method, params, threadId = "root") => ({type: "native.notification", runId: "run", threadId, notification: {method, params: {threadId, ...params}}});
test("Codex runs keep commentary and subagent activity in the process and one final answer", () => {
 const sub = {id: "spawn", type: "subAgentActivity", kind: "started", agentThreadId: "child", agentPath: "/root/trip_plan"};
 const done = {id: "done", type: "subAgentActivity", kind: "completed", agentThreadId: "child", agentPath: "/root/trip_plan"};
 const events = [
  note("item/started", {item: {id: "c1", type: "agentMessage", phase: "commentary"}}),
  note("item/agentMessage/delta", {itemId: "c1", delta: "I'll ask a subagent."}),
  {type: "assistant.delta", runId: "run", text: "I'll ask a subagent."},
  note("item/started", {item: sub}), note("item/completed", {item: sub}),
  note("item/started", {item: {id: "w", type: "collabAgentToolCall", tool: "wait", status: "inProgress"}}),
  note("item/completed", {item: {id: "x", type: "agentMessage", phase: "final_answer", text: "child answer"}}, "child"),
  note("item/started", {item: done}), note("item/completed", {item: done}),
  note("item/completed", {item: {id: "w", type: "collabAgentToolCall", tool: "wait", status: "completed"}}),
  note("item/started", {item: {id: "f", type: "agentMessage", phase: "final_answer"}}),
  note("item/agentMessage/delta", {itemId: "f", delta: "Plan ready."}),
  {type: "assistant.delta", runId: "run", text: "Plan ready."},
  note("item/completed", {item: {id: "f", type: "agentMessage", phase: "final_answer", text: "Plan ready."}}),
 ];
 const parts = projectHostMessage(events, {answer: "Plan ready."});
 assert.deepEqual(parts.map(p => p.id), ["commentary:c1", "spawn:call", "spawn:result", "w:call", "done:call", "done:result", "w:result", "answer:f"]);
 assert.equal(parts.filter(p => p.type === "text").length, 1);
 assert.equal(parts.at(-1).text, "Plan ready.");
 assert.ok(!parts.some(p => "text" in p && p.text === "child answer"));
 assert.equal(parts.find(p => p.id === "w:call").status, "complete");
 assert.equal(parts.find(p => p.id === "spawn:call").input.agentPath, "/root/trip_plan");
});
test("a report remains visible through starts, late updates, progress and the final snapshot", () => {
 const delta = (itemId, text) => ({type:"assistant.delta", runId:"run", itemId, text});
 const report = "|项目|实测|\n|---|---|\n" + "|样例|通过|\n".repeat(250);
 const segments = [{id:"report",text:report}, {id:"progress",text:"还有一项"}, {id:"final",text:"已完成"}];
 const events = [native("bg","started",{}),delta("report", report.slice(0,100)),native("check","started",{}),delta("report",report.slice(100))];
 const shown = () => projectHostMessage(events,{active:true}).filter(p=>p.type==="text").map(p=>p.text);
 assert.deepEqual(shown(),[report]);
 events.push(delta("progress","还有一项"),native("bg","finished",{sessionUpdate:"tool_call_update"}),delta("final","已完成"));
 assert.deepEqual(shown(),segments.map(s=>s.text));
 events.push({type:"model.response", runId:"run", segments, text:segments.map(s=>s.text).join("\n\n")});
 assert.deepEqual(shown(),segments.map(s=>s.text));
 assert.equal(projectHostMessage(events).filter(p=>p.type==="note").length,0);
});
test("unidentified legacy replies keep their stored answer", () => {
 const parts = projectHostMessage([{type:"assistant.delta",text:"Checking"},native("t","started",{})],{answer:"Original answer"});
 assert.equal(parts.at(-1).text,"Original answer");
});
test("reasoning content is redacted during streaming and after completion", () => {
 const note = (method, params) => ({type: "native.notification", runId: "run", notification: {method, params: {threadId: "t", ...params}}});
 const completed = note("item/completed", {item: {id: "r1", type: "reasoning", summary: ["Plan the search"], content: []}});
 const finished = projectHostMessage([completed, note("item/completed", {item: {id: "r2", type: "reasoning", summary: [], content: ["Raw step"]}})], {answer: "Done"});
 assert.equal(finished.find(p => p.type === "reasoning").text, "");
 // Live: streamed fragments are replaced by their completed item, not repeated.
 const live = projectHostMessage([{type: "reasoning.delta", runId: "run", text: "Plan the "}, {type: "reasoning.delta", runId: "run", text: "search"}, completed,
  {type: "reasoning.delta", runId: "run", text: "Next"}], {active: true});
 assert.equal(live.find(p => p.type === "reasoning").text, "");
});
test("Codex dynamic tool results come from contentItems, with JSON text read as its value", () => {
 const item = {type: "dynamicToolCall", id: "exec-1", namespace: null, tool: "connected_apps", arguments: {action: "tools"}};
 const done = {...item, status: "completed", contentItems: [{type: "inputText", text: JSON.stringify({status: "completed", tools: [{name: "gmail"}]})}]};
 const parts = projectHostMessage([{type: "native.tool", runId: "run", callId: "exec-1", tool: "connected_apps", phase: "started", native: item},
  {type: "native.tool", runId: "run", callId: "exec-1", tool: "connected_apps", phase: "finished", native: done}]);
 assert.ok(parts.every(part=>!part.detail));
 const detail = {input:parts.find(p=>p.phase==="call").input,output:parts.find(p=>p.phase==="result").result};
 assert.deepEqual(detail, {input: {action: "tools"}, output: {status: "completed", tools: [{name: "gmail"}]}});
 // Plain text stays text; several items stay a list.
 const text = projectHostMessage([{type: "native.tool", runId: "run", callId: "x", tool: "t", phase: "finished",
  native: {...item, id: "x", contentItems: [{type: "inputText", text: "ok"}, {type: "inputImage", imageUrl: "u"}]}}]);
 assert.deepEqual(text.find(p => p.id === "x:result").result, ["ok", {type: "inputImage", imageUrl: "u"}]);
});

test("keeps background start and later progress calls independently inspectable", () => {
 const parts = projectHostMessage([
   { type: "tool.started", callId: "first", tool: "Bash", input: { run_in_background: true, task_id: "job" } },
   { type: "tool.finished", callId: "first", tool: "Bash", result: { success: true, output: "started" } },
   { type: "assistant.delta", itemId: "report", text: "report" },
   { type: "tool.started", callId: "poll", tool: "TaskOutput", input: { task_id: "job" } },
   { type: "tool.finished", callId: "poll", tool: "TaskOutput", result: { success: true, output: "done" } }
 ]);
 assert.deepEqual(parts.filter(p => p.phase === "result").map(p => [p.callId, p.result.output]), [["first", "started"], ["poll", "done"]]);
});
