# Mau on your own machine

`mau local` runs the whole product on one machine: the same server a deployment runs, with one owner and with each
partner's environment in Docker by default or in a native Host when selected. It needs no Cloudflare account. It is for trying
Mau out; [deploy your own](deployment.md) when you want to keep it.

## Managed partners using local processes

`mau local --mode native` runs the console and managed partners on the current machine. Agent Host starts each
kernel as the current user, in the directory the owner chose. The kernel keeps its own files, logins and tools, and
reaches any file or host the user can; there is no container boundary. Files an Agent reads and writes stay inside
the working directory, so a prompt pointing elsewhere is refused. Docker is the default for `mau local`. Both modes
use the same managed-partner, chat, approval and history APIs.

On macOS, Mau checks PATH first for `codex`, then looks in ChatGPT.app and Codex.app in `/Applications` and
`~/Applications`. It uses the bundled executable for `mau doctor` and saves its absolute path when adding a missing
Codex runtime. It leaves existing runtime commands, PATH and symbolic links alone.

From a built checkout, with Node.js 24+ and a configured kernel:

```sh
node dist/cli.js local --mode native
# In another terminal
node dist/cli.js profiles
node dist/cli.js partner create helper --profile codex
```

Native state lives in `~/.config/mau/native`. Each environment is one Agent Host process on this machine, started by
Agent Environment's native provider (`config/providers.json`) when the environment is created or resumed. Each new
environment gets its own working directory under `workspaces/`. To use an existing project, start with
`--workspace /absolute/path/to/project`. This choice is saved for later starts. Pausing or stopping closes the Host
and keeps its sessions and every file on disk; the kernel resumes its own session list when the Host starts again.
An environment is running while its Host process is alive; a Host that never becomes ready, for example because its
project directory is gone, leaves the environment needing action with `environment_host_not_ready` after the readiness
wait, and a Host whose process ended fails the operation at once with `native_host_start_failed`. The service's log
has the cause. Deleting a partner removes Mau's own records for the environment; the project directory and its files
stay where they are.

In native mode, click a text file link in a reply to open it in the sidebar. Files outside the workspace, including
targets of symbolic links, open read-only. Mau previews regular UTF-8 files up to 1,000,000 bytes and excludes common
credential paths such as `~/.ssh/`, `.env*`, and `*.key` from local previews. Only files that Host opens with a
workspace revision can be edited and saved.

Native environments stay running when idle by default. To pause one manually, run `mau env pause NAME`.
Use `mau env resume NAME` to start it again. Mau preserves any `idlePauseSeconds` saved in a profile,
including the former ten-minute default. To keep an existing environment running when idle, remove that
field from its profile in `~/.config/mau/native/config/mau.json` and restart the local service.

At every start Mau adds a profile for each installed command that the pinned Agent Host recognizes and no runtime
uses yet. A profile stays when its command is removed, and changes made to a profile in `mau.json` are kept. An
environment that is already running offers a newly installed kernel after its next pause and resume. Use
`--host-config FILE` to import
Host runtimes explicitly, including SDK and gateway runtimes that need extra settings. Each runtime ID becomes a
profile and must be a lowercase Mau profile ID. Relative working directories in that file are relative to the file.
For example, a file with `{"runtimes":[{"id":"writer","kernel":"pi","cwd":"."}]}` exposes a profile called
`writer`. A partner can share another environment and select one of its configured kernels in the same workspace.
Each kernel keeps its native login and approval behavior. Container SSH, sandbox-installed CLI wrappers and Linux
image provisioning apply to container environments. The native Host listens on a private loopback endpoint.
Restart with the same state directory to recover the same partners. Docker and native modes use separate directories.
A managed native restart on macOS or Linux preserves healthy Host processes. A changed Host executable or
configuration takes effect after all partners sharing that Host are idle. Keep its previous release directory
until then. `mau stop` still checks that the service is idle and stops native Hosts. Interrupting a foreground
`mau local` also stops its Hosts. See [native restart and workload recovery](decisions/0002-native-host-handoff.md).

## Docker mode prerequisites

- Node.js 24 or later, git, and a running Docker engine (Docker Desktop, Colima or another that answers `docker`);
- a Codex sign-in on this machine: `codex login`, which writes `~/.codex/auth.json`. Partners use it for their model.

## Run it

```sh
git clone https://github.com/Olorinm/mau && cd mau
node scripts/bootstrap.mjs && npm run build     # add `npm run build:web` for the web console
node dist/cli.js local
```

`mau local` checks the machine, writes its private directory, starts the server on `http://127.0.0.1:8790` and signs
this CLI in to it. When the service is ready it prints one JSON document on stdout; the server's log goes to stderr.

```json
{
  "url": "http://127.0.0.1:8790",
  "owner": "@owner:localhost",
  "dir": "/home/you/.config/mau/local",
  "console": "http://127.0.0.1:8790/#token=…",
  "next": ["mau partner create helper --profile codex", "mau chat send helper \"hello\"", "mau --help", "mau deploy --hostname HOSTNAME --owner-email EMAIL"],
  "stop": "Interrupt this command (Ctrl-C). Partner environments stay as they are: containers keep their files."
}
```

It runs in the foreground until it is interrupted. In another terminal, every [CLI command](cli.md) works at once
(`mau` is `node dist/cli.js` of this checkout):

```sh
mau partner create helper --profile codex    # the first one builds the image and installs Host and Codex: minutes
mau chat send helper "hello"
mau doctor --url http://127.0.0.1:8790       # what local mode needs, the service, every partner
```

`console` is there when the web console was built. Open that address: the page takes the owner token from the
fragment, which a browser sends to no server, keeps it for that tab and removes it from the address. Any other tab
is told to use the printed address.

| Option | |
| --- | --- |
| `--port PORT` | The port on `127.0.0.1`; 8790 when not given. |
| `--dir DIR` | The private directory; `~/.config/mau/local` when not given (`MAU_CONFIG_DIR/local` when that is set). |
| `--codex-auth FILE` | The Codex sign-in to use instead of `~/.codex/auth.json`. |
| `--sandbox-proxy URL` | The proxy new partner environments reach the internet through. |

A failed check says what is missing and how to fix it, and changes nothing: `local_requires_source_checkout`,
`platform_archives_missing`, `docker_engine_unreachable`, `codex_sign_in_required` (`"fix": "codex login"`),
`codex_auth_invalid`, `invalid_sandbox_proxy`, `sandbox_proxy_is_loopback`, `port_in_use`.

**Behind a proxy.** A container does not use this machine's proxy settings. When the machine reaches the internet
through a proxy, name it as a container reaches it, for example `--sandbox-proxy http://host.docker.internal:7890`
on Docker Desktop, or the address of the engine's gateway elsewhere; `127.0.0.1` inside a container is the container
itself and is refused. The proxy is given to environments created from then on as `HTTP_PROXY`, `HTTPS_PROXY` and
their lowercase forms (with `NO_PROXY` for the container's own loopback). It is remembered in the directory's
`config/mau.json`; an empty value (`--sandbox-proxy ""`) removes it. An environment keeps the proxy it was created
with. Without the option, `mau local` only says on stderr that the machine has a proxy and environments have none.

## The directory

`~/.config/mau/local/` is readable by you only:

| | |
| --- | --- |
| `config/` | `mau.json`, `providers.json` and the files of the one environment profile (`codex`), made from the same `examples/` as a deployment's configuration. What you add stays; the `codex` profile is written again at every start. |
| `config/cloud/codex-auth.json` | A copy of your Codex sign-in, refreshed from `~/.codex/auth.json` at every start. |
| `state/` | Partners, conversations, memory, schedules and the environment journal. |
| `token` | The owner token, made once. |

Stopping `mau local` leaves partner environments as they are: a container that was running keeps running, and
every container keeps its files. Starting it again goes on with the same state, the same token and the same
partners. `mau partner delete NAME --yes` removes a partner's container; to remove everything, delete the partners,
stop `mau local` and delete the directory.

## What it is not

Local mode replaces the two things a deployment gets from Cloudflare, and both replacements are weaker:

- **The login is one token in a file.** There is no Cloudflare Access. The server accepts exactly the token in
  `token`, as a bearer header, and treats its bearer as the owner `@owner:localhost`. Whoever can read that file,
  or your terminal's output with the console address, is the owner. The server listens on `127.0.0.1` only and
  refuses to start in local mode on any other address or together with an edge identity
  (`local_mode_requires_loopback`, `local_mode_excludes_edge_identity`), so do not put a proxy or a tunnel in front
  of it. A page of another website cannot call it: the token is in no cookie, and the service allows no
  cross-origin request to carry a header.
- **The sandbox is a plain container.** An environment reaches the whole internet and everything this machine's
  network reaches; the egress restrictions of a deployment's environment gateway do not exist here. Commands run as root in
  the container, without CPU or memory limits, and anyone who can use the Docker engine can enter it. There are no
  backups of an environment.
- The Docker provider holds at most three environments, stopped ones included (`trial_capacity_reached` beyond
  that). Partners created with `--share` use another partner's environment and do not count.
- In Docker mode, Mau pauses an environment after ten idle minutes by default and resumes it for the next message.

- **Only this machine can pair.** [An agent on your computer](external-agents.md) connects to the service itself,
  and the service listens on `127.0.0.1` only: the agent has to be on the machine `mau local` runs on.

It is not for production and not for more than one person.

## Next: deploy

The same checkout deploys to your own Cloudflare account, with Cloudflare Access as the login and a gateway that
restricts each sandbox:

```sh
node dist/cli.js deploy --hostname mau.example.com --owner-email you@example.com
mau login https://mau.example.com
```

See [deployment](deployment.md). A deployment starts empty: partners and conversations of the local directory are
not moved. `mau login` replaces the CLI's local sign-in; run `mau local` again to return to the local service.
## Local interaction diagnostics on macOS

The Mau menu includes **本机体验诊断记录** (on by default), **标记刚才卡顿/无响应** (⌘⌥⇧L), and **打开诊断日志目录**.
Mark an issue as soon as you notice it. Mau links the last 50 web samples and recent native mouse events to the mark.
A web view that is stalled may supply its context later. A terminated web process can lose its in-memory samples.
Turning recording off clears pending web samples and stops new records. Use the folder command to delete existing logs.

Daily JSONL files live under the active local directory, normally `~/.config/mau/native/telemetry/`.
Mau prunes old files on startup and writes, keeping at most 30 calendar days and 50 MB. The recorder has no upload
endpoint. In a standalone browser, `window.__mauTelemetry.snapshot()` and `.incidents()` provide in-memory samples only.
Treat logs as private. They can identify partners by name and ID, thread IDs, usage times, mouse positions, counts,
length ranges, decisions and interaction outcomes. The recorder omits chat text, titles, drafts, search terms, file paths,
URLs, tokens, keystrokes and error messages.

From a checkout, run the report for all available days or specify a directory and lookback in hours.

```sh
node scripts/telemetry-report.mjs
node scripts/telemetry-report.mjs "$HOME/.config/mau/native/telemetry" 24
```

Group rows by `incident` for a timeline. Exclude `ctx: true` from frequency and latency calculations. Each context copy
has a new sequence number and retains its original timestamp. Correlate input across processes with `boot`, `page` and
`ix`. An unmatched native press has only `native_ix`. A missing ACK after 500 ms may indicate delayed dispatch.
A stationary press released over another control suggests a hit-test change. Check `down`, `up`, `up_top_els`,
`open_called`, `was_current`, and the immediate and 500 ms selection snapshots. `paint_ms` estimates the first
frame after a click. Repeats and apparent dead clicks are investigation signals. A single interaction can produce
multiple signals. Message counts measure send attempts, and dwell time covers completed visits.

On macOS, sidebar threads and direct chats keep a short-lived press token even with recording disabled.
A matching release normally clears it without a JavaScript query. After a missing release, the shell
checks the original target before replaying the original mouse-up once. If the replay also fails,
the page checks again before opening the same button. A new press, loss of focus, scrolling or a
changed target cancels recovery. No recovery events are written with diagnostics off.

With recording enabled, compare the native down/up event numbers, dispatch times and input source IDs
with the raw mouse event timestamps. An orphan release followed by an earlier-timestamped press
suggests reordering. A missing event alone cannot locate the loss. The report separates
`click_recovered` attempts from `recovery_open` confirmations by the navigation handler.
Run `bash scripts/test-roster-release.sh` in a logged-in macOS desktop session to test WebKit dispatch.
