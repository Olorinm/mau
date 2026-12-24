import type { DurableStore } from "./store.js";
import { blockFile, closedFiles, fileRule, fileCapabilities, classifyFile, filePermissions, filePermissionPatch, fileType, type FileRule } from "./partner-files.js";
import type { LinkFilePolicy, FileSnapshot } from "@agent-router/server";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { RouterError, OutboundBlockedError, type OutboundCheck, type OutboundTarget, type GuardFactory } from "@agent-router/server";

const savedPermissions = filePermissions.extend({ revision: z.uuid() });
const permissionsKey = "partner_file_permissions";
const path = z.string().regex(/^\/[^\x00-\x1f\x7f]+$/).max(1024);
const id = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
const rule = z.strictObject({
  match: z.union([z.strictObject({ external: z.literal(true) }), z.strictObject({ agentId: id })]),
  command: z.tuple([path], z.string().max(4096)).refine(v => v.length <= 16),
  timeoutMs: z.number().int().min(100).max(10000),
  rulesFile: path.max(256).optional(),
});
export const guardConfig = z.object({
  // Local adapters can extend the envelope. Only validated rules reach the dispatcher.
  outboundGuards: z.array(rule).max(8),
  partnerFiles: z.record(id, fileRule).optional(),
});
type Rule = z.infer<typeof rule>;
const version = z.literal(1);
const tag = z.string().regex(/^[A-Za-z0-9_.-]{1,48}$/);
const capabilities = z.strictObject({ version, policyVersion: tag, operations: z.array(z.enum([
  "agent.message", "agent.steer", "agent.resolve", "file.upload",
])).nonempty() });
const decision = z.discriminatedUnion("decision", [
  z.strictObject({ version, decision: z.literal("allow") }),
  z.strictObject({ version, decision: z.literal("block"), code: tag, reason: z.string().max(160).optional(), hint: z.string().max(240).optional() }),
]);
const unavailable = () => new OutboundBlockedError("guard_unavailable");

// Deliberately no inherited environment, shell, user cwd or diagnostic streams.
function invoke(entry: Rule, input: unknown, deadline: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const [exe, ...args] = entry.command;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return reject(unavailable());
    const proc = spawn(exe, args, { detached: true, shell: false, cwd: dirname(exe),
      env: { PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8" }, stdio: ["pipe", "pipe", "ignore"] });
    const chunks: Buffer[] = [];
    let size = 0, done = false;
    const timer = setTimeout(() => finish(false), remaining);
    function finish(ok: boolean) {
      if (done) return;
      done = true; clearTimeout(timer);
      if (proc.pid) try { process.kill(-proc.pid, "SIGKILL"); } catch { /* already exited */ }
      proc.stdin.destroy(); proc.stdout.destroy();
      if (ok) try { return resolve(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(Buffer.concat(chunks)))); } catch { /* invalid output */ }
      reject(unavailable());
    }
    proc.once("error", () => finish(false));
    proc.stdin.on("error", () => finish(false));
    proc.stdout.on("error", () => finish(false));
    proc.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 8192) finish(false); else chunks.push(chunk);
    });
    proc.once("close", code => finish(code === 0 && Date.now() <= deadline));
    proc.stdin.end(JSON.stringify(input) + "\n");
  });
}

export function readGuards(base: string, store?: DurableStore): OutboundGuards {
  const file = join(base, "outbound-guards.json");
  try {
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (!info) return new OutboundGuards([], {}, store);
    if (!info.isFile() || info.size > 65536 || (info.mode & 0o077) || info.uid !== process.getuid?.())
      throw new Error("untrusted_guard_config");
    const config = guardConfig.parse(JSON.parse(readFileSync(file, "utf8")));
    return new OutboundGuards(config.outboundGuards, config.partnerFiles, store);
  } catch {
    throw new Error("invalid_outbound_guards_config");
  }
}

export class OutboundGuards {
  private active = 0;
  private readonly waiting: Array<() => void> = [];
  private readonly supported = new WeakMap<Rule, Promise<z.infer<typeof capabilities>>>();
  private scanning = 0;
  constructor(
    private readonly entries: Rule[],
    private readonly policies: Record<string, FileRule> = {},
    private readonly store?: DurableStore,
  ) {}
  // The UUID is also the deletion key used by forgetPartnerRecords. Read the same policy on every
  // roster lookup, preflight, grant issuance and HTTP transfer, including grants issued before an edit.
  private policy(agentId: string) {
    const initial = this.policies[agentId] ?? closedFiles;
    const saved = this.store?.get(permissionsKey, agentId);
    return saved === undefined ? initial : { ...initial, ...savedPermissions.parse(saved) };
  }
  settings(agentId: string) {
    const { send, receive, binary } = this.policy(agentId);
    return { send, receive, binary: binary.map(item => item.extension), guarded: this.matches(agentId, true).length > 0 };
  }
  changeSettings(agentId: string, raw: unknown) {
    if (!this.store) throw new RouterError("feature_unavailable", 409);
    const patch = filePermissionPatch.parse(raw);
    const current = this.policy(agentId);
    // A disable/re-enable cycle must never revalidate grants from before the revocation.
    const permissions = savedPermissions.parse({
      revision: randomUUID(),
      receive: patch.receive ?? current.receive,
      send: patch.send ?? current.send,
      binary: patch.send === undefined ? current.binary : [...new Set(patch.binary)].map(extension =>
        ({ extension, mime: fileType("file" + extension) })),
    });
    this.store.set(permissionsKey, agentId, permissions);
    return this.settings(agentId);
  }
  files(agentId: string, online: boolean) {
    return fileCapabilities(this.policy(agentId), online, this.matches(agentId, true).length > 0);
  }
  readonly linkFilePolicy: LinkFilePolicy = (peer) => {
    const policy = this.policy(peer.agentId);
    const entries = this.matches(peer.agentId, true);
    const revision = createHash("sha256")
      .update(JSON.stringify([policy, entries]))
      .digest("hex");
    const limits = fileCapabilities(policy, true, entries.length > 0);
    const { send, receive } = limits;
    return {
      revision,
      send,
      receive,
      check: async ({ direction, phase, files }) => {
        if (direction === "receive") return receive ? "allow" : blockFile("file_receive_disabled");
        if (!send) return blockFile("file_send_disabled");
        const text: FileSnapshot[] = [];
        for (const file of files) if (await classifyFile(file, limits) === "text") text.push(file);
        if (!limits.scanText || !text.length) return "allow";
        if (this.scanning >= 4) throw unavailable();
        this.scanning++;
        try {
          const deadline = Date.now() + policy.scanTimeoutMs;
          const payload = {
            directories: [],
            files: text.map((f) => ({
              name: f.name,
              path: f.path,
              source: f.path,
              destination: f.name,
              bytes: f.size,
              sha256: f.sha256,
              contentType: f.contentType,
              executable: false,
            })),
          };
          for (const entry of entries) {
            const hello = capabilities.parse(await invoke(entry, { version: 1, operation: "capabilities" }, deadline));
            if (!hello.operations.includes("file.upload")) throw unavailable();
            const result = decision.parse(
              await invoke(
                entry,
                {
                  version: 1,
                  operation: "file.upload",
                  phase,
                  source: "local",
                  target: { agentId: peer.agentId, owner: peer.owner, external: true, transport: "host-link" },
                  payload,
                },
                deadline,
              ),
            );
            if (result.decision === "block") return blockFile("file_content_blocked");
          }
          return "allow";
        } catch (error) {
          if (error instanceof OutboundBlockedError) throw error;
          throw unavailable();
        } finally {
          this.scanning--;
        }
      },
    };
  };
  get enabled() {
    return this.entries.length > 0;
  }
  private matches(id: string, external: boolean) {
    return this.entries.filter((e) => ("external" in e.match ? external : e.match.agentId === id));
  }
  describe(id: string, external: boolean) {
    const matches = this.matches(id, external);
    return matches.length ? matches.flatMap((e) => (e.rulesFile ? [e.rulesFile] : [])) : undefined;
  }
  readonly factory: GuardFactory = (target) => {
    const entries = this.matches(target.agentId, target.external);
    if (!entries.length) return undefined;
    if (!target.external) throw new RouterError("guard_requires_linked_host", 409);
    return (check) => this.run(entries, target, check);
  };
  private async run(entries: Rule[], target: OutboundTarget, check: OutboundCheck): Promise<"allow"> {
    if (this.active >= 4) await new Promise<void>(resolve => this.waiting.push(resolve));
    else this.active++;
    const deadline = Date.now() + 10000;
    let directory: string | undefined;
    try {
      const payload = { ...check.payload };
      // Authenticated HTTP grants stay inside the adapter. File checks have their own budget.
      delete payload.linkFiles;
      if (Array.isArray(payload.attachments)) {
        directory = await mkdtemp(join(tmpdir(), "mau-outbound-"));
        const snapshots = [];
        for (const item of payload.attachments) {
          const data = Buffer.from(item.data, "base64");
          if (data.toString("base64") !== item.data) throw unavailable();
          const path = join(directory, String(snapshots.length));
          await writeFile(path, data, { mode: 0o400, flag: "wx" });
          const { data: _data, ...meta } = item;
          snapshots.push({ ...meta, path, bytes: data.length, sha256: createHash("sha256").update(data).digest("hex") });
        }
        payload.attachments = snapshots;
      }
      for (const entry of entries) {
        const limit = Math.min(deadline, Date.now() + entry.timeoutMs);
        let pending = this.supported.get(entry);
        if (!pending) {
          pending = invoke(entry, { version: 1, operation: "capabilities" }, limit).then(value => capabilities.parse(value));
          this.supported.set(entry, pending);
          void pending.catch(() => this.supported.delete(entry));
        }
        const hello = await pending;
        if (!hello.operations.includes(check.operation)) throw unavailable();
        const result = decision.parse(await invoke(entry, { version: 1, ...check, target, payload }, limit));
        if (result.decision === "block") throw new OutboundBlockedError("policy_block", result.code);
      }
      return "allow";
    } catch (error) {
      if (error instanceof OutboundBlockedError) throw error;
      throw unavailable();
    } finally {
      try {
        if (directory) await rm(directory, { recursive: true, force: true });
      } finally {
        const next = this.waiting.shift();
        if (next) next(); else this.active--;
      }
    }
  }
}
