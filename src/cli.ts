#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { accountCommands } from "./cli/account.js";
import { apiCommands } from "./cli/api.js";
import { channelCommands } from "./cli/channel.js";
import { chatCommands } from "./cli/chat.js";
import { accessOptions, Client } from "./cli/client.js";
import { arity, CliError, fail, usage, type Command, type Option, type OptionValues } from "./cli/command.js";
import { connectorCommands } from "./cli/connector.js";
import { deployCommands } from "./cli/deploy.js";
import { deviceCommands } from "./cli/device.js";
import { environmentCommands } from "./cli/environment.js";
import { localCommands } from "./cli/local.js";
import { macosCommands } from "./cli/macos.js";
import { memoryCommands } from "./cli/memory.js";
import { partnerCommands } from "./cli/partner.js";
import { teamCommands } from "./cli/team.js";
import { serviceCommands } from "./cli/service.js";
import { tokenCommands } from "./cli/token.js";
import { usageCommands } from "./cli/usage.js";

/** Every command. Help and dispatch read this table and nothing else. */
const commands: Command[] = [
  ...localCommands,
  ...macosCommands,
  ...accountCommands,
  ...tokenCommands,
  ...usageCommands,
  ...partnerCommands,
  ...environmentCommands,
  ...deviceCommands,
  ...chatCommands,
  ...memoryCommands,
  ...channelCommands,
  ...connectorCommands,
  ...apiCommands,
  ...deployCommands, ...teamCommands, ...serviceCommands,
];

const nouns = [...new Set(commands.map(command => command.path[0]))];
function help(noun?: string, verb?: string): string {
  if (!noun) return [
    "mau COMMAND [SUBCOMMAND] [options]",
    "Commands: " + nouns.join(", "),
    "Use mau COMMAND --help or mau help COMMAND SUBCOMMAND for details.",
    "mau api lists routes. Use --describe with METHOD PATH to inspect one.",
    "One JSON document on stdout. Errors end with JSON on stderr (exit 1). Add --pretty for readable help.",
  ].join("\n");
  const group = commands.filter(command => command.path[0] === noun);
  const shown = verb && group.some(command => command.path[1] === verb)
    ? group.filter(command => command.path[1] === verb) : group;
  const entry = (command: Command) => [`  ${usage(command)}`, `      ${command.summary}`,
    ...Object.entries(command.options ?? {}).map(([name, option]) => `      --${name}: ${option.help}`)];
  return [
    "Mau: command-line client for a Mau service. Use a current name or ID for an existing partner. Scripts can use id:UUID.", "",
    ...shown.flatMap(entry), "",
    "Output: one JSON document on stdout. Progress, links and QR codes go to stderr. On failure the exit code is 1 and",
    'the last stderr line is one JSON object: {"error":"<code>", ...}. Nothing is asked interactively.',
    "Every command also takes the Cloudflare Access credential options and the Mau access token (a service started by `mau local` needs none):",
    ...Object.entries(accessOptions).map(([name, option]) => `  --${name} ${option.value}: ${option.help}`),
  ].join("\n");
}

const controller = new AbortController();
// Keep forwarding shutdown idempotently until the service has released its stores.
process.on("SIGINT", () => controller.abort());
process.on("SIGTERM", () => controller.abort());
process.on("SIGHUP", () => controller.abort());

async function main(argv: string[]): Promise<void> {
  const pretty = argv[0] === "--pretty";
  if (pretty) argv = argv.slice(1);
  const [first, second] = argv;
  const show = (noun?: string, verb?: string) => process.stdout.write((pretty ? help(noun, verb) : JSON.stringify({ help: help(noun, verb) })) + "\n");
  if (first === "--version") { process.stdout.write(JSON.stringify({ product: "mau", version: JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version }, null, pretty ? 2 : undefined) + "\n"); return; }
  if (first === undefined || first === "--help" || first === "help") {
    const noun = first === "help" ? second : undefined;
    if (noun !== undefined && !nouns.includes(noun)) fail("unknown_command", { commands: nouns });
    show(noun, argv[2]); return;
  }
  const group = commands.filter(command => command.path[0] === first);
  if (!group.length) fail("unknown_command", { commands: nouns });
  if (argv.includes("--help") && !argv.slice(0, argv.indexOf("--help")).includes("--")) { show(first, second); return; }
  const command = group.find(item => item.path.length === 1) ?? group.find(item => item.path[1] === second)
    ?? fail("unknown_command", { usage: group.map(usage) });
  let parsed: { values: OptionValues; positionals: string[] };
  const options: Record<string, Option> = { ...accessOptions, pretty: {type:"boolean",help:"Indent JSON."}, ...command.options };
  try {
    parsed = parseArgs({ args: argv.slice(command.path.length), allowPositionals: true, strict: true,
      options: Object.fromEntries(Object.entries(options).map(([name, option]) =>
        [name, { type: option.type, ...(option.multiple ? { multiple: true } : {}) }])) }) as typeof parsed;
  } catch (error) { return fail("invalid_arguments", { message: error instanceof Error ? error.message : String(error), usage: usage(command) }); }
  // `--yes` confirms what cannot be undone; any other required option names what the command acts with.
  for (const [name, option] of Object.entries(command.options ?? {}))
    if (option.required && parsed.values[name] === undefined) fail(name === "yes" ? "confirm_with_yes" : "option_required", { option: "--" + name, usage: usage(command) });
  const count = arity(command);
  if (parsed.positionals.length < count.min || parsed.positionals.length > count.max) fail("invalid_arguments", { usage: usage(command) });
  let client: Client | undefined;
  const result = await command.run({ args: parsed.positionals, options: parsed.values, signal: controller.signal,
    client: () => client ??= Client.session(parsed.values, controller.signal),
    note: line => process.stderr.write(line + "\n") });
  if (result !== undefined) process.stdout.write(JSON.stringify(result, null, pretty || parsed.values.pretty ? 2 : undefined) + "\n");
}

main(process.argv.slice(2)).catch((error: unknown) => {
  const failure = controller.signal.aborted ? { error: "interrupted" }
    : error instanceof CliError ? { error: error.code, ...error.fields }
    : { error: "operation_failed", message: error instanceof Error ? error.message : String(error) };
  const code = String(failure.error);
  const requiresHuman = /human_confirmation_required|login_required|sign_in_required|credentials_required/.test(code);
  const humanAction = code === "human_confirmation_required" ? "Confirm this permission in Web settings."
    : requiresHuman ? "Complete sign-in in the relevant client." : null;
  const fixCommand = code === "service_unreachable" && "fix" in failure && failure.fix === "mau local --mode native" ? "mau up --wait" : null;
  process.stderr.write(JSON.stringify({...failure, code, message: "message" in failure ? failure.message : code.replaceAll("_"," "),
    requiresHuman,humanAction,fixCommand,nextSteps: humanAction ? [humanAction] : fixCommand ? [fixCommand] : []}) + "\n");
  process.exitCode = 1;
});
