import { expect, it } from "vitest";
import { runDiagnostics } from "../web/src/screens/run-diagnostics.js";

const note = (method: string, params: Record<string, unknown>) =>
  ({type: "native.notification", runId: "r", notification: {method, params}});
const status = (state: string, environmentId = "a") =>
  note("mcpServer/startupStatus/updated", {name: "node_repl", status: state, environmentId});

it("keeps legacy logs in details and never copies arbitrary error text", () => {
  const legacy = note("host/diagnostic", {category: "mcp"});
  const result = runDiagnostics([legacy, legacy, status("ready"),
    note("host/diagnostic", {category: "plugin", source: "private", code: "private", timestamp: "private", server: "private"}),
    note("host/diagnostic", {category: "__proto__"})]);
  expect(result).toEqual({details: [{category:"mcp", trace:""}, {category:"plugin", trace:""}], startupFailures:[], callFailures:[]});
});

it("clears only recovered startup failures and preserves a failed call across native projections", () => {
  const item = {type:"mcpToolCall", server:"node_repl", status:"failed", error:{message:"private"}};
  const events = [status("starting"), status("failed"), status("ready", "b"), note("item/completed", {item}),
    {type:"native.tool", phase:"finished", runId:"r", native:item}];
  expect(runDiagnostics(events)).toMatchObject({startupFailures:["node_repl"], callFailures:["node_repl"]});
  expect(runDiagnostics([...events, status("ready")])).toMatchObject({startupFailures:[], callFailures:["node_repl"]});
  expect(runDiagnostics([status("cancelled"), note("item/started", {item}), note("item/completed", {item:{...item,
    status:"completed", error:null}})])).toEqual({details:[],startupFailures:[],callFailures:[]});
});

it("identifies MCP failures from paired Claude tool events without flagging unrelated commands", () => {
  const start = {runId:"r", callId:"c", type:"native.tool", phase:"started", native:{type:"tool_use", name:"mcp__cua_repl__js"}};
  const end = {...start, phase:"finished", native:{type:"tool_result", is_error:true}};
  expect(runDiagnostics([start, {...end,callId:"other"}]).callFailures).toEqual([]);
  expect(runDiagnostics([start, end]).callFailures).toEqual(["cua_repl"]);
});

it("uses structured summaries across missing pages without overriding a recovered service", () => {
  const failure = note("host/diagnostic", {category:"mcp",source:"mcpServer/startupStatus/updated",code:"mcp_startup_failed",server:"node_repl"});
  const call = note("host/diagnostic", {category:"mcp",source:"item/completed",code:"mcp_call_failed",server:"node_repl"});
  expect(runDiagnostics([failure,call])).toMatchObject({startupFailures:["node_repl"], callFailures:["node_repl"]});
  expect(runDiagnostics([failure,call,status("ready")])).toMatchObject({startupFailures:[], callFailures:["node_repl"]});
  expect(runDiagnostics([note("host/diagnostic", {category:"mcp", source:"stderr",code:"mcp_call_failed"})]).callFailures).toEqual([]);
});
