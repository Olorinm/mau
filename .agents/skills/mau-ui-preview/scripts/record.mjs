#!/usr/bin/env node
/*
 * Mau UI Preview — Read-Only Fixture Recorder
 * Snapshots real GET responses from a running Mau backend (either a local isolated
 * sandbox or http://127.0.0.1:8790) into a fixture JSON matching Mau's current API schema.
 *
 * Security & safety:
 * - Strictly read-only GET requests; never mutates server state.
 * - Auth token is kept in memory only and never logged or written to output JSON.
 * - Personal email fields are scrubbed to `preview@local`.
 * - Pass `--anonymize` to replace message texts with safe placeholder text preserving length.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function usage() {
  console.log(`Usage:
  node record.mjs --out <fixture.json> [options]

Options:
  --url <base-url>       Mau base URL (default: http://127.0.0.1:8790)
  --token-file <path>    Read local token from file (auto-checks ~/.config/mau/{native/console.json,local/token})
  --out <file.json>      Output fixture JSON path (required)
  --limit <num>          Max events per chat (default: 50)
  --no-profile           Skip recording instructions and MEMORY.md
  --anonymize            Replace message/memory text with length-matched placeholders
  -h, --help             Show this help`);
}

function parseArgs(argv) {
  const args = argv.slice(2);
  if (!args.length || args.includes("-h") || args.includes("--help")) {
    usage();
    process.exit(0);
  }
  const opts = {
    url: "http://127.0.0.1:8790",
    tokenFile: "",
    out: "",
    limit: 50,
    profile: true,
    anonymize: false,
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const next = () => {
      if (i + 1 >= args.length) throw new Error(`Missing value for ${a}`);
      return args[++i];
    };
    if (a === "--url") opts.url = next().replace(/\/+$/, "");
    else if (a === "--token-file") opts.tokenFile = path.resolve(next());
    else if (a === "--out") opts.out = path.resolve(next());
    else if (a === "--limit") opts.limit = Number(next());
    else if (a === "--no-profile") opts.profile = false;
    else if (a === "--anonymize") opts.anonymize = true;
    else throw new Error(`Unknown flag: ${a}`);
  }
  if (!opts.out) throw new Error("Missing required --out <file.json>");
  return opts;
}

function readTokenInMemory(explicitFile) {
  const extract = (raw) => {
    const trimmed = raw.trim();
    if (/^[A-Za-z0-9_-]{32,}$/.test(trimmed)) return trimmed;
    const hashMatches = [...raw.matchAll(/#token=([A-Za-z0-9_-]{32,})/g)];
    if (hashMatches.length) return hashMatches[hashMatches.length - 1][1];
    const jsonMatches = [...raw.matchAll(/"token"\s*:\s*"([A-Za-z0-9_-]{32,})"/g)];
    if (jsonMatches.length) return jsonMatches[jsonMatches.length - 1][1];
    return "";
  };
  const candidates = explicitFile
    ? [explicitFile]
    : [
        path.join(os.homedir(), ".config", "mau", "native", "console.json"),
        path.join(os.homedir(), ".config", "mau", "local", "token"),
      ];
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    const tok = extract(fs.readFileSync(file, "utf8"));
    if (tok) return tok;
  }
  return "";
}

function maskText(text, idx) {
  if (typeof text !== "string" || !text) return text;
  const lines = text.split("\n");
  return lines.map((line, li) => {
    if (!line.trim()) return "";
    if (/^#{1,6}\s/.test(line)) return line.replace(/^(#{1,6}\s).*$/, `$1示例标题 ${idx}.${li + 1}`);
    if (/^[-*]\s/.test(line)) return `- 示例要点 ${idx}.${li + 1}（已脱敏，原长 ${line.length} 字）`;
    if (/^\d+\.\s/.test(line)) return line.replace(/^(\d+\.\s).*$/, `$1示例步骤 ${idx}.${li + 1}（已脱敏）`);
    return `示例正文 ${idx}.${li + 1}（已脱敏，原长 ${line.length} 字）`;
  }).join("\n");
}

async function getJson(baseUrl, token, reqPath, optional = false) {
  const headers = { Accept: "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${reqPath}`, { method: "GET", headers });
  if (!res.ok) {
    if (optional) return null;
    throw new Error(`GET ${reqPath} failed with HTTP ${res.status}`);
  }
  return res.json();
}

async function main() {
  const opts = parseArgs(process.argv);
  const info = await getJson(opts.url, "", "/_mau/v1/info");
  const token = info?.login === "local" ? readTokenInMemory(opts.tokenFile) : "";
  if (info?.login === "local" && !token) {
    throw new Error("Server uses local token auth, but no local token was found. Pass --token-file <path>.");
  }

  const account = (await getJson(opts.url, token, "/_mau/v1/account", true)) || { owner: "owner" };
  const scrubbedAccount = { owner: account.owner || "owner", email: "preview@local" };
  const me = (await getJson(opts.url, token, "/_agent-router/v1/web/me", true)) || {
    person: { id: "prs_owner", name: "你" },
    ownerId: scrubbedAccount.owner,
    identities: [],
    limits: { features: { history: true, send: true, groups: true } },
  };
  me.identities = [];

  const agentsRes = await getJson(opts.url, token, "/_mau/v1/agents", true);
  const agents = agentsRes?.data || [];
  const partnersRes = await getJson(opts.url, token, "/_mau/v1/partners", true);
  const partners = partnersRes?.data || [];
  const appsRes = await getJson(opts.url, token, "/_mau/v1/apps", true);
  const optionsRes = await getJson(opts.url, token, "/_mau/v1/options", true);
  const connectorsRes = await getJson(opts.url, token, "/_mau/v1/connector-accounts", true);
  const connectorAccounts = (connectorsRes?.data || []).map((c) => ({
    ...c,
    authorizationUrl: undefined,
    account: c.account ? { name: c.account.name || "已连接账号", email: "preview@local" } : undefined,
  }));

  const chatsRes = await getJson(opts.url, token, "/_agent-router/v1/web/chats", true);
  const chats = chatsRes?.data || [];
  const chatMembers = {};
  const events = {};
  const inflight = {};

  let msgIdx = 0;
  for (const chat of chats) {
    const enc = encodeURIComponent(chat.chatId);
    const detail = await getJson(opts.url, token, `/_agent-router/v1/web/chats/${enc}`, true);
    if (detail?.members) chatMembers[chat.chatId] = detail.members;
    const page = await getJson(opts.url, token, `/_agent-router/v1/web/chats/${enc}/events?limit=${opts.limit}`, true);
    const list = page?.events || [];
    events[chat.chatId] = opts.anonymize
      ? list.map((ev) => {
          if (ev.kind === "message" && typeof ev.text === "string") {
            msgIdx++;
            return { ...ev, text: maskText(ev.text, msgIdx), html: undefined };
          }
          return ev;
        })
      : list;
    inflight[chat.chatId] = page?.inflight || [];
    if (opts.anonymize && chat.lastEvent?.preview) {
      chat.lastEvent = { ...chat.lastEvent, preview: "（已脱敏预览）" };
    }
  }

  const sessions = {};
  const instructions = {};
  const memories = {};
  const modelSettings = {};
  for (const a of agents) {
    const id = a?.agent?.id;
    if (!id) continue;
    const enc = encodeURIComponent(id);
    const sRes = await getJson(opts.url, token, `/_mau/v1/agents/${enc}/sessions`, true);
    if (sRes) sessions[id] = sRes;
    const msRes = await getJson(opts.url, token, `/_mau/v1/agents/${enc}/model-settings`, true);
    if (msRes) modelSettings[id] = msRes;
    if (opts.profile) {
      const ins = await getJson(opts.url, token, `/_mau/v1/agents/${enc}/instructions`, true);
      if (ins?.text) instructions[id] = opts.anonymize ? "# 角色说明（已脱敏）\n" : ins.text;
      const mem = await getJson(opts.url, token, `/_mau/v1/agents/${enc}/memory`, true);
      if (mem) {
        memories[id] = opts.anonymize
          ? { ...mem, entries: (mem.entries || []).map((_, i) => `模拟记忆条目 ${i + 1}（已脱敏）`) }
          : mem;
      }
    }
  }

  const fixture = {
    meta: {
      description: `Recorded read-only from ${opts.url}${opts.anonymize ? " (anonymized)" : ""}`,
      generatedAt: new Date().toISOString(),
    },
    account: scrubbedAccount,
    me,
    environmentProfiles: optionsRes?.environments || [],
    agents,
    partners,
    apps: appsRes?.data || [],
    connectorAccounts,
    chats,
    chatMembers,
    events,
    inflight,
    sessions,
    instructions,
    memories,
    modelSettings,
  };

  fs.mkdirSync(path.dirname(opts.out), { recursive: true });
  fs.writeFileSync(opts.out, JSON.stringify(fixture, null, 2), "utf8");
  const totalEvents = Object.values(events).reduce((sum, arr) => sum + arr.length, 0);
  console.log(`[record] saved ${opts.out}`);
  console.log(`[record] agents=${agents.length}, chats=${chats.length}, events=${totalEvents}, anonymized=${opts.anonymize}`);
}

main().catch((err) => {
  console.error(`[record] ERROR: ${err.message}`);
  process.exit(1);
});
