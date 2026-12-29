# Retire the structured scheduled runner

Accepted for the plain-report upgrade. The owner confirmed there are no legacy structured tasks to retain in this deployment and approved direct removal.

A scheduled partner returns an ordinary report or calls `quiet`. Fixed reminders bypass the model. A precheck can still suppress an unchanged report. The legacy runner interpreted JSON decisions, persisted cursors and committed checkpoints under different rules. Converting that state automatically could repeat work or suppress a report.

On first start `plain_reports_v1` removes agent rules whose stored mode is missing or differs from `conversational`. This includes their runs, notices, budgets and checkpoints. Conversational tasks and direct reminders survive. The migration runs in a transaction and records completion once.

This is irreversible in the upgraded database. Other deployments that still have legacy rules should keep a pre-upgrade database snapshot. To roll back, restore the snapshot with the prior version.

A new rule has no implicit 24-run daily budget. An explicit `maxRunsPerDay` still applies. A five-minute interval can run 288 times in a 24-hour day. Pausing a one-time rule holds its pending report until resume.

Running a one-time task manually creates a separate occurrence. Completing or cancelling that occurrence leaves the scheduled instant intact. Only a scheduled occurrence that reaches a terminal outcome without cancellation can complete the rule. A pending delivery still waits for its final receipt.

A failed or unresolved source call holds the precheck checkpoint. The partner may still report what it found, including limitations. A trusted authorization failure blocks the report and requires renewed access.
