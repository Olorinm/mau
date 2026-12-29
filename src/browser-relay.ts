import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import { z } from "zod";
import { browserToolName } from "./connected-apps.js";

/** The Agent's own sandbox, as seen by Mau. Never handed to the model; paths are checked inside the sandbox. */
export interface SandboxFiles {
  /** The runtime's working directory; uploads and downloads stay below it. */
  directory: string;
  /** Parent directory for private download staging (defaults to /run for root, the temporary directory otherwise). */
  stageDirectory?: string;
  exec(argv: string[], options?: { maxStdoutBytes?: number }): Promise<{ exitCode: number | null; stdout: string }>;
  readFile(path: string): Promise<Uint8Array>;
  writeFile(path: string, data: Uint8Array): Promise<void>;
}
export const MAX_RELAY_BYTES = 10 * 1024 * 1024;
const MAX_IMAGE_BASE64 = 8_000_000;
/** Tool results carry images to the native Host as separate content items, never as text. */
export const IMAGE_ITEMS = "mau:images";
export class RelayError extends Error {}
const base64 = z.string().max(Math.ceil(MAX_RELAY_BYTES / 3) * 4 + 4).regex(/^[A-Za-z0-9+/]*={0,2}$/);
const fileResult = z.object({ name: z.string().max(1024), mediaType: z.string().max(200), size: z.number().int().min(0), contentBase64: base64 }).passthrough();
const commandResult = z.object({ files: z.array(fileResult).max(10).optional() }).passthrough();
const handoffResult = z.object({ handoffId: z.string().min(1).max(200).regex(/^[A-Za-z0-9_.:-]+$/), liveViewUrl: z.url().max(16_384),
  expiresAt: z.iso.datetime({ offset: true }).nullable(), instructions: z.string().max(500).optional(),
  pageHost: z.string().min(1).max(300).regex(/^[A-Za-z0-9.\-:[\]]+$/).optional() }).passthrough();
/**
 * The Agent's note on a handoff card is untrusted text next to a link that controls the browser: it keeps no link of
 * its own (a scheme, `//host`, `www.` or the live-view host) and stays on one line.
 */
export const LINK_REMOVED = "[链接已移除]";
export const handoffNote = (text: string) => text
  .replace(/(?:[a-z][a-z0-9+.-]*:\/\/|\/\/|www\.|live\.browser\.run)[^\s<>"'）)\]]*/gi, LINK_REMOVED).replace(/\s+/g, " ").trim();
/**
 * The connector refused a command because the owner has new sites ask first and this site is neither always allowed
 * nor allowed for the task. `site` and `command` are the connector's, shown to the owner as given.
 */
export const siteRequired = z.object({ status: z.literal("failed"), error: z.literal("browser_site_permission_required"),
  detail: z.object({ site: z.string().min(1).max(300).regex(/^[a-z0-9.\-:[\]]+$/), command: z.string().min(1).max(1200) }).passthrough() }).passthrough();
export const SITE_CHOICES = { task: "此任务内允许", always: "始终允许", deny: "拒绝" } as const;
/** The owner's card for a site: its host, then the whole command as literal text, and the three choices. */
export function siteCardInput(site: string, command: string) {
  const fence = "`".repeat(Math.max(3, ...Array.from(command.matchAll(/`+/g), run => run[0].length + 1)));
  return { questions: [{ id: "网站访问", question: `${site}\n${fence}\n${command}\n${fence}`, options: Object.values(SITE_CHOICES).map(label => ({ label })) }] };
}
export const siteAnswer = (result: unknown) =>
  z.object({ answers: z.object({ 网站访问: z.object({ answers: z.array(z.string()).min(1) }) }) }).safeParse(result).data?.answers.网站访问.answers[0];
export const siteDenied = (site: string, reason?: string) => ({ status: "failed", error: "browser_site_denied", site, ...(reason ? { reason } : {}),
  instruction: "The owner did not allow this site. Do not retry it, reach it another way or ask for permission in chat." });
/** Work that cannot ask the owner reaches always-allowed sites only. */
export const siteUnavailableHere = (site: string) => ({ status: "failed", error: "browser_site_not_allowed_here", site,
  message: "这个网站不在「始终允许」的列表里，而定时任务、伙伴消息这类任务无法向你询问，所以这里不能访问。",
  instruction: "The owner has new sites ask first and cannot be asked in this task. Do not retry here; tell the owner the site needs their permission in their own conversation, or that they can add it to the always-allowed sites there." });
/** What the model passes to the browser tools: agent-browser arguments and, from the shell command, its directory. */
const commandInput = z.object({ args: z.array(z.string()).min(1).max(100), cwd: z.string().max(4096).optional() }).strict();
type BrowserTool = "agent_browser_read" | "agent_browser_write" | "handoff_start" | "handoff_status" | "handoff_cancel";
const relayed: BrowserTool[] = ["agent_browser_read", "agent_browser_write", "handoff_start", "handoff_status", "handoff_cancel"];

export function browserTool(name: string, connections: string[]): { connection: string; tool: BrowserTool } | undefined {
  for (const connection of connections)
    for (const tool of relayed) if (name === browserToolName(connection, tool)) return { connection, tool };
  return undefined;
}
/** Any live-view address is for the owner only; strip it from everything the model can read. */
export function scrub(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(scrub);
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).filter(([key]) => key !== "liveViewUrl").map(([key, item]) => [key, scrub(item)]));
  return value;
}
const FILES_NOTE = " screenshot, pdf and download files are saved under browser_downloads/ in your working directory; the result gives their paths.";
/** Agent-facing catalog: uploads take workspace paths; file bytes never pass through the model. */
export function agentCatalog(result: unknown, connections: string[]) {
  const parsed = z.object({ status: z.literal("completed"), tools: z.array(z.record(z.string(), z.unknown())) }).passthrough().safeParse(result);
  if (!parsed.success) return result;
  return { ...parsed.data, tools: parsed.data.tools.map(tool => {
    const found = typeof tool.name === "string" ? browserTool(tool.name, connections) : undefined;
    if (found?.tool === "agent_browser_write") return { ...tool,
      description: "Send workspace files to the current site with agent-browser's upload command, e.g. args [\"upload\",\"@e3\",\"cv.pdf\"]. " +
        "File paths are relative to your working directory (max 10 MB in total); Mau reads them from your workspace and the owner approves the files and site.",
      inputSchema: { type: "object", properties: { args: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 100,
        description: "agent-browser arguments: upload <file input> <path...>" } }, required: ["args"], additionalProperties: false } };
    if (found?.tool === "agent_browser_read") return { ...tool, description: `${String(tool.description ?? "")}${FILES_NOTE}`, inputSchema: withoutTask(tool.inputSchema) };
    if (found?.tool === "handoff_start") return { ...tool, description: `${String(tool.description ?? "")} The owner receives the live view privately; you receive only the handoff ID and expiry.` };
    return tool;
  }) };
}
/** `task` is Mau's to set (the conversation whose site permissions apply), so the model is not offered it. */
function withoutTask(schema: unknown) {
  const parsed = z.object({ properties: z.record(z.string(), z.unknown()) }).passthrough().safeParse(schema);
  if (!parsed.success) return schema;
  const { task: _task, ...properties } = parsed.data.properties;
  return { ...parsed.data, properties };
}
const UPLOAD_ERRORS = new Set(["browser_upload_file_not_found", "browser_upload_path_outside_workspace", "browser_upload_not_a_file", "browser_upload_too_large"]);
/**
 * Reads one workspace file inside the sandbox: drops root privileges to the workspace owner, rejects symlinks on every
 * segment, opens with O_NOFOLLOW, verifies the opened fd stays beneath the workspace (via /proc/self/fd on Linux), and
 * streams the exact bytes from that fd so a symlink swap cannot escape the workspace or read root-only files.
 */
const READ_WORKSPACE_HELPER = `
const fs = require("node:fs"), path = require("node:path");
const { O_RDONLY, O_NOFOLLOW } = fs.constants;
const [workspace, relative, maxText] = process.argv.slice(1);
const maxBytes = Number(maxText);
const fail = (code) => { process.stdout.write(code); process.exit(1); };
let rootInfo;
try { rootInfo = fs.lstatSync(workspace); } catch { fail("browser_upload_path_outside_workspace"); }
if (!rootInfo.isDirectory()) fail("browser_upload_path_outside_workspace");
if (typeof process.getuid === "function" && process.getuid() === 0) {
  if (rootInfo.uid === 0) fail("browser_upload_path_outside_workspace");
  if (typeof process.setgroups === "function") process.setgroups([rootInfo.gid]);
  process.setgid(rootInfo.gid);
  process.setuid(rootInfo.uid);
}
let root;
try { root = fs.realpathSync(workspace); } catch { fail("browser_upload_path_outside_workspace"); }
const prefix = root === "/" ? "/" : root + "/";
let cur = root;
for (const part of relative.split("/")) {
  if (!part || part === "." || part === "..") fail("browser_upload_path_outside_workspace");
  cur = path.join(cur, part);
  let st;
  try { st = fs.lstatSync(cur); } catch (e) { fail(e && e.code === "ENOENT" ? "browser_upload_file_not_found" : "browser_upload_path_outside_workspace"); }
  if (st.isSymbolicLink()) fail("browser_upload_path_outside_workspace");
}
let fd;
try {
  fd = fs.openSync(cur, O_RDONLY | O_NOFOLLOW | fs.constants.O_NONBLOCK);
  const st = fs.fstatSync(fd);
  if (!st.isFile()) fail("browser_upload_not_a_file");
  if (!(st.size <= maxBytes)) fail("browser_upload_too_large");
  if (fs.existsSync("/proc/self/fd/" + fd)) {
    const opened = fs.realpathSync("/proc/self/fd/" + fd);
    if (!opened.startsWith(prefix)) fail("browser_upload_path_outside_workspace");
  } else {
    const resolved = fs.realpathSync(cur), check = fs.lstatSync(cur);
    if (!resolved.startsWith(prefix) || check.dev !== st.dev || check.ino !== st.ino) fail("browser_upload_path_outside_workspace");
  }
  const chunks = []; let total = 0;
  const buf = Buffer.allocUnsafe(65536);
  for (;;) {
    const n = fs.readSync(fd, buf, 0, buf.length, null);
    if (n === 0) break;
    total += n;
    if (total > maxBytes) fail("browser_upload_too_large");
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }
  process.stdout.write(Buffer.concat(chunks, total).toString("base64"));
} catch (e) {
  if (e && e.code === "ENOENT") fail("browser_upload_file_not_found");
  if (e && e.code === "ELOOP") fail("browser_upload_path_outside_workspace");
  if (e && e.code === "EISDIR") fail("browser_upload_not_a_file");
  fail("browser_upload_path_outside_workspace");
} finally { if (fd !== undefined) fs.closeSync(fd); }
`;
// The provider preserves an existing file's mode on replacement. Create it privately before sending any bytes.
const PREPARE_STAGE = `
const fs = require("node:fs"), path = require("node:path");
const parent = process.argv[1] || (process.getuid() === 0 ? "/run" : require("node:os").tmpdir());
const dir = fs.mkdtempSync(path.join(parent, "mau-relay-"));
const target = path.join(dir, "download");
try {
  fs.closeSync(fs.openSync(target, "wx", 0o600));
  process.stdout.write(target);
} catch (error) { fs.rmdirSync(dir); throw error; }
`;
/**
 * Moves a staged download into workspace/browser_downloads/: opens and unlinks the staged file before dropping
 * privileges to the workspace owner, then creates the destination with O_CREAT|O_EXCL|O_NOFOLLOW and verifies the
 * opened fd lies inside browser_downloads/ before writing any bytes.
 */
const WRITE_WORKSPACE_HELPER = `
const fs = require("node:fs"), path = require("node:path");
const { O_RDONLY, O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW } = fs.constants;
const [workspace, folderName, fileName, stagePath, maxText] = process.argv.slice(1);
const maxBytes = Number(maxText);
const fail = (code) => { process.stdout.write(code); process.exit(1); };
const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
let srcFd, folderFd, dstFd;
try {
  const stageDir = path.dirname(stagePath);
  const stageDirInfo = fs.lstatSync(stageDir);
  if (!stageDirInfo.isDirectory() || (isRoot && stageDirInfo.uid !== 0)) fail("browser_download_unwritable");
  if ((stageDirInfo.mode & 0o077) !== 0) fail("browser_download_unwritable");
  srcFd = fs.openSync(stagePath, O_RDONLY | O_NOFOLLOW);
  const srcInfo = fs.fstatSync(srcFd);
  if (!srcInfo.isFile() || (isRoot && srcInfo.uid !== 0) || srcInfo.size > maxBytes) fail("browser_download_unwritable");
  fs.unlinkSync(stagePath);
  fs.rmdirSync(stageDir);
  const rootInfo = fs.lstatSync(workspace);
  if (!rootInfo.isDirectory() || (isRoot && rootInfo.uid === 0)) fail("browser_download_unwritable");
  if (isRoot) {
    if (typeof process.setgroups === "function") process.setgroups([rootInfo.gid]);
    process.setgid(rootInfo.gid);
    process.setuid(rootInfo.uid);
  }
  const root = fs.realpathSync(workspace), folder = path.join(root, folderName);
  try {
    if (!fs.lstatSync(folder).isDirectory()) fail("browser_download_unwritable");
  } catch (e) {
    if (e && e.code === "ENOENT") fs.mkdirSync(folder, { mode: 0o755 });
    else fail("browser_download_unwritable");
  }
  if (fs.realpathSync(folder) !== folder) fail("browser_download_unwritable");
  const target = path.join(folder, fileName);
  folderFd = fs.openSync(folder, O_RDONLY | fs.constants.O_DIRECTORY | O_NOFOLLOW);
  const fdDirectory = "/proc/self/fd/" + folderFd;
  const pinned = process.platform === "linux";
  if (pinned && fs.realpathSync(fdDirectory) !== folder) fail("browser_download_unwritable");
  dstFd = fs.openSync(pinned ? path.join(fdDirectory, fileName) : target, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o644);
  if (fs.existsSync("/proc/self/fd/" + dstFd) && fs.realpathSync("/proc/self/fd/" + dstFd) !== target) {
    fail("browser_download_unwritable");
  }
  const buf = Buffer.allocUnsafe(65536); let total = 0;
  for (;;) {
    const n = fs.readSync(srcFd, buf, 0, buf.length, null);
    if (n === 0) break;
    total += n;
    if (total > maxBytes) fail("browser_download_too_large");
    let written = 0;
    while (written < n) written += fs.writeSync(dstFd, buf, written, n - written);
  }
  process.stdout.write(target);
} catch {
  try { fs.unlinkSync(stagePath); } catch {}
  fail("browser_download_unwritable");
} finally {
  if (dstFd !== undefined) fs.closeSync(dstFd);
  if (folderFd !== undefined) fs.closeSync(folderFd);
  if (srcFd !== undefined) fs.closeSync(srcFd);
}
`;
/** A workspace path, relative to the shell's directory when the command gave one, as a path below the working directory. */
function workspacePath(files: SandboxFiles, path: string, cwd: string | undefined) {
  let relative = path;
  if (cwd !== undefined || posix.isAbsolute(path)) {
    if (cwd !== undefined && !posix.isAbsolute(cwd)) throw new RelayError("browser_upload_path_invalid");
    relative = posix.relative(files.directory, posix.resolve(cwd ?? files.directory, path));
    if (!relative || relative.startsWith("../") || relative === ".." || posix.isAbsolute(relative)) throw new RelayError("browser_upload_path_outside_workspace");
  }
  // A literal relative path: no empty, "." or ".." segment, backslash or control character.
  if (!relative || /[\\\u0000-\u001f\u007f]/.test(relative) || relative.split("/").some(part => !part || part === "." || part === ".."))
    throw new RelayError("browser_upload_path_invalid");
  return relative;
}
/** The bare MIME type a browser file input receives for an uploaded file, from its extension. */
const MEDIA_TYPES: Record<string, string> = {
  txt: "text/plain", md: "text/markdown", html: "text/html", css: "text/css", csv: "text/csv", js: "text/javascript",
  json: "application/json", xml: "application/xml", yaml: "text/yaml", yml: "text/yaml",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif",
  svg: "image/svg+xml", bmp: "image/bmp", ico: "image/x-icon", tif: "image/tiff", tiff: "image/tiff",
  mp4: "video/mp4", m4v: "video/mp4", mov: "video/quicktime", webm: "video/webm", mkv: "video/x-matroska",
  mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", m4a: "audio/mp4", flac: "audio/flac", aac: "audio/aac",
  pdf: "application/pdf", zip: "application/zip", gz: "application/gzip",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};
function mediaType(name: string) {
  return MEDIA_TYPES[posix.extname(name).slice(1).toLowerCase()] ?? "application/octet-stream";
}
async function readFile(files: SandboxFiles, relative: string) {
  const result = await files.exec(["node", "-e", READ_WORKSPACE_HELPER, "--", files.directory, relative, String(MAX_RELAY_BYTES)],
    { maxStdoutBytes: 4 * Math.ceil(MAX_RELAY_BYTES / 3) });
  if (result.exitCode !== 0) {
    const code = result.stdout.trim();
    throw new RelayError(UPLOAD_ERRORS.has(code) ? code : "browser_upload_file_not_found");
  }
  const bytes = Buffer.from(result.stdout, "base64");
  if (bytes.length > MAX_RELAY_BYTES) throw new RelayError("browser_upload_too_large");
  return bytes;
}
/**
 * Turns the model's browser arguments into the connector's input. For `upload` Mau reads each named workspace file,
 * passes it by name with its bytes, and adds the current page's origin (read from the browser) as the approved site.
 */
export async function prepareBrowser(tool: BrowserTool, args: Record<string, unknown>, files: (() => Promise<SandboxFiles>) | undefined,
  currentUrl: () => Promise<string | undefined>): Promise<Record<string, unknown>> {
  if (tool !== "agent_browser_read" && tool !== "agent_browser_write") return args;
  const parsed = commandInput.safeParse(args);
  if (!parsed.success) {
    if (tool === "agent_browser_write") throw new RelayError("browser_upload_path_required");
    // `task` names the conversation whose site permissions apply; only Mau sets it.
    const { task: _task, ...rest } = args;
    return rest;
  }
  if (tool === "agent_browser_read") return { args: parsed.data.args };
  if (!files) throw new RelayError("browser_workspace_unavailable");
  const sandbox = await files();
  // upload <selector> <path...>; the only flag agent-browser accepts here is --json.
  const positions = parsed.data.args.flatMap((arg, index) => arg.startsWith("-") ? [] : [index]);
  if (parsed.data.args[positions[0]!] !== "upload" || positions.length < 3) throw new RelayError("browser_upload_path_required");
  const rewritten = [...parsed.data.args], uploads: Array<{ name: string; mediaType: string; contentBase64: string }> = [];
  let total = 0;
  for (const index of positions.slice(2)) {
    const relative = workspacePath(sandbox, rewritten[index]!, parsed.data.cwd);
    const bytes = await readFile(sandbox, relative), name = posix.basename(relative);
    total += bytes.length;
    if (total > MAX_RELAY_BYTES) throw new RelayError("browser_upload_too_large");
    if (uploads.some(file => file.name === name)) throw new RelayError("browser_upload_duplicate_name");
    uploads.push({ name, mediaType: mediaType(name), contentBase64: Buffer.from(bytes).toString("base64") });
    rewritten[index] = name;
  }
  let site: string | undefined;
  try { site = new URL((await currentUrl()) ?? "").origin; } catch { site = undefined; }
  if (!site || site === "null") throw new RelayError("browser_current_page_unavailable");
  return { args: rewritten, site, files: uploads };
}
const safeName = (name: string) => {
  const cleaned = posix.basename(name.replaceAll("\\", "/")).replace(/[\u0000-\u001f\u007f/]/g, "_").replace(/^\.+/, "").slice(-120);
  return cleaned || "download";
};
async function saveFile(files: SandboxFiles, result: z.infer<typeof fileResult>) {
  const bytes = Buffer.from(result.contentBase64, "base64");
  if (bytes.length > MAX_RELAY_BYTES) throw new RelayError("browser_download_too_large");
  return saveWorkspaceFile(files, result, bytes, "browser_downloads");
}
export async function saveWorkspaceFile(files: SandboxFiles, result: { name:string; mediaType:string }, bytes:Buffer,
  directory: "mail_downloads" | "browser_downloads") {
  const file = `${randomUUID().slice(0, 8)}-${safeName(result.name)}`;
  const prepared = await files.exec(["node", "-e", PREPARE_STAGE, "--", files.stageDirectory ?? ""]);
  const stagePath = prepared.stdout.trim();
  if (prepared.exitCode !== 0 || !posix.isAbsolute(stagePath) || posix.basename(stagePath) !== "download")
    throw new RelayError("browser_download_unwritable");
  try {
    await files.writeFile(stagePath, bytes);
    const moved = await files.exec(["node", "-e", WRITE_WORKSPACE_HELPER, "--", files.directory, directory, file, stagePath, String(bytes.length)]);
    if (moved.exitCode !== 0 || !moved.stdout.trim()) throw new RelayError("browser_download_unwritable");
    return { path: moved.stdout.trim(), name: safeName(result.name), mediaType: result.mediaType, size: bytes.length };
  } catch {
    const cleanup = "const fs=require('node:fs'); fs.rmSync(process.argv[1],{force:true}); try { fs.rmdirSync(require('node:path').dirname(process.argv[1])); } catch(e) { if(e.code!=='ENOENT') throw e; }";
    await files.exec(["node", "-e", cleanup, "--", stagePath]).catch(() => {});
    throw new RelayError("browser_download_unwritable");
  }
}
export interface Handoff { connection: string; handoffId: string; liveViewUrl: string; expiresAt: string | null; instructions?: string; pageHost?: string; runId: string; callId: string; status: "open" | "closed"; }
/**
 * The owner's card for an open handoff. `handoff` is the structured part a console reads the link from; the question
 * is for text channels, with the link on its own labelled line ahead of the Agent's note.
 */
export function handoffCardInput(handoff: Pick<Handoff, "liveViewUrl" | "expiresAt" | "instructions" | "pageHost">, cancel: string) {
  const note = handoffNote(handoff.instructions ?? "");
  const question = [handoff.expiresAt ? `浏览器已交给你接管（${handoff.expiresAt} 前有效）。` : "浏览器已交给你接管。", "私密接管链接（仅限本人操作，不要转发）：", handoff.liveViewUrl,
    ...(handoff.pageHost ? [`当前页面：${handoff.pageHost}`] : []), ...(note ? [`Agent 的说明：${note}`] : []),
    "完成后点页面里的 Done（无法完成点 Failed），也可以回到对话告诉 Agent。"].join("\n");
  return { questions: [{ id: "handoff", question, options: [{ label: cancel }] }],
    handoff: { liveViewUrl: handoff.liveViewUrl, ...(handoff.pageHost ? { pageHost: handoff.pageHost } : {}) } };
}
/** Translate a browser result for the model. Returns the model-facing value and, for screenshots, image items. */
export async function finishBrowser(tool: BrowserTool, outcome: unknown, files: (() => Promise<SandboxFiles>) | undefined,
  openHandoff: (handoff: Omit<Handoff, "runId" | "callId" | "status" | "connection">) => void): Promise<unknown> {
  const envelope = z.object({ status: z.literal("completed"), result: z.unknown() }).passthrough().safeParse(outcome);
  if (!envelope.success) return scrub(outcome);
  if (tool === "agent_browser_read") {
    const result = commandResult.safeParse(envelope.data.result);
    if (!result.success) return { status: "failed", error: "browser_result_invalid" };
    if (!result.data.files?.length) return scrub(outcome);
    if (!files) return { status: "failed", error: "browser_workspace_unavailable" };
    const sandbox = await files(), saved = [], images: string[] = [];
    for (const file of result.data.files) {
      saved.push(await saveFile(sandbox, file));
      if (["image/png", "image/jpeg", "image/webp"].includes(file.mediaType) && file.contentBase64.length <= MAX_IMAGE_BASE64)
        images.push(`data:${file.mediaType};base64,${file.contentBase64}`);
    }
    return { ...envelope.data, result: { ...result.data, files: saved }, ...(images.length ? { [IMAGE_ITEMS]: images } : {}) };
  }
  if (tool === "handoff_start" || tool === "handoff_status" && handoffResult.safeParse(envelope.data.result).success) {
    const result = handoffResult.safeParse(envelope.data.result);
    if (!result.success) return { status: "failed", error: "browser_result_invalid" };
    const note = handoffNote(result.data.instructions ?? "");
    openHandoff({ handoffId: result.data.handoffId, liveViewUrl: result.data.liveViewUrl, expiresAt: result.data.expiresAt,
      ...(note ? { instructions: note } : {}), ...(result.data.pageHost ? { pageHost: result.data.pageHost } : {}) });
    return { ...envelope.data, result: { handoffId: result.data.handoffId, expiresAt: result.data.expiresAt,
      instruction: "The owner received a private live view and can take over the browser. Wait for them, then check the page state again." } };
  }
  return scrub(outcome);
}
