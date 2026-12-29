import type { DurableStore } from "./store.js";
import { blockFile, closedFiles, fileRule, fileCapabilities, classifyFile, filePermissions, filePermissionPatch, fileType, type FileRule } from "./partner-files.js";
import type { LinkFilePolicy, FileSnapshot } from "@agent-router/server";
import { monitorEventLoopDelay } from "node:perf_hooks";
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

type Operation = OutboundCheck["operation"] | "file.upload";
type Failure = "queue_timeout" | "timeout" | "capacity" | "spawn" | "io" | "exit" | "output_limit" |
  "invalid_input" | "invalid_output" | "invalid_schema" | "unsupported" | "policy_block" | "internal";
class GuardError extends Error {
  constructor(readonly kind: Failure) { super(kind); }
}
const remaining = (limit: number) => Math.ceil(limit - performance.now());
function checkTime(limit: number) {
  if (performance.now() >= limit) throw new GuardError("timeout");
}

// No message fields, subprocess streams, user-supplied error strings, or policy details in diagnostics.
class Attempt {
  readonly start = performance.now();
  readonly deadline: number;
  acquired?: number;
  rule = 0;
  stage: "queue" | "prepare" | "classify" | "capabilities" | "decision" | "cleanup" = "queue";
  exitCode: number | null = null;
  signal: NodeJS.Signals | null = null;
  stdoutBytes = 0;
  ruleBudgetMs: number | null = null;
  constructor(readonly operation: Operation, readonly phase: OutboundCheck["phase"], readonly budgetMs: number) {
    this.deadline = this.start + budgetMs;
  }
  fail(error: unknown, eventLoopDelayMs: number): never {
    const now = performance.now(), acquired = this.acquired ?? now;
    const category: Failure = error instanceof GuardError ? error.kind :
      error instanceof OutboundBlockedError && error.code === "policy_block" ? "policy_block" : "internal";
    console.warn(JSON.stringify({ event: "outbound_guard_failed", operation: this.operation, phase: this.phase, stage: this.stage,
      rule: this.rule, queueMs: Math.round(acquired - this.start), executionMs: Math.round(now - acquired),
      budgetMs: this.budgetMs, ruleBudgetMs: this.ruleBudgetMs, eventLoopDelayMs, exitCode: this.exitCode,
      signal: this.signal, stdoutBytes: this.stdoutBytes, category }));
    if (error instanceof OutboundBlockedError) throw error;
    throw unavailable();
  }
}

/** A timed wait for a shared capabilities check. One waiter cannot cancel another's subprocess. */
async function waitFor<T>(pending: Promise<T>, limit: number) {
  checkTime(limit);
  let timer: NodeJS.Timeout | undefined;
  try {
    const result = await Promise.race([pending, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new GuardError("timeout")), remaining(limit));
    })]);
    checkTime(limit);
    return result;
  } finally { clearTimeout(timer); }
}

// Deliberately no inherited environment, shell, user cwd or diagnostic streams.
function invoke<T>(entry: Rule, input: unknown, limit: number, attempt: Attempt, schema: z.ZodType<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    checkTime(limit);
    const [exe, ...args] = entry.command;
    attempt.exitCode = null; attempt.signal = null; attempt.stdoutBytes = 0;
    let proc: ReturnType<typeof start>;
    function start() {
      return spawn(exe, args, { detached: true, shell: false, cwd: dirname(exe),
        env: { PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8" }, stdio: ["pipe", "pipe", "ignore"] });
    }
    try { proc = start(); } catch { throw new GuardError("spawn"); }
    const chunks: Buffer[] = [];
    let done = false;
    const timer = setTimeout(() => finish("timeout"), remaining(limit));
    function finish(failure?: Failure) {
      if (done) return;
      done = true; clearTimeout(timer);
      if (proc.pid) try { process.kill(-proc.pid, "SIGKILL"); } catch { /* already exited */ }
      proc.stdin.destroy(); proc.stdout.destroy();
      if (failure) return reject(new GuardError(failure));
      try {
        checkTime(limit);
        const parsed = schema.safeParse(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(Buffer.concat(chunks))));
        checkTime(limit);
        if (!parsed.success) throw new GuardError("invalid_schema");
        resolve(parsed.data);
      } catch (error) {
        reject(error instanceof GuardError ? error : new GuardError("invalid_output"));
      }
    }
    proc.once("error", () => finish("spawn"));
    proc.stdin.on("error", () => finish("io"));
    proc.stdout.on("error", () => finish("io"));
    proc.stdout.on("data", (chunk: Buffer) => {
      if (done) return;
      attempt.stdoutBytes += chunk.length;
      if (attempt.stdoutBytes > 8192) finish("output_limit"); else chunks.push(chunk);
    });
    proc.once("close", (code, signal) => {
      if (done) return;
      attempt.exitCode = code; attempt.signal = signal;
      finish(code === 0 ? undefined : "exit");
    });
    try { proc.stdin.end(JSON.stringify(input) + "\n"); }
    catch { finish("io"); }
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
  private readonly waiting: Array<() => boolean> = [];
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
        const attempt = new Attempt("file.upload", phase, policy.scanTimeoutMs);
        const controller = new AbortController();
        let timer: NodeJS.Timeout | undefined;
        let acquired = false;
        try {
          attempt.stage = "prepare";
          if (direction === "receive") return receive ? "allow" : blockFile("file_receive_disabled");
          if (!send) return blockFile("file_send_disabled");
          if (limits.scanText) {
            if (this.scanning >= 4) throw new GuardError("capacity");
            this.scanning++; acquired = true;
            timer = setTimeout(() => controller.abort(), remaining(attempt.deadline));
          }
          attempt.acquired = performance.now();
          attempt.stage = "classify";
          const text: FileSnapshot[] = [];
          for (const file of files) {
            if (await classifyFile(file, limits, controller.signal) === "text") text.push(file);
            if (limits.scanText) checkTime(attempt.deadline);
          }
          if (!limits.scanText || !text.length) return "allow";
          const payload = {
            directories: [],
            files: text.map(f => ({ name: f.name, path: f.path, source: f.path, destination: f.name,
              bytes: f.size, sha256: f.sha256, contentType: f.contentType, executable: false })),
          };
          await this.evaluate(entries, attempt, { version: 1, operation: "file.upload", phase, source: "local",
            target: { agentId: peer.agentId, owner: peer.owner, external: true, transport: "host-link" }, payload });
          checkTime(attempt.deadline);
          return "allow";
        } catch (error) {
          return attempt.fail(controller.signal.aborted ? new GuardError("timeout") : error, this.delayMs);
        } finally {
          clearTimeout(timer);
          if (acquired) this.scanning--;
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
  private readonly delay = monitorEventLoopDelay({ resolution: 20 });
  private lastDelay = 0;
  private get delayMs() { return Math.max(this.lastDelay, Math.round(this.delay.max / 1e6)); }
  monitor() {
    this.delay.enable();
    const timer = setInterval(() => {
      this.lastDelay = Math.round(this.delay.max / 1e6);
      this.delay.reset();
      if (this.lastDelay >= 250) console.warn(JSON.stringify({ event: "event_loop_delay", eventLoopDelayMs: this.lastDelay }));
    }, 1000);
    timer.unref();
    return () => { clearInterval(timer); this.delay.disable(); };
  }
  private async evaluate(entries: Rule[], attempt: Attempt, input: unknown) {
    for (const entry of entries) {
      attempt.rule = this.entries.indexOf(entry) + 1;
      attempt.stage = "capabilities";
      attempt.stdoutBytes = 0; attempt.exitCode = null; attempt.signal = null;
      const message = attempt.operation !== "file.upload";
      attempt.ruleBudgetMs = message ? entry.timeoutMs : attempt.budgetMs;
      const limit = message ? Math.min(attempt.deadline, performance.now() + entry.timeoutMs) : attempt.deadline;
      let pending = this.supported.get(entry);
      if (!pending) {
        pending = invoke(entry, { version: 1, operation: "capabilities" }, limit, attempt, capabilities);
        this.supported.set(entry, pending);
        void pending.catch(() => this.supported.delete(entry));
      }
      const hello = await waitFor(pending, limit);
      if (!hello.operations.includes(attempt.operation)) throw new GuardError("unsupported");
      attempt.stage = "decision";
      const result = await invoke(entry, input, limit, attempt, decision);
      checkTime(limit);
      if (result.decision === "block") {
        if (!message) return blockFile("file_content_blocked");
        throw new OutboundBlockedError("policy_block", result.code);
      }
    }
    checkTime(attempt.deadline);
  }
  private async acquire(attempt: Attempt) {
    if (this.active < 4) { this.active++; return; }
    await new Promise<void>((resolve, reject) => {
      const expire = () => reject(new GuardError("queue_timeout"));
      const timer = setTimeout(() => {
        const index = this.waiting.indexOf(take);
        if (index >= 0) this.waiting.splice(index, 1);
        expire();
      }, remaining(attempt.deadline));
      const take = () => {
        clearTimeout(timer);
        if (performance.now() >= attempt.deadline) { expire(); return false; }
        resolve();
        return true;
      };
      this.waiting.push(take);
    });
  }
  private release() {
    while (this.waiting.length) if (this.waiting.shift()!()) return;
    this.active--;
  }
  private async run(entries: Rule[], target: OutboundTarget, check: OutboundCheck): Promise<"allow"> {
    const attempt = new Attempt(check.operation, check.phase, 10_000);
    let directory: string | undefined;
    try {
      await this.acquire(attempt);
      attempt.acquired = performance.now();
      try {
        checkTime(attempt.deadline);
        attempt.stage = "prepare";
        const payload = { ...check.payload };
        // Authenticated HTTP grants stay inside the adapter. File checks have their own budget.
        delete payload.linkFiles;
        if (Array.isArray(payload.attachments)) {
          directory = await mkdtemp(join(tmpdir(), "mau-outbound-"));
          const snapshots = [];
          for (const item of payload.attachments) {
            checkTime(attempt.deadline);
            const data = Buffer.from(item.data, "base64");
            if (data.toString("base64") !== item.data) throw new GuardError("invalid_input");
            const path = join(directory, String(snapshots.length));
            await writeFile(path, data, { mode: 0o400, flag: "wx" });
            const { data: _data, ...meta } = item;
            snapshots.push({ ...meta, path, bytes: data.length, sha256: createHash("sha256").update(data).digest("hex") });
          }
          payload.attachments = snapshots;
        }
        await this.evaluate(entries, attempt, { version: 1, ...check, target, payload });
        attempt.stage = "cleanup";
      } finally {
        try { if (directory) await rm(directory, { recursive: true, force: true }); }
        finally { this.release(); }
      }
      checkTime(attempt.deadline);
      return "allow";
    } catch (error) { return attempt.fail(error, this.delayMs); }
  }
}
