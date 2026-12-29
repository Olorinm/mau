import { toolSchema } from "./tool-schema.js";
import { randomUUID } from "node:crypto";
import { RouterError, type HostCall } from "@agent-router/server";
import { z } from "zod";
import { type ConnectedApps } from "./connected-apps.js";
import { closeRunApprovals, ConnectorApprovals, type ApprovalDesk, type ApprovalPort } from "./connector-approvals.js";
import type { DurableStore } from "./store.js";

const id = z.uuid(), version = z.number().int().nonnegative();
const key = z.string().trim().min(1).max(160);
const permission = z.object({ connectionId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/),
  name: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/) }).strict();
const page = z.object({ name: z.string().trim().min(1).max(80), html: z.string().trim().min(1).max(256_000),
  methods: z.array(permission).max(32) }).strict();
const dataAction = z.discriminatedUnion("action", [
  z.object({ action: z.literal("list"), offset: version.optional() }).strict(),
  z.object({ action: z.literal("get"), key }).strict(),
  z.object({ action: z.literal("put"), key, version, value: z.unknown() }).strict(),
  z.object({ action: z.literal("delete"), key, version: version.positive() }).strict(),
]);
const input = z.discriminatedUnion("action", [
  z.object({ action: z.literal("guide") }).strict(),
  z.object({ action: z.literal("list") }).strict(),
  z.object({ action: z.literal("get"), id }).strict(),
  z.object({ action: z.literal("delete"), id, version }).strict(),
  page.extend({ action: z.literal("create") }),
  page.extend({ action: z.literal("update"), id, version }),
  z.object({ action: z.literal("data"), id, record: dataAction }).strict(),
]);
export const appCall = z.object({ version, name: z.string().min(1).max(64), arguments: z.record(z.string(), z.unknown()).default({}) }).strict();
export const miniAppTool = { name: "apps", description: "Build, update or delete a private HTML app for the owner or work with its versioned records. Read action=guide first. Declare exact assigned connector method names.", inputSchema: toolSchema(z.strictObject({
  action: z.enum(input.options.map(option => option.shape.action.value)), id: id.optional(), version: version.optional(),
  ...page.partial().shape, record: dataAction.optional(),
})), timeoutMs: 60_000 };
const guide = `# MAU apps
Call apps with action=create, name, a complete single HTML document and methods (use [] for no connectors).
Use connected_apps action=tools for exact names and add name for the full input schema. Declare each as {connectionId,name}. Never include secrets.
Return the app name and URL. For edits use action=get with id, then update with id, version and all three fields.
To permanently delete an app and all its records when the owner asks, use action=delete with id and version.
Use inline CSS and JavaScript only. No network, cookies, persistent browser storage or server code.
Use MCP Apps JSON-RPC 2.0. Send ui/initialize, then ui/notifications/initialized. Example inside an inline script:

let seq = 0;
function rpc(method, params) {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    function receive(e) {
      if (e.source !== parent || e.data?.jsonrpc !== "2.0" || e.data.id !== id) return;
      removeEventListener("message", receive);
      e.data.error ? reject(new Error(e.data.error.message)) : resolve(e.data.result);
    }
    addEventListener("message", receive);
    parent.postMessage({jsonrpc:"2.0", id, method, params}, "*");
  });
}
async function start() {
  await rpc("ui/initialize", {protocolVersion:"2026-01-26", appInfo:{name:"Dashboard",version:"1"},appCapabilities:{}});
  parent.postMessage({jsonrpc:"2.0",method:"ui/notifications/initialized"}, "*");
  const {structuredContent} = await rpc("tools/call", {name:"data_list",arguments:{}});
  document.querySelector("pre").textContent = JSON.stringify(structuredContent);
}
start();

Use data_list({offset}), data_get({key}), data_put({key,value,version}), data_delete({key,version}).
Version 0 creates a missing key. On conflict read again. The assistant uses apps action=data with id
and record={action:"put",key,value,version}. A data change sends notifications/resources/updated.
Re-read records then. Rendering and refresh may call declared reads by their exact name. Only call writes
on an explicit user action. Check isError and structuredContent.status. Display untrusted data as text.`;
type App = z.infer<typeof page> & { id: string; owner: string; agentId: string; version: number; revision: number };
type Row = { appId: string; key: string; value: unknown; version: number };
type Pending = { appId: string; version: number; name: string; connectionId: string; call: HostCall; outcome?: unknown };
type Metadata = Pick<App, "id" | "name" | "version" | "revision">;
const summary = ({ id, name, version, revision }: Metadata) => ({ id, name, version, revision, url: "/?app=" + id });
const conflict = () => new RouterError("app_version_conflict", 409);
const denied = () => new RouterError("app_method_not_granted", 403);
const records = "app_records", apps = "app_pages", calls = "app_calls";

export class MiniApps {
  private readonly approvals: ConnectorApprovals;
  constructor(readonly store: DurableStore, private readonly sources: Pick<ConnectedApps, "reader" | "connections">,
    private readonly port: ApprovalPort, private readonly desk: (owner: string, agentId: string) => ApprovalDesk,
    private readonly owned: (owner: string, agentId: string) => void) {
    store.transaction(() => {
      store.db.exec(`CREATE TABLE IF NOT EXISTS app_index(
        id TEXT PRIMARY KEY, owner TEXT, agentId TEXT, name TEXT, version INTEGER, revision INTEGER);
        CREATE INDEX IF NOT EXISTS app_owner ON app_index(owner,agentId)`);
      if (store.insert("migrations", "app_index_v1", true)) store.db.exec(`INSERT INTO app_index
        SELECT id,json_extract(value,'$.owner'),json_extract(value,'$.agentId'),json_extract(value,'$.name'),
          json_extract(value,'$.version'),json_extract(value,'$.revision') FROM documents WHERE collection='app_pages'`);
    });
    this.approvals = new ConnectorApprovals(store, "app", port, async ({ runId }, outcome) => {
      const entry = store.get<Pending>(calls, runId);
      if (entry) store.set(calls, runId, { ...entry, outcome });
    });
  }
  list(owner: string, agentId?: string) {
    const rows = this.store.db.prepare(`SELECT id,name,version,revision FROM app_index
      WHERE owner=? AND (? IS NULL OR agentId=?) ORDER BY rowid`).all(owner, agentId ?? null, agentId ?? null);
    return (rows as Metadata[]).map(summary);
  }
  private save(app: App) {
    this.store.set(apps, app.id, app);
    this.store.db.prepare(`INSERT INTO app_index VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
      name=excluded.name, version=excluded.version, revision=excluded.revision`)
      .run(app.id, app.owner, app.agentId, app.name, app.version, app.revision);
  }
  async remove(owner: string, appId: string, expected: number, agentId?: string) {
    const app = this.load(owner, appId, agentId);
    if (app.version !== expected) throw conflict();
    await this.erase(app.id, app.owner, app.agentId);
    return { deleted: true };
  }
  async forgetAgent(owner: string, agentId: string) {
    for (const item of this.list(owner, agentId)) await this.erase(item.id, owner, agentId);
  }
  private async erase(appId: string, owner: string, agentId: string) {
    const tickets = this.store.transaction(() => {
      const result = this.store.db.prepare("SELECT id FROM documents WHERE collection=? AND json_extract(value,'$.appId')=?").all(calls, appId);
      this.store.db.prepare("DELETE FROM documents WHERE collection IN (?,?) AND json_extract(value,'$.appId')=?").run(calls, records, appId);
      this.store.db.prepare("DELETE FROM app_index WHERE id=?").run(appId);
      this.store.delete(apps, appId);
      return result;
    });
    for (const ticket of tickets) await closeRunApprovals(this.store, this.port, agentId, String(ticket.id),
      id => this.desk(owner, agentId).withdraw(id), "app");
  }
  private load(owner: string, appId: string, agentId?: string) {
    const app = this.store.get<App>(apps, appId);
    if (!app || app.owner !== owner || agentId && app.agentId !== agentId) throw new RouterError("app_not_found", 404);
    this.owned(owner, app.agentId);
    return app;
  }
  view(owner: string, appId: string) {
    const app = this.load(owner, appId);
    return { ...summary(app), html: app.html, methods: app.methods };
  }
  async execute(owner: string, agentId: string, raw: unknown) {
    const body = input.parse(raw);
    this.owned(owner, agentId);
    if (body.action === "delete") return this.remove(owner, body.id, body.version, agentId);
    if (body.action === "guide") return { guide };
    if (body.action === "list") return { apps: this.list(owner, agentId) };
    if (body.action === "get" || body.action === "data") {
      const app = this.load(owner, body.id, agentId);
      return body.action === "get" ? this.view(owner, app.id) : this.data(app, body.record);
    }
    const { methods, html, name } = body;
    if (new Set(methods.map(m => m.name)).size !== methods.length) throw denied();
    for (const connectionId of new Set(methods.map(m => m.connectionId))) {
      const reader = this.sources.reader(agentId, owner);
      if (!reader || !this.sources.connections(agentId, owner).includes(connectionId)) throw denied();
      const directory = await reader({ action: "tools" }, { connections: [connectionId] }, { write: true });
      const catalog = z.object({ tools: z.array(z.object({ name: z.string() })) }).safeParse(directory);
      if (!catalog.success || methods.some(m => m.connectionId === connectionId &&
          (!m.name.startsWith(connectionId.replaceAll("-", "_") + "__") || !catalog.data.tools.some(t => t.name === m.name)))) throw denied();
    }
    return this.store.transaction(() => {
      const old = body.action === "update" ? this.load(owner, body.id, agentId) : undefined;
      if (body.action === "update" && old?.version !== body.version) throw conflict();
      const app: App = { id: old?.id ?? randomUUID(), owner, agentId, methods, html, name,
        version: (old?.version ?? 0) + 1, revision: (old?.revision ?? 0) + 1 };
      this.save(app);
      return summary(app);
    });
  }
  private data(app: App, request: z.infer<typeof dataAction>) {
    return this.store.transaction(() => {
      const current = this.load(app.owner, app.id, app.agentId);
      if (current.version !== app.version) throw conflict();
      if (request.action === "list") {
        const offset = request.offset ?? 0;
        const rows = this.store.newest<Row>(records, [{ members: ["appId"], value: app.id }], 26, { offset });
        return { data: rows.slice(0,25).map(item => item.value), ...(rows.length > 25 && { nextOffset: offset + 25 }), revision: current.revision };
      }
      const recordId = app.id + ":" + request.key, old = this.store.get<Row>(records, recordId);
      if (request.action === "get") return { record: old ?? null, revision: current.revision };
      if ((old?.version ?? 0) !== request.version) throw conflict();
      // The app revision is monotone even after deleting and recreating a key.
      const revision = current.revision + 1;
      if (request.action === "put" && (request.value === undefined || Buffer.byteLength(JSON.stringify(request.value)) > 64 * 1024))
        throw new RouterError("app_value_invalid", 400);
      const record = request.action === "put" ? { key: request.key, appId: app.id, version: revision, value: request.value } : null;
      if (record) this.store.set(records, recordId, record);
      else this.store.delete(records, recordId);
      this.save({ ...current, revision });
      return { record, revision };
    });
  }
  async call(owner: string, appId: string, raw: unknown): Promise<unknown> {
    const body = appCall.parse(raw), app = this.load(owner, appId);
    if (body.version !== app.version) throw conflict();
    const args = body.arguments;
    if (body.name.startsWith("data_"))
      return this.data(app, dataAction.parse({ ...args, action: body.name.slice(5) }));
    if (body.name === "approval_status") {
      const ticket = id.parse(args.ticket), pending = this.store.get<Pending>(calls, ticket);
      if (!pending || pending.appId !== app.id || pending.version !== app.version) throw denied();
      if (pending.outcome) return pending.outcome;
      const assigned = this.sources.connections(app.agentId, owner).includes(pending.connectionId);
      await this.approvals.synthetic(ticket, assigned ? [pending.call] : [], this.desk(owner, app.agentId));
      return this.store.get<Pending>(calls, ticket)?.outcome ?? { status: "pending", ticket };
    }
    const method = app.methods.find(m => m.name === body.name), reader = this.sources.reader(app.agentId, owner);
    if (!method || !reader || !this.sources.connections(app.agentId, owner).includes(method.connectionId)) throw denied();
    const connections = [method.connectionId];
    const outcome = await reader({ action: "call", name: method.name, arguments: args },
      { connections, operations: [method.name] }, { write: true });
    const approval = z.object({ status: z.literal("approval_required"), operationId: z.string(), expiresAt: z.string().nullable().optional() }).safeParse(outcome);
    if (!approval.success) return outcome;
    const current = this.store.get<App>(apps, app.id);
    if (current?.version !== app.version) {
      await this.port.deny(approval.data.operationId, "system").catch(() => undefined);
      throw conflict();
    }
    const ticket = randomUUID(), call: HostCall = { id: ticket, runId: ticket, input: {}, kind: "tool", name: method.name,
      status: "pending", deadlineAt: approval.data.expiresAt ?? new Date(Date.now() + 300_000).toISOString() };
    this.store.set(calls, ticket, { appId, version: app.version, name: method.name, connectionId: method.connectionId, call } satisfies Pending);
    const requested = await this.approvals.request(call, method.name, { owner, agentId: app.agentId, connections }, approval.data, this.desk(owner, app.agentId));
    return "result" in requested ? requested.result : { status: "pending", ticket };
  }
}
