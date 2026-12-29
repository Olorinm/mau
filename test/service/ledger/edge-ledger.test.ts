import { afterEach, expect, it, vi } from "vitest";
import { alice, mauFixture, root } from "../../fixtures/mau.js";

const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });

it("creates, configures and deletes partners and serves the edge-only info", async () => {
  const f = await mauFixture(cleanup), access = f.access;
  expect(await (await fetch(f.base + root + "/info")).json()).toEqual({ login: "edge", logoutUrl: "/cdn-cgi/access/logout" });
  const jwt = access.jwt();
  expect(await (await fetch(f.base + root + "/account", { headers: { "cf-access-jwt-assertion": jwt } })).json()).toMatchObject({ owner: alice, via: "edge" });
  expect((await f.api(f.path, { profileId: "cloud" })).status).toBe(202);
  expect((await f.settled()).state).toBe("ready");
  const summary = (await f.api(`/agents/${f.agent.id}`)).data;
  expect(summary.connections).toEqual([]);
  expect(summary.host).toMatchObject({ runtimeId: "personal" });
  // A new partner through Mau, then deletion: no account is deactivated.
  const created = await f.api("/agents", { name: "writer", profileId: "cloud" });
  expect(created.status).toBe(202);
  expect(created.data.agent).toMatchObject({ name: "writer" });
  // A 202 acknowledges provisioning. Deletion is forbidden until the asynchronous Host checks finish.
  await expect.poll(async () => (await f.api(`/agents/${created.data.agent.id}/environment`)).data)
    .toMatchObject({ state: "ready", busy: false });
  const removed = await fetch(`${f.base}${root}/agents/${created.data.agent.id}`, { method: "DELETE", headers: { authorization: "Bearer alice" } });
  expect(removed.status).toBe(204);
}, 60_000);
