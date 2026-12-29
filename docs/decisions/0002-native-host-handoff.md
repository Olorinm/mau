# Wake durable consumers and keep native Hosts across a managed restart

## State and wakeups

Host, Router and Mau keep separate durable records. A notification asks a consumer to
read its own records. Notifications can be duplicated, coalesced or missed. The previous
reconciliation intervals stay in production.

| Consumer | Immediate work | Recovery interval |
| --- | --- | --- |
| Router dispatch | Queued input, redaction, delivery, work status and card changes. Also honor the next retry, reconnect or card deadline. | 250 ms |
| Router worker | New work, cancellation, tool result, capacity freed, or a change at the bound Host | 1 s |
| Partners | Submission and settlement, approval changes, or the sender's published terminal turn | 1 s |
| CompletedTurns | A new durable row, a session binding or a terminal turn | 1 s |
| NativeRelay | Native log change, new alias, binding or terminal turn | 2 s |

A hint during a scan requests a follow-up pass. A worker observing an old snapshot of a
claim must also revisit it after that observation returns. A sender can still be speaking
when its partner finishes. Check the sender's ledger again after publication before
delivering the return. Preserve the original retry time for transport and delivery failures.

A Host advertising `capabilities.changeWait === 1` supports an authenticated versioned
wait. Router shares one request per binding and switches credentials if its source leaves.
A timeout with an unchanged cursor does no work. A link sees only its runtime. The native
log has an independent cursor, and reading it or waiting for changes does not extend the
environment's idle window. Older Hosts continue to use periodic observation.

The relay saves an unresolved event's position atomically with cursor advancement.
Only a validated owner conversation can receive text. Recheck negative lookups on an
alias change. While the session has unfinished Router work, wait for run evidence before
classifying an unmatched reply as external. A position that has fallen outside the Host's
retained log, or belongs to a prior epoch, cannot be reconstructed safely.

## Native process ownership

An authenticated external restart can transfer a running Host on macOS and Linux.
An agent-initiated restart still waits for its own reply and for work to drain.
The supervisor starts the new coordinator after the old one closes its stores.
An explicit stop, pause, removal or uninstall retains its normal shutdown behavior.
The environment lease fences competing coordinators. A stop after an interrupted
handoff can reclaim remaining processes after the lease is released or expires.

Before adopting a survivor, Agent Environment verifies its PID, command line, stored
start time when available, peer socket ownership and authenticated health. A reused
port must receive no bearer. The original claim, worker identity, Host session and run
remain in use. A changed version, executable or configuration waits until all sharers
are idle. Freeze their runtimes and check Host activity again before replacing the
process. Retain the old release and state directory until that point.

An interrupted tool with no durable result has an uncertain outcome. Do not repeat
its side effects. A Host crash is separate from coordinator handoff. Built-in runtimes
keep the existing unknown outcome. Only a custom runtime with its own durable remote
ticket may implement Agent Host's optional `recover` hook.

## Local verification on 2026-12-29

Node 24.22.3 and Vitest 4.1.12, macOS, isolated Mau checkout. The final run used
three separately built local package archives. The scripted Host requires no model
account. Run `vitest run test/service/threads/thread-handoff.test.ts --no-cache`
with the checkout's Vitest. These are single runs with different fixtures.

| Setup | Passed | Test execution | Vitest total |
| --- | ---: | ---: | ---: |
| Unmodified checkout with default worker polling | 14/14 | 62.55 s | 64.10 s |
| Interval-only control, 20 ms worker and dispatch | 14/14 | 5.66 s | 8.12 s |
| Wakeups, real background consumers, 60 s fallback | 14/14 | 2.60 s | 3.92 s |

The baseline used Mau `e4620d9` and the integrity-verified Kit alpha.45 archives
at `637b32e`. The modified checkout used unpublished builds from the same revisions.
The 60 s cases in
`test/service/partners/partner-delivery.test.ts` also check the timer count, early partner settlement,
deadline expiry and an early native reply. Separate cases drop a notification or
disable the capability and exercise the normal worker interval. The live-run case in
`test/service/cli/local-mode.test.ts` uses a real local supervisor, server and Host with a scripted
Codex process. It checks identity, progress, one reply, deferred replacement, a second
handoff, explicit stop and orphan cleanup. It does not exercise the system LaunchAgent
or a live model.

### Targeted test sets

Run each selection in the named package after building it. For Mau use an isolated
checkout with the newly built archives installed. These commands use shell brace expansion.

```bash
# Agent Kit, packages/host
node --test test/{service,service-cli,host-link,codex-native-management,codex-native-coverage}.test.mjs
# Agent Kit, packages/environment
node --test test/native.test.mjs
# Agent Kit, packages/router
./node_modules/.bin/vitest run test/{communication,communication-native,ledger/cards,owner-requests,work-cards,work-delivery,work-settlements,turn-lifecycle,work-queue,ledger/web-send,execution-indexes,embedding-lifecycle,host-links,host-changes}.test.ts
# Mau
./node_modules/.bin/vitest run test/service/threads/thread-handoff.test.ts --no-cache
npm run test:service -- partners threads environments local-restart
./node_modules/.bin/vitest run test/service/cli/local-{mode,partners}.test.ts -t 'hands a live native run|runs a native environment|synchronizes existing native Hosts|runs regular native partners'
```
