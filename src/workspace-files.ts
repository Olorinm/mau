import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { RouterError } from "@agent-router/server";

/** Why a file the owner may open on this computer has no preview here. */
export type PreviewReason = "too_large" | "not_text" | "missing" | "sensitive";

export type WorkspaceFile =
  | { content: string; revision: string; localPath?: string }
  | { content: string; readOnly: true; localPath: string }
  | { localPath: string; preview: null; reason: PreviewReason };

/** Only a local run may use another current root or fall back from a retired runtime. */
export function workspaceRuntime(run: string, bound: string, localRuntimes?: readonly string[]): string {
  if (localRuntimes) return localRuntimes.includes(run) ? run : bound;
  if (run !== bound) throw new RouterError("workspace_unavailable", 403);
  return bound;
}

const read = z.object({ content: z.string(), revision: z.string() });
const maxPreviewBytes = 1_000_000; // Host's UTF-8 file limit.
const outsideHost = (code?: string) => code === "workspace_path_outside_root" || code === "workspace_symlink_not_allowed";

function sensitive(path: string): boolean {
  const parts = path.split(sep);
  if (parts.some(part => /^(?:\.ssh|\.gnupg|\.aws|\.kube|\.password-store)$/i.test(part))) return true;
  const name = parts.at(-1)!;
  return /^(?:\.netrc|\.npmrc|\.pypirc|\.git-credentials|\.env.*|.*\.(?:env|pem|key|p8|p12|pfx))$/i.test(name) ||
    /^(?:id_(?:rsa|ed25519|dsa|ecdsa)(?:_sk)?(?:\..*)?|credentials(?:\..*)?|auth\.json|token(?:s?\.json)?)$/i.test(name) ||
    /\/(?:\.docker\/config\.json|\.config\/gh\/hosts\.yml)$/i.test(parts.join("/"));
}

/** Read only the checked regular file, even if a link changes or the file grows while we read it. */
async function localPreview(localPath: string): Promise<WorkspaceFile> {
  const none = (reason: PreviewReason) => ({ localPath, preview: null, reason });
  if (sensitive(localPath)) return none("sensitive");
  try {
    const target = await realpath(localPath);
    if (sensitive(target)) return none("sensitive");
    const before = await stat(target);
    if (!before.isFile()) return none("missing");
    await using handle = await open(target, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    const file = await handle.stat();
    if (!file.isFile() || file.dev !== before.dev || file.ino !== before.ino) return none("missing");
    if (file.size > maxPreviewBytes) return none("too_large");
    const chunks: Buffer[] = [];
    let size = 0;
    // end is inclusive: one extra byte detects growth past the limit.
    for await (const chunk of handle.createReadStream({ end: maxPreviewBytes, autoClose: false })) {
      size += chunk.length;
      if (size > maxPreviewBytes) return none("too_large");
      chunks.push(chunk);
    }
    const content = Buffer.concat(chunks).toString("utf8");
    if (/[\x00-\x08\x0e-\x1a\x1c-\x1f�]/.test(content)) return none("not_text");
    return { localPath, content, readOnly: true };
  } catch {
    return none("missing");
  }
}

/**
 * A file of a run's workspace. In a cloud sandbox the path must stay inside the workspace, name no hidden part and pass
 * Host's own checks, or the request is refused. Only native runs may preview files outside Host's workspace.
 * Only Host supplies revisions and accepts writes.
 */
export async function workspaceFile(options: {
  native: boolean;
  cwd: string;
  path: string;
  save?: { content: string; revision: string | null } | undefined;
  request(endpoint: string, body?: unknown): Promise<unknown>;
  endpoint: string;
}): Promise<WorkspaceFile> {
  const { native, cwd, path, save, request, endpoint } = options;
  if (path.includes("\0")) throw new RouterError("workspace_unavailable", 403);
  const localPath = native && isAbsolute(cwd)
    ? (path.startsWith("~/") ? join(homedir(), path.slice(2)) : resolve(cwd, path))
    : undefined;
  const file = localPath ? relative(cwd, localPath) : isAbsolute(path) ? relative(cwd, path) : path;
  const inside = !!file && file !== ".." && !file.startsWith(".." + sep) && !isAbsolute(file);
  const sandboxed = inside && !file.split(/[\\/]/).some(part => !part || part.startsWith("."));
  if (save) {
    if (!(localPath ? inside : sandboxed)) throw new RouterError("workspace_unavailable", 403);
    const written = await request(endpoint, { path: file, encoding: "utf8", content: save.content, expectedRevision: save.revision })
      .catch(error => {
        if (localPath && outsideHost(error?.code)) throw new RouterError("workspace_unavailable", 403);
        if (error?.code === "workspace_revision_conflict") throw new RouterError("workspace_revision_conflict", 409);
        throw error;
      });
    return { ...read.parse(written), ...(localPath ? { localPath } : {}) };
  }
  if (!localPath) {
    if (!sandboxed) throw new RouterError("workspace_unavailable", 403);
    const data = read.parse(await request(endpoint + "?encoding=utf8&path=" + encodeURIComponent(file)));
    if (/[\0�]/.test(data.content)) throw new RouterError("workspace_not_text", 415);
    return data;
  }
  const none = (reason: PreviewReason) => ({ localPath, preview: null, reason });
  if (!inside) return localPreview(localPath);
  const data = await request(endpoint + "?encoding=utf8&path=" + encodeURIComponent(file))
    .then(value => read.parse(value), (error: { status?: number; code?: string }) => {
      if (error?.code === "workspace_file_too_large") return "too_large" as const;
      if (error?.code === "runtime_not_found" || outsideHost(error?.code)) return null;
      if (error?.status === 404 || error?.code === "workspace_not_a_file") return "missing" as const;
      throw error;
    });
  if (!data) return localPreview(localPath);
  if (typeof data === "string") return none(data);
  if (/[\0�]/.test(data.content)) return none("not_text");
  return { ...data, localPath };
}
