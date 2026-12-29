#!/usr/bin/env node
// Mau's product commands run in the partner process. Host supplies the authenticated relay.
const { readFileSync } = require("node:fs");
const { basename } = require("node:path");
const relayRequire = require("node:module").createRequire(
  process.env.AGENT_HOST_RELAY_CLIENT || __filename,
);
const { relayIdentity } = relayRequire("@olorinm/agent-host/relay-session");

// The connector exposes `<connection>__<prefix>_read` and `<connection>__<prefix>_write`.
const prefixes = { gws: "gws", "lark-cli": "cli", "mau-mail": "mail" };

const fail = (message, code = 2) => {
  process.stderr.write(`${message}\n`);
  process.exit(code);
};

async function relay(url, tool, input) {
  const response = await fetch(new URL("/v1/relay", url), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...relayIdentity(process.env), tool, input }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) fail(`relay refused: ${body.error ?? response.status}`);
  const text = body.result?.contentItems?.map(item => item.text ?? "").join("") ?? "";
  let value = text;
  try { value = JSON.parse(text); } catch { /* Some hosts return plain text. */ }
  // Connector refusals carry the write-tool redirect or the native command's stderr.
  if (!body.result?.success && !(input.action === "call" && value?.status === "failed"))
    fail(text || "connector call failed", 1);
  return value;
}

function print(outcome) {
  const value = outcome;
  if (typeof value === "string") {
    process.stdout.write(value.endsWith("\n") ? value : `${value}\n`);
    return 0;
  }
  if (value?.status && value.status !== "completed") {
    process.stderr.write(
      `${value.error ?? value.status}${value.detail ? ` ${JSON.stringify(value.detail)}` : ""}\n`,
    );
    return 1;
  }
  const result = value?.result ?? value;
  const output =
    typeof result?.output === "string"
      ? result.output
      : JSON.stringify(result, null, 2);
  process.stdout.write(output.endsWith("\n") ? output : `${output}\n`);
  if (Array.isArray(result?.attachments) && result.attachments.length)
    process.stderr.write(
      `attachments: ${JSON.stringify(result.attachments)}\n`,
    );
  return 0;
}

function mailOptions(argv) {
  const options = {};
  while (argv.length) {
    const option = argv.shift();
    if (option === "--unread") options.unread = true;
    else if (option === "--stdin") options.text = readFileSync(0, "utf8");
    else {
      if (
        !/^--(text|body|to|cc|from|subject|limit|folder|destination|inReplyTo|references)$/.test(
          option,
        ) ||
        !argv.length
      )
        fail("Unknown or incomplete mail option");
      const value = argv.shift();
      const key = option === "--body" ? "text" : option.slice(2);
      if (["to", "cc", "references"].includes(key)) {
        const values = [
          options[key] ?? [],
          ...value.split(",").map((v) => v.trim()),
        ].flat();
        options[key] =
          values.length === 1 && key !== "references" ? values[0] : values;
      } else options[key] = option === "--limit" ? Number(value) : value;
    }
  }
  return options;
}
async function mail(call, account, action, argv) {
  const qualify = (item) =>
    item &&
    typeof item === "object" &&
    !Array.isArray(item) &&
    typeof item.id === "string"
      ? { ...item, id: account.id + ":" + item.id }
      : item;
  if (action === "folders" && !argv.length) return call("list_folders", {});
  if (action === "draft") return call("save_draft", mailOptions(argv));
  if (action === "search") {
    const out = await call("search_inbox", mailOptions(argv));
    if (Array.isArray(out.result?.messages))
      out.result.messages = out.result.messages.map(qualify);
    return out;
  }
  if (action === "send") return call("send_message", mailOptions(argv));
  if (
    ![
      "read",
      "reply",
      "download",
      "seen",
      "unread",
      "star",
      "unstar",
      "move",
      "archive",
    ].includes(action)
  )
    return fail(
      "usage: mau-mail [--account id|email] accounts|folders|search|read|download|send|reply|draft|seen|unread|star|unstar|move|archive",
    );
  const ref = argv.shift() ?? "";
  if (!ref.startsWith(account.id + ":"))
    fail("The message reference belongs to another account.");
  const id = ref.slice(account.id.length + 1);
  if (action === "download") {
    if (!argv[0] || argv.length !== 1)
      return fail("usage: mau-mail download <message> <attachmentId>");
    return call("download_attachment", { id, attachmentId: argv[0] });
  }
  const options = mailOptions(argv);
  if (action === "move") return call("move_message", { id, ...options });
  if (action === "archive") return call("archive_message", { id, ...options });
  if (["seen", "unread", "star", "unstar"].includes(action))
    return call("set_flag", {
      id,
      ...options,
      flag: action.includes("star") ? "starred" : "seen",
      value: !action.startsWith("un"),
    });
  const read = await call("read_message", {
    id,
    ...(options.folder && { folder: options.folder }),
  });
  if (!read.result || read.status !== "completed") return read;
  if (action === "read") return { ...read, result: qualify(read.result) };
  const { replyTo, messageId, subject, references } = read.result;
  if (typeof replyTo !== "string") return fail("No reply address on message.");
  if (
    Object.keys(options).some((key) => !["text", "cc", "folder"].includes(key))
  )
    fail("Use --text or --stdin and optional --cc for replies.");
  const { folder: _folder, ...input } = options;
  const chain = [
    ...new Set([
      ...(Array.isArray(references) ? references : []),
      ...(typeof messageId === "string" ? [messageId] : []),
    ]),
  ].slice(-50);
  return call("send_message", {
    to: replyTo,
    subject: "Re: " + String(subject ?? "").replace(/^Re:\s*/i, ""),
    ...(typeof messageId === "string" && { inReplyTo: messageId }),
    ...(chain.length && { references: chain }),
    ...input,
  });
}

async function main() {
  const invoked = basename(process.argv[1] ?? "");
  const argv = process.argv.slice(2);
  const command = Object.hasOwn(prefixes, invoked)
    ? invoked
    : (argv.shift() ?? "");
  if (!Object.hasOwn(prefixes, command))
    fail(`usage: connector-cli <${Object.keys(prefixes).join("|")}> [args...]`);
  if (!relayIdentity(process.env))
    fail(
      `${command} runs through the product's connector; call it from the Agent's shell.`,
    );
  const prefix = prefixes[command],
    url = process.env.AGENT_HOST_RELAY_URL ?? "http://127.0.0.1:37420";
  const requested = argv[0] === "--account";
  if (requested) argv.shift();
  const selector = requested ? argv.shift() : undefined;
  if (
    (requested && !selector) ||
    argv.some((arg) => arg === "--account" || arg.startsWith("--account="))
  )
    fail("Use --account <id|email> before the first command.");
  const directory = await relay(url, "connected_apps", { action: "accounts" });
  const accounts =
    directory.accounts?.filter((a) =>
      prefix === "mail"
        ? a.kind === "mail"
        : a.kind === (prefix === "cli" ? "feishu" : "google"),
    ) ?? [];
  if (argv[0] === "accounts") {
    process.exitCode = print(accounts);
    return;
  }
  const reference =
    prefix === "mail" &&
    !["accounts", "search", "folders", "send", "draft"].includes(argv[0] ?? "")
      ? argv[1]?.split(":")[0]
      : undefined;
  const matches = accounts.filter((a) =>
    selector
      ? selector === a.id || selector === a.email
      : !reference || a.id === reference,
  );
  if (matches.length !== 1)
    fail(
      `Select one connected account with --account <id|email>. See ${command} accounts.`,
    );
  const account = matches[0];
  const call = (tool, args) =>
    relay(url, "connected_apps", {
      action: "call",
      name: account.id.replaceAll("-", "_") + "__" + tool,
      arguments: args,
    });
  if (prefix === "mail") {
    process.exitCode = print(
      await mail(call, account, argv.shift() ?? "", argv),
    );
    return;
  }
  let outcome = await call(prefix + "_read", { args: argv });
  if (
    outcome.status === "failed" &&
    outcome.error?.endsWith("_command_requires_write_tool")
  )
    outcome = await call(prefix + "_write", { args: argv });
  process.exitCode = print(outcome);
}

main().catch((error) =>
  fail(error instanceof Error ? error.message : String(error), 1),
);
