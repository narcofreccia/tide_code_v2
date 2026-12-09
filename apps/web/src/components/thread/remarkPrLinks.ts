/**
 * `#48486` in prose becomes a link node to the placeholder URL `tide-gh:48486`. Whether it
 * is a GitHub PR/issue depends on the thread's project (its `origin` remote), which a static
 * plugin cannot know: `MarkdownLink` resolves the placeholder, drawing a badge on a GitHub
 * project and the plain `#48486` text anywhere else. Code, links and headings' anchors are
 * left alone.
 */
interface Node {
  type: string;
  value?: string;
  url?: string;
  children?: Node[];
}

export const GH_REF_SCHEME = "tide-gh:";

/** a `#` not glued to a word, path, entity or another `#`; 1–7 digits; not followed by a word char */
const REF = /(^|[^\w&/#-])#(\d{1,7})(?![\w-])/g;

/** Splits one text value into text and ref-link nodes; `undefined` when it holds no reference. */
export function splitRefs(value: string): Node[] | undefined {
  REF.lastIndex = 0;
  if (!REF.test(value)) return undefined;
  REF.lastIndex = 0;
  const out: Node[] = [];
  let last = 0;
  for (const m of value.matchAll(REF)) {
    const start = (m.index ?? 0) + (m[1]?.length ?? 0);
    if (start > last) out.push({ type: "text", value: value.slice(last, start) });
    out.push({ type: "link", url: `${GH_REF_SCHEME}${m[2]}`, children: [{ type: "text", value: `#${m[2]}` }] });
    last = start + 1 + (m[2]?.length ?? 0);
  }
  if (last < value.length) out.push({ type: "text", value: value.slice(last) });
  return out;
}

const SKIP = new Set(["link", "linkReference", "inlineCode", "code", "html", "definition"]);

function walk(node: Node): void {
  const children = node.children;
  if (children === undefined) return;
  for (let i = 0; i < children.length; i++) {
    const child = children[i] as Node;
    if (SKIP.has(child.type)) continue;
    if (child.type === "text") {
      const parts = splitRefs(child.value ?? "");
      if (parts === undefined) continue;
      children.splice(i, 1, ...parts);
      i += parts.length - 1;
    } else walk(child);
  }
}

export function remarkPrLinks() {
  return (tree: Node): void => walk(tree);
}

export interface GithubRef {
  owner: string;
  repo: string;
  number: string;
  kind: "pull" | "issues";
}

const GH_URL = /^https?:\/\/(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+)\/(pull|issues)\/(\d+)\/?(?:[#?].*)?$/i;

/** `https://github.com/o/r/pull/12` → its parts; anything else → `undefined`. */
export function parseGithubUrl(href: string): GithubRef | undefined {
  const m = GH_URL.exec(href.trim());
  if (m === null) return undefined;
  return { owner: m[1]!, repo: m[2]!, kind: m[3]!.toLowerCase() === "pull" ? "pull" : "issues", number: m[4]! };
}

/** `github.com/owner/name` (a project's normalized `repo.remoteUrl`) → `{ owner, repo }`. */
export function githubRepoOf(remoteUrl: string | undefined): { owner: string; repo: string } | undefined {
  if (remoteUrl === undefined) return undefined;
  const m = /^(?:https?:\/\/)?(?:www\.)?github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(remoteUrl.trim());
  return m === null ? undefined : { owner: m[1]!, repo: m[2]! };
}
