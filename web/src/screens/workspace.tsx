import { createContext, useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { FileEditor } from "@olorinm/agent-ui/pages";
import { ProductIcon } from "@olorinm/agent-ui/app";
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
  const file = useQuery({
    queryKey: ["workspace", agentId, runId, path],
    retry: false,
    gcTime: 0,
    staleTime: Infinity,
    queryFn: () => mauApi(token).workspace(agentId, runId, path),
  });
  const save = useMutation({
    mutationFn: async (content: string) =>
      mauApi(token).workspace(agentId, runId, path, { content, revision: file.data!.revision }),
    onSuccess: async (_, content) => {
      await file.refetch();
      edit((current) => (current === content ? undefined : current));
    },
  });
  const bridge = nativeBridge();
  const localPath = file.data?.localPath ?? (path.startsWith("/") ? path : undefined);
  const openLabel = zh ? "用系统默认程序打开" : "Open with default app";
  const revealLabel = zh ? "在 Finder 中显示" : "Reveal in Finder";
  const format = path.split(".").at(-1)?.toLowerCase() ?? "text";
  return (
    <DocumentPanel workspace title={path.split("/").at(-1) || path} titleHint={path} onClose={close}
      save={{
        dirty: !!file.data && draft !== undefined && draft !== file.data.content,
        pending: save.isPending,
        submit: () => { if (draft !== undefined) save.mutate(draft); },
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
      {save.isError ? (
        <p className="mau-error" role="alert">{zh ? "保存失败，请检查文件是否已变更" : "Save failed. Check for changes."}</p>
      ) : null}
    </DocumentPanel>
  );
}
