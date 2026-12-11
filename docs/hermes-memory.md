# Bounded partner memory

Mau adopts Hermes' curated, bounded memory design with one document per partner. It does not replace the native Codex execution loop, skills, or native memory APIs. License attribution ships in [THIRD_PARTY_NOTICES](../THIRD_PARTY_NOTICES).

## The memory document and session snapshots

Each owner/partner has a private memory directory under the Mau state directory, containing one file, `MEMORY.md` (4,000 Unicode characters). The partner decides what belongs in it: what stays true about the owner and how they want things done, how recurring work is done, and the current state of what the partner is responsible for (what was decided, what is still open, where the files are). Credentials and full conversation logs do not belong in it.

A partner's memory is its own. There is no profile shared between partners, and no partner reads another partner's memory; a partner that needs to know something another one holds [sends it a message](native-work.md#partners).

New owner and partner-message sessions receive the entire document, its capacity usage and maintenance instructions through Host's stable instructions field (Codex's developer instructions). There is no fact scoring, vector database or retrieval step. Writes update persistent files immediately. The current conversation keeps its original snapshot; a new conversation gets the current memory. Forks inherit original instructions. Deploying changed tool definitions or stable instructions requires a one-time switch to a new execution mapping for each affected conversation. Existing native sessions and their history remain stored. Scheduled turns use the current read-only view described below without changing stable instructions or tool definitions.

The `memory` tool supports `read`, `add`, `replace`, `remove`, and atomic `batch` operations. Writes must fit within the fixed limit. Full stores return actionable errors so the partner can consolidate existing entries; Mau does not silently summarize or discard entries. Ambiguous replacements and duplicate entries are rejected. File and directory permissions, atomic replacement, cross-process serialization, and versioned write approvals protect consistency.

The content scanner detects specified injection/credential/control-character patterns on writes and reads. It is defense in depth, not a guarantee that every hostile sentence will be detected. Memory is context, never new account or tool permission.

## Approval and API

`nativeWork.memory.writeApproval` defaults to `false`. Set it to `true` to stage tool writes for the owner. The authenticated API exposes pending changes and approve/discard operations. Approval applies only to the exact proposed change and original file version; a stale approval cannot silently overwrite newer memory.

`GET /agents/:id/memory` reads the document: `{ file, entries, content, revision, usage: { used, limit }, writeApproval, snapshots }`. `POST` executes a memory operation, for example:

```json
{"action":"add","content":"Prefer concise Chinese reports."}
```

`replace` and `remove` name an entry by `old_text`, and `{"action":"batch","operations":[...]}` applies up to 30 operations or none.

Every change is recorded with its origin, the last 100 per partner: `owner` (a turn the owner's own message started, the owner's edit, approval or undo), `delegation` (a turn that handled a partner's message or handed partners' results back, with those partners as `source`). `GET /agents/:id/memory/mutations` lists them newest first, each with `changes` (`add`, `replace` with `before`/`after`, `remove`) and `unseen` (not the owner's and newer than the owner last saw); `POST /agents/:id/memory/mutations/seen` takes `{through: seq}`. `POST /agents/:id/memory/mutations/:mutationId/undo` with `{}` takes one change back as an owner change: what it added is removed, what it replaced or removed is put back; it answers 409 `memory_undo_conflict` when an entry it left is no longer there as it left it.

`GET /agents/:id/memory/pending` lists pending changes. `POST /agents/:id/memory/pending/:pendingId/approve` and `/discard` accept `{}`. All routes require ownership of the partner.

## Original history search

`session_search` and `POST /agents/:id/memory/search` use SQLite FTS5 trigram retrieval; short queries use escaped literal SQLite matching. Results are original excerpts, with session/source identity, offsets and explicit truncation. No model summary replaces the source text. The `session_search` tool looks in the caller's own sessions; with `partner` it looks in the sessions of another partner of the same owner, and a thread of another partner is read by its id. What comes back then names that partner, and "you" in it is that partner. This is allowed in the owner's private conversation, in a thread, and in work that came from one; a turn in a conversation other people take part in is refused.

The tool exposes three explicit actions: `list` lists recent sessions (yours by context, or with `partner`, the sessions you opened at that partner); `search` searches messages by `query` with optional `partner`, `sessionId`, and ISO 8601 `start`/`end` time filters, returning excerpts with session title, turn number, sender, and timestamp; `read` reads turns of a `sessionId` (numbered in the order they ended, last three turns by default or `fromTurn`/`toTurn`, up to 10 full turns of 4,000 characters per text, or with `concise: true` one-line previews of up to 50 turns). A turn the session does not have returns no turns, with how many there are. What a partner's message delivered reads as that partner wrote it (or the forwarded owner request), with its name. Only requests and final answers are stored: the steps between them (commands, tool results) are not, and the tool's description says so.

The index contains completed turns observed by this Mau version and native-history pages explicitly imported through `POST /agents/:id/memory/history/import` with `{sessionId,cursor?}`. Continue with the returned cursor to import more pages. It does not claim to have automatically indexed every historical Codex conversation. Native history remains authoritative and is read through Router's public owner-scoped interface. Search itself does not wake the Host.

The current session receives a memory reminder after every ten completed owner turns. The partner maintains its own memory through the same foreground tool, with the configured write policy.

## Scheduled read-only memory

Every new scheduled Agent execution reads the latest `MEMORY.md` of its owner/partner. It applies the same content screening and capacity checks as conversation snapshots. The task uses this current view for its preferences and knowledge even when the reused session contains an older conversation snapshot. Memory never grants access to additional accounts or tools.

The complete view is carried in native `toolOutput.output.scheduledMemory`, alongside the original source, task message and skill references. It contains `mode:"read_only"`, screened `text`, `createdAt`, the document's `revision`, its `usage` and its screening results (`blocked`, `overCapacity`). The Host request's `context.scheduledMemory` contains only that metadata, avoiding a second copy of the memory text. Scheduled text turns without `toolOutput` carry the complete view in `context` instead.

Mau saves this view with the first request before contacting Host. Retrying the same `requestKey`, including after a restart or lost response, reuses the exact saved input and does not read the memory again. The next event has a new key and reads the current memory. This applies to fresh task sessions, reused task sessions and existing owner conversations. Their stable instructions, native session identity and tool catalog remain unchanged; this update requires no session rotation.

Scheduled work has no managed memory read/write tools and does not trigger review. Calls to those tools remain denied even if a reused owner conversation has them in its frozen catalog. The user's conversation can update memory; the next scheduled execution observes the saved update. Fixed-message reminders do not run an Agent or read memory. Background-review approval rules above are unchanged. These are Mau product policies, not a claim that Hermes cron never reads memory.

## Verification boundary

Unit and protocol/independent-package tests verify these contracts. They do not prove real model learning quality, complete prompt-injection protection, a deployed restricted reviewer, cloud wakeups or third-party notification delivery. No production rules, credentials or conversations are changed by the implementation tests.
