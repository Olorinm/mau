import { randomUUID } from "node:crypto";
import { fail, text, type Command, type Invocation } from "./command.js";
import { mau } from "./client.js";

const path = mau + "/preferences";
interface Entry {
  value: string | boolean;
  default: string | boolean;
  allowed: (string | boolean)[];
  description: string;
  requiresHuman: string[];
}
async function config({ client, args: [key, value] }: Invocation, action: string) {
  const view: { keys: Record<string, Entry>; version: number } = await client().get(path);
  if (key !== undefined && !Object.hasOwn(view.keys, key))
    fail("unknown_preference", { key, allowed: Object.keys(view.keys) });
  if (action === "list") return view;
  if (action === "get") return { key, ...view.keys[key!] };
  let selected: string | boolean | null = null;
  if (action === "set") {
    const item = view.keys[key!]!;
    const choice = item.allowed.find(option => String(option) === value);
    if (choice === undefined) return fail("invalid_preference", { key, allowed: item.allowed });
    selected = choice;
    if (item.requiresHuman.includes(value!)) fail("human_confirmation_required");
  }
  const changes = Object.fromEntries(
    (key === undefined ? Object.keys(view.keys) : [key]).map((name) => [name, selected]),
  );
  return client().request("PATCH", path, { version: view.version, changes });
}
export const teamCommands: Command[] = [
  {
    path: ["team", "init"],
    summary: "Create or resume a starter team, or start blank.",
    options: {
      template: { type: "string", value: "starter|blank", help: "Team template. Default: starter." },
      "dry-run": { type: "boolean", help: "Show the plan without creating any partners." },
    },
    run: async ({ options, client }) => {
      const template = text(options.template) ?? "starter";
      if (!["starter", "blank"].includes(template)) fail("unknown_template");
      if (options["dry-run"])
        return template === "blank" ? { template, seats: [] } : client().get(mau + "/starter-teams/plan", 45000);
      return client().post(mau + "/starter-teams/apply", { template, key: randomUUID() }, 300000);
    },
  },
  ...(["list", "get", "set", "reset"] as const).map(
    (action): Command => ({
      path: ["config", action],
      summary: {
        list: "Show preferences with defaults and allowed values.",
        get: "Read a preference.",
        set: "Set a preference.",
        reset: "Reset one preference or all preferences.",
      }[action],
      args: { list: "", get: "KEY", set: "KEY VALUE", reset: "[KEY]" }[action],
      run: (invocation) => config(invocation, action),
    }),
  ),
];
