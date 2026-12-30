# Outbound guards v1

Mau reads `outbound-guards.json` beside the service's `mau.json` at startup. The native default is `~/.config/mau/native/config/outbound-guards.json`. See the [JSON Schema](outbound-guards.schema.json). Use an owner-only regular file (0600, up to 64 KiB). Keep the configuration, interpreter, command, arguments and policy data in trusted locations outside any agent-writable workspace. Use OS permissions or a separate service identity to enforce this separation. Running a hook directly does not sandbox the hook or restrict arbitrary networking by other programs.

```json
{
  "outboundGuards": [
    {
      "match": { "external": true },
      "command": ["/opt/guards/outbound-guard"],
      "timeoutMs": 3000,
      "rulesFile": "/opt/guards/sharing-guide.md"
    }
  ]
}
```

Mau ignores unknown top-level adapter settings. Rules and their selectors reject unknown fields. Use a stable agent UUID for a per-agent selector such as `{"agentId":"5c06ee8e-d48a-4e2d-a4e8-f1d48d50ecda"}`. Selectors are exclusive within a rule. Every matching command must allow the operation, in file order. The first rejection or fault stops that check. With no configuration, ordinary text messages have no guard and Host Link files are disabled in both directions. An invalid file fails startup. V1 rejects installation on managed or plain HTTP Hosts. A guide path is shown to sending agents. Give them read access to that guide only. Editing the configuration requires restarting Mau. The next eligible roster includes the new hint when its text changes.

## File transfers in the owner console

Open an external partner’s profile and choose **Configuration → File transfers**. Receiving and sending are independent. Sending can be off, text only, text and images, text and media, text and PDF, or common files (also includes ZIP). A custom allowlist inherited from configuration is displayed with its extensions. Changing only the receive setting keeps that allowlist. Switching sending off clears the list. When a guard matches, adding unscanned binary formats asks for confirmation. The protection indicator is read-only.

Mau uses the UUID entry in `partnerFiles` as the initial permissions. On the first edit, Mau saves the complete set of permissions (send, receive and binary formats) in its state database. That saved record takes precedence across restarts. Deleting the partner removes it. Guard commands, matching rules, text limits and scan timeouts always come from the trusted configuration file. Changes to those settings require a restart.

The signed-in owner’s Web or Mac client uses `GET` and `PATCH /_mau/v1/agents/:id/files`. A write requires a same-origin browser request. Service tokens, including owner-level service tokens, and access-token scopes cannot change these settings. No partner tool can write them. Each save changes the grant revision immediately. Subsequent requests check the saved permissions and stale grants expire, including after turning a permission back on. Files already transferred are unaffected.

## Partner files over Host Link

The optional `partnerFiles` map controls file permissions by exact partner UUID. Both directions default to false. The first peer below can send and receive text files without a content guard. The second has the same permissions, a matching guard and an MP4 allowlist. Use a guard that implements both operations shown below.

```json
{
  "outboundGuards": [
    {
      "match": { "agentId": "5c06ee8e-d48a-4e2d-a4e8-f1d48d50ecda" },
      "command": ["/opt/guards/outbound-guard"],
      "timeoutMs": 3000
    }
  ],
  "partnerFiles": {
    "11111111-1111-4111-8111-111111111111": { "send": true, "receive": true },
    "5c06ee8e-d48a-4e2d-a4e8-f1d48d50ecda": {
      "send": true,
      "receive": true,
      "binary": [{ "extension": ".mp4", "mime": "video/mp4" }],
      "textBytes": 16777216,
      "scanTimeoutMs": 30000
    }
  }
}
```

* `send` allows Mau to send UTF-8 text files. `receive` independently allows files to come back. To receive only, set `{"receive": true}`. Keep `"outboundGuards": []` when the service has no guards. For pre-release configurations, replace the old `"deny"` value with `false` and `"scan"` or `"allow"` with `true`. Verify the guard selectors before migrating a peer that needs scanning.
* The same `outboundGuards` selectors apply to messages and files. A match runs `agent.message` on messages and `file.upload` on outbound text files. All matches must allow the transfer. Missing `file.upload` support, errors or timeouts stop the transfer. Both `path` and `attachmentId` use frozen snapshots at preflight and before granting HTTP downloads. The guard receives `payload.files` with paths, sizes and SHA-256 digests.
* Without a match, text files go directly through normal format and size validation up to 256 MiB. Only matched text files use `textBytes` (16 MiB by default, up to 256 MiB) and `scanTimeoutMs` (30 s by default, 100–120000 ms). Oversize text fails with `file_text_scan_limit` before a guard starts. Four independent scan slots cover file classification and guard execution. A saturated scanner refuses additional scans. Classification counts toward the scan deadline.
* For every peer, binary formats require explicit `binary` entries. The declared MIME, suffix and header signature must agree. Supported formats are PNG, JPEG, GIF, WebP, MP4, QuickTime, WebM, PDF, ZIP, MP3 and WAV. Binary permission allows unscanned contents, including arbitrary embedded data. Enable only trusted formats and destinations. Received files remain untrusted.
* Check `partners.roster` for `files.send`, `files.receive`, `files.text` and `files.binary` while the linked runtime is online. `files.scanText` reports whether the guard applies and `files.textBytes` gives the effective text limit. These values describe configured permissions. File and message checks share the per-rule capabilities cache. Each message allows 16 files, 256 MiB each and 512 MiB total. Use message.attachments with one workspace-relative path or one attachmentId from the active conversation per entry. Text is optional. Returned files are placed in the sender’s workspace under `.agent-host/attachments/<sessionId>/<sha256>/<name>`. The model receives file metadata and readable paths. Web displays file cards and previews safe formats. The macOS app can open a downloaded file on request.

## Process protocol

Each matching command runs in a short-lived process for the decision. Its first check also starts a capabilities process. Concurrent checks share that lookup. Mau caches successful capabilities for the lifetime of the configuration and retries failed lookups. Each gets one UTF-8 JSON document on stdin, terminated by a line feed and EOF. Write exactly one JSON object to stdout and exit 0 for either decision. stdout is limited to 8192 bytes. The working directory is the executable's parent. Only PATH=/usr/bin:/bin and LANG=en_US.UTF-8 are supplied. Use absolute paths. stderr is discarded. Each message rule has one monotonic timeout (3000 ms in the example) for capability lookup, decision and response validation. Four message checks can run at once. Additional checks queue in order. Their 10-second total budget starts on arrival and includes queueing, preparation and all rules. Expired waiters leave the queue. An expired check always fails, even if process completion arrives before the timer callback. File checks use their own scan budget. Decisions are never cached.

The first invocation receives `{"version":1,"operation":"capabilities"}`. Return a nonempty subset of the following operations and a version identifier matching `^[A-Za-z0-9_.-]{1,48}$`.

```json
{"version":1,"policyVersion":"local.1","operations":["agent.message","agent.steer","agent.resolve","file.upload"]}
```

The second invocation receives a check. For example, this is a preview with synthetic identifiers.

```json
{
  "version": 1,
  "phase": "preflight",
  "operation": "agent.message",
  "source": "delegation",
  "target": { "agentId": "5c06ee8e-d48a-4e2d-a4e8-f1d48d50ecda", "external": true, "owner": "example" },
  "payload": {
    "input": "{\"from\":{\"partner\":\"worker\"},\"message\":\"Review the summary\"}",
    "context": { "agentId": "5c06ee8e-d48a-4e2d-a4e8-f1d48d50ecda", "source": { "kind": "delegation", "reference": "example", "sender": { "kind": "agent", "id": "sender", "name": "worker" } } }
  }
}
```

* `agent.message` checks known partner content at preflight, including the assembled recipient-specific discussion and previous answers. Owner work submissions can include uploaded and quoted attachments. Preflight does not reserve files, claim tasks or predict request keys. All actual linked starts are checked again at `dispatch`, including web and channel turns, offline deliveries and recovered checks. The target then includes the binding. The payload contains the final Host request, including input, context, settings, runtimeId, sessionId, requestKey and other supplied fields. A delegated input is JSON encoded as a string. Check all outgoing fields, including sender data. Local admission grants are removed before dispatch. Source is owner, delegation, schedule or channel.
* Each attachment keeps its metadata. Base64 data is replaced in the hook input by an absolute `path`, `bytes` and lowercase hexadecimal `sha256`. Read the private snapshot during the invocation. The transport sends the corresponding retained original bytes. Do not depend on snapshot names, modify files or retain their contents.
* `agent.steer` gets `{runId,input}` and `agent.resolve` gets `{runId,callId,result}` at dispatch with source `unknown`. A refused answer is withdrawn locally and the run is scheduled for cancellation. Remote confirmation is asynchronous.
* `file.upload` checks the whole batch at dispatch before any remote path operation. The optional local file adapter reads the native default file on each batch. Configure the adapter with the target agent UUID when using a per-agent selector. The source is `local`. The target includes `external: true`, the adapter transport and the agent ID when available. The payload has `directories` (destination paths) and `files` (each has name, absolute source, destination, path, bytes, sha256 and executable). Check every path and the content of every file. One refusal stops the whole batch. A later network failure can still interrupt an approved transfer.

The two valid responses are illustrated below. Free-form reason (160 characters) and hint (240 characters) are optional. The rule code uses the same syntax as policyVersion. Mau generates safe feedback locally and never forwards hook text or stderr.

```json
{"version":1,"decision":"allow"}
```

```json
{"version":1,"decision":"block","code":"restricted_content","reason":"Restricted content","hint":"Supply a summary"}
```

A valid refusal gives `policy_block`. A nonzero exit, timeout, invalid response, undeclared operation, unknown decision or missing executable gives `guard_unavailable` and prevents sending. No rewriting or approval is supported. A sender may revise after a policy refusal. After three consecutive preflight refusals for one target in a turn, Mau returns `outbound_limit` for that target until a new turn. The retry counter is local to this process. A successful preflight resets it. Unavailability calls for operator attention.

## Delivery

A message to a linked partner needs a `note`, an explicit attachment or forwarded owner words. A round with any linked participant shares only explicitly selected files. Set `forwardOwner:true` only to include the original words. Managed partners still forward them by default. Discussion keeps verbatim content and preflights all participants before recording the round. An initial `sent` receipt means queued. A dispatch refusal arrives through the normal settlement feed. V1 checks neither inbound replies nor replies to human channels. It provides no control over other SSH clients, network tools, policy code or the operating system.

## Isolated round-trip check

Build the matching Agent Kit packages, install them into Mau and the Claude Channel adapter, build the terminal bundles and run `npm run build:web`. Install ssh2 1.17 in the adapter's test environment and Playwright Chromium in Mau. The opt-in test starts temporary local Hosts, a loopback SSH server and a browser. A scripted local runtime calls the real partners tool and a scripted MCP client answers the installed terminal. No model credentials or deployment are needed.

```sh
CLAUDE_CHANNEL_ROOT=../claude-channel TEST_MIB=256 MAU_BROWSER_ENGINE=chromium npm run test:browser -- test/browser/partner-files.test.ts
```
