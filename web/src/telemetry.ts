// The recorder owns no React state. Only typed semantic producers may supply strings.
type Value = string | number | boolean | undefined;
export type Fields = Record<string, Value>;
type Entry = Fields & { ev: string; ts: number; seq: number };
type Config = { boot: string; enabled: boolean; incident?: string };
declare global {
  interface Window {
    __mauRecording?: Config;
    __mauTelemetry?: { snapshot(): Entry[]; incidents(): Entry[] };
  }
}
export function ring<T>(size = 50) {
  const rows: T[] = [];
  let cursor = 0;
  return {
    push(item: T) { rows[cursor++ % size] = item; },
    values() { const i = cursor % size; return rows.slice(i).concat(rows.slice(0, i)); },
    clear() { cursor = rows.length = 0; },
  };
}
const history = ring<Entry>(), latest = ring<Entry>(51);
// Scrolling must not displace click context. Keep at most one small batch per flush.
const scrolls = ring<Entry>(32);
const buffer: Entry[] = [];
let seq = 0, boot = "", page = "", build = "", timer = 0;
let bridge: { postMessage(payload: object): void } | undefined;
export let recording = false;
const uuid = () => crypto.randomUUID?.() ?? "xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx".replace(/x/g,
  () => (crypto.getRandomValues(new Uint8Array(1))[0]! % 16).toString(16));
export let revision = 0;
export let navigationVersion = 0;
export const ms = (t: number) => Math.max(0, Math.round(t));
export const bucket = (n: number) => n === 0 ? "0" : n <= 20 ? "1-20" : n <= 100 ? "21-100" : n <= 500 ? "101-500" : "500+";
const credential = /^(?:[a-f0-9]{48,}|sk-|gh[pousr]_|Bearer )/i;
export function partner(agent?: string, name?: string) {
  return {
    agent: agent && /^[\w-]{1,80}$/.test(agent) && !credential.test(agent) ? agent : undefined,
    agent_name: name && /^[\p{L}\p{M}\p{N} _.-]{1,64}$/u.test(name) && !credential.test(name) ? name : undefined,
  };
}
export function post(action: "telemetryAck" | "telemetryBatch", data: Fields) {
  if (!recording || !bridge) return;
  try { bridge.postMessage({ action, boot, page, ...data }); } catch { /* Detached web view. */ }
}
export function flush() {
  clearTimeout(timer);
  timer = 0;
  const batch = buffer.splice(0).concat(scrolls.values()).sort((a, b) => a.seq - b.seq);
  scrolls.clear();
  while (batch.length) post("telemetryBatch", { lines: batch.splice(0, 128).map(row => JSON.stringify(row)).join("\n") });
}
export function scrollRecord(event: "scroll_write" | "scroll_anomaly", fields: Fields) {
  if (!recording || !bridge) return;
  if (event === "scroll_anomaly") return enqueue(entry(event, fields));
  scrolls.push(entry(event, fields));
  if (!timer) timer = window.setTimeout(flush, 5000);
}
function enqueue(row: Entry) {
  if (!bridge) return;
  buffer.push(row);
  if (!timer) timer = window.setTimeout(flush, 5000);
  if (buffer.length >= 128) flush();
}
function entry(ev: string, data: Fields): Entry {
  return { ...data, v: 1, boot, page, build, ts: Date.now(), src: "web", seq: ++seq, ev };
}
export function record(ev: string, data: Fields = {}, contextOnly = false) {
  if (!recording) return;
  const row = entry(ev, data);
  history.push(row);
  if (!contextOnly) enqueue(row);
}
export function incident(ev: string, data: Fields, id?: string) {
  if (!recording) return;
  const incident = id ?? uuid();
  const rows = history.values();
  latest.clear();
  if (!id) {
    const event = entry(ev, { ...data, incident });
    history.push(event);
    latest.push(event);
    enqueue(event);
  }
  for (const row of rows) {
    const ctx = { ...row, seq: ++seq, original_seq: row.seq, incident, ctx: true };
    latest.push(ctx);
    enqueue(ctx);
  }
  flush();
}

type Route = "thread" | "subthread" | "dm" | "group" | "profile" | "settings" | "apps" | "other";
type Source = "roster_search" | "thread_link" | "roster" | "inline_card" | "header_parent" | "header_children" | "back" | "search" | "partner_link" | "other";
let route: Route = "other", routeKey = "", overlay: "settings" | "apps" | undefined;
let agentFields: Fields = {}, entered = 0, side = "", sideStart = 0;
let intent: { source: Source; at: number; ix?: number | undefined } | undefined;
export function navigating(source: Source, ix?: number) {
  if (recording) intent = { source, at: performance.now(), ix };
}
function switched() {
  if (!recording) return;
  navigationVersion++;
  revision++;
  const now = performance.now(), current = intent && now - intent.at < 5000 ? intent : undefined;
  record("nav_switch", { ...(overlay ? {} : agentFields), dest: overlay ?? route, source: current?.source ?? "other",
    ix: current?.ix, prev_dwell_ms: entered ? ms(now - entered) : 0 });
  entered = now;
  intent = undefined;
}
export function screen(dest: Route, key: string, agent?: string, name?: string) {
  const changed = route !== dest || routeKey !== key;
  route = dest;
  routeKey = key;
  const thread = key.split(":").at(-1);
  agentFields = { ...partner(agent, name), thread: thread && /^ps-[a-f0-9]{32}$/.test(thread) ? thread : undefined };
  if (changed && !overlay) switched();
}
export function panel(next: typeof overlay) {
  if (overlay === next) return;
  overlay = next;
  switched();
}
export function sideView(kind = "") {
  if (side === kind) return;
  const now = performance.now();
  if (side) feature("side_view_close", { kind: side, dwell_ms: ms(now - sideStart) });
  side = kind;
  sideStart = now;
  if (side) feature("side_view_open", { kind });
}
export function feature(action: string, data: Fields = {}) {
  if (!recording) return;
  revision++;
  record("feature_action", { action, ...data });
}
export function message(length: number, attachments: number, is_steer: boolean, opening?: Fields, has_quote = false) {
  if (!recording) return;
  revision++;
  const chat_kind = opening || route === "subthread" ? "thread" : route;
  record("msg_send", { ...(opening ?? agentFields), chat_kind, len_bucket: bucket(length), attachments, has_quote, is_steer });
}
const codes = new Set(["unauthorized","forbidden","network_error","rate_limited","request_timeout","invalid_response",
  "request_failed","local_token_required","access_session_expired","unexpected_redirect","chat_not_found","turn_not_running"]);
export function apiFailure(status: number, code: string) {
  record("api_error", { status, code: codes.has(code) ? code : "other" });
}
let active: AbortController | undefined;
export function startRecorder(buildId: string, install: (signal: AbortSignal) => void) {
  const w = window as Window & { webkit?: { messageHandlers?: { mauNative?: typeof bridge } } };
  // Older desktop shells expose mauNative without the recorder handshake.
  bridge = w.__mauRecording ? w.webkit?.messageHandlers?.mauNative : undefined;
  page = uuid();
  boot = w.__mauRecording?.boot ?? page;
  build = /^[\w-]{1,12}$/.test(buildId.slice(0,12)) ? buildId.slice(0,12) : "dev";
  w.__mauTelemetry = { snapshot: () => history.values().map(row => ({...row})), incidents: () => latest.values().map(row => ({...row})) };
  const configure = ({ enabled, incident: mark }: Config) => {
    if (enabled !== recording) {
      recording = enabled;
      active?.abort();
      clearTimeout(timer);
      timer = entered = 0;
      intent = undefined;
      buffer.length = 0;
      latest.clear();
      history.clear();
      scrolls.clear();
      if (enabled) {
        active = new AbortController();
        install(active.signal);
        if (routeKey) switched();
      }
    }
    if (enabled && mark && /^[a-f0-9-]{36}$/i.test(mark)) incident("native", {}, mark);
  };
  w.addEventListener("mau:recording", e => {
    const config = (e as CustomEvent<Config>).detail;
    if (config?.boot === boot && typeof config.enabled === "boolean") configure(config);
  }, { passive: true });
  configure(w.__mauRecording ?? { boot, enabled: true });
}
