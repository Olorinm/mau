import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fail, text, type Command } from "./command.js";
import { configDirectory } from "./session.js";

export const usageCommands: Command[] = [
  {
    path: ["usage", "backfill"],
    summary: "Recover missing model metadata from local native logs. Preview by default.",
    options: {
      database: { type: "string", value: "FILE", help: "Native usage.sqlite or a copy." },
      "backup-dir": {
        type: "string",
        value: "DIR",
        help: "Private directory for verified snapshots and change journals.",
      },
      "dry-run": { type: "boolean", help: "Preview changes without writing." },
      apply: { type: "boolean", help: "Back up the database and apply the changes." },
      rollback: {
        type: "string",
        value: "BATCH",
        help: "Reverse a previous batch if the affected rows are unchanged.",
      },
    },
    async run({ options, signal }) {
      if (options.apply && options["dry-run"]) fail("invalid_arguments");
      const file = text(options.database) ?? join(configDirectory(), "native", "state", "usage.sqlite");
      const rollback = text(options.rollback);
      const { backfill } = await import("../usage-backfill.js");
      return backfill(file, homedir(), {
        signal,
        dryRun: !options.apply,
        backupDir: text(options["backup-dir"]) ?? join(dirname(file), "usage-backups"),
        ...(rollback && { rollback }),
      });
    },
  },
];
