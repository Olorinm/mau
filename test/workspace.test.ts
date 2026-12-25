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
  const revision = "b".repeat(64), cwd = "/workspace/project";
  const host = (failure?: { status: number; code: string }, content = "text") => async () => {
    if (failure) throw Object.assign(new Error(failure.code), failure);
    return { content, revision };
  };
  const open = (path: string, request = host()) => workspaceFile({ native: true, cwd, path, endpoint: "/files", request });
  expect(await open("src/a.md")).toEqual({ content: "text", revision, localPath: "/workspace/project/src/a.md" });
  // Hidden files are the owner's, and are shown.
  expect(await open(".env")).toEqual({ content: "text", revision, localPath: "/workspace/project/.env" });
  for (const [path, request, reason, localPath] of [
    ["/workspace/other/notes.txt", host(), "outside", "/workspace/other/notes.txt"],
    ["../b.txt", host(), "outside", "/workspace/b.txt"],
    ["big.log", host({ status: 413, code: "workspace_file_too_large" }), "too_large", "/workspace/project/big.log"],
    ["gone.md", host({ status: 404, code: "ENOENT: no such file" }), "missing", "/workspace/project/gone.md"],
    ["link.md", host({ status: 403, code: "workspace_symlink_not_allowed" }), "outside", "/workspace/project/link.md"],
    ["image.png", host(undefined, "�PNG"), "not_text", "/workspace/project/image.png"],
  ] as const) expect(await open(path, request)).toEqual({ localPath, preview: null, reason });
  // Other Host failures stay failures; a write outside the workspace is refused.
  await expect(open("a.md", host({ status: 500, code: "host_storage_failed" }))).rejects.toThrow("host_storage_failed");
  await expect(workspaceFile({ native: true, cwd, path: "/etc/hosts", endpoint: "/files", request: host(),
    save: { content: "x", revision } })).rejects.toMatchObject({ status: 403 });
});

it("resolves a retired native runtime against the bound workspace without redirecting the original session", async () => {
  const { workspaceRuntime, workspaceFile } = await import("../src/workspace-files.js");
  const roots: Record<string, string> = { personal: "/workspace", other: "/other" };
  const local = (run: string) => workspaceRuntime(run, "personal", Object.keys(roots));
  expect(local("other")).toBe("other");
  expect(() => workspaceRuntime("personal--bypass", "personal")).toThrow("workspace_unavailable");
  const request = vi.fn(async () => { throw Object.assign(new Error("runtime_not_found"), { status: 404, code: "runtime_not_found" }); });
  const options = { native: true, cwd: roots[local("personal--bypass")]!, path: "history.md", endpoint: "/sessions/old/files", request };
  expect(await workspaceFile(options)).toEqual({ localPath: "/workspace/history.md", preview: null, reason: "outside" });
  expect(request).toHaveBeenCalledWith("/sessions/old/files?encoding=utf8&path=history.md");
  await expect(workspaceFile({ ...options, native: false })).rejects.toMatchObject({ status: 404 });
  await expect(workspaceFile({ ...options, save: { content: "new", revision: null } })).rejects.toMatchObject({ status: 404 });
});

it("in a cloud sandbox refuses what Host may not show and gives no local path", async () => {
  const { workspaceFile } = await import("../src/workspace-files.js");
  const request = async () => ({ content: "�", revision: "c" });
  await expect(workspaceFile({ native: false, cwd: "/home/user/workspace", path: "a.bin", endpoint: "/files", request }))
    .rejects.toMatchObject({ status: 415 });
  await expect(workspaceFile({ native: false, cwd: "/home/user/workspace", path: ".env", endpoint: "/files", request }))
    .rejects.toMatchObject({ status: 403 });
});
