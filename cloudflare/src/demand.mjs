// Explicit opt-in. A hard stop always takes precedence over traffic and schedules.
export function idleWindow(value) {
  if (value === undefined || value === "") return 0;
  if (!/^[1-9]\d*$/.test(value) || Number(value) > 1440) throw Error("invalid_idle_minutes");
  return Number(value) * 60000;
}

// A tab left open, the device reconnect loop and the hourly monitor must not rent a container.
export function traffic(request) {
  const path = new URL(request.url).pathname;
  if (path === "/health/live") return "health";
  if (path === "/_mau/feishu-events") return "event";
  // Router authenticates pairing and reconnects itself. Neither should wake a sleeping server.
  if (path === "/_agent-router/v1/host-links/enroll" || path === "/_agent-router/v1/host-links/socket") return "passive";
  if (request.method === "OPTIONS" || request.method === "HEAD" ||
      request.headers.get("Upgrade") || path.endsWith("/socket-tickets") ||
      path.endsWith("/socket") || path.startsWith("/assets/")) return "passive";
  if (request.method === "GET") {
    if (path === "/" || request.headers.get("Sec-Fetch-Mode") === "navigate") return "read";
    if (request.headers.get("X-Mau-Wake") === "1" ||
        (!request.headers.has("Sec-Fetch-Mode") && request.headers.has("Authorization") &&
         /^\/(?:_agent-router|_mau)\/v1\//.test(path))) return "read";
    return "passive";
  }
  return /^\/(?:_agent-router|_mau)\/v1\//.test(path) ? "change" : "passive";
}

export function schedule(now, due, until, queued, running, flush, retry) {
  const times = [];
  if (running || until > now) times.push(now + 60000);
  if (queued) times.push(now + 5000);
  if (due) times.push(Math.max(due, now + 5000));
  if (flush) times.push(now + 60000);
  if (retry) times.push(now + 5000);
  return times.length ? Math.min(...times) : null;
}

export function needsStart(now, due, until, queued) {
  return queued || until > now || (due > 0 && due <= now);
}

export function maySleep(now, until, activeRequests, queued, activity) {
  return !activeRequests && !queued && now >= until && activity?.busy === false &&
    Number.isSafeInteger(activity.next) && (activity.next === 0 || activity.next > now + 60000);
}

export const EVENT_PATH = "/_mau/feishu-events";
const encoder = new TextEncoder();
export const supported = new Set(["im.message.receive_v1", "card.action.trigger",
  "im.message.reaction.created_v1", "im.message.reaction.deleted_v1", "drive.notice.comment_add_v1"]);

// Only encrypted callbacks from the configured application. Verification and URL
// challenges happen at the edge, before any wake or persistent write.
export async function eventEnvelope(request, env, now = Date.now()) {
  const key = env.FEISHU_ENCRYPT_KEY, token = env.FEISHU_VERIFICATION_TOKEN, app = env.FEISHU_APP_ID;
  if (request.method !== "POST" || !key || !token || !app) throw Error("disabled");
  const stamp = request.headers.get("X-Lark-Request-Timestamp");
  const nonce = request.headers.get("X-Lark-Request-Nonce");
  const signature = request.headers.get("X-Lark-Signature");
  const length = Number(request.headers.get("Content-Length"));
  if (!Number.isSafeInteger(length) || length <= 0 || length > 512 * 1024) throw Error("size");
  const raw = await request.text();
  if (encoder.encode(raw).length !== length) throw Error("size");
  const {encrypt} = JSON.parse(raw);
  if (typeof encrypt !== "string") throw Error("envelope");
  const hash = data => crypto.subtle.digest("SHA-256",encoder.encode(data));
  const bytes = Uint8Array.from(atob(encrypt), c => c.charCodeAt(0));
  const aes = await crypto.subtle.importKey("raw", await hash(key), "AES-CBC", false, ["decrypt"]);
  const data = await crypto.subtle.decrypt({ name:"AES-CBC", iv:bytes.slice(0,16) }, aes, bytes.slice(16));
  const body = JSON.parse(new TextDecoder().decode(data));
  if (body.type === "url_verification" && body.token === token && typeof body.challenge === "string")
    return {challenge:body.challenge};
  if (!/^\d{10}$/.test(stamp ?? "") || Math.abs(now - Number(stamp)*1000)>300000 ||
      !nonce || !/^[0-9a-f]{64}$/.test(signature ?? "")) throw Error("stale");
  const digest = new Uint8Array(await hash(stamp+nonce+key+raw));
  let diff = 0;
  for (let i=0;i<digest.length;i++) diff |= digest[i] ^ parseInt(signature.slice(i*2,i*2+2),16);
  const h = body.header;
  if (diff || h?.app_id !== app || h.token !== token || !/^[a-zA-Z0-9_-]{1,128}$/.test(h.event_id ?? "") ||
      !supported.has(h.event_type) || !body.event || typeof body.event !== "object") throw Error("refused");
  return {id:h.event_id, payload: JSON.stringify({app, type:h.event_type, event:body.event})};
}
