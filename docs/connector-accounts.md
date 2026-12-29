# Connector account management in Mau

Mau's **Connectors** page (设置 → 连接器) composes the public Agent Connectors account-management API. It supports listing the current owner's configured accounts, starting provider consent, checking authorization, and disconnecting. The existing business read tools and communication channel controls remain available independently.

Per-partner assignments ([which partners can use a connection](#which-partners-can-use-a-connection)) also expose a stable `connected_apps` read tool through Host's native tool protocol. The page shows assigned Agents before consent. Assignment alone does not authorize a provider account; provider consent and matching owner/Agent/connection assignment are both required. Writes require a write-capable admission and follow the operation policy. An OAuth check is not proof that every product API works.

## Mailboxes and custom MCP servers

Open **Settings → Connectors**. Agent Connectors can manage IMAP mailboxes and custom remote MCP servers alongside configured accounts such as Google OAuth, Feishu, GitHub and Notion. Each managed connection starts with no assignments. Grant access to individual partners, then check the connection's operation policy. Writes default to asking the owner. Revoking an assignment expires pending requests for that partner. Replacing credentials keeps the connection ID, permissions and assignments and expires pending requests. Disconnecting removes the managed account. Revoke unused credentials at the provider as well.

- Choose **Mail (IMAP)**. Select Gmail with a [Google app password](https://support.google.com/accounts/answer/185833), NetEase with a client authorization code for 163.com, 126.com or yeah.net, or QQ for qq.com and foxmail.com. Google OAuth has a separate entry. Presets use TLS on IMAP 993 and SMTP 465.
- For a custom mailbox supply IMAP and SMTP hostnames and ports. Ports 143 and 587 respectively require STARTTLS. Other ports require direct TLS. Verification opens INBOX read-only and checks SMTP login without sending a message.
- For remote MCP supply an HTTPS endpoint without embedded credentials, query or fragment. Choose OAuth with dynamic registration or a Bearer token. OAuth can use an additional authorization origin and scopes. Add only verified read-only tool names to the exact allowlist. All other tools are treated as writes, regardless of server hints. Review the provider and tool behavior before trusting it with private data.

Local Mau starts a loopback ConnectorService if no operator service is configured. Protect the local key, sealed records in `state/connectors` and backups. Unrestricted processes running under the same OS account can access the key and stored data. Use OS or sandbox isolation for untrusted processes.

With an operator service, use the matching Agent Connectors build with its built-in connectors. Mau discovers enrollment support via `managedKinds`. The same service handles enrollment, credentials, approvals and tool calls. Older services without this capability continue to show their configured accounts. Connect both the account-management and caller interfaces to the same service to use accounts from partners.

## Operator configuration

Configure Agent Connectors using its production security and account setup documentation. It can run separately, or Mau can compose its public `startConfigured` API using `runtimeConfigFile`. Production encryption supports Google Cloud KMS or a separate Cloudflare Worker Secrets wrapping service; the latter is not non-exportable KMS. Both require encrypted application files restored only into private Linux tmpfs. Development-file mode is not a production shortcut. The existing Cloudflare business read broker is a different service and cannot be used as this endpoint.

Add the following optional block to Mau's private options file (all values are examples):

```json
{
  "connectorAccounts": {
    "url": "http://127.0.0.1:18100",
    "issuer": "https://router.example.test",
    "audience": "agent-connectors",
    "authorityKeyFile": "private/connectors-authority.jwk.json",
    "consentOrigins": ["https://accounts.google.com"],
    "runtimeConfigFile": "private/connectors.json"
  },
  "connectedApps": {
    "url": "http://127.0.0.1:18100",
    "issuer": "https://router.example.test",
    "audience": "agent-connectors",
    "callerKeyFile": "private/connectors-caller.jwk.json"
  }
}
```

- `url` is the fixed service origin. HTTPS is required except for literal loopback addresses. Redirects, URL credentials, query strings and path prefixes are refused.
- `issuer` and `audience` must match the ConnectorService trust configuration. Use the authority private JWK generated through the component's public issuer API/CLI, with a `kid`, in a private file (0600); install only its public key in ConnectorService. Never use the caller key or mount this key in an Agent environment.
- `consentOrigins` must contain the exact HTTPS origins used by the configured providers. Approve these from provider configuration, not from an arbitrary model-supplied URL. Mau returns a consent link from a connect action, and in the inventory only while that account's consent is pending (so a reloaded page shows the same Feishu QR); a link outside these origins is left out.
- Configure each connection's `owner` as the exact authenticated Router account ID. Mau filters the service-wide inventory and checks ownership again before every management action. Coordinate ownership/configuration changes between services; do not reassign connection IDs while an operation is in flight.
- With `runtimeConfigFile`, the service must listen on `127.0.0.1` at the configured port. Set its `oauthRedirectUrl` to the public Mau origin plus `/oauth/callback`. Mau binds the single-use provider state to an HttpOnly, SameSite=Lax browser cookie, accepts the callback through the public component API, then redirects to its Connectors page. Never log callback queries. `/mcp` and management routes remain loopback-only. A separately hosted service must supply its own browser binding and return flow.
- The browser starts consent with the owner's Access sign-in, like every other console request; it sends no bearer token. It saves only the scoped browser-binding cookie and its existing Mau session; OAuth credentials remain in the connector service.
- Start with explicit read-only provider scopes for the first live check. Do not inherit a provider's broad defaults without reviewing them. Existing Muse, ChatGPT or Codex authorizations are not transferable to Mau.

On hosted deployments without this block the API reports `configured: false`; the UI shows setup is required and has no fake consent button. No KMS, provider application or account authorization is provisioned by adding the frontend.

### Google application setup

Create/select the application's Google Cloud project, enable the required API, configure Google Auth Platform branding/audience/data access, then create a **Web application** OAuth client with the exact ConnectorService callback URI. Store its downloaded client configuration in the service's encrypted application-file store, outside source control. The first Gmail acceptance should request only `https://www.googleapis.com/auth/gmail.readonly`. See Google's [web-server OAuth setup](https://developers.google.com/identity/protocols/oauth2/web-server) and [consent configuration](https://developers.google.com/workspace/guides/configure-oauth-consent).

For a personal pilot, add the owner as a test user. Gmail authorizations in an External/Testing application expire after seven days, including offline refresh credentials; do not present this as a durable unattended deployment. Review the appropriate production or personal-use path before long-running automation. Public use of restricted scopes has separate verification requirements and exceptions. See [app audience rules](https://support.google.com/cloud/answer/15549945?hl=en) and [restricted-scope verification](https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification). Do not automatically publish the app or accept new terms as part of a local code test.

### Connector CLIs in a shared employee workspace

Set `sessionRelayTools` to `["connected_apps"]` in the environment's Host profile. Assign each employee its own connections in settings. An empty assignment grants none, including when a partner shares the lead's sandbox. Assign each connection to the employees who need it. Set `usage: "owner_private"` on a personal Gmail connection in the connector service configuration. The employee's current assignment applies to delegated work and to results received from coworkers. Scheduled work retains its configured source and operation scope.

The same rules apply to a terminal command and a `connected_apps` call. The external connector checks its per-operation allow, ask or deny setting. Asks go to the employee's conversation with the owner. Shared employees send their asks to the environment owner's conversation. A denial ends the operation. Each terminal uses only a registered native session ID. Processes sharing a Unix user can read each other's IDs, so this mode is intended for mutually trusted employees.

Use the official skill files installed by the shared cloud profile. The separate `mau-sandbox` skill describes workspace paths, approvals and browser routing. A successful `agent-browser open` selects the local Chromium for loopback pages and the assigned browser for external pages. Later commands follow the selection in that terminal session. Git and GitHub CLI use the environment's configured gateway credential.

### Connector CLIs and guides in the Agent's environment

A connector is used the way its official CLI is used in a terminal, on every kernel. When `runtimeConfigFile` is set,
Mau brings an environment's connectors up to date before a run:

- **Skills.** The connectors' official skills (`agent-browser`, `lark-*`, `gws-*`) are installed by the environment's
  own installer into each kernel's skill directory, for the groups the environment's connections cover. A kernel lists
  them as it lists any skill of its own. Mau writes no guide of its own, and the `connected_apps` catalog carries none.
- **Commands.** In managed environments Mau installs its own clients for `gws`, `lark-cli` and `mau-mail`
  in `/usr/local/bin` according to assignments. Mau's clients select accounts and translate arguments into
  `connected_apps` requests using Host's `/v1/relay` and `@olorinm/agent-host/relay-session`. The generic
  `agent-host-relay <tool>` reads JSON from stdin. Local Mau registers only `mau-mail` and leaves existing
  Google and Feishu commands in place. Approval checks still apply. The official skill installer and
  the command clients can be updated independently.
- **Capacity.** A partner can have 64 assigned connections. The service checks the owner's limit of
  1,000 connections when enrolling a new managed account. Pending attachment transfers share a
  256 MiB buffer per service. Redeeming the single-use claim or reaching its two-minute expiry frees the bytes.
- **Whose shell it is.** Agent Host finds the run a command belongs to. For Codex it is the shell command Codex reports
  as running. For the other kernels it is the native session ID in the shell's environment, which Agent Host accepts
  for the tools its profile lists under `sessionRelayTools`: set it to `["connected_apps"]`, as the example profiles
  do. Processes sharing a Unix user can read each other's IDs, so an environment is one trust boundary.
- For a browser connection the command is `agent-browser`: a small Node client Mau installs in `/usr/local/bin` that
  talks to the same Agent Host relay. It passes the agent-browser arguments and the shell's directory, retries
  `upload` on `agent_browser_write` (the owner approves the files and the current site), and prints the paths of saved
  files. Mau reads upload files from the workspace (below the working directory, at most 10 MB in total) and asks the
  browser for the current origin; screenshots, PDFs and downloads are saved under `browser_downloads/` in the working
  directory. Handoff stays a `connected_apps` operation (`handoff_start`), whose live view only the owner receives.
- Partners [sharing an environment](environments.md#partners-sharing-an-environment) share these files. The
  connector still decides for each caller by its own assignment.
- Commands Mau installs carry an `Installed by Mau` marker and are removed when nobody in the environment has a
  connection. A file without the marker (the owner's own CLI of the same name) is never overwritten. An environment
  whose Agent Host has no relay client gets the commands once it has one.

The Mau image includes the official Google Workspace CLI release (`/opt/gws/gws`, `AGENT_CONNECTORS_GWS_BINARY`), which
ConnectorService runs for `gws_read`/`gws_write`. Agent Connectors installs the official agent-browser CLI and its native optional package for the target platform.
Keep npm optional dependencies enabled when assembling an image. The Docker build checks the CLI version and reads its
bundled core guide with the package install script disabled.

Browser handoffs show on Mau's private card the live-view link, the host of the page the tab shows, and the Agent's
instructions with every link removed. The console takes the link it frames from the card's structured `handoff`
field, which Mau fills from the browser connection, never from the card's text. The live view shows Cloudflare's banner with
Done and Failed; `handoff_status` reports when the owner pressed one.

A browser connection opens new sites directly by default. The owner can set it to always ask (设置 → 连接器 → 浏览器 →
网站访问). Then a command that opens a site, or acts on a page of a site, that is neither always allowed nor allowed
for the conversation is not run: in a turn the owner started, Mau shows a card with the site, the whole command and
three choices (此任务内允许 / 始终允许 / 拒绝), and the call waits for the answer. 此任务内允许 covers the conversation
the turn belongs to (later turns in it do not ask again; another conversation does); 始终允许 adds the site to the
connection's list, which the same settings page shows and removes from. A refusal, an unanswered card and a typed
line return `browser_site_denied`. Scheduled work and turns that partner messages start cannot ask: they reach
always-allowed sites only and otherwise get `browser_site_not_allowed_here`. Mau names the conversation to the
connector itself (`task`, a digest of the session); a `task` in the model's arguments is dropped. Enforcement,
including navigations a page starts, is the connector's; see Agent Connectors' security model.

## Which partners can use a connection

The owner decides which of their connections each partner can use. The assignment is state, not configuration:
it is stored with Mau's other product records, changed through the API, and removed when the partner is deleted.

| Method | Path | Result |
| --- | --- | --- |
| GET | `/_mau/v1/agents/:id/connectors` | `{ "connections": [...] }`: what the partner can use. |
| PUT | `/_mau/v1/agents/:id/connectors` | Body `{ "connections": [...] }` replaces the partner's own assignment; an empty list removes it. Returns the same as GET |

Every id must be a connection of the signed-in owner; anything else is `400 connector_not_found`. Another owner's
partner is `404`. An Access service token without owner access, and without an access token of the `manage` scope,
can read and cannot change the assignment (`403 owner_sign_in_required`). The CLI commands are `mau connector assign ID NAME` and `mau connector unassign ID NAME`.

A change needs no restart. When a partner sees it:

- A conversation that already has the `connected_apps` tool reads the assignment on every call: the next
  `action=tools` lists the added connection's operations, and a call to a removed connection answers
  `connected_app_not_granted`.
- The `connected_apps` tool itself is part of the tool catalog a conversation is given at its first turn and keeps
  from then on. A partner that had no connection when its conversation began gets the tool in its next new
  conversation (新对话 in the console, `mau chat new NAME`). Removing a partner's last connection leaves the tool in
  conversations that have it; its calls answer `connected_app_not_granted`.
- The connector guides and commands in the partner's environment (below) are brought up to date before a run
  starts, at most once every ten minutes for an environment.
- A schedule may only name connections its partner is assigned when the rule is saved, and runs only while they
  still are.

## Product API

The following account routes require the signed-in owner. No route accepts an owner, service endpoint, scope, tool name, grant, or signing key in its request body; connect names operations, and the scopes come from the connector's own policy view. The separate GET `/oauth/callback` accepts only provider state bound to the initiating browser and a code or cancellation; it returns a fixed local redirect and no credentials.

| Method | Path | Result |
| --- | --- | --- |
| GET | `/_mau/v1/connector-accounts` | `configured` and sanitized accounts for this owner; `account: { email?, name? }` when connected; `authorizationUrl` and `expiresAt` while consent is pending |
| POST | `/_mau/v1/connector-accounts/:id/connect` | Provider consent link or current status. Optional body `{ "operations": [...] }` adds the scopes those `grantable` operations need (incremental consent) |
| GET | `/_mau/v1/connector-accounts/:id/policy` | The owner's operation settings, grouped (see below) |
| PUT | `/_mau/v1/connector-accounts/:id/policy` | Body `{ "settings": { "<operation>": "allow" \| "ask" \| "deny" } }` (partial); returns the policy |
| POST | `/_mau/v1/connector-accounts/:id/policy/reset` | Restores the defaults; returns the policy |
| GET | `/_mau/v1/connector-accounts/:id/access` | A browser connection's site permissions: `{ webAccess: "direct" \| "ask", sites: [...] }` |
| PUT | `/_mau/v1/connector-accounts/:id/access` | Body `{ "webAccess": "direct" \| "ask" }` or `{ "remove": "<site>" }`; returns the site permissions |
| POST | `/_mau/v1/connector-accounts/:id/check` | Current authorization status |
| POST | `/_mau/v1/connector-accounts/:id/disconnect` | Disconnect result |
| POST | `/_mau/v1/connector-accounts/:id/complete` | Feishu: finish the device-flow authorization; returns the consent link while it waits |
| POST | `/_mau/v1/connector-accounts/:id/feishu-application` | Feishu: body `{ "agentId" }`; hands that Agent's chat app to this connection (see below) |

Account action POST bodies must be `{}` except for `feishu-application` and `connect`. Owner enrollment uses the separate `/mailboxes` and `/remote-servers` routes. An unknown account and another owner's account both return 404. Responses use a small status vocabulary and allow-listed fields; raw upstream errors, credentials, arbitrary metadata and private keys are never forwarded. Management requests use fresh two-minute service tokens and do not retry automatically. The upstream response has a time and size bound.

A failed mutation can have already changed authorization or invalidated pending writes. Mau reports `connector_action_unknown`, leaves the outcome unresolved, and the UI requires a status check before another mutation. Checking state is not a retry. Disconnect clears local authorization and denies pending writes in ConnectorService; the provider grant may still need to be revoked in provider settings. Already dispatched writes are not cancelled by disconnect.

## Operation permissions

Every operation of a connection is set by its owner to **允许** `allow` (runs directly, writes included), **请求**
`ask` (an approval card each time, reads included) or **不允许** `deny` (not in the Agent's catalog, refused with
`connector_operation_denied`). Defaults: reads allow, writes and destructive operations ask. The connector service
stores and enforces the settings on every call; Mau only proxies them for the owner, with the same ownership check as
the account routes.

The policy is `{ groups: [{ id, label, labelZh, operations: [...] }], background?: [...] }`; each operation is
`{ id, label, labelZh, risk: "read" | "write" | "destructive", setting, default, available, unavailableReason?:
"scope_required" | "not_supported", grantable? }`. `scope_required` means the authorization lacks the operation's
scope; when `grantable`, connect with `{ "operations": [id] }` requests it while the current authorization keeps
working. `not_supported` operations are listed but cannot be set.

- Owner conversations get write-capable tokens: `allow` runs, `ask` shows the existing approval card (for reads too),
  `deny` is refused.
- A [partner's turn](#approvals-for-a-partners-turn) gets what the owner's turn that its message came from had.
- Scheduled work keeps read-only tokens: it never writes, even when allowed, and an operation set to
  `ask` returns `owner_approval_unavailable_here`, saying the owner cannot approve there.
- The owner-private rule (Feishu personal access only in the owner's private conversation) is checked first.
- Changes apply to the next call. `connected_apps`' tool definition does not change, only what `action: "tools"` lists,
  so no session rotation is needed. Disconnect and reconnect keep the settings; reset restores the defaults.

### Approvals for a partner's turn

A partner that handles [another partner's message](native-work.md#partners) works in a session of its own, which the
owner may not be looking at, and it cannot ask the owner there. Its connected-app calls follow the turn the message
was sent in:

- The token is for the connections of the message's grant: what the sending turn could use, within the connections
  assigned to the partner, without the connections that act as the owner's personal identity (see
  [rule 1](#rule-1-personal-access-only-in-the-owners-private-conversation)). It is write-capable when the sending turn
  was the owner's.
- When an operation needs the owner's approval, the card appears in the conversation the message was sent from, on
  the connection the owner used there. It is a Router owner request (`source: "product"`), not a card of any run. It
  names the partner that asks in its title and the partner whose message it is handling in its text, and shows the
  operation's summary, its connection and its arguments, with 批准这次操作 and 拒绝这次操作. That text is what a channel
  shows; the card also carries the same as members (`card.display.partnerApproval`: `partner`, `from`, `messageId`,
  `summary`, `connection`, `arguments`), from which the console words the card in the interface language. Arguments
  can be expanded in full. Approval verifies the digest of the complete operation.
- The partner's tool call waits. Approval runs the operation once with the grant bound to what the card showed, and
  the result goes to the partner. A refusal returns `owner_denied`. There is no default deadline while the owner decides. Ending a run withdraws its open requests.
- The card is withdrawn when the partner's call is cancelled and when its turn ends; the operation is denied.
- When the owner cannot be asked there (the sender or its conversation is gone, the card cannot be recorded), the
  call fails at once with `owner_approval_unavailable` and the operation is denied. It is never left waiting.
- The turn that hands a result back to its sender answers the owner itself, so its own writes show the ordinary
  approval card of a run in that conversation.

## Verification and remaining live acceptance

Repository tests use a local HTTP fixture with the component's real signature verifier. They cover owner isolation, refusal of extra request fields, consent destinations, response bounds, private-key permissions and mutations with unknown outcomes. The browser fixture covers consent, checking the callback result, disconnect confirmation and manual recovery after an unknown outcome. These are not live Google authorization tests.

Before enabling an account in production: deploy the secured service, configure the provider app and exact callback, complete owner consent, verify the OAuth grant, then exercise one narrow product API read through the assigned Agent. `connected_apps` uses a two-minute signed read-only caller token, checked by the service even for pre-approved writes. Mau admits it only on Router-authorized channel runs, persists that run admission and rechecks the configured Agent/owner at Host composition. The Agent never receives a signing key or provider token. Disconnection removes provider access; removing assignments takes effect after configuration reload/restart.

Adding this native tool to an existing Host session can require a controlled execution-session rotation. Preserve conversation history, run records and native files; do not repeatedly retry a tool-definition conflict or clear Router state. Background rules, granular user-editable assignment UI and write approvals remain separate work.

## Feishu: one entry for chat and personal access

Feishu is split by direction, on **one** Feishu app (like Feishu aily or Coze):

| | Owned by | Identity | What |
| --- | --- | --- | --- |
| 1 · 聊天 | Router chat channel | the app's bot | receive and send messages, cards |
| 2 · 个人权限 | Agent Connectors (`kind: "feishu"`, official `lark-cli`) | the owner (user authorization on the same app) | docs, calendar, drive, mail…; writes need the owner's approval |

设置 → 消息渠道 connects the chat; 设置 → 连接器 → 飞书 authorizes personal access. Each page shows the other's state and links to it:

1. **Chat** uses Router's existing flow (`registerApp` QR, `credentials.json` with `appId`, `appSecretFile`, `ownerOpenId`).
   The chat channel only carries messages; acting as the owner is the connector's job.
2. **Personal access**: Mau reads the chat channel's saved app (`credentials.json` and `app-secret` in Router's Agent
   directory) and hands it to the connector (`POST /v1/connections/:id/application`). No second app or app QR. Then
   `connect` starts the official device flow; the page shows the consent QR/link and polls `complete` until the owner
   confirms. The QR comes from the account's `authorizationUrl` (the list includes it while authorization is pending),
   so it survives a reload; once `expiresAt` passes, the 授权 button returns. Handing over the same app again keeps the authorization, so 重新授权 always hands over and reconnects.
   The CLI refreshes tokens itself. The hand-over runs automatically right after the chat channel connects.

The hand-over requires the owner's Agent, a connection owned by that owner, and an assignment of that connection to
that Agent (see [which partners can use a connection](#which-partners-can-use-a-connection)). The secret goes only to the connector service and never to the browser.

### Default run-based rule 1: personal access only in the owner's private conversation

Connections that the service reports with `usage: "owner_private"` can be used by an assigned employee in the
owner's private conversation. The check is in Mau's `connected_apps` admission (`src/owner-private.ts`), from Router's
own records, not from the Agent:

- Channel message (`owner` admission): Router's `isOwnerInput` must hold: direct scope from the owner's address, or the
  owner-main conversation. Router also admits the owner's turns in private groups (owner plus the owner's Agents) as
  `owner`; those are groups and are refused. Visitors and other senders are never `owner`.
- Owner-authenticated work events (Router work-events API, the web console): allowed unless the session contains a
  message that is not the owner's direct input (a group or visitor session).
- Schedules: allowed, read-only. Rules are created by the owner, and Router requires their target and conversation
  sessions to be owner conversations (`notification_requires_owner_conversation`); delivery goes only there.
- A turn a partner's message started (one that handles the message, or one that hands its result over): refused,
  wherever the message was sent from. The owner asks that partner directly in its own conversation instead.
- Memory reviews: refused. Unknown usage (service unavailable): every connection is treated as owner-private (fail
  closed).

Elsewhere, `action: "tools"` lists them in `unavailableHere` and a call returns `connected_app_owner_private_only` with a
message for the requester. The installed `lark-cli` relay goes through the same check.

### Rule 2: expiry is visible

Connector status `expired` (with `reason`, e.g. `refresh_token_expired`) becomes `state: "expired"`; the page shows a
banner, the catalog row says 需要重新授权, and the card offers 重新授权. Tools stay listed: a call returns
`feishu_personal_authorization_required` with `state`, a message saying re-authorization is needed and the consent
link, which the Agent passes to the owner.

### Production configuration

Managed mail and remote enrollment require a matching Agent Kit build with `managedKinds` and binary file claims. The released `0.11.0-alpha.43` pin predates these APIs. For review, use the [paired checkout test](#testing-with-an-unpublished-agent-kit-checkout). For a release, publish Agent Kit first and update Mau's component pin and lockfiles together.

1. `connectors.json` (runtime): a Feishu connection per owner whose `owner` is the exact Router account and whose
   `directory` is inside the encrypted `secretFiles` bundle, e.g.
   `{ "id": "<owner>-feishu", "kind": "feishu", "owner": "@owner:server", "settings": { "directory": "feishu/<owner>" } }`.
   No app files are needed; Mau hands them over.
2. Assign the connection to the partner (`mau connector assign <owner>-feishu NAME`, as for Gmail), and in Mau's
   options add `https://accounts.feishu.cn` (`https://accounts.larksuite.com` for Lark) to `connectorAccounts.consentOrigins`.
   Then open 设置 → 连接器 → 飞书 → 授权个人权限 once.

## Connector catalog

设置 → 连接器 groups the configured applications by everyday work, files/knowledge and tools; applications without an
available account ("coming soon") are not listed. Search and the 可用/已连接 control operate on applications, not Agent
records. Connecting first shows a consent dialog (what the app can read; credentials stay in Mau and never enter the
Agent's sandbox; writes follow your settings and you can disconnect at any time; Feishu adds that it works only in your
private chats), then starts the connector's existing flow.

An application page checks the connection when it opens (重新检查 appears only on an error) and shows 断开, the
authorized account, the Agents using the connection and per-operation permissions (读取权限 / 写入和删除权限 / 后台操作,
each 允许 / 请求 / 不允许) from `GET /_mau/v1/connector-accounts/:id/policy`; changes use `PUT …/policy` and
`POST …/policy/reset`. Allowing a write asks for confirmation. Operations that need more access offer 添加 when they are
grantable (`POST …/connect` with `{ "operations": [...] }`). In scheduled work, operations set to 请求 are
refused. A server without the policy API shows what it enforces, read-only. Messaging channels live in 设置 → 消息渠道,
which reuses Router's channel setup flow; deleted environments are omitted without modifying their records.

Account connection status is distinct from successful business API execution. The catalog does not synthesize connected accounts, email addresses or background permissions.

## Multiple shell accounts

Use `mau-mail accounts` in the partner's shell. Managed containers install `gws` and `lark-cli` only for the corresponding assigned connections. Local Mau leaves those commands to the owner. Put `--account <id|email>` before the first subcommand. A single account is selected automatically. A message reference returned by `search` includes the account and folder identity.

```sh
mau-mail --account "$id" folders
mau-mail --account "$id" search --folder Projects --unread --limit 10
mau-mail read "$ref"
mau-mail download "$ref" "$attachmentId"
mau-mail --account "$id" draft --to "$recipient" --subject "$subject" --stdin
mau-mail --account "$id" send --to "$first" --to "$second" --cc "$copy" --subject "$subject" --stdin
mau-mail reply "$ref" --cc "$copy" --stdin
mau-mail seen "$ref"
mau-mail unread "$ref"
mau-mail star "$ref"
mau-mail unstar "$ref"
mau-mail move "$ref" --destination Projects
mau-mail archive "$ref"
```

Search returns up to 50 results. Reading uses PEEK and returns up to 32,000 characters and the first 50 attachment descriptors. MIME parsing uses a 128 MiB safety limit. The download command saves the selected attachment under `mail_downloads/` in the partner workspace and returns its path, name, media type and size. Drafts use IMAP APPEND with `\Draft`. Specify `--folder` if the server doesn't identify the drafts folder. Archive uses the server's archive folder or All Mail. Reply uses the original message ID and reference chain when available. Check the mailbox before retrying an uncertain write.

The embedded service allows private and proxy addresses. Shared services require public servers. Both validate TLS. The native Host adds `mau-mail` only to its own process tree and uses its bound loopback port. The partner process still runs with the local user's OS permissions. The connector service holds mailbox credentials. Mau signs the caller requests.

## Testing with an unpublished Agent Kit checkout

Use clean sibling checkouts of Mau and Agent Kit at their matching review revisions. Install Node.js 24 and Playwright Chromium. Run this from Mau.

```sh
MAU_WEB_E2E=1 node scripts/test-kit-branch.mjs ../agent-kit
```

This packs all four Agent Kit components in a disposable copy, refreshes the temporary lockfiles, runs type checking, builds Mau and its web console, checks an independent package consumer and runs the test suite. The checked-in release pin stays unchanged. Connector tests use synthetic accounts, local TLS servers and simulated provider responses. The optional OpenSSH tests need the [Claude Channel test fixture](outbound-guards.md).
