# Process replay

Run `npm run build:web` in Mau, then `npm --prefix web --workspace ui test`.
The replay reads `process-458.json.gz` locally and does not contact a Host.

The fixture represents 404 Antigravity and 54 Codex runs. Of 70,019 original events,
25,890 activity and answer events are retained. This includes successful, cancelled
and failed turns, partial receipts, paired product and bridge calls, and the order
of commentary, native events and tool results.

The records use synthetic, per-run identifiers. Code lines, paths, session keys,
user and assistant text, arguments and tool outputs are replaced with generated
values. The shell samples preserve syntax and a short allowlist of common program
names. They are data only. Do not execute them or add a raw trace to this directory.

* 450 turns completed successfully. Their collapsed headings are rendered on the
  server to check for misleading error counts.
* 50 Antigravity turns have text before tools. These old records have no segment IDs and replay as their stored answer.
* 284 edit observations each refer to a single distinct path. 279 have recoverable
  line changes. An unsuccessful edit must never synthesize a deletion.
* 26 pairs represent one tool crossing two interfaces. The bridge record is
  matched to the product call exactly once.
* Run index 402 has 197 distinct native tool identifiers. Legacy notification
  recovery brings the displayed activity count to 203. The browser scenarios add
  synthetic examples for plans, hooks, user-visible Markdown and a file edit.

The test uses the production projections and both presentation models. The UI
test also exercises disclosure, theme, animation, diagrams, math and editing on
the built console. Live model access is unnecessary.
