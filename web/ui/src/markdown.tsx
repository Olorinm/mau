import {
  Children,
  cloneElement,
  createContext,
  isValidElement,
  useContext,
  useMemo,
  useState,
  type MouseEvent,
  type ReactNode,
} from "react";
import { Download, Maximize2, PackagePlus } from "lucide-react";
import ReactMarkdown, {
  defaultUrlTransform,
  type Components,
} from "react-markdown";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import {Diagram} from "./diagram";
import remarkGfm from "remark-gfm";
import remarkCjkFriendly from "remark-cjk-friendly/parseOnly";
import remarkCjkFriendlyGfmStrikethrough from "remark-cjk-friendly-gfm-strikethrough/parseOnly";
import { downloadImage, ImagePreview } from "./image-preview.js";
import { CodeBlock } from "./code-block.js";
import { useChatLabels } from "./provider.js";
export interface ChatImagePayload {
  src: string;
  alt: string;
}
export type ChatMarkdownRenderOptions = {
  onPreviewImage?(image: ChatImagePayload): void;
  onSaveImageArtifact?(image: ChatImagePayload): void;
  renderLink?(label: string, href: string): ReactNode;
  resolveImageUrl?(src: string): string | undefined;
  onDownloadImage?(image: ChatImagePayload, fileName: string): Promise<void>;
  downloadErrorMessage?(error: unknown): string;
};

const ChatMarkdownRenderOptionsContext =
  createContext<ChatMarkdownRenderOptions | null>(null);
const CHAT_MARKDOWN_COMPONENTS: Components = {
  pre: MarkdownPre,
  code: MarkdownCode,
  p: MarkdownParagraph,
  a: MarkdownAnchor,
  img: MarkdownImage,
  table: MarkdownTable,
  h1: MarkdownHeading,
  h2: MarkdownHeading,
  h3: MarkdownHeading,
  h4: MarkdownHeading,
  h5: MarkdownHeading,
  h6: MarkdownHeading,
  ul: MarkdownList,
  ol: MarkdownOrderedList,
  blockquote: MarkdownBlockquote,
  hr: MarkdownRule,
};

export function ChatMarkdown(
  props: { markdown: string } & ChatMarkdownRenderOptions,
) {
  const { markdown, ...options } = props;
  // Link and image actions can change on every chat update. Parse only when the text changes.
  const content = useMemo(() => (
    <ReactMarkdown
      remarkPlugins={[
        [remarkGfm, { singleTilde: false }],
        remarkCjkFriendly,
        [remarkCjkFriendlyGfmStrikethrough, { singleTilde: false }],
        remarkMath,
      ]}
      rehypePlugins={[[rehypeKatex,{trust:false,throwOnError:false,maxExpand:500,maxSize:20}]]}
      components={CHAT_MARKDOWN_COMPONENTS}
      skipHtml
      urlTransform={(url, key) =>
        (key === "src" && safeImageUrl(url)) || (key === "href" && /^mau:\/\/thread\/ps-[a-f0-9]{32}(?:\.w\d+)?$/.test(url)) ? url : defaultUrlTransform(url)
      }
    >
      {markdown}
    </ReactMarkdown>
  ), [markdown]);
  return (
    <ChatMarkdownRenderOptionsContext.Provider value={options}>
      {content}
    </ChatMarkdownRenderOptionsContext.Provider>
  );
}

function useChatMarkdownRenderOptions(): ChatMarkdownRenderOptions {
  const options = useContext(ChatMarkdownRenderOptionsContext);
  if (!options) {
    throw new Error(
      "Markdown components must render inside ChatMarkdownRenderer",
    );
  }
  return options;
}

function MarkdownImage({ src, alt }: { src?: string; alt?: string }) {
  const options = useChatMarkdownRenderOptions();
  return <ChatImageNode src={src} alt={alt} options={options} />;
}

function MarkdownCode({ children }: { children?: ReactNode }) {
  return <code className="thread-md-inline-code">{children}</code>;
}

function MarkdownPre({ children }: { children?: ReactNode }) {
  const code = Children.toArray(children).find(isValidElement<{ className?: string }>);
  const language = code?.props.className?.replace(/^language-/, "").trim() || "text";
  // react-markdown adds one newline to a fenced block. Preserve all authored whitespace.
  if(language==="mermaid") return <Diagram source={nodeToText(children).trim()} />;
  return <CodeBlock language={language} source={nodeToText(children).replace(/\n$/, "")} />;
}

function MarkdownParagraph({ children }: { children?: ReactNode }) {
  const nodes = Children.toArray(children);
  if (!nodes.some(isChatImageElement)) {
    return <p className="thread-md-p">{children}</p>;
  }

  const blocks: ReactNode[] = [];
  let inlineNodes: ReactNode[] = [];
  const flushInline = () => {
    if (!inlineNodes.some(isMeaningfulInlineNode)) {
      inlineNodes = [];
      return;
    }
    blocks.push(
      <p className="thread-md-p" key={`p-${blocks.length}`}>
        {inlineNodes}
      </p>,
    );
    inlineNodes = [];
  };

  nodes.forEach((node) => {
    if (isChatImageElement(node)) {
      flushInline();
      blocks.push(node);
      return;
    }
    inlineNodes.push(node);
  });
  flushInline();

  return <>{blocks}</>;
}

function MarkdownAnchor({
  href,
  children,
}: {
  href?: string;
  children?: ReactNode;
}) {
  const options = useChatMarkdownRenderOptions();
  const label = nodeToText(children);
  const target = String(href || "");
  if (options.renderLink) return options.renderLink(label, target);
  return /^(https?:|mailto:|#)/i.test(target) ? (
    <a
      className="thread-md-link"
      href={target}
      target={target.startsWith("#") ? undefined : "_blank"}
      rel="noopener noreferrer"
    >
      {children}
    </a>
  ) : (
    <span>{children}</span>
  );
}

function MarkdownTable({ children }: { children?: ReactNode }) {
  return (
    <div className="thread-md-table-wrap">
      <table className="thread-md-table">{children}</table>
    </div>
  );
}

/* Headings carry the reply's structure: sized by level, spaced from above. */
function MarkdownHeading(props: {
  node?: { tagName?: string };
  children?: ReactNode;
}) {
  const level = Math.min(
    Math.max(Number(String(props.node?.tagName || "h2").slice(1)) || 2, 1),
    4,
  );
  const Tag = `h${level}` as "h2";
  return (
    <Tag className={`thread-md-heading level-${level}`}>{props.children}</Tag>
  );
}

function MarkdownList({ children }: { children?: ReactNode }) {
  return <ul className="thread-md-list">{children}</ul>;
}

function MarkdownOrderedList({ children, start }: { children?: ReactNode; start?: number | undefined }) {
  return (
    <ol className="thread-md-list" data-ordered="true" start={start}>
      {children}
    </ol>
  );
}

function MarkdownBlockquote({ children }: { children?: ReactNode }) {
  const alert=/^\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*/i.exec(nodeToText(children));
  if (alert) {
    let stripped = false;
    const strip = (nodes: ReactNode): ReactNode => Children.map(nodes, element => {
      if (stripped) return element;
      if (typeof element === "string" && element.trim()) {
        stripped = true;
        return element.replace(/^\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*/i, "");
      }
      return isValidElement<{children?:ReactNode}>(element) && element.props.children
        ? cloneElement(element, {}, strip(element.props.children)) : element;
    });
    return <blockquote className="thread-md-quote mau-alert" data-alert={alert[1]?.toLowerCase()}>
      <strong>{alert[1]}</strong>{strip(children)}
    </blockquote>;
  }
  return <blockquote className="thread-md-quote">{children}</blockquote>;
}

function MarkdownRule() {
  return <hr className="thread-md-hr" />;
}

// ===== image:复用 Phase 1 的 figure/预览/下载/存成果 交互 =====

function ChatImageNode(props: {
  src?: string;
  alt?: string;
  options: ChatMarkdownRenderOptions;
}) {
  const safeSrc = props.options.resolveImageUrl
    ? props.options.resolveImageUrl(String(props.src || ""))
    : safeImageUrl(String(props.src || ""));
  if (!safeSrc) {
    return null;
  }
  const image: ChatImagePayload = {
    src: safeSrc,
    alt: String(props.alt || ""),
  };
  return (
    <ChatRenderedImage
      image={image}
      onPreview={props.options.onPreviewImage}
      onSaveArtifact={props.options.onSaveImageArtifact}
      onDownload={props.options.onDownloadImage}
      downloadErrorMessage={props.options.downloadErrorMessage}
    />
  );
}

function isChatImageElement(node: ReactNode): boolean {
  return isValidElement(node) && node.type === MarkdownImage;
}

function isMeaningfulInlineNode(node: ReactNode): boolean {
  if (typeof node === "string") return node.trim().length > 0;
  return node != null && node !== false;
}

function ChatRenderedImage(props: {
  image: ChatImagePayload;
  onPreview?(image: ChatImagePayload): void;
  onSaveArtifact?(image: ChatImagePayload): void;
  onDownload?(image: ChatImagePayload, fileName: string): Promise<void>;
  downloadErrorMessage?(error: unknown): string;
}) {
  const { t } = useChatLabels();
  const [expanded, setExpanded] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState("");
  const fileName = fileNameFromImageSrc(props.image.src);
  const openPreview = (event: MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    if (props.onPreview) props.onPreview(props.image);
    else setExpanded(true);
  };
  const download = (event: MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
    setDownloading(true);
    setDownloadError("");
    void Promise.resolve()
      .then(() => (props.onDownload ?? downloadImage)(props.image, fileName))
      .catch((error) =>
        setDownloadError(
          props.downloadErrorMessage?.(error) ??
            (error instanceof Error ? error.message : String(error)),
        ),
      )
      .finally(() => setDownloading(false));
  };
  return (
    <figure className="thread-image-figure">
      <div className="thread-image-frame">
        <button
          type="button"
          className="thread-image-preview-button"
          onClick={openPreview}
          aria-label={t("chat.previewImageAria", {
            name: props.image.alt || fileName,
          })}
        >
          <img
            className="thread-rendered-image"
            src={props.image.src}
            alt={props.image.alt}
          />
        </button>
        <span className="thread-image-action-buttons">
          <button
            type="button"
            className="thread-image-action"
            onClick={openPreview}
            aria-label={t("chat.previewAria", {
              name: props.image.alt || fileName,
            })}
            title={t("thread.resourcePreview")}
          >
            <Maximize2 size={13} />
          </button>
          <button
            type="button"
            className="thread-image-action"
            onClick={download}
            disabled={downloading}
            aria-label={t("chat.downloadAria", {
              name: props.image.alt || fileName,
            })}
            title={t("filePreview.download")}
          >
            <Download size={13} />
          </button>
          {props.onSaveArtifact ? (
            <button
              type="button"
              className="thread-image-action"
              onClick={() => props.onSaveArtifact?.(props.image)}
              aria-label={t("chat.saveToArtifactsAria", {
                name: props.image.alt || fileName,
              })}
              title={t("chat.saveToArtifacts")}
            >
              <PackagePlus size={13} />
            </button>
          ) : null}
        </span>
      </div>
      <figcaption className="thread-image-caption">
        {props.image.alt || fileName}
      </figcaption>
      {expanded && <ImagePreview image={props.image} fileName={fileName}
        onDownload={props.onDownload} onClose={() => setExpanded(false)} />}
      {downloadError ? (
        <span className="thread-image-download-error" role="alert">
          {downloadError}
        </span>
      ) : null}
    </figure>
  );
}

function nodeToText(node: ReactNode): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(nodeToText).join("");
  if (isValidElement<{ children?: ReactNode }>(node))
    return nodeToText(node.props.children);
  return "";
}

function fileNameFromImageSrc(src: string): string {
  const data = /^data:image\/(\w+);/i.exec(src);
  if (data) return "image." + data[1];
  if (src.startsWith("blob:")) return "image";
  try {
    const url = new URL(src, "http://localhost");
    const name = url.pathname.split("/").filter(Boolean).at(-1);
    return name || "image";
  } catch {
    return "image";
  }
}

export function safeImageUrl(src: string): string | undefined {
  return /^(https?:\/\/|blob:|data:image\/(?:png|jpeg|gif|webp|avif);base64,)/i.test(
    src,
  )
    ? src
    : undefined;
}
