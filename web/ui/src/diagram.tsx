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
        mermaid.initialize({
          startOnLoad: false,
          theme: dark ? "dark" : "default",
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
