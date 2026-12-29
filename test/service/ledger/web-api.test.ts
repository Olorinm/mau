import { afterEach, expect, it, vi } from "vitest";
import { ApiError, accessExpiredEvent, request, safeExternalUrl } from "../../../web/src/api/http.js";
import { backgroundRead, readDelay } from "../../../web/src/api/read-retry.js";
import { bootSession, logout, reloadDrafts, reloadReplyKeys, saveReloadDrafts, saveReloadReplyKeys } from "../../../web/src/api/session.js";
import { mauApi, routerApi } from "../../../web/src/api/client.js";
import { errorMessage, translator } from "../../../web/src/i18n.js";

class MemoryStorage {
  private values = new Map<string, string>();
  getItem(key: string) { return this.values.get(key) ?? null; }
  setItem(key: string, value: string) { this.values.set(key, value); }
  removeItem(key: string) { this.values.delete(key); }
  get size() { return this.values.size; }
}
type Call = { url: string; method: string; headers: Headers; body: unknown };
function stubFetch(respond: (call: Call) => Response) {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    const call = { url, method: init.method ?? "GET", headers: new Headers(init.headers), body: init.body ? JSON.parse(String(init.body)) : undefined };
    calls.push(call);
    return respond(call);
  });
  return calls;
}
afterEach(() => { vi.unstubAllGlobals(); });

it("backs off transient reads without repeating denials or ignoring a server retry delay", () => {
  const failed = new ApiError("request_failed", 500);
  expect([0, 1, 2, 3, 4, 5].map(i => readDelay(i, failed))).toEqual([1000, 2000, 4000, 8000, 15000, 15000]);
  expect(readDelay(0, new ApiError("rate_limited", 429, { retryAfterMs: 20000 }))).toBe(20000);
  for (const status of [0, 408, 429, 500, 503]) {
    expect(backgroundRead.retry(100, new ApiError("request_failed", status))).toBe(true);
  }
  for (const status of [401, 403, 404, 409]) {
    expect(backgroundRead.retry(0, new ApiError("request_failed", status))).toBe(false);
  }
});

it("bounds stalled requests and preserves caller cancellation", async () => {
  vi.stubGlobal("fetch", (_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
    init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
  }));
  await expect(request("/stalled", { timeoutMs: 10 })).rejects.toMatchObject({ code: "request_timeout" });
  const controller = new AbortController();
  const response = request("/cancelled", { signal: controller.signal });
  controller.abort(new Error("navigation_cancelled"));
  await expect(response).rejects.toThrow("navigation_cancelled");
});

it("requests carry a given bearer and map Mau and Router failures to stable codes; a foreign errcode is not a code", async () => {
  const calls = stubFetch((call) =>
    call.url.endsWith("/mau") ? Response.json({ error: "environment_operation_running" }, { status: 409 })
      : call.url.endsWith("/foreign") ? Response.json({ errcode: "M_FORBIDDEN", error: "Invalid password" }, { status: 403 })
        : call.url.endsWith("/limited") ? new Response("Too many requests", { status: 429 })
          : call.url.endsWith("/odd") ? Response.json({ error: "<script>" }, { status: 500 })
            : call.url.endsWith("/empty") ? new Response(null, { status: 204 })
              : Response.json({ ok: true }));
  await expect(request("/ok", { token: "secret", body: { a: 1 } })).resolves.toEqual({ ok: true });
  expect(calls[0]).toMatchObject({ method: "POST", body: { a: 1 } });
  expect(calls[0]!.headers.get("authorization")).toBe("Bearer secret");
  expect(calls[0]!.headers.get("content-type")).toBe("application/json");
  for (const [path, code, status] of [["/mau", "environment_operation_running", 409], ["/foreign", "request_failed", 403],
    ["/limited", "rate_limited", 429], ["/odd", "request_failed", 500]] as const)
    await expect(request(path)).rejects.toEqual(new ApiError(code, status));
  await expect(request("/empty", { body: {} })).resolves.toBeNull();
  vi.stubGlobal("fetch", async () => { throw new TypeError("offline"); });
  await expect(request("/ok")).rejects.toMatchObject({ code: "network_error", status: 0 });
});

it("a refusal keeps the partners the server names beside its code, and nothing else from the body", async () => {
  stubFetch((call) => call.url.endsWith("/destroy") ? Response.json({ error: "environment_shared_by_partners",
    partners: [{ id: "a-2", name: "trip", owner: "@alice:example.test" }, { id: 7 }, "x"] }, { status: 409 })
    : call.url.endsWith("/pause") ? Response.json({ error: "environment_shared_from_partner", partner: { id: "a-1", name: "helper" }, partners: "x" }, { status: 409 })
      : Response.json({ error: "environment_operation_running", partner: "helper" }, { status: 409 }));
  await expect(request("/destroy", { body: {} })).rejects.toEqual(new ApiError("environment_shared_by_partners", 409, { partners: [{ id: "a-2", name: "trip" }] }));
  await expect(request("/pause", { body: {} })).rejects.toEqual(new ApiError("environment_shared_from_partner", 409, { partner: { id: "a-1", name: "helper" } }));
  await expect(request("/other", { body: {} })).rejects.toEqual(new ApiError("environment_operation_running", 409));
});

it("only https links are rendered or opened", () => {
  expect(safeExternalUrl("https://open.feishu.cn/qr?x=1")).toBe("https://open.feishu.cn/qr?x=1");
  for (const url of ["http://example.test", "javascript:alert(1)", "https://example.test/\u0007", "not a url", undefined])
    expect(safeExternalUrl(url)).toBeUndefined();
});

it("client paths encode agent and job IDs and send the documented bodies", async () => {
  const calls = stubFetch((call) => call.url.endsWith("/pairing") ? new Response(null, { status: 204 }) : Response.json({ data: [], checks: [] }));
  const mau = mauApi("t"), router = routerApi("t");
  await mau.environmentAction("a/b", "pause");
  await mau.createAgent("helper", { profileId: "cloud" });
  await mau.createAgent("trip", { shareWith: "a-1" }, "Plans the trip");
  await mau.createAgent("plain", { shareWith: "a-1" }, "");
  await router.connect("a/b", { kind: "feishu", domain: "lark" });
  await router.pair("a/b", "job 1", "123456");
  await router.check("a/b");
  expect(calls.map((c) => [c.method, c.url, c.body])).toEqual([
    ["POST", "/_mau/v1/agents/a%2Fb/environment/pause", {}],
    ["POST", "/_mau/v1/agents", { name: "helper", profileId: "cloud" }],
    ["POST", "/_mau/v1/agents", { name: "trip", shareWith: "a-1", duty: "Plans the trip" }],
    ["POST", "/_mau/v1/agents", { name: "plain", shareWith: "a-1" }],
    ["POST", "/_agent-router/v1/agents/a%2Fb/connections", { kind: "feishu", domain: "lark" }],
    ["POST", "/_agent-router/v1/agents/a%2Fb/connection-jobs/job%201/pairing", { code: "123456" }],
    ["POST", "/_agent-router/v1/agents/a%2Fb/check", {}],
  ]);
});

it("edge login boots without a login page, token or stored session; sign-out goes to the Access logout URL", async () => {
  const storage = new MemoryStorage();
  vi.stubGlobal("localStorage", storage);
  const seen: Array<{ url: string; authorization: string | null; credentials: RequestCredentials | undefined }> = [];
  let info: unknown = { login: "edge", logoutUrl: "/cdn-cgi/access/logout" };
  let account: () => Response = () => Response.json({ owner: "@alice:agents.example", via: "edge", email: "alice@example.test", expiresAt: "2026-11-06T10:00:00.000Z" });
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    seen.push({ url, authorization: new Headers(init.headers).get("authorization"), credentials: init.credentials });
    return url === "/_mau/v1/info" ? Response.json(info) : account();
  });
  const boot = await bootSession();
  expect(boot).toEqual({ mode: "edge", session: { token: "", owner: "@alice:agents.example",
    edge: { logoutUrl: "/cdn-cgi/access/logout", email: "alice@example.test", expiresAt: "2026-11-06T10:00:00.000Z" } } });
  expect(seen).toEqual([{ url: "/_mau/v1/info", authorization: null, credentials: "same-origin" },
    { url: "/_mau/v1/account", authorization: null, credentials: "same-origin" }]);
  // Nothing is kept in the browser: the session lives in the Access cookie only.
  expect(storage.size).toBe(0);
  // Sign-out is a navigation to the logout URL, with no request of its own.
  const visited: string[] = [];
  vi.stubGlobal("location", { assign: (url: string) => { visited.push(url); } });
  if (boot.mode !== "edge") throw new Error("edge_boot_expected");
  logout(boot.session);
  expect(visited).toEqual(["/cdn-cgi/access/logout"]);
  expect(seen).toHaveLength(2);
  // Only a same-origin path is followed for the logout.
  for (const logoutUrl of ["https://evil.example/logout", "//evil.example/logout", undefined]) {
    info = { login: "edge", logoutUrl };
    expect(await bootSession()).toMatchObject({ mode: "edge", session: { edge: { logoutUrl: "/cdn-cgi/access/logout" } } });
  }
  info = { login: "edge", logoutUrl: "/cdn-cgi/access/logout" };
  account = () => Response.json({ error: "owner_not_configured", email: "stranger@example.test" }, { status: 403 });
  expect(await bootSession()).toEqual({ mode: "edge-denied", email: "stranger@example.test", logoutUrl: "/cdn-cgi/access/logout" });
  account = () => new Response(null, { status: 302, headers: { Location: "https://example-team.cloudflareaccess.com/" } });
  const events: string[] = [];
  vi.stubGlobal("dispatchEvent", (event: Event) => { events.push(event.type); return true; });
  expect(await bootSession()).toEqual({ mode: "edge-failed", code: "access_session_expired" });
  expect(events).toEqual([accessExpiredEvent]);
});

it("local mode: the owner token comes once in the address fragment, stays in this tab and is sent as the bearer", async () => {
  const storage = new MemoryStorage(), token = "t".repeat(43), replaced: string[] = [];
  vi.stubGlobal("sessionStorage", storage);
  vi.stubGlobal("history", { state: null, replaceState: (_state: unknown, _title: string, url: string) => { replaced.push(url); } });
  vi.stubGlobal("location", { hash: "", pathname: "/", search: "?agent=a1", reload: () => { replaced.push("reload"); } });
  let accepted = token;
  const calls = stubFetch((call) => call.url === "/_mau/v1/info" ? Response.json({ login: "local" })
    : call.headers.get("authorization") === `Bearer ${accepted}` ? Response.json({ owner: "@owner:localhost", via: "bearer" }) : Response.json({ error: "account_session_invalid" }, { status: 401 }));
  // Without the token the console says where it comes from and asks the service for nothing else.
  expect(await bootSession()).toEqual({ mode: "edge-failed", code: "local_token_required" });
  expect(calls.map((call) => call.url)).toEqual(["/_mau/v1/info"]);
  for (const language of ["zh-CN", "en"] as const) expect(errorMessage(translator(language), "local_token_required")).toContain("mau local");
  // A fragment that is not a token is not kept.
  vi.stubGlobal("location", { hash: "#token=short", pathname: "/", search: "" });
  expect(await bootSession()).toEqual({ mode: "edge-failed", code: "local_token_required" });
  expect(storage.size).toBe(0);
  // The token leaves the address at once and signs the owner in; a reload of the tab finds it in sessionStorage.
  vi.stubGlobal("location", { hash: `#token=${token}`, pathname: "/", search: "?agent=a1", reload: () => { replaced.push("reload"); } });
  const boot = await bootSession();
  expect(boot).toEqual({ mode: "local", session: { token, owner: "@owner:localhost" } });
  expect(replaced).toEqual(["/?agent=a1"]);
  expect(calls.at(-1)).toMatchObject({ url: "/_mau/v1/account" });
  vi.stubGlobal("location", { hash: "", pathname: "/", search: "", reload: () => { replaced.push("reload"); } });
  expect(await bootSession()).toEqual(boot);
  // Signing out forgets the token; so does a token the service refuses.
  if (boot.mode !== "local") throw new Error("local_boot_expected");
  logout(boot.session);
  expect(storage.size).toBe(0);
  expect(replaced.at(-1)).toBe("reload");
  storage.setItem("mau.localToken", token); accepted = "another";
  expect(await bootSession()).toEqual({ mode: "edge-failed", code: "local_token_required" });
  expect(storage.size).toBe(0);
});

it("a service without edge login has no web login: the boot fails with web_login_unavailable and asks for nothing else", async () => {
  const storage = new MemoryStorage();
  // A session an older console stored is never read or used.
  storage.setItem("mau.session", JSON.stringify({ token: "kept", owner: "@alice:agents.example" }));
  vi.stubGlobal("localStorage", storage);
  for (const info of [{ login: "other" }, {}]) {
    const calls = stubFetch(() => Response.json(info));
    expect(await bootSession()).toEqual({ mode: "edge-failed", code: "web_login_unavailable" });
    expect(calls.map((call) => [call.url, call.headers.get("authorization")])).toEqual([["/_mau/v1/info", null]]);
  }
  for (const language of ["zh-CN", "en"] as const) {
    const message = errorMessage(translator(language), "web_login_unavailable");
    expect(message).toContain("Cloudflare Access");
    expect(message).not.toContain("web_login_unavailable");
  }
  expect(errorMessage(translator("zh-CN"), "web_login_unavailable")).toBe("这个服务没有开启网页登录。请为它配置边缘身份（例如 Cloudflare Access）后再打开控制台。");
});

it("a failed /info offers a retry code and never falls back to a login or a stored session", async () => {
  const storage = new MemoryStorage();
  storage.setItem("mau.session", JSON.stringify({ token: "stale", owner: "@alice:agents.example" }));
  vi.stubGlobal("localStorage", storage);
  const urls: string[] = [];
  const failing = (respond: () => Promise<Response>) => vi.stubGlobal("fetch", async (url: string) => { urls.push(url); return respond(); });
  failing(async () => { throw new TypeError("fetch failed"); });
  expect(await bootSession()).toEqual({ mode: "edge-failed", code: "network_error" });
  failing(async () => new Response("bad gateway", { status: 502 }));
  expect(await bootSession()).toEqual({ mode: "edge-failed", code: "request_failed" });
  vi.stubGlobal("dispatchEvent", () => true);
  failing(async () => new Response(null, { status: 302, headers: { Location: "https://example-team.cloudflareaccess.com/" } }));
  expect(await bootSession()).toEqual({ mode: "edge-failed", code: "access_session_expired" });
  // Only /info was asked each time: no account read, no other origin.
  expect(urls).toEqual(["/_mau/v1/info", "/_mau/v1/info", "/_mau/v1/info"]);
});

it("keeps unsent composer text across the Access re-login reload", () => {
  const storage = new MemoryStorage() as unknown as Storage;
  saveReloadDrafts({ "dm:a": "half a thought", "dm:b": "  " }, storage);
  expect(reloadDrafts(storage)).toEqual({ "dm:a": "half a thought" });
  expect(reloadDrafts(storage, true)).toEqual({ "dm:a": "half a thought" });
  expect(reloadDrafts(storage)).toEqual({});
  // The key a reply in a thread was sent under is kept with its words: sent again after signing in, it is the same message.
  saveReloadReplyKeys({}, storage);
  expect(reloadReplyKeys(storage)).toEqual({});
  saveReloadReplyKeys({ "obs:a:ps-1": { text: "half a thought", key: "k-1" } }, storage);
  expect(reloadReplyKeys(storage, true)).toEqual({ "obs:a:ps-1": { text: "half a thought", key: "k-1" } });
  expect(reloadReplyKeys(storage)).toEqual({});
  storage.setItem("mau.reloadReplyKeys", JSON.stringify({ a: "text", b: { text: "t" }, c: { text: "t", key: "k" } }));
  expect(reloadReplyKeys(storage)).toEqual({ c: { text: "t", key: "k" } });
});

it("frames only a Cloudflare live-view link from a handoff card", async () => {
  const { liveViewUrl } = await import("../../../web/src/api/live-view.js");
  const url = "https://live.browser.run/ui/view?mode=tab&wss=live.browser.run/api/devtools/browser/s/page/t?jwt=abc.def";
  const card = (liveViewUrl: unknown, text = "") => ({ text, native: { method: "item/tool/requestUserInput", params: { questions: [{ id: "handoff", question: text }], handoff: { liveViewUrl } } } });
  expect(liveViewUrl(card(url))).toBe(url);
  // Only the structured field counts: a link in the card's text (what the Agent wrote) is never framed.
  const attacker = "https://live.browser.run/ui/view?mode=tab&wss=live.browser.run/api/devtools/browser/attacker";
  expect(liveViewUrl(card(url, `Agent 的说明：${attacker}`))).toBe(url);
  expect(liveViewUrl({ text: attacker, native: { method: "item/tool/requestUserInput", params: { questions: [{ id: "handoff", question: attacker }] } } })).toBeUndefined();
  expect(liveViewUrl({ text: attacker })).toBeUndefined();
  expect(liveViewUrl(card("https://live.browser.run.evil.example/ui/view?x=1"))).toBeUndefined();
  expect(liveViewUrl(card("http://live.browser.run/ui/view"))).toBeUndefined();
  // History keeps the card with its link redacted.
  expect(liveViewUrl(card("[私密链接，仅在卡片待处理时显示]"))).toBeUndefined();
  expect(liveViewUrl(undefined)).toBeUndefined();
});
