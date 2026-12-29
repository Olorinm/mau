import { createReadStream } from "node:fs";
import { open } from "node:fs/promises";
import { extname } from "node:path";
import { z } from "zod";
import { ATTACHMENT_LIMITS, OutboundBlockedError, type FileSnapshot } from "@agent-router/server";

const mime: Record<string, string> = {
  ".txt": "text/plain",
  ".csv": "text/csv",
  ".md": "text/markdown",
  ".json": "application/json",
  ".html": "text/html",
  ".htm": "text/html",
  ".js": "text/javascript",
  ".ts": "text/typescript",
  ".css": "text/css",
  ".patch": "text/x-patch",
  ".diff": "text/x-diff",
  ".py": "text/x-python",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".pdf": "application/pdf",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".zip": "application/zip",
};
export const fileType = (path: string) => mime[extname(path).toLowerCase()] ?? "application/octet-stream";

// Require agreement between the configured extension, declared MIME and content signature.
// A binary permission intentionally permits unscanned data of that format.
const signature: Record<string, (b: Buffer) => boolean> = {
  "image/png": (b) => b.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")),
  "image/jpeg": (b) => b[0] === 255 && b[1] === 216 && b[2] === 255,
  "image/gif": (b) => /^GIF8[79]a/.test(b.toString("latin1")),
  "image/webp": (b) => b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP",
  "video/mp4": (b) => b.toString("latin1", 4, 8) === "ftyp" && b.readUInt32BE(0) >= 12,
  "video/quicktime": (b) => ["ftyp", "moov", "mdat"].includes(b.toString("latin1", 4, 8)),
  "video/webm": (b) => b.subarray(0, 4).toString("hex") === "1a45dfa3",
  "application/pdf": (b) => b.toString("latin1", 0, 5) === "%PDF-",
  "application/zip": (b) => ["504b0304", "504b0506"].includes(b.subarray(0, 4).toString("hex")),
  "audio/wav": (b) => b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WAVE",
  "audio/mpeg": (b) => b.toString("latin1", 0, 3) === "ID3" || (b[0] === 255 && (b[1]! & 224) === 224),
};
export const fileRule = z.strictObject({
  send: z.boolean().default(false),
  receive: z.boolean().default(false),
  binary: z
    .array(
      z
        .strictObject({ mime: z.string(), extension: z.string().regex(/^\.[a-z0-9]{1,12}$/) })
        .refine((pair) => !!signature[pair.mime] && mime[pair.extension] === pair.mime),
    )
    .max(32)
    .default([]),
  textBytes: z
    .number()
    .int()
    .min(1)
    .max(ATTACHMENT_LIMITS.uploadBytes)
    .default(16 * 1024 ** 2),
  scanTimeoutMs: z.number().int().min(100).max(120000).default(30000),
});
export type FileRule = z.infer<typeof fileRule>;

// The owner can edit transfer permissions only. Guard selection, scan limits and scripts stay in trusted configuration.
export const filePermissions = fileRule.pick({ send: true, receive: true, binary: true });
export const filePermissionPatch = z.strictObject({
  receive: z.boolean().optional(),
  send: z.boolean().optional(),
  binary: z.array(z.string().regex(/^\.[a-z0-9]{1,12}$/)).max(32).optional(),
}).refine(change => change.send !== undefined || change.receive !== undefined)
  .refine(change => !change.binary || change.send === true);

export const closedFiles = fileRule.parse({});
export const blockFile = (rule: string): never => {
  throw new OutboundBlockedError("policy_block", rule);
};
export function fileCapabilities(policy = closedFiles, online = false, guarded = false) {
  const send = online && policy.send;
  return {
    send,
    receive: online && policy.receive,
    text: send,
    scanText: send && guarded,
    binary: send ? policy.binary : [],
    maxFileBytes: ATTACHMENT_LIMITS.uploadBytes,
    maxMessageBytes: ATTACHMENT_LIMITS.messageBytes,
    maxFiles: ATTACHMENT_LIMITS.perMessage,
    textBytes: guarded ? policy.textBytes : ATTACHMENT_LIMITS.uploadBytes,
  };
}

/** Format permissions apply even when no content guard is installed. */
export async function classifyFile(
  file: FileSnapshot,
  limits: ReturnType<typeof fileCapabilities>,
  signal?: AbortSignal,
): Promise<"text" | "binary"> {
  const ext = extname(file.name).toLowerCase();
  const binary = signature[file.contentType];
  if (binary || signature[fileType(file.name)]) {
    if (!binary || !limits.binary.some((item) => item.extension === ext && item.mime === file.contentType))
      return blockFile("file_binary_denied");
    const fd = await open(file.path, "r");
    try {
      const { bytesRead, buffer } = await fd.read(Buffer.alloc(32), 0, 32, 0);
      if (!binary(buffer.subarray(0, bytesRead))) return blockFile("file_type_mismatch");
    } finally {
      await fd.close();
    }
    return "binary";
  }
  if (limits.scanText && file.size > limits.textBytes) return blockFile("file_text_scan_limit");
  const utf8 = new TextDecoder("utf8", { fatal: true });
  try {
    for await (const chunk of createReadStream(file.path, { signal })) {
      if (chunk.includes(0)) return blockFile("file_binary_denied");
      utf8.decode(chunk, { stream: true });
    }
    utf8.decode();
  } catch (e) {
    if (e instanceof TypeError) return blockFile("file_binary_denied");
    throw e;
  }
  return "text";
}
