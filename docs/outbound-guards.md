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

Mau ignores unknown top-level adapter settings. Rules and their selectors reject unknown fields. Use a stable agent UUID for a per-agent selector such as `{"agentId":"5c06ee8e-d48a-4e2d-a4e8-f1d48d50ecda"}`. Selectors are exclusive within a rule. Every matching command must allow the operation, in file order. The first rejection or fault stops that check. The list defaults to no protection if the file is absent. An invalid file fails startup. V1 rejects installation on managed or plain HTTP Hosts. A guide path is shown to sending agents. Give them read access to that guide only. Editing the configuration requires restarting Mau. The next eligible roster includes the new hint when its text changes.

## Process protocol

Each check runs two short-lived processes per matching command. Each gets one UTF-8 JSON document on stdin, terminated by a line feed and EOF. Write exactly one JSON object to stdout and exit 0 for either decision. stdout is limited to 8192 bytes. The working directory is the executable's parent. Only PATH=/usr/bin:/bin and LANG=en_US.UTF-8 are supplied. Use absolute paths. stderr is discarded. The per-rule timeout covers both invocations. All matched rules together have 10 seconds. Mau allows four checks at once and refuses overload. No decisions are cached.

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

For linked partners, `partners.message` requires explicit text by default. Set `forwardOwner:true` only to include the original words. Managed partners still forward them by default. Discussion keeps verbatim content and preflights all participants before recording the round. An initial `sent` receipt means queued. A dispatch refusal arrives through the normal settlement feed. V1 checks neither inbound replies nor replies to human channels. It provides no control over other SSH clients, network tools, policy code or the operating system.
