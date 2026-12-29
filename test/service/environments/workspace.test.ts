import { it, expect, afterEach, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { mauFixture } from "../../fixtures/mau.js";
import { workspaceFile, workspaceRuntime } from "../../../src/workspace-files.js";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function nativeFiles() {
  const root = mkdtempSync(join(tmpdir(), "mau-preview-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "project");
  mkdirSync(cwd);
  const request = vi.fn(async () => { throw new Error("unexpected Host request"); });
  return { root, cwd, native: true, endpoint: "/files", request };
}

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
  for (const bad of ["../a", "/tmp/a", "a/.env", "a/../b", "/home/user/workspace2/a", "a\\..\\b"]) {
    expect((await read(bad)).status).toBe(403);
    expect((await f.api(endpoint, { runId: "r", path: bad, save: { revision, content: "updated" } })).status).toBe(403);
  }
  expect((await f.api(endpoint, { runId: "r", path: "src/a.md", save: { revision, content: "updated" } })).status).toBe(
    200,
  );
  expect(writes).toEqual([{ path: "src/a.md", content: "updated", expectedRevision: revision, encoding: "utf8" }]);
});

it("keeps Host revisions and hidden workspace files on the owner's computer", async () => {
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
    ["big.log", host({ status: 413, code: "workspace_file_too_large" }), "too_large", "/workspace/project/big.log"],
    ["gone.md", host({ status: 404, code: "ENOENT: no such file" }), "missing", "/workspace/project/gone.md"],
    ["image.png", host(undefined, "�PNG"), "not_text", "/workspace/project/image.png"],
  ] as const) expect(await open(path, request)).toEqual({ localPath, preview: null, reason });
  // Other Host failures stay failures; a write outside the workspace is refused.
  await expect(open("a.md", host({ status: 500, code: "host_storage_failed" }))).rejects.toThrow("host_storage_failed");
  await expect(workspaceFile({ native: true, cwd, path: "/etc/hosts", endpoint: "/files", request: host(),
    save: { content: "x", revision } })).rejects.toMatchObject({ status: 403 });
});

it("previews absolute, home and parent paths only on the local machine and never writes them", async () => {
  const options = nativeFiles();
  vi.stubEnv("HOME", options.root);
  const localPath = join(options.root, "Downloads", "notes.md"), content = "# 摘要\n";
  mkdirSync(join(options.root, "Downloads"));
  writeFileSync(localPath, content);
  for (const path of [localPath, "../Downloads/notes.md", "~/Downloads/notes.md"]) {
    expect(await workspaceFile({ ...options, path })).toEqual({ localPath, content, readOnly: true });
    await expect(workspaceFile({ ...options, path, save: { content: "x", revision: "a".repeat(64) } }))
      .rejects.toMatchObject({ status: 403, message: "workspace_unavailable" });
  }
  expect(options.request).not.toHaveBeenCalled();
});

it("checks real files and enforces the Host byte limit before returning local text", async () => {
  const options = nativeFiles();
  const read = (name: string) => workspaceFile({ ...options, path: join(options.root, name) });
  const full = "é".repeat(500_000);
  writeFileSync(join(options.root, "limit"), full);
  expect(await read("limit")).toMatchObject({ content: full, readOnly: true });
  writeFileSync(join(options.root, "large"), full + "x");
  writeFileSync(join(options.root, "null"), "start\0end");
  writeFileSync(join(options.root, "binary"), Buffer.from([0xff, 0xfe]));
  mkdirSync(join(options.root, "directory"));
  if (process.platform !== "win32") execFileSync("mkfifo", [join(options.root, "pipe")]);
  for (const [name, reason] of [["large", "too_large"], ["null", "not_text"], ["binary", "not_text"],
    ["directory", "missing"], ["pipe", "missing"], ["gone", "missing"]] as const)
    expect(await read(name)).toEqual({ localPath: join(options.root, name), preview: null, reason });
  expect(options.request).not.toHaveBeenCalled();
});

it("checks both the requested name and the real target of native links, without a cloud fallback", async () => {
  const options = nativeFiles();
  const target = join(options.root, "data.json"), path = "link.json", localPath = join(options.cwd, path);
  writeFileSync(target, "{}");
  symlinkSync(target, localPath);
  for (const code of ["workspace_symlink_not_allowed", "workspace_path_outside_root"]) {
    const request = async () => { throw Object.assign(new Error(code), { status: 403, code }); };
    expect(await workspaceFile({ ...options, path, request })).toEqual({ localPath, readOnly: true, content: "{}" });
    await expect(workspaceFile({ ...options, path, request, native: false })).rejects.toMatchObject({ status: 403, code });
    await expect(workspaceFile({ ...options, path, request, save: { content: "x", revision: null } }))
      .rejects.toMatchObject({ status: 403, message: "workspace_unavailable" });
  }
  for (const name of [".ssh/config", ".gnupg/keys", ".aws/config", ".netrc", "client.PEM", "id.key", ".service_api_key.env",
    ".env.local", ".docker/config.json", ".config/gh/hosts.yml", "id_ed25519_sk"]) {
    const path = join(options.root, name);
    mkdirSync(dirname(path), { recursive: true });
    symlinkSync(target, path);
    expect(await workspaceFile({ ...options, path })).toEqual({ localPath: path, preview: null, reason: "sensitive" });
  }
  const key = join(options.root, ".env");
  writeFileSync(key, "private");
  symlinkSync(key, join(options.cwd, "notes.md"));
  const request = async () => { throw Object.assign(new Error(), { code: "workspace_symlink_not_allowed" }); };
  expect(await workspaceFile({ ...options, path: "notes.md", request }))
    .toEqual({ localPath: join(options.cwd, "notes.md"), preview: null, reason: "sensitive" });
});

it("resolves a retired native runtime against the bound workspace without redirecting the original session", async () => {
  const { cwd } = nativeFiles(), localPath = join(cwd, "history.md");
  writeFileSync(localPath, "history");
  const roots: Record<string, string> = { personal: cwd, other: "/other" };
  const local = (run: string) => workspaceRuntime(run, "personal", Object.keys(roots));
  expect(local("other")).toBe("other");
  expect(() => workspaceRuntime("personal--bypass", "personal")).toThrow("workspace_unavailable");
  const request = vi.fn(async () => { throw Object.assign(new Error("runtime_not_found"), { status: 404, code: "runtime_not_found" }); });
  const options = { native: true, cwd: roots[local("personal--bypass")]!, path: "history.md", endpoint: "/sessions/old/files", request };
  expect(await workspaceFile(options)).toEqual({ localPath, readOnly: true, content: "history" });
  expect(request).toHaveBeenCalledWith("/sessions/old/files?encoding=utf8&path=history.md");
  await expect(workspaceFile({ ...options, native: false })).rejects.toMatchObject({ status: 404 });
  await expect(workspaceFile({ ...options, save: { content: "new", revision: null } })).rejects.toMatchObject({ status: 404 });
});

it("in a cloud sandbox refuses what Host may not show and gives no local path", async () => {
  const request = async () => ({ content: "�", revision: "c" });
  await expect(workspaceFile({ native: false, cwd: "/home/user/workspace", path: "a.bin", endpoint: "/files", request }))
    .rejects.toMatchObject({ status: 415 });
  await expect(workspaceFile({ native: false, cwd: "/home/user/workspace", path: ".env", endpoint: "/files", request }))
    .rejects.toMatchObject({ status: 403 });
});
