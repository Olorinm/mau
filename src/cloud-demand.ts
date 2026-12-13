import { createHash, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type { createMau } from "./app.js";
import type { ProactiveRule } from "./proactive.js";

type Mau = ReturnType<typeof createMau>;
interface FeishuEvents {
  ready(app: string): boolean;
  accept(app: string, type: string, event: unknown): Promise<void>;
}

// Older Agent Kit builds have no callback transport. Refuse to detach a live bot in that case.
function feishu(mau: Mau) {
  return (mau.router as { feishuEvents?: FeishuEvents }).feishuEvents;
}

export async function activity(mau: Mau, app: string) {
  const store = mau.proactive.store;
  const rules = store.entries<ProactiveRule>("rules").map(r => r.value);
  const times = rules.filter(r => r.status === "active").map(r => Date.parse(r.nextAt));
  let busy = rules.some(r => r.activeRun) ||
    !!store.entriesByStatus("triggers", ["queued", "checking", "submitting", "running", "uncertain"]).length ||
    !!store.entriesByStatus("notices", ["queued", "submitted"]).length;
  let bots = 0;
  const changes: unknown[] = [rules.map(r => [r.id,r.version,r.status,r.nextAt])];
  const agents = mau.router.service.agents();
  for (const agent of agents) {
    const env = mau.environments.summary(agent.owner, agent.id);
    if (env && (env.busy || !["sleeping","paused","deleted","needs_action"].includes(env.state))) busy = true;
    const runtime = await mau.router.service.runtime(agent.id);
    const status = runtime.extension?.communication?.status();
    if (runtime.store.entries<{phase:string}>("communication_runs")
      .some(({value}) => ["running","submitting","unknown"].includes(value.phase))) busy = true;
    for (const link of status?.connections ?? []) {
      if (link.kind === "feishu") bots++;
      if (["telegram","weixin","grove-mail"].includes(link.kind)) busy = true;
    }
    if (status?.inbox.some(row => ["received","submitted"].includes(row.state)) ||
        status?.outbox.some(row => ["queued","submitting"].includes(row.state))) busy = true;
    changes.push([agent.id, env?.state, status?.inbox[0]?.id, status?.outbox[0]?.id]);
  }
  if (bots && (bots !== 1 || !feishu(mau)?.ready(app))) busy = true;
  for (const owner of new Set(agents.map(a => a.owner))) {
    for (const partner of await mau.partners.list(owner)) {
      if (partner.status === "working" || partner.waiting.approvals) busy = true;
      changes.push([partner.id,partner.lastActivityAt]);
    }
  }
  const next = times.length ? Math.min(...times) : 0;
  if (!Number.isSafeInteger(next)) throw Error("invalid_schedule");
  return {busy, next, revision:createHash("sha256").update(JSON.stringify(changes)).digest("hex")};
}

// This port is never forwarded by the public Worker. The capability is random per boot.
export function demandServer(mau: Mau, secret: string, app: string) {
  if (app && !feishu(mau)) throw Error("missing_feishu_transport");
  const bearer = Buffer.from("Bearer "+secret);
  return createServer(async (req,res) => {
    const auth = Buffer.from(req.headers.authorization ?? "");
    if (auth.length !== bearer.length || !timingSafeEqual(auth,bearer)) { res.writeHead(403).end(); return; }
    try {
      if (req.method === "GET" && req.url === "/activity") {
        const state = await activity(mau,app);
        res.writeHead(200,{"Content-Type":"application/json"}).end(JSON.stringify(state));
      } else if (req.method === "POST" && req.url === "/event" && app) {
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of req) {
          if ((size += chunk.length)>512*1024) throw Error("oversized_event");
          chunks.push(chunk);
        }
        const item = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (app !== item.app || typeof item.type !== "string") throw Error("wrong_app");
        await feishu(mau)!.accept(app,item.type,item.event);
        res.writeHead(204).end();
      } else res.writeHead(404).end();
    } catch { res.writeHead(503).end(); }
  });
}
