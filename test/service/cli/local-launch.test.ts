import { cleanup, localCheckout, freePort } from "../../fixtures/local-checkout.js";
import { expect, it } from "vitest";
import { execFile } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import { builtCli } from "../../fixtures/edge.js";
import { codexAuth } from "../../fixtures/deployment.js";

it("keeps a configured Claude-only profile and starts without reading a Codex sign-in", async () => {
  const c = localCheckout(), dir = join(c.root, "local"), port = await freePort();
  mkdirSync(join(dir, "config"), { recursive: true });
  const example = JSON.parse(readFileSync(new URL("../../../examples/mau.json", import.meta.url), "utf8"));
  delete example.edgeIdentity;
  const profile = example.environments.profiles[0];
  profile.id = "writer";
  profile.kernel = "claude";
  profile.owners = ["@owner:localhost"];
  profile.runtimeId = "writer";
  profile.provider = "local";
  mkdirSync(join(dir, "config", "cloud"), { recursive: true });
  writeFileSync(join(dir, "config", "cloud", "host-profile.json"), JSON.stringify({ runtimes: [{ id: "writer", kernel: "claude", cwd: "/home/user/workspace" }] }));
  profile.files = profile.files.filter((file: { source: string }) => file.source !== "cloud/codex-auth.json");
  writeFileSync(join(dir, "config", "mau.json"), JSON.stringify(example));
  const service = await c.start(["--dir", dir, "--port", port, "--codex-auth", join(c.root, "missing.json")]);
  try {
    const saved = JSON.parse(readFileSync(join(dir, "config", "mau.json"), "utf8"));
    expect(saved.environments.profiles.map((item: { id: string }) => item.id)).toEqual(["writer"]);
    expect(service.ready.next).toContain("mau partner create helper --profile writer");
    expect(existsSync(join(dir, "config", "cloud", "codex-auth.json"))).toBe(false);
  } finally { await service.stop("SIGTERM"); }
}, 120_000);

it("mau local says precisely what this machine lacks, and changes nothing until it has it", async () => {
  // An installed client has no server to run.
  const client = await builtCli(cleanup)("local");
  expect(client).toMatchObject({ code: 1, stdout: "", error: { error: "local_requires_source_checkout", fix: expect.stringContaining("node dist/cli.js local") } });
  const c = localCheckout(), dir = join(c.root, "local"), port = await freePort();
  expect((await c.run(["local", "--dir", dir, "--port", "http"])).error).toMatchObject({ error: "invalid_port" });
  expect((await c.run(["local", "--dir", dir, "--port", port, "--codex-auth", join(c.root, "missing.json")])).error).toMatchObject({ error: "codex_sign_in_required", fix: "codex login" });
  writeFileSync(join(c.root, "empty.json"), "{}");
  expect((await c.run(["local", "--dir", dir, "--port", port, "--codex-auth", join(c.root, "empty.json")])).error).toMatchObject({ error: "codex_auth_invalid", fix: "codex login" });
  for (const proxy of ["http://127.0.0.1:7890", "http://localhost:7890"])
    expect((await c.run(["local", "--dir", dir, "--port", port, "--sandbox-proxy", proxy])).error).toMatchObject({ error: "sandbox_proxy_is_loopback" });
  expect((await c.run(["local", "--dir", dir, "--port", port, "--sandbox-proxy", "proxy.example:7890"])).error).toMatchObject({ error: "invalid_sandbox_proxy" });
  const busy = createServer(); busy.listen(Number(port), "127.0.0.1"); await once(busy, "listening");
  expect((await c.run(["local", "--dir", dir, "--port", port])).error).toMatchObject({ error: "port_in_use", fix: expect.stringContaining("--port") });
  await new Promise<void>((resolve) => busy.close(() => resolve()));
  rmSync(join(c.home, ".codex", "auth.json"));
  expect((await c.run(["local", "--dir", join(c.root, "other"), "--port", port])).error).toMatchObject({ error: "codex_sign_in_required", fix: "codex login" });
  c.docker("echo 'Cannot connect to the Docker daemon' >&2; exit 1");
  expect(await c.run(["local", "--dir", dir, "--port", port])).toMatchObject({ code: 1, stdout: "", error: { error: "docker_engine_unreachable", detail: "Cannot connect to the Docker daemon" } });
  // Nothing was written, and the CLI was signed in to nothing.
  expect(existsSync(dir) || existsSync(join(c.root, "other"))).toBe(false);
  expect((await c.run(["whoami"])).error).toMatchObject({ error: "login_required" });
}, 120_000);

it("mau local runs the service, signs the CLI in, stops on a signal and goes on with the same state", async () => {
  const c = localCheckout(), dir = join(c.root, "local"), port = await freePort(), url = `http://127.0.0.1:${port}`;
  const first = await c.start(["--dir", dir, "--port", port, "--sandbox-proxy", "http://proxy.example:7890"]);
  expect(first.ready).toEqual({ url, owner: "@owner:localhost", dir, sandboxProxy: "http://proxy.example:7890",
    next: ["mau partner create helper --profile codex", 'mau chat send helper "hello"', "mau --help", "mau deploy --hostname HOSTNAME --owner-email EMAIL"], stop: expect.stringContaining("Ctrl-C") });
  // The directory is private, and holds the configuration a deployment would have without its login and its cloud.
  const secret = readFileSync(join(dir, "token"), "utf8").trim();
  expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
  for (const [path, mode] of [[dir, 0o700], [join(dir, "config"), 0o700], [join(dir, "state"), 0o700], [join(dir, "token"), 0o600], [join(dir, "config", "cloud", "codex-auth.json"), 0o600]] as const)
    expect(statSync(path).mode & 0o777, path).toBe(mode);
  const options = JSON.parse(readFileSync(join(dir, "config", "mau.json"), "utf8"));
  expect(options.edgeIdentity).toBeUndefined();
  expect(options.environments.profiles).toMatchObject([{ id: "codex", provider: "local", owners: ["@owner:localhost"], template: "node24",
    env: { HTTP_PROXY: "http://proxy.example:7890", HTTPS_PROXY: "http://proxy.example:7890", http_proxy: "http://proxy.example:7890", https_proxy: "http://proxy.example:7890", NO_PROXY: "localhost,127.0.0.1,::1", no_proxy: "localhost,127.0.0.1,::1" } }]);
  expect(JSON.parse(readFileSync(join(dir, "config", "providers.json"), "utf8"))).toEqual({ providers: [{ id: "local", kind: "docker" }] });
  expect(readFileSync(join(dir, "config", "cloud", "codex-auth.json"), "utf8")).toBe(codexAuth());
  // Every other command works at once, with the token read from its file and never stored in the session.
  expect(JSON.parse(readFileSync(join(c.root, "config", "session.json"), "utf8"))).toEqual({ url, owner: "@owner:localhost", login: "local", tokenFile: join(dir, "token") });
  expect((await c.run(["whoami"])).json).toMatchObject({ owner: "@owner:localhost", via: "bearer" });
  expect((await c.run(["profiles"])).json).toEqual({ environments: [{ id: "codex", label: "Codex", kernel: "codex", kernels: ["codex"], permissionModes: { codex: ["ask", "auto", "bypass"] } }] });
  expect((await c.run(["partner", "list"])).json).toEqual({ data: [] });
  expect((await c.run(["api", "GET", "/_agent-router/v1/web/me"])).json.ownerId).toBe("@owner:localhost");
  expect((await c.run(["login", url])).error).toMatchObject({ error: "local_service_signs_in_with_mau_local", fix: "mau local" });
  const doctor = await c.run(["doctor", "--url", url]);
  expect(doctor.json).toMatchObject({ ok: true });
  expect(doctor.json.checks.map((check: { check: string; ok: boolean | null }) => [check.check, check.ok])).toEqual([["node", true], ["source-checkout", true], ["docker", true],
    ["local-directory", true], ["codex-sign-in", true], ["account", true], ["environment-profile", true]]);
  // The service itself answers only the token; the server's log is on stderr, the one document on stdout.
  expect((await fetch(url + "/_mau/v1/info").then((response) => response.json()))).toEqual({ login: "local" });
  const challenge = randomUUID();
  const info = await fetch(url + "/_mau/v1/info?desktopChallenge=" + challenge).then(response => response.json());
  const mac = (message: string) => createHmac("sha256", secret).update(message).digest("hex");
  const context = url + "\n" + info.desktop.instance;
  expect(info.desktop.proof).toBe(mac("mau-desktop-server-v1\n" + context + "\n" + challenge));
  const desktopBearer = mac("mau-desktop-session-v1\n" + context);
  const accountWith = (value: string) => fetch(url + "/_mau/v1/account", { headers: { authorization: "Bearer " + value } });
  expect((await accountWith(info.desktop.proof)).status).toBe(401);
  expect((await accountWith(desktopBearer)).status).toBe(200);
  expect((await fetch(url + "/_mau/v1/account")).status).toBe(401);
  expect(first.stderr()).toContain('{"event":"mau.started"}');
  expect(first.stdout()).not.toContain(secret);
  expect(await first.stop("SIGTERM")).toBe(0);
  expect(JSON.parse(first.stdout())).toEqual(first.ready);
  // A stopped service is named as such, by the CLI and by doctor.
  expect((await c.run(["whoami"])).error).toMatchObject({ error: "service_unreachable", fix: "mau local" });
  const down = (await c.run(["doctor", "--url", url]));
  expect(down.code).toBe(1);
  expect(down.json.checks.find((check: { check: string }) => check.check === "account")).toMatchObject({ ok: false, fix: "mau local" });

  // Started again: the same owner token and proxy; an empty --sandbox-proxy removes the proxy, and a machine that
  // has one of its own is told that partner environments were given none.
  const second = await c.start(["--dir", dir, "--port", port]);
  expect((await accountWith(desktopBearer)).status).toBe(401);
  expect(second.ready).toMatchObject({ url, sandboxProxy: "http://proxy.example:7890" });
  expect(readFileSync(join(dir, "token"), "utf8").trim()).toBe(secret);
  expect(second.stderr()).not.toContain("--sandbox-proxy");
  expect(await second.stop("SIGINT")).toBe(0);
  const third = await c.start(["--dir", dir, "--port", port, "--sandbox-proxy", ""], { HTTPS_PROXY: "http://127.0.0.1:7890" });
  expect(third.ready.sandboxProxy).toBeUndefined();
  expect(JSON.parse(readFileSync(join(dir, "config", "mau.json"), "utf8")).environments.profiles[0].env).toBeUndefined();
  expect(third.stderr()).toContain("start with --sandbox-proxy URL");
  expect(await third.stop("SIGTERM")).toBe(0);

  // The server refuses local mode on any other address, whatever started it.
  const exposed = await promisify(execFile)(process.execPath, [join(c.root, "dist/main.js")], { env: { PATH: "/nonexistent", HOME: c.home, HOST: "0.0.0.0", PORT: port, MAU_LOCAL_TOKEN_FILE: join(dir, "token"),
    MAU_CONFIG_FILE: join(dir, "config", "mau.json"), MAU_STATE: join(dir, "state"), AGENT_SERVER_NAME: "localhost", AGENT_SERVICE_URL: `${url}/_agent-router/v1` } })
    .then(() => "started", (error: { stderr?: string }) => error.stderr ?? "");
  expect(exposed).toContain("local_mode_requires_loopback");
}, 180_000);
