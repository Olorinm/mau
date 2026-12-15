import { LanguageDescription } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { classHighlighter, highlightTree } from "@lezer/highlight";
import type { ReactNode } from "react";

export type CodeSyntax = { name: string; render(source: string): ReactNode };

export async function loadSyntax(name: string): Promise<CodeSyntax | undefined> {
  const description = LanguageDescription.matchLanguageName(languages, name, false)
    ?? languages.find(language => language.extensions.includes(name));
  if (!description) return;
  const { language } = await description.load();
  return {
    name,
    render(source) {
      const parts: ReactNode[] = [];
      let cursor = 0;
      highlightTree(language.parser.parse(source), classHighlighter, (from, to, classes) => {
        if (cursor < from) parts.push(source.slice(cursor, from));
        parts.push(<span key={from} className={classes}>{source.slice(from, to)}</span>);
        cursor = to;
      });
      if (cursor < source.length) parts.push(source.slice(cursor));
      return parts;
    },
  };
}
