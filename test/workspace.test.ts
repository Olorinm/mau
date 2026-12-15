import { it, expect, afterEach, vi } from "vitest";
import { mauFixture } from "./fixtures/mau.js";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.unstubAllGlobals();
});

it("limits file reads and revision-checked writes to the owned, bound workspace", async () => {
  const revision = "a".repeat(64),
    writes: unknown[] = [];
  const f = await mauFixture(cleanup, {
    host: (url, init) => {
      if (url.pathname.endsWith("/runs/r"))
        return Response.json({ id: "r", sessionId: "s", runtimeId: "personal", status: "completed", answer: "" });
      if (url.pathname.endsWith("/sessions/s/files")) {
        if (init?.body) writes.push(JSON.parse(String(init.body)));
        else expect(url.searchParams.get("path")).toBe("src/a.md");
        return Response.json({ content: "test", revision });
      }
      return Response.json({ error: "unknown" }, { status: 404 });
    },
  });
  await f.api(f.path, { profileId: "cloud" });
  await f.settled();
  const endpoint = "/agents/" + f.agent.id + "/workspace";
  const read = (path: string) => f.api(endpoint, { runId: "r", path });
  expect(await read("/home/user/workspace/src/a.md")).toEqual({ status: 200, data: { content: "test", revision } });
  for (const bad of ["../a", "/tmp/a", "a/.env", "a/../b", "/home/user/workspace2/a", "a\\..\\b"])
    expect((await read(bad)).status).toBe(403);
  expect((await f.api(endpoint, { runId: "r", path: "src/a.md", save: { revision, content: "updated" } })).status).toBe(
    200,
  );
  expect(writes).toEqual([{ path: "src/a.md", content: "updated", expectedRevision: revision, encoding: "utf8" }]);
});
