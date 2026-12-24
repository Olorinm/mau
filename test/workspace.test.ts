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

it("on the owner's computer gives every file its path, and says why a file has no preview", async () => {
  const { workspaceFile } = await import("../src/workspace-files.js");
  const revision = "b".repeat(64), cwd = "/Users/me/project";
  const host = (failure?: { status: number; code: string }, content = "text") => async () => {
    if (failure) throw Object.assign(new Error(failure.code), failure);
    return { content, revision };
  };
  const open = (path: string, request = host()) => workspaceFile({ native: true, cwd, path, endpoint: "/files", request });
  expect(await open("src/a.md")).toEqual({ content: "text", revision, localPath: "/Users/me/project/src/a.md" });
  // Hidden files are the owner's, and are shown.
  expect(await open(".env")).toEqual({ content: "text", revision, localPath: "/Users/me/project/.env" });
  for (const [path, request, reason, localPath] of [
    ["/Users/me/other/notes.txt", host(), "outside", "/Users/me/other/notes.txt"],
    ["../b.txt", host(), "outside", "/Users/me/b.txt"],
    ["big.log", host({ status: 413, code: "workspace_file_too_large" }), "too_large", "/Users/me/project/big.log"],
    ["gone.md", host({ status: 404, code: "ENOENT: no such file" }), "missing", "/Users/me/project/gone.md"],
    ["link.md", host({ status: 403, code: "workspace_symlink_not_allowed" }), "outside", "/Users/me/project/link.md"],
    ["image.png", host(undefined, "�PNG"), "not_text", "/Users/me/project/image.png"],
  ] as const) expect(await open(path, request)).toEqual({ localPath, preview: null, reason });
  // Other Host failures stay failures; a write outside the workspace is refused.
  await expect(open("a.md", host({ status: 500, code: "host_storage_failed" }))).rejects.toThrow("host_storage_failed");
  await expect(workspaceFile({ native: true, cwd, path: "/etc/hosts", endpoint: "/files", request: host(),
    save: { content: "x", revision } })).rejects.toMatchObject({ status: 403 });
});

it("in a cloud sandbox refuses what Host may not show and gives no local path", async () => {
  const { workspaceFile } = await import("../src/workspace-files.js");
  const request = async () => ({ content: "�", revision: "c" });
  await expect(workspaceFile({ native: false, cwd: "/home/user/workspace", path: "a.bin", endpoint: "/files", request }))
    .rejects.toMatchObject({ status: 415 });
  await expect(workspaceFile({ native: false, cwd: "/home/user/workspace", path: ".env", endpoint: "/files", request }))
    .rejects.toMatchObject({ status: 403 });
});
