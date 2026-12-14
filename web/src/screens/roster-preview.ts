/** The server sends a short Markdown excerpt, sometimes cut off in the middle of a table. */
export function rosterPreview(text: string, tableLabel: string): string {
  const lines = text.replace(/```[\s\S]*?```/g, " ").split(/\r?\n/);
  const words: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (line.includes("|") && (/^\|?\s*:?-{3,}:?\s*\|/.test(lines[i + 1]?.trim() ?? "") || /\|\s*:?-{3,}:?\s*\|/.test(line))) {
      words.push(tableLabel);
      break;
    }
    const plain = line.replace(/^((?:>\s*)+)?(?:#{1,6}\s+|[-+*]\s+)?/, "")
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/[*`~]|(^|\W)_+|_+(?!\w)/g, "$1")
      .replace(/\s+/g, " ").trim();
    if (plain) words.push(plain);
  }
  return words.join(" · ").slice(0, 240);
}
