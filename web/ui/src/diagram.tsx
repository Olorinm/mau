import { useEffect, useState } from "react";
import { CodeBlock } from "./code-block";

let next = 0;
let pending = Promise.resolve();
export function Diagram({ source }: { source: string }) {
  const [url, setUrl] = useState("");
  const [dark, setDark] = useState(
    () => typeof document !== "undefined" && document.documentElement.dataset.theme === "dark",
  );
  useEffect(() => {
    const observer = new MutationObserver(() => setDark(document.documentElement.dataset.theme === "dark"));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    let disposed = false,
      objectUrl = "";
    setUrl("");
    if (source.length > 24000) return;
    // Mermaid has document-wide configuration. Serialize renders, and display the
    // SVG in an image, where script and external resource loads are disabled.
    pending = pending
      .then(async () => {
        const { default: mermaid } = await import("mermaid");
        if (disposed) return;
        const fill = dark ? "#242429" : "#f4f4f6";
        const border = dark ? "#3f3f46" : "#d4d4d8";
        const text = dark ? "#e4e4e7" : "#18181b";
        mermaid.initialize({
          startOnLoad: false,
          theme: "base",
          themeVariables: {
            darkMode: dark,
            useGradient: false,
            dropShadow: "none",
            arrowheadColor: "#71717a",
            background: "transparent",
            primaryColor: fill,
            primaryBorderColor: border,
            primaryTextColor: text,
            textColor: text,
            lineColor: "#71717a",
            edgeLabelBackground: fill,
            clusterBkg: fill,
            clusterBorder: border,
            fontFamily: "system-ui, sans-serif",
            fontSize: "14px",
          },
          flowchart: { useMaxWidth: false },
          themeCSS: `
            .node, .node > *, .cluster rect { filter: none !important; }
            .node rect, .cluster rect { rx: 8px; ry: 8px; stroke-width: 1px; }
          `,
          securityLevel: "strict",
          suppressErrorRendering: true,
          htmlLabels: false,
          maxTextSize: 24000,
          maxEdges: 400,
        });
        if (!(await mermaid.parse(source, { suppressErrors: true })) || disposed) return;
        const { svg } = await mermaid.render("mauGraph" + ++next, source);
        if (disposed) return;
        objectUrl = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
        setUrl(objectUrl);
      })
      .catch(() => {
        /* Incomplete stream or invalid diagram: keep the source. */
      });
    return () => {
      disposed = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [source, dark]);
  return url ? (
    <img src={url} alt="Mermaid" className="mau-diagram" />
  ) : (
    <CodeBlock language="mermaid" source={source} />
  );
}
