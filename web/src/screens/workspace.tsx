import { createContext, useState } from "react";
import { ApiError } from "../api/http";
import { useQueryClient, useQuery, useMutation } from "@tanstack/react-query";
import { FileEditor } from "@olorinm/agent-ui/pages";
import { TextButton, ProductIcon } from "@olorinm/agent-ui/app";
import { mauApi } from "../api/client";
import { useI18n } from "../i18n";
import { nativeBridge } from "./resource-open";
import { DocumentPanel } from "./side-views";

export type WorkspaceTarget = { kind: "workspace"; agentId: string; runId: string; path: string };
export const OpenWorkspace = createContext<((target: WorkspaceTarget) => void) | undefined>(undefined);

export function WorkspaceSideView({ target, token, close }: { target: WorkspaceTarget; token: string; close(): void }) {
  const { agentId, runId, path } = target;
  const zh = useI18n().language === "zh-CN";
  const [draft, edit] = useState<string>();
  const queries = useQueryClient(), queryKey = ["workspace", agentId, runId, path];
  const file = useQuery({
    queryKey,
    retry: false,
    gcTime: 0,
    staleTime: Infinity,
    queryFn: () => mauApi(token).workspace(agentId, runId, path),
  });
  const save = useMutation({
    mutationFn: async ({content, mode}: {content: string; mode?: "reload" | "overwrite"}) => {
      const api = mauApi(token);
      const latest = mode ? await api.workspace(agentId, runId, path) : file.data!;
      // Even an explicit overwrite is conditional on the version read just now.
      return mode === "reload" ? latest : api.workspace(agentId, runId, path, { content, revision: latest.revision });
    },
    onSuccess: (result, {content}) => {
      queries.setQueryData(queryKey, result);
      edit(current => current === content ? undefined : current);
    },
  });
  const conflict = save.error instanceof ApiError && save.error.code === "workspace_revision_conflict";
  const bridge = nativeBridge();
  const localPath = file.data?.localPath;
  const openLabel = zh ? "用系统默认程序打开" : "Open with default app";
  const revealLabel = zh ? "在 Finder 中显示" : "Reveal in Finder";
  const format = path.split(".").at(-1)?.toLowerCase() ?? "text";
  return (
    <DocumentPanel workspace title={path.split("/").at(-1) || path} titleHint={path} onClose={close}
      save={{
        dirty: !!file.data && draft !== undefined && draft !== file.data.content,
        pending: save.isPending,
        submit: () => { if (draft !== undefined) save.mutate({content: draft}); },
      }}
      actions={bridge && localPath ? <>
        <button type="button" className="mau-side-action" title={openLabel} aria-label={openLabel}
          onClick={() => bridge.postMessage({ action: "openPath", path: localPath })}>
          <ProductIcon name="external" size={16} />
        </button>
        <button type="button" className="mau-side-action" title={revealLabel} aria-label={revealLabel}
          onClick={() => bridge.postMessage({ action: "revealPath", path: localPath })}>
          <ProductIcon name="folderOpen" size={16} />
        </button>
      </> : null}>
      {file.isPending ? (
        <p className="mau-muted" role="status">{zh ? "正在加载…" : "Loading…"}</p>
      ) : file.isError ? (
        <p className="mau-error" role="alert">{zh ? "无法打开此工作区文件" : "Workspace file unavailable"}</p>
      ) : (
        <FileEditor value={draft ?? file.data.content} format={format === "md" ? "markdown" : format} onChange={edit} />
      )}
      {save.isError && <div className="mau-error" role="alert">{conflict && draft !== undefined ? <>
        {zh ? "文件已变更。重新加载会放弃本次草稿。" : "File changed. Reloading discards your draft."}
        <TextButton onClick={() => save.mutate({ content: draft, mode: "reload" })}>{zh ? "重新加载" : "Reload"}</TextButton>
        <TextButton tone="danger" onClick={() => save.mutate({ content: draft, mode: "overwrite" })}>{zh ? "覆盖保存" : "Overwrite"}</TextButton>
      </> : zh ? "保存失败，草稿已保留，请重试" : "Save failed. Draft kept. Try again."}</div>}
    </DocumentPanel>
  );
}
