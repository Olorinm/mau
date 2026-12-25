import { isAbsolute, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { RouterError } from "@agent-router/server";

/** Why a file the owner may open on this computer has no preview here. */
export type PreviewReason = "too_large" | "not_text" | "missing" | "outside";

export type WorkspaceFile =
  | { content: string; revision: string; localPath?: string }
  | { localPath: string; preview: null; reason: PreviewReason };

/** Only a local run may use another current root or fall back from a retired runtime. */
export function workspaceRuntime(run: string, bound: string, localRuntimes?: readonly string[]): string {
  if (localRuntimes) return localRuntimes.includes(run) ? run : bound;
  if (run !== bound) throw new RouterError("workspace_unavailable", 403);
  return bound;
}

const read = z.object({ content: z.string(), revision: z.string() });

/**
 * A file of a run's workspace. In a cloud sandbox the path must stay inside the workspace, name no hidden part and pass
 * Host's own checks, or the request is refused. On the owner's computer the path is the owner's: any file a run names
 * is theirs to open with the system, so its absolute path is always given, and a file Host will not show is described
 * by why it has no preview. Writing goes through Host's checks in either case.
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
  const localPath = native && isAbsolute(cwd) ? resolve(cwd, path) : undefined;
  const file = localPath ? relative(cwd, localPath) : isAbsolute(path) ? relative(cwd, path) : path;
  const inside = !!file && file !== ".." && !file.startsWith(".." + sep) && !isAbsolute(file);
  const sandboxed = inside && !file.split(/[\\/]/).some(part => !part || part.startsWith("."));
  if (save) {
    if (!(localPath ? inside : sandboxed)) throw new RouterError("workspace_unavailable", 403);
    const written = await request(endpoint, { path: file, encoding: "utf8", content: save.content, expectedRevision: save.revision })
      .catch(error => {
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
  // Host shows only files inside the workspace, never through a link: anything else is opened with the system.
  if (!inside) return none("outside");
  const data = await request(endpoint + "?encoding=utf8&path=" + encodeURIComponent(file))
    .then(value => read.parse(value), (error: { status?: number; code?: string }) => {
      if (error?.code === "workspace_file_too_large") return "too_large" as const;
      if (error?.code === "runtime_not_found") return "outside" as const;
      if (error?.status === 404 || error?.code === "workspace_not_a_file") return "missing" as const;
      if (error?.code === "workspace_path_outside_root" || error?.code === "workspace_symlink_not_allowed") return "outside" as const;
      throw error;
    });
  if (typeof data === "string") return none(data);
  if (/[\0�]/.test(data.content)) return none("not_text");
  return { ...data, localPath };
}
