import { repository, localCheckout, freePort } from "../../fixtures/local-checkout.js";
import { expect, it } from "vitest";
import { existsSync, globSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

it("runs regular native partners without Docker, preserves their workspace, and routes turns and approvals through Host", async () => {
  const c = localCheckout(), port = await freePort(), workspace = join(c.root, "project");
  const marker = join(workspace, "user-file"), cfg = join(c.root, "host.json"), dockerCall = join(c.root, "docker-called");
  c.docker(`echo called > "${dockerCall}"; exit 1`);
  rmSync(join(c.home, ".codex", "auth.json"));
  mkdirSync(workspace); writeFileSync(marker, "keep");
  writeFileSync(cfg, JSON.stringify({ workspaceFiles: true, runtimes: [
    { id: "test-codex", kernel: "codex", cwd: workspace, command: process.execPath, args: [join(repository, ".packages/host-codex-server.mjs")] },
    { id: "writer", kernel: "pi", cwd: workspace },
  ] }));
  const args = ["--mode", "native", "--port", port];
  const service = await c.start([...args, "--host-config", cfg]);
  try {
    expect((await c.run(["profiles"])).json.environments.map((p: { id: string }) => p.id)).toEqual(["test-codex", "writer"]);
    const created = await c.run(["partner", "create", "desk", "--profile", "test-codex"]);
    expect(created.json).toMatchObject({ kind: "managed", kernel: "codex", environment: { state: "ready" } });
    const reply = await c.run(["chat", "send", "desk", "hello"]);
    expect(reply.json).toMatchObject({ state: "completed", replies: [expect.objectContaining({ text: expect.stringContaining("hello") })] });
    const bins = globSync("**/host-state/relay-bin-*/*", { cwd: c.root, exclude: ["node_modules/**", ".packages/**", "examples/**"] });
    expect(bins.map(path => path.split("/").at(-1))).toEqual(["mau-mail"]);
    // Exercise the actual native Host, including its refusal to follow links on reads and writes.
    const headers = { authorization: "Bearer " + readFileSync(join(service.ready.dir, "token"), "utf8").trim(), "content-type": "application/json" };
    const { chatId, turnId } = reply.json;
    const turn = await fetch(service.ready.url + "/_agent-router/v1/web/chats/" + encodeURIComponent(chatId) + "/turns/" + turnId, { headers });
    const { runs } = await turn.json();
    const file = async (path: string, save?: { content: string; revision: string }) => {
      const response = await fetch(service.ready.url + "/_mau/v1/agents/" + created.json.agent.id + "/workspace", {
        method: "POST", headers, body: JSON.stringify({ runId: runs[0].runId, path, save }),
      });
      return { status: response.status, data: await response.json() };
    };
    const notes = join(c.home, "notes.md"), link = join(realpathSync(workspace), "notes.md");
    writeFileSync(notes, "# Notes");
    symlinkSync(notes, link);
    expect(await file("user-file")).toMatchObject({ status: 200, data: { content: "keep", revision: expect.any(String) } });
    for (const [path, localPath] of [["~/notes.md", notes], ["notes.md", link]] as const) {
      expect(await file(path)).toEqual({ status: 200, data: { localPath, content: "# Notes", readOnly: true } });
      expect(await file(path, { content: "change", revision: "a".repeat(64) }))
        .toMatchObject({ status: 403, data: { error: "workspace_unavailable" } });
    }
    expect(readFileSync(notes, "utf8")).toBe("# Notes");
    const approval = await c.run(["chat", "send", "desk", "approval"]);
    const card = approval.json.pendingCards[0];
    expect(card).toBeDefined();
    const answered = await c.run(["card", "answer", "desk", card.cardId, card.choices[0].choiceId]);
    expect(answered.json).toMatchObject({ state: "completed" });
    expect(globSync("config/native-environments/*/workload.json", { cwd: service.ready.dir })).toHaveLength(1);
  } finally { expect(await service.stop(process.platform === "win32" ? "SIGTERM" : "SIGHUP")).toBe(0); }
  expect(globSync("config/native-environments/*/workload.json", { cwd: service.ready.dir })).toHaveLength(0);
  const again = await c.start(args);
  try {
    expect((await c.run(["partner", "check", "desk"])).code).toBe(0);
    expect((await c.run(["env", "pause", "desk"])).code).toBe(0);
    expect((await c.run(["env", "resume", "desk"])).code).toBe(0);
    expect((await c.run(["doctor", "--url", again.ready.url])).json.ok).toBe(true);
    expect((await c.run(["partner", "delete", "desk", "--yes"])).code).toBe(0);
  } finally { await again.stop("SIGTERM"); }
  expect(readFileSync(marker, "utf8")).toBe("keep");
  expect(existsSync(dockerCall)).toBe(false);
}, 180_000);

it("discovers a CLI installed outside PATH on a running native Host and keeps the selected runtime on restart", async()=>{
  const c = localCheckout(), port = await freePort();
  const args = ["--mode","native","--port",port];
  const service = await c.start(args);
  let path = "";
  try {
    const created = await c.run(["partner","create","desk","--profile","pi"]);
    expect(created.json).toMatchObject({kernel:"pi",environment:{state:"ready"}});
    const agents = (await c.run(["api","GET","/_mau/v1/agents"])).json.data;
    path = "/_mau/v1/agents/"+agents[0].agent.id;
    const dir = join(c.home,".local/bin");
    mkdirSync(dir,{recursive:true});
    writeFileSync(join(dir,"agy"),'#!/bin/sh\n[ "$*" = "login --status" ] || exit 1\n',{mode:0o755});
    expect((await c.run(["profiles"])).json.environments.map((p:{kernel:string})=>p.kernel)).toContain("agy");
    const changed = await c.run(["api","POST",path+"/kernel","--data",JSON.stringify({kernel:"agy"})]);
    expect(changed.json,JSON.stringify(changed.error)).toMatchObject({kernel:"agy",permissionReset:false});
    expect((await c.run(["api","GET",path])).json.kernel).toBe("agy");
  } finally { expect(await service.stop("SIGTERM")).toBe(0); }
  const again = await c.start(args);
  try {
    expect((await c.run(["api","GET",path])).json.kernel).toBe("agy");
    expect((await c.run(["env","pause","desk"])).code).toBe(0);
    expect((await c.run(["env","resume","desk"])).code).toBe(0);
    expect((await c.run(["api","GET",path])).json.kernel).toBe("agy");
  } finally { expect(await again.stop("SIGINT")).toBe(0); }
},180_000);
