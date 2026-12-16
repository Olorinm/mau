import { randomUUID } from "node:crypto";
import { RouterError, type ServiceExtension } from "@agent-router/server";
import type { DurableStore } from "./store.js";

type Ledger = NonNullable<ServiceExtension["communication"]>["ledger"];
type Target = { agentId: string; sessionKey: string; generation: number };
type Intent = { id: string; owner: string; startedAt: number; pid: number; expected: string | null; target?: Target; stopping?: boolean };
const collection = "macos_restart", key = "requested";
const maxWait = 5 * 60_000;

/** Managed services opt in to deferred restarts through their supervisor. */
export interface RestartService {
  pid: number;
  expected(): string | null;
  probe(): Promise<{ healthy: boolean; buildId: string | null }>;
  stop(): void;
}

/** Drain before stopping. A receipt can report a restart, never approve a card, close a turn or replay work. */
export class LocalRestart {
  private timer?: NodeJS.Timeout;
  constructor(private store: DurableStore, private service: RestartService,
    private ledgers: (owner: string) => Array<{ agentId: string; ledger: Ledger }>) {}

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

  request(owner: string, pid: number, fromHost: boolean, expected?: string) {
    if (pid !== this.service.pid) throw new RouterError("launch_agent_changed", 409);
    const previous = this.store.get<Intent>(collection, key);
    if (previous && previous.pid === pid && this.timer) return { status: "scheduled", id: previous.id, expected: previous.expected };
    if (previous) throw new RouterError("restart_check_pending", 409);
    const { busy, running } = this.activity(owner);
    const intent: Intent = { id: randomUUID(), owner, startedAt: Date.now(), pid, expected: expected ?? this.service.expected(),
      ...(fromHost && running.length === 1 ? { target: running[0]! } : {}) };
    this.store.set(collection, key, intent);
    // A turn's last output can enqueue another turn. Require two consecutive idle checks.
    let quiet = false;
    this.timer = setInterval(() => {
      try {
        if (Date.now() - intent.startedAt >= maxWait) {
          this.report(intent, "Mau 等待任务结束超时，本次没有重启。"); this.close(); return;
        }
        if (this.activity(owner).busy) { quiet = false; return; }
        if (!quiet) { quiet = true; return; }
        this.store.set(collection, key, { ...intent, stopping: true });
        this.close();
        this.service.stop();
      } catch {
        this.close();
        this.report(intent, "Mau 无法安全重启，请检查本机服务状态。");
      }
    }, 750);
    this.timer.unref();
    return { status: busy ? "scheduled" : "restarting", id: intent.id, expected: intent.expected };
  }

  get pending() { return !!this.timer; }

  close() { clearInterval(this.timer); delete this.timer; }

  private report(intent: Intent, text: string) {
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
      if (!this.timer) this.store.delete(collection, key);
      return;
    }
    if (Date.now() - intent.startedAt > maxWait + 120_000) { this.store.delete(collection, key); return; }
    const { healthy, buildId } = await this.service.probe();
    const verified = !!intent.stopping && healthy && !!intent.expected && buildId === intent.expected;
    this.report(intent, verified ? `Mau 已重启，健康检查通过，当前版本 ${buildId}。`
      : "Mau 已重新启动，但未能确认服务健康状态或目标版本，请检查后再操作。");
    return { id: intent.id, verified, healthy, buildId };
  }
}
