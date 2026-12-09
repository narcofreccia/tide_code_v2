/**
 * Small text helpers for the chat stream: one-line previews with markdown syntax removed,
 * and the short clock stamps of cards and message footers.
 */

/** `**Done**: see [the PR](https://…) in `src/x.ts`` → `Done: see the PR in src/x.ts`, first non-empty line only. */
export function plainPreview(text: string, max = 160): string {
  const line =
    text
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l !== "" && !/^(```|~~~|---+|\*\*\*+)$/.test(l)) ?? "";
  const plain = line
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s+/, "")
    .replace(/^>\s?/, "")
    .replace(/^(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, "")
    .replace(/(\*\*|__)(.*?)\1/g, "$2")
    .replace(/(^|[^\w*])[*_]([^*_\s][^*_]*?)[*_](?=[^\w*]|$)/g, "$1$2")
    .replace(/~~(.*?)~~/g, "$1")
    .replace(/`+([^`]*)`+/g, "$1")
    .replace(/<\/?[a-zA-Z][^>]*>/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return plain.length > max ? `${plain.slice(0, max - 1)}…` : plain;
}

const pad = (n: number): string => String(n).padStart(2, "0");

/** `16:39` in local time. */
export function clockTime(ms: number): string {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** `12/4 16:40` (month/day, local time). */
export function shortStamp(ms: number): string {
  const d = new Date(ms);
  return `${d.getMonth() + 1}/${d.getDate()} ${clockTime(ms)}`;
}
