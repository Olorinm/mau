import { afterEach,expect,it,vi } from "vitest";
import { MiniApps } from "../../../src/mini-apps.js";
import { DurableStore } from "../../../src/store.js";
import { partnersFixture } from "../../fixtures/partners.js";
import { alice } from "../../fixtures/mau.js";

const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const page = { name: "Notes", html: "<h1>Notes</h1>", methods: [] };
const create = { action: "create", ...page };

it("isolates owners, partners and apps and detects stale edits across delete and recreate", async () => {
  const f = await partnersFixture(cleanup), id = f.agent.id, apps = f.mau.miniApps;
  const first = await apps.execute(alice, id, create) as { id: string; version: number };
  const second = await apps.execute(alice, id, create) as typeof first;
  expect((await f.api("/apps")).data.data).toHaveLength(2);
  expect((await f.api("/apps/" + first.id, undefined, "bob")).status).toBe(404);
  await expect(apps.execute(alice, "another", { action: "get", id: first.id })).rejects.toThrow();
  const write = (version: number) => f.api("/apps/" + first.id + "/call", { name: "data_put", version: first.version,
    arguments: { key: "title", value: "Update", version } });
  const put = await write(0);
  expect(put.status).toBe(200);
  expect((await write(0)).status).toBe(409);
  const stale = put.data.record.version;
  const data = (app: string, record: object) => apps.execute(alice, id, { action: "data", id: app, record });
  expect(await data(second.id, { action: "list" })).toMatchObject({ data: [] });
  await data(first.id, { action: "delete", key: "title", version: stale });
  await write(0);
  expect((await write(stale)).status).toBe(409);
  const update = { ...page, action: "update", id: first.id, version: 1, html: "<h1>New</h1>" };
  await apps.execute(alice, id, update);
  await expect(apps.execute(alice, id, update)).rejects.toThrow("app_version_conflict");
  await expect(apps.execute(alice, id, { action:"delete",id:first.id,version:1 })).rejects.toThrow("app_version_conflict");
  expect((await f.api("/apps/" + first.id + "?version=2",undefined,"bob",undefined,"DELETE")).status).toBe(404);
  expect((await f.api("/apps/" + first.id + "?version=2",undefined,"alice",undefined,"DELETE")).status).toBe(200);
  expect(apps.list(alice).map(item => item.id)).toEqual([second.id]);
  expect(apps.store.entries("app_records")).toHaveLength(0);
  await apps.forgetAgent(alice,id);
  expect(apps.list(alice)).toEqual([]);
  expect(apps.store.entries("app_pages")).toHaveLength(0);
  expect((await write(0)).status).toBe(404);
});

it("checks each declared method against current assignments and waits for the existing approval desk", async () => {
  const store = new DurableStore(":memory:", "test");
  cleanup.push(() => store.close());
  const connectionId = "notes", name = "notes__post", agentId = "partner", owner = "alice";
  let assigned = [connectionId], approved = false;
  const reader = vi.fn(async (input: any) => input.action === "tools" ? { tools: [{ name }] } : { status: "approval_required", operationId: "op" });
  const approve = vi.fn(async () => ({ outcome: { status: "completed" } }));
  const open = vi.fn(async () => {});
  const apps = new MiniApps(store, { connections: () => assigned, reader: () => reader }, {
    operation: async () => ({ id: "op", owner, agentId, connectionId, tool: "post", status: "pending" as const,
      input: {}, digest: "0".repeat(64), summary: "Post", createdAt: new Date().toISOString(), expiresAt: null }),
    approve, deny: async () => ({}) }, () => ({ open, status: async () => approved ? "approved" : "pending", withdraw: async () => {} }), () => {});
  await expect(apps.execute(owner, agentId, { ...create, methods: [{ connectionId, name: "notes__missing" }] })).rejects.toThrow("not_granted");
  const { id } = await apps.execute(owner, agentId, { ...create, methods: [{ connectionId, name }] }) as { id: string };
  const call = (name: string, args = {}) => apps.call(owner, id, { name, version: 1, arguments: args });
  await expect(call("notes__other")).rejects.toThrow("not_granted");
  const { ticket } = await call(name) as any;
  expect(open).toHaveBeenCalledOnce();
  expect(approve).not.toHaveBeenCalled();
  approved = true;
  expect(await call("approval_status", { ticket })).toMatchObject({ status: "completed" });
  await call("approval_status", { ticket });
  expect(approve).toHaveBeenCalledOnce();
  assigned = [];
  await expect(call(name)).rejects.toThrow("not_granted");
});
