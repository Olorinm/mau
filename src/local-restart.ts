import { randomUUID } from "node:crypto";
import { RouterError, type ServiceExtension } from "@agent-router/server";
import type { DurableStore } from "./store.js";

type Ledger = NonNullable<ServiceExtension["communication"]>["ledger"];
type Target = { agentId: string; sessionKey: string; generation: number };
type Intent = { id: string; owner: string; startedAt: number; pid: number; expected: string | null; serverBuildId?: string; target?: Target; stopping?: boolean };
const collection = "macos_restart", key = "requested";
const maxWait = 5 * 60_000;

/** Managed services opt in to deferred restarts through their supervisor. */
export interface RestartService {
  /** Native Host workloads can outlive this coordinator. */
  handoff?(): boolean;
  pid: number;
  expected(): string | null;
  sourceTarget?(): { buildId: string; builtAt: string } | undefined;
  probe(): Promise<{ serverBuildId?: string; healthy: boolean; buildId: string | null }>;
  stop(): void;
}

/** Drain before stopping. A receipt can report a restart, never approve a card, close a turn or replay work. */
export class LocalRestart {
  private timer?: NodeJS.Timeout;
  constructor(private store: DurableStore, private service: RestartService,
    private ledgers: (owner: string) => Array<{ agentId: string; ledger: Ledger }>) {}

  receipt(owner: string, id = this.store.get<string>("restart_latest", owner)) {
    if (!id) return;
    return this.store.get<{ id: string; status: string; at: string }>("restart_receipts", JSON.stringify([owner, id]));
  }

  private record(intent: Intent, status: string) {
    this.store.set("restart_latest", intent.owner, intent.id);
    this.store.set("restart_receipts", JSON.stringify([intent.owner, intent.id]), { id: intent.id, status, at: new Date().toISOString() });
  }

  private activity(owner: string) {
    const running: Target[] = [];
    let busy = false;
    for (const { agentId, ledger } of this.ledgers(owner)) for (const { sessionKey, kind, generation } of ledger.sessions()) {
      const { activeTurns, queuedInputs } = ledger.busy(sessionKey);
      if (queuedInputs.length || activeTurns.length) busy = true;
      if (kind !== "owner_main" && kind !== "work") continue;
      for (const id of activeTurns) if (ledger.turn(id)?.state === "running") running.push({ agentId, sessionKey, generation });
    }
    return { busy, running };
  }

  request(owner: string, pid: number, fromHost: boolean, expected?: string, expectedServer?: string) {
    if (pid !== this.service.pid) throw new RouterError("launch_agent_changed", 409);
    const previous = this.store.get<Intent>(collection, key);
    if (previous && previous.owner === owner && previous.pid === pid && this.timer) return { status: "scheduled", id: previous.id, expected: previous.expected };
    if (previous) throw new RouterError("restart_check_pending", 409);
    const { busy, running } = this.activity(owner);
    // Keep a request made inside an Agent behind its own reply. An operator may hand off live native runs.
    const drain = fromHost || !this.service.handoff?.();
    const source = this.service.sourceTarget?.();
    if (expectedServer && expectedServer !== source?.buildId) throw new RouterError("source_build_changed", 409);
    const intent: Intent = { id: randomUUID(), owner, startedAt: Date.now(), pid, expected: expected ?? this.service.expected(),
      ...(source && { serverBuildId: source.buildId }),
      ...(fromHost && running.length === 1 ? { target: running[0]! } : {}) };
    this.store.set(collection, key, intent);
    this.record(intent, "waiting");
    // A turn's last output can enqueue another turn. Require two consecutive idle checks.
    let quiet = false;
    this.timer = setInterval(() => {
      try {
        if (Date.now() - intent.startedAt >= maxWait) {
          this.report(intent, "timeout", "Mau 等待任务结束超时，本次没有重启。"); this.close(); return;
        }
        if (drain && this.activity(owner).busy) { quiet = false; return; }
        if (!quiet) { quiet = true; return; }
        if (intent.serverBuildId && this.service.sourceTarget?.()?.buildId !== intent.serverBuildId)
          throw new Error("source_build_changed");
        this.store.set(collection, key, { ...intent, stopping: true });
        this.close();
        this.record(intent, "stopping");
        this.service.stop();
      } catch {
        this.close();
        this.report(intent, "failed", "Mau 无法安全重启，请检查本机服务状态。");
      }
    }, 750);
    this.timer.unref();
    return { status: busy && drain ? "scheduled" : "restarting", id: intent.id, expected: intent.expected };
  }

  get pending() { return !!this.timer; }

  close() { clearInterval(this.timer); delete this.timer; }

  private report(intent: Intent, status: string, text: string) {
    this.record(intent, status);
    try {
      if (!intent.target) return;
      const { agentId, sessionKey, generation } = intent.target;
      const ledger = this.ledgers(intent.owner).find(item => item.agentId === agentId)?.ledger;
      if (ledger?.session(sessionKey)?.generation === generation)
        ledger.atomic(() => ledger.append(sessionKey, { kind: "notice", role: "system", senderType: "system", senderId: "mau",
          idempotencyKey: "macos-restart:" + intent.id, body: { text, level: "info" } }));
    } catch {
      process.stderr.write(JSON.stringify({ event: "mau.restart_notice_failed", id: intent.id }) + "\n");
    } finally { this.store.delete(collection, key); }
  }

  /** Recovery is observational. Even after a crash, an old request must never trigger another restart. */
  async ready() {
    const intent = this.store.get<Intent>(collection, key);
    if (!intent) return;
    if (intent.pid === this.service.pid) {
      if (!this.timer) this.report(intent, "failed", "重启请求已中断。");
      return;
    }
    if (Date.now() - intent.startedAt > maxWait + 120_000) { this.report(intent, "timeout", "重启验证超时。"); return; }
    const { healthy, buildId, serverBuildId } = await this.service.probe().catch(() => ({ healthy: false, buildId: null, serverBuildId: undefined }));
    const verified = !!intent.stopping && healthy && (intent.serverBuildId
      ? serverBuildId === intent.serverBuildId && (!intent.expected || buildId === intent.expected)
      : !!intent.expected && buildId === intent.expected);
    this.report(intent, verified ? "verified" : "unverified", verified ? `Mau 已重启，健康检查通过，当前版本 ${intent.serverBuildId?.slice(0, 12) ?? buildId}。`
      : "Mau 已重新启动，但未能确认服务健康状态或目标版本，请检查后再操作。");
    return { id: intent.id, verified, healthy, buildId };
  }
}
