import { z } from "zod";

/** Model-facing only. Keep runtime schemas strict and independent of provider JSON Schema dialects. */
export function toolSchema(schema: z.ZodType) {
  const json = z.toJSONSchema(schema, { io: "input", override({ jsonSchema: node }) {
    if (node.maximum === Number.MAX_SAFE_INTEGER) delete node.maximum;
    if (node.format === "uuid" || node.format === "date-time") delete node.pattern;
  } });
  delete json.$schema;
  return json;
}

export function invalidInput(code: string, error: z.ZodError) {
  const issue = error.issues[0];
  const field = issue?.path.map(String).filter(key => /^[a-zA-Z0-9_]+$/.test(key)).join(".");
  return { isError: true, error: code, outcome: "not_run",
    instruction: "Check " + (field || "the arguments") + " against the tool schema and retry." };
}
