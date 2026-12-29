import { z } from "zod";
import { IMAGE_ITEMS } from "./browser-relay.js";
import { toolRefusals, type MemoryRefusal, type PartnerRefusal, type ToolRefusal } from "./refusal-codes.js";
import { invalidInput } from "./tool-schema.js";

const guidance: Partial<Record<ToolRefusal | PartnerRefusal | MemoryRefusal, string>> = {
  partner_session_busy: "Wait for the pending reply. Do not open another session to repeat the request.",
  partner_session_closed: "Find a current session with session_search or open a new topic.",
  partner_name_taken: "Check the roster. Reuse the existing partner or choose a distinct name.",
  partner_message_limit_reached: "End this turn and wait for replies before sending more work.",
  partner_owner_conversation_required: "This needs the owner's private conversation. Do not retry here.",
  partner_tool_not_authorized: "This task has no permission for that tool. Do not retry here.",
  business_tool_not_authorized: "This task has no grant for the requested tool. Do not retry here.",
  discussion_pending: "Wait for replies or timeouts before continuing the discussion.",
  discussion_expired: "Summarize the available replies. Start a new discussion only if requested.",
  discussion_limit: "Use the replies already received to conclude the discussion.",
  file_send_disabled: "The partner cannot receive files. Tell the owner and do not bypass the setting.",
  policy_block: "The operation was blocked. Report the restriction and do not retry.",
  memory_duplicate: "The entry already exists. Do not add it again.",
  memory_ambiguous_match: "Use enough exact text to match one entry.",
  memory_no_match: "Choose an exact substring of the intended entry.",
  memory_capacity_exceeded: "Shorten the entry or replace obsolete information.",
  app_version_conflict: "Read the latest app or record, then use its current version.",
  app_method_not_granted: "Check the assigned connector names and declared app methods.",
  rule_id_required: "Use action=list to find a ruleId.",
  rule_required: "Supply rule with name, timeZone, schedule and a goal or direct message.",
  proactive_connection_not_assigned: "Choose only a connection listed by connected_apps.",
  proactive_notify_channel_not_found: "Choose an available delivery connection or web.",
  proactive_authorization_required: "Report the missing authorization to the owner. Do not retry this call.",
  proactive_rule_has_active_run: "Wait for the current run to finish before editing.",
  proactive_rule_not_found: "List current rules and check the ruleId.",
  agent_goal_required: "Provide rule.goal, or choose direct execution with a message.",
  rule_and_version_required: "Get the rule, then supply expectedVersion and changed fields in rule.",
  proactive_rule_version_conflict: "Get the latest rule and review it before updating.",
  schedule_time_in_past: "Choose a future time with a UTC offset.",
  business_tool_deadline_exceeded: "The deadline passed before execution. Report the timeout.",
  business_tool_budget_exhausted: "This run has no calls left. Report incomplete work.",
};
export function toolFailure(name: string, error: unknown) {
  if (error instanceof z.ZodError) return invalidInput(name + "_invalid_input", error);
  const known = error instanceof Error && toolRefusals.find(code => code === error.message);
  if (known) return { isError: true, error: known, outcome: "not_run",
    instruction: guidance[known] ?? "Resolve this refusal before trying again." };
  const code = name === "apps" ? "app_request_failed" : name === "connected_apps" ? "connected_app_unavailable" : name === "feishu_bot_read" ? "feishu_read_unavailable" : "partner_tool_unavailable";
  return { isError: true, error: code, outcome: "unknown", instruction: "Check the outcome before repeating an operation with side effects." };
}

export function modelCatalog(value: object, name?: string) {
  const parsed = z.object({ tools: z.array(z.record(z.string(), z.unknown())) }).passthrough().safeParse(value);
  if (!parsed.success) return value;
  const { tools, ...rest } = parsed.data;
  if (name) return { ...rest, tools: tools.filter(tool => tool.name === name) };
  if (Buffer.byteLength(JSON.stringify(value)) <= 8192) return value;
  return { ...rest, tools: tools.map(({ inputSchema: _schema, description, ...tool }) => {
    // Older connector servers append the owner's policy to the end of the description.
    const text = typeof description === "string" ? description : "";
    const at = text.search(/ (?:Requires the owner's approval|Needs the owner's approval|The owner does not allow:)/);
    return { ...tool, description: Array.from(at < 0 ? text : text.slice(0, at)).slice(0, 150).join(""),
      ...(at >= 0 && { policy: text.slice(at + 1) }) };
  }), instruction: "Use action=tools with name for the full description and input schema." };
}

function output(value: Record<string, unknown>) {
  if (typeof value.output !== "string" || !/^\s*[\[{]/.test(value.output)) return value;
  try {
    const data = JSON.parse(value.output, (_, v) => {
      if (typeof v === "number" && !Number.isSafeInteger(v) && Number.isInteger(v)) throw new Error("unsafe_integer");
      return v;
    });
    return { ...value, output: data };
  } catch { return value; }
}
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const refused = new Set(["connector_operation_denied", "connector_operation_requires_approval", "owner_denied",
  "owner_approval_unavailable", "connected_app_not_granted", "connected_app_operation_not_granted", "tool_not_available",
  "tool_name_required", "invalid_arguments", "arguments_not_plain_json", "authorization_required", "browser_site_denied",
  "partner_owner_conversation_required", "partner_owner_turn_required", "partner_tool_not_authorized", "partner_not_found",
  "partner_dismissed", "partner_layer_limit", "partner_is_self", "partner_session_not_found", "partner_session_busy",
  "memory_no_match", "memory_ambiguous_match", "memory_duplicate", "memory_unsafe_content", "memory_capacity_exceeded",
  "approval_expired", "connected_app_owner_private_only", "discussion_history_isolated", "session_search_invalid_input", "session_not_found"]);
function modelFailure(body: Record<string, unknown>) {
  const error = typeof body.error === "string" ? body.error : "";
  const upload = error.startsWith("browser_upload_");
  const advice = Object.hasOwn(guidance, error) ? guidance[error as keyof typeof guidance] : undefined;
  const rejected = !!advice || upload || refused.has(error) || error.endsWith("_command_requires_write_tool") || error.endsWith("_invalid_input");
  const unknown = !rejected || ["uncertain", "unconfirmed", "unknown"].includes(String(body.status));
  const detail = record(body.detail) ? body.detail : {};
  const instruction = typeof detail.instruction === "string" ? detail.instruction :
    upload ? "Use existing regular files inside your workspace, unique filenames and at most 10 MB total." :
    unknown ? "Check the outcome before repeating an operation with side effects." :
    advice ?? (error === "invalid_arguments" ? "Check the full tool schema and correct the arguments." : "Resolve the refusal before retrying.");
  return { isError: true, outcome: unknown ? "unknown" : "not_run", instruction, ...body };
}
export function visibleResult(result: unknown, connector: boolean, relay = false) {
  if (!record(result)) return result;
  const { [IMAGE_ITEMS]: _images, ...body } = result;
  if (relay) return body;
  if (body.isError || ["failed", "uncertain", "unconfirmed", "unknown"].includes(String(body.status))) return modelFailure(body);
  if (!connector || (body.status && body.status !== "completed")) return body;
  return record(body.result) ? { ...body, result: output(body.result) } : output(body);
}

// Only used when the Host cannot provide a workspace file. UTF-8 pages fit even after JSON escaping.
export const resultRead = z.strictObject({ action: z.literal("read"), sessionId: z.string().startsWith("result:"),
  textOffset: z.int().nonnegative().default(0) });
export function resultPage(text: string, offset: number, count = 16_000) {
  const bytes = Buffer.from(text);
  let end = Math.min(offset + count, bytes.length);
  while (offset < end && (bytes[offset]! & 0xc0) === 0x80) offset++;
  while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
  return { text: bytes.toString("utf8", offset, end), ...(end < bytes.length && { nextOffset: end }) };
}
