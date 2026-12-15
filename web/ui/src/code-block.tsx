import { memo, useEffect, useState, type ReactNode } from "react";
import { Check, Copy, TriangleAlert, WrapText } from "lucide-react";
import { useChatLabels } from "./provider.js";
import type { CodeSyntax } from "./code-syntax.js";

// Keep long logs and unlabelled blocks cheap. Rendering and copying never depend on a grammar.
const CodeContent = memo(function CodeContent({ language, source }: CodeProps) {
  const [syntax, setSyntax] = useState<CodeSyntax>();
  const name = language.toLowerCase();
  const highlight = !/^(text|txt|plaintext|plain)$/.test(name) && source.length <= 64_000;
  useEffect(() => {
    if (!highlight) return;
    let active = true;
    void import("./code-syntax.js")
      .then(({ loadSyntax }) => loadSyntax(name))
      .then((loaded) => { if (active) setSyntax(loaded); })
      .catch(() => { /* Keep plaintext if the language chunk is unavailable. */ });
    return () => { active = false; };
  }, [name, highlight]);

  let content: ReactNode = source;
  if (highlight && syntax?.name === name) {
    try {
      content = syntax.render(source);
    } catch {
      // A parser failure must not interrupt a streaming message.
    }
  }
  return <code className={`language-${language}`}>{content}</code>;
});

type CodeProps = { language: string; source: string };

export function CodeBlock({ language, source }: CodeProps) {
  const { t } = useChatLabels();
  const [wrap, setWrap] = useState(true);
  const [feedback, setFeedback] = useState<"copied" | "failed">();
  useEffect(() => {
    if (!feedback) return;
    const timer = window.setTimeout(() => setFeedback(undefined), 1800);
    return () => window.clearTimeout(timer);
  }, [feedback]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(source);
      setFeedback("copied");
    } catch {
      setFeedback("failed");
    }
  }

  const status = feedback === "copied" ? t("common.copied") : feedback === "failed" ? t("chat.copyFailed") : "";
  const CopyIcon = feedback === "copied" ? Check : feedback === "failed" ? TriangleAlert : Copy;
  return (
    <div className="thread-code-block" data-wrap={wrap}>
      <div className="thread-code-header">
        <span className="thread-code-lang">{language}</span>
        <span role="status">{status}</span>
        <button type="button" aria-pressed={wrap} aria-label={t("chat.wrapCode")}
          title={t("chat.wrapCode")} onClick={() => setWrap(!wrap)}>
          <WrapText size={15} aria-hidden="true" />
        </button>
        <button type="button" aria-label={t("chat.copyCode")} title={t("chat.copyCode")} onClick={copy}>
          <CopyIcon size={15} aria-hidden="true" />
        </button>
      </div>
      <pre><CodeContent language={language} source={source} /></pre>
    </div>
  );
}
