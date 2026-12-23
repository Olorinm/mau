// Disposable MCP client, installed terminal and OpenSSH endpoint for the opt-in round trip.
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { spawn, execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";

export async function terminal(root, cleanup) {
  const ssh2 = createRequire(join(root, "adapters/host-link/package.json"))("ssh2");
  const home = await mkdtemp("/tmp/ct-"),
    cwd = join(home, "workspace"),
    local = join(home, "host");
  const dir = join(home, ".local/share/claude-channel");
  const env = { HOME: home, PATH: home + ":" + process.env.PATH };
  const children = new Set(),
    clients = new Set();
  let sshd;
  cleanup.push(async () => {
    for (const child of children) child.kill();
    for (const client of clients) client.end();
    sshd?.close();
    await sleep(100);
    await rm(home, { force: true, recursive: true, maxRetries: 3 });
  });
  function child(args, extra = {}) {
    const proc = spawn(process.execPath, args, {
      env: { ...env, ...extra },
      cwd: home,
      stdio: ["pipe", "pipe", "inherit"],
    });
    children.add(proc);
    proc.stdin.on("error", () => {});
    proc.on("exit", () => children.delete(proc));
    return proc;
  }
  await mkdir(local);
  await mkdir(cwd);
  execFileSync(join(root, "dist/install-terminal"), { env });
  await writeFile(join(dir, "socket-name"), randomBytes(8).toString("hex"));
  const config = JSON.parse(await readFile(join(dir, "mcp.json")));
  const proc = child(config.mcpServers.inbox.args, config.mcpServers.inbox.env);
  const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
  const read = async () => JSON.parse((await lines.next()).value);
  const rpc = (id, method, params) => proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  rpc(1, "initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "fixture", version: "1" },
  });
  await read();
  rpc(undefined, "notifications/initialized", {});
  let seq = 1;
  const reply = (ticket, attachments) => rpc(++seq, "tools/call", { name: "reply", arguments: { ticket, attachments } });
  const key = ssh2.utils.generateKeyPairSync("ed25519");
  const username = randomBytes(16).toString("hex");
  sshd = new ssh2.Server({ hostKeys: [key.private] }, (peer) => {
    clients.add(peer);
    peer.on("error", () => {});
    peer.on("close", () => clients.delete(peer));
    peer
      .on("authentication", (ctx) => {
        if (ctx.username === username && ctx.method === "none") ctx.accept();
        else ctx.reject();
      })
      .on("ready", () =>
        peer.on("session", (accept) => {
          accept().on("shell", (accept) => {
            const channel = accept(),
              relay = child([join(dir, "relay.cjs")]);
            channel.on("error", () => {});
            channel.pipe(relay.stdin);
            relay.stdout.pipe(channel);
            channel.on("close", () => relay.kill());
            relay.on("exit", () => channel.end());
          });
        }),
      );
  });
  sshd.listen(0, "127.0.0.1");
  await once(sshd, "listening");
  const port = sshd.address().port;
  await writeFile(join(local, "hosts"), "[127.0.0.1]:" + port + " " + key.public + "\n");
  await writeFile(
    join(local, "ssh.conf"),
    [
      "Host channel",
      "HostName 127.0.0.1",
      "Port " + port,
      "User " + username,
      "UserKnownHostsFile " + join(local, "hosts"),
      "StrictHostKeyChecking yes",
      "BatchMode yes",
      "IdentityAgent none",
      "IdentityFile none",
      "ForwardAgent no",
      "ClearAllForwardings yes",
    ].join("\n") + "\n",
    { mode: 0o600 },
  );
  return {
    cwd,
    home,
    read,
    reply,
    async connect(url, code) {
      const adapter = join(root, "adapters/host-link/host.mjs");
      const pairing = child([adapter, "pair", local, url]);
      pairing.stdin.end(JSON.stringify({ code }));
      if ((await once(pairing, "exit"))[0] !== 0) throw Error("pair_failed");
      const adapterHost = child([adapter, "serve", local]);
      cleanup.push(() => {
        adapterHost.kill();
      });
    },
  };
}
