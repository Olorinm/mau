import { createContext, useState } from "react";
import { ApiError } from "../api/http";
import { useQueryClient, useQuery, useMutation } from "@tanstack/react-query";
import { ChatMarkdown, CodeBlock } from "@olorinm/agent-ui";
import { FileEditor } from "@olorinm/agent-ui/pages";
import { TextButton, ProductIcon } from "@olorinm/agent-ui/app";
import { mauApi, type WorkspaceFile } from "../api/client";
import { useI18n } from "../i18n";
import { nativeBridge } from "./resource-open";
import { DocumentPanel } from "./side-views";

export type WorkspaceTarget = { kind: "workspace"; agentId: string; runId: string; path: string };
export const OpenWorkspace = createContext<((target: WorkspaceTarget) => void) | undefined>(undefined);

export function WorkspaceSideView({ target, token, close }: { target: WorkspaceTarget; token: string; close(): void }) {
  const { agentId, runId, path } = target;
  const { t } = useI18n();
  const [draft, edit] = useState<string>();
  const queries = useQueryClient(), queryKey = ["workspace", agentId, runId, path];
  const file = useQuery({
    queryKey,
    retry: false,
    gcTime: 0,
    staleTime: Infinity,
    queryFn: () => mauApi(token).workspace(agentId, runId, path),
  });
  const text = file.data && "content" in file.data ? file.data : undefined;
  const editable = text && "revision" in text;
  const save = useMutation({
    mutationFn: async ({content, mode}: {content: string; mode?: "reload" | "overwrite"}) => {
      const api = mauApi(token);
      const latest = mode ? await api.workspace(agentId, runId, path) : file.data!;
      if (!("revision" in latest)) return latest;
      // Even an explicit overwrite is conditional on the version read just now.
      return mode === "reload" ? latest : api.workspace(agentId, runId, path, { content, revision: latest.revision });
    },
    onSuccess: (result: WorkspaceFile, {content}) => {
      queries.setQueryData(queryKey, result);
      edit(current => current === content ? undefined : current);
    },
  });
  const conflict = save.error instanceof ApiError && save.error.code === "workspace_revision_conflict";
  const bridge = nativeBridge();
  const localPath = file.data?.localPath;
  const openLabel = t("workspace.open"), revealLabel = t("workspace.reveal");
  const openButtons = bridge && localPath ? <>
    <button type="button" className="mau-side-action" title={openLabel} aria-label={openLabel}
      onClick={() => bridge.postMessage({ action: "openPath", path: localPath })}>
      <ProductIcon name="external" size={16} />
    </button>
    <button type="button" className="mau-side-action" title={revealLabel} aria-label={revealLabel}
      onClick={() => bridge.postMessage({ action: "revealPath", path: localPath })}>
      <ProductIcon name="folderOpen" size={16} />
    </button>
  </> : null;
  const title = path.split("/").at(-1) || path;
  const format = title.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase() ?? "text";
  return (
    <DocumentPanel workspace title={title} titleHint={localPath ?? path} onClose={close}
      detail={text && !editable ? t("workspace.readOnly") : undefined}
      save={editable ? {
        dirty: draft !== undefined && draft !== text.content,
        pending: save.isPending,
        submit: () => { if (draft !== undefined) save.mutate({content: draft}); },
      } : undefined}
      actions={openButtons}>
      {file.isPending ? (
        <p className="mau-muted" role="status">{t("workspace.loading")}</p>
      ) : file.isError ? (
        <p className="mau-error" role="alert">{t("workspace.unavailable")}</p>
      ) : editable ? (
        <FileEditor value={draft ?? text.content} format={format === "md" ? "markdown" : format} onChange={edit} />
      ) : text ? (
        <div className="thread-text-block">
          {["md", "markdown", "mdx"].includes(format)
            ? <ChatMarkdown markdown={text.content} resolveImageUrl={() => undefined} />
            : <CodeBlock language={format} source={text.content} />}
        </div>
      ) : (
        // On the owner's computer a file Mau does not show is still theirs to open.
        <div className="mau-workspace-unpreviewable" role="status">
          <p>{t(`workspace.noPreview.${"reason" in file.data ? file.data.reason : "missing"}`)}</p>
          <code>{file.data.localPath}</code>
        </div>
      )}
      {editable && save.isError && <div className="mau-error" role="alert">{conflict && draft !== undefined ? <>
        {t("workspace.changed")}
        <TextButton onClick={() => save.mutate({ content: draft, mode: "reload" })}>{t("workspace.reload")}</TextButton>
        <TextButton tone="danger" onClick={() => save.mutate({ content: draft, mode: "overwrite" })}>{t("workspace.overwrite")}</TextButton>
      </> : t("workspace.saveFailed")}</div>}
    </DocumentPanel>
  );
}
