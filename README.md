<div align="center">

**For coding agents** — Install and start Mau using [the agent installation guide](docs/INSTALL_FOR_AGENT.md), then verify `mau status`.


<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/mau-dark.svg">
  <img src="docs/images/mau.svg" width="96" height="96" alt="Mau">
</picture>

# Mau

**English** | [简体中文](README.zh-CN.md)

**Build your own AI partner team: let a Leader delegate work, spin up multi-agent discussions anytime, and run locally or in the cloud.**

[![CI](https://github.com/Olorinm/mau/actions/workflows/ci.yml/badge.svg)](https://github.com/Olorinm/mau/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/Olorinm/mau?include_prereleases&label=release)](https://github.com/Olorinm/mau/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js 24+](https://img.shields.io/badge/node-24%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org)

[Try it locally](#try-it-locally) · [Deploy your own](#deploy-your-own) · [CLI](#use-it-from-the-command-line) · [Docs](#documentation)

<img src="docs/images/console.png" width="860" alt="The Mau web console: a conversation with a partner that passes work to another partner">

</div>

## What you get

- **A team of partners, not one chatbot.** Each partner has a name, a role, its own memory, and its own chat. One partner can recruit another, hand off a task, and wait for the answer.
- **Multi-partner discussions with independent review.** Ask one partner to run a discussion with 2–4 others: each partner answers your original question independently first, then exchanges unedited replies for cross-review (up to 3 rounds) while you watch live progress and jump in anytime.
- **Longer tasks go in threads.** Open a thread from the top bar, any message, or the slash menu—or let a partner move a big task out of the main chat on its own. Each thread keeps its own context and title so your main chat stays clean.
- **Run partners in three places.** Cloud sandboxes on Cloudflare, local environments on your machine (Docker or container-free native processes), or an agent already installed on your computer linked with a pairing code.
- **Real native agents, not a wrapper loop.** Uses Codex by default; a profile can also offer Claude, Antigravity, and DeepSeek Harness in the same environment. Model pickers and approval modes (manual, automatic, or bypass) come straight from each agent.
- **Simple memory, exact history, and schedules.** Each partner keeps a 4,000-character notebook whose edits are tracked and undoable, searches original excerpts from past chats with `session_search`, and runs recurring jobs on a schedule.
- **Reach them anywhere, keep control yourself.** Web console, CLI, Feishu, Weixin, Telegram, email, and Bark push all share one chat history. Everything runs in your own Cloudflare account behind Cloudflare Access, with connector credentials kept outside the sandbox, write actions waiting for your approval card by default, and cloud outbound traffic filtered through a gateway.
- **Easy for people, built for agents too.** Run locally, deploy, or run diagnostics—each is one command. Every CLI command prints JSON, `mau api` lists every HTTP route, and scoped, revocable tokens let other agents operate Mau within clear limits.

## Try it locally

You need Node.js 24+, a running Docker engine, and a Codex sign-in (`codex login`). No cloud account needed.

```sh
git clone https://github.com/Olorinm/mau && cd mau
node scripts/bootstrap.mjs && npm run build && npm run build:web
node dist/cli.js local                                    # keeps running and prints the web console URL
```

In another terminal:

```sh
node dist/cli.js partner create helper --profile codex    # takes about two minutes the first time
node dist/cli.js chat send helper "hello"
```

```jsonc
{
  "state": "completed",
  "replies": [{ "role": "assistant", "sender": "helper", "text": "Hello! What would you like to work on?" }],
  "pendingCards": []
  // trimmed: ids and timestamps
}
```

Want to skip Docker and run partners directly with agents already installed on your machine? Use `node dist/cli.js local --mode native` (add `--workspace /absolute/path` to point at a project folder). See [Local mode](docs/local.md#managed-partners-using-local-processes).

## Deploy your own

Mau runs in your Cloudflare account as one Worker and one container. From the same repo:

```sh
node dist/cli.js deploy --hostname mau.example.com --owner-email you@example.com
```

This sets up storage buckets, the sandbox gateway, Cloudflare Access sign-in, and config, then deploys. Each step checks what is already there, so re-running picks up after an error and handles upgrades too. If your credentials cannot perform a step, it tells you the exact manual step and how to continue.

```sh
node dist/cli.js doctor        # checks what is missing or broken and tells you how to fix it
```

Cloud deployments stay online by default, and sandbox archives keep daily and weekly copies. Backing up Mau's own state requires a backup ingress you set up separately. See [Deployment](docs/deployment.md) for prerequisites, token permissions, `--mode on-demand`, and `--backup-policy rolling` ([optional on-demand containers](docs/deployment.md#optional-on-demand-containers)).

## Use it from the command line

Install the lightweight CLI on any machine (no server dependencies) and sign in:

```sh
npm install --global https://github.com/Olorinm/mau/releases/download/v0.1.0-alpha.100/olorinm-mau-cli-0.1.0-alpha.100.tgz
mau login https://mau.example.com
```

Refer to partners by name or ID (in scripts, `id:UUID` keeps working even if you rename the partner):

| Command | What it does |
| --- | --- |
| `mau partner create scout --share helper --duty "Finds sources"` | Add a second partner sharing helper's sandbox |
| `mau chat send helper "Summarise yesterday's notes"` | Send a message, wait for the reply, and print it |
| `mau card list` · `mau card answer helper CARD_ID Approve` | See and answer pending approvals or questions |
| `mau memory show helper` · `mau channel connect helper feishu` | Read a partner's memory or link a chat app |
| `mau token create my-agent --scope chat --scope approve` | Create a scoped, expiring, revocable token for automation |
| `mau api` | List routes. Inspect one with `mau api METHOD PATH --describe`, see all schemas with `mau api --full`, or call one with `mau api METHOD PATH` |

Commands never stop to ask interactive prompts: stdout is one JSON document, and errors exit with code 1 and one JSON object on the last stderr line. Full list: [docs/cli.md](docs/cli.md) or `mau --help`.

## How it works

Mau is a thin product layer on top of [Agent Kit](https://github.com/Olorinm/agent-kit), pinned to one release in `components.json`. It does not build its own model loop.

```text
you ── web · CLI · chat apps ──▶ Router ──▶ Host ──▶ native agent (Codex, Claude, Antigravity, …)
                                   │           └── runs in Environment (Cloudflare, Docker, or native)
                                   └── Connectors: Google, GitHub, Notion, Feishu, mail, remote MCP, browser
```

| Part | What it handles |
| --- | --- |
| [Router](https://github.com/Olorinm/agent-kit/tree/main/packages/router) | Accounts, chat channels, shared conversation history, and durable delivery |
| [Host](https://github.com/Olorinm/agent-kit/tree/main/packages/host) | Runs native agents while keeping their sessions, tools, models, and approvals |
| [Environment](https://github.com/Olorinm/agent-kit/tree/main/packages/environment) | Creates, pauses, and resumes environments (Cloudflare, Docker, or native) |
| [Connectors](https://github.com/Olorinm/agent-kit/tree/main/packages/connectors) | Access to external services, keeping connector credentials and default write approvals outside the sandbox |
| **Mau** | Partners, threads, memory, schedules, web console, CLI, and deployment |

## Good to know

- **Still in alpha.** Mau is early software: we do not claim production stability or an independent security audit. See Agent Kit's [SECURITY.md](https://github.com/Olorinm/agent-kit/blob/main/SECURITY.md) for vulnerability reporting and core security boundaries.
- **Cloud deployments.** Each deployment runs one container (`mau ssh` does not work on Worker deployments). Rolling backups keep only one snapshot, and passing a checksum check does not mean a full decrypt-and-restore was verified.
- **Local mode is for trying Mau out.** It listens on `127.0.0.1` only and signs in with a token in a private file. Docker sandboxes have open internet access, no backups, and a 3-environment cap. `local --mode native` has no isolation at all—it uses your own files, logins, and network, and stays running when idle (cloud and Docker sandboxes pause after 10 idle minutes by default).
- **Agents on your computer.** Mau only exchanges messages and supported attachments, forwards approvals, and stops runs. They do not get Mau's memory, connectors, skills, schedules, or SSH; they cannot be recruited and do not message other partners. What they can touch depends on that machine's Host setup, and an unused pairing code works like a password.
- **Approvals, services, and memory.** Connector writes wait for your approval by default, though you can allow specific actions. A kernel's bypass mode is separate: it skips the kernel's own command/edit prompts, and on Codex it also opens up the native sandbox. [IMAP mailboxes and custom MCP servers](docs/connector-accounts.md#mailboxes-and-custom-mcp-servers) share the connector catalog and per-partner permissions with OAuth accounts. Memory screening is an extra layer of defense, not a guarantee, and history search indexes questions and final answers rather than intermediate steps.

## Documentation

| Guide | Covers |
| --- | --- |
| [Local mode](docs/local.md) | Docker and native process modes on one machine |
| [Deployment](docs/deployment.md) | Cloud deployment, upgrades, `doctor`, state, and backups |
| [CLI](docs/cli.md) | Every command and JSON output contract |
| [Web console](docs/web.md) · [中文](docs/web.zh-CN.md) | Sign-in, conversations, threads, discussions, approvals, and apps |
| [Environments](docs/environments.md) · [中文](docs/environments.zh-CN.md) | Profiles, multiple kernels, shared sandboxes, SSH |
| [Partners, threads, and schedules](docs/native-work.md) | Partner handoffs, discussions, threads, search, and scheduled rules |
| [An agent on your computer](docs/external-agents.md) | Pairing a local agent and what it can and cannot do |
| [Memory](docs/hermes-memory.md) | Bounded memory snapshots, approvals, and edit history |
| [Connector accounts](docs/connector-accounts.md) | Connecting external services and per-action permissions |
| [Environment replacement](docs/environment-replacement.md) | Replacing a partner's environment and what gets reset |

## Development

```sh
node scripts/bootstrap.mjs   # downloads the pinned Agent Kit release and installs dependencies
npm run build && npm test
```

The server needs Node.js 24.22.2 or newer. The web console and UI package live in [`web/`](web) and [`web/ui`](web/ui/README.md).

## License

[MIT](LICENSE). Third-party notices: [NOTICE](NOTICE).
