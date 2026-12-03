import type { FileIndex } from "../state/files.ts";
import { isAbsolutePath, relativeTo } from "./paths.ts";

export interface ParsedFileLink {
  path: string;
  absolute: boolean;
  isDirHint?: boolean;
  line?: number;
  column?: number;
}

export interface RepoRoots {
  worktreePath?: string | undefined;
  rootPath?: string | undefined;
}

export type ResolvedRepoTarget =
  | { kind: "file"; path: string; line?: number; column?: number; unindexed?: boolean }
  | { kind: "dir"; path: string }
  | { kind: "ambiguous"; query: string; candidates: string[]; line?: number; column?: number }
  | { kind: "external"; file: ParsedFileLink };

export interface FileIndexLookup {
  fileSet: Set<string>;
  dirSet: Set<string>;
  byBasename: Map<string, string[]>;
}

const KNOWN_EXTENSIONLESS_FILES = new Set([
  "Dockerfile",
  "Makefile",
  "GNUmakefile",
  "Gemfile",
  "Podfile",
  "Procfile",
  "Justfile",
  "Rakefile",
  "Vagrantfile",
  "Brewfile",
  "Caddyfile",
  "LICENSE",
  "README",
  "CHANGELOG",
  "CODEOWNERS",
]);

const CODE_DISALLOWED_CHARS = /[()[\]{}<>|;*?"'`,=]/;
const EXTERNAL_POSIX_ROOT = /^\/(?:Users|home|tmp|var|private|opt|etc)\/[^/]+/;
const DANGEROUS_SCHEMES = new Set(["javascript", "vbscript", "data", "blob"]);

/** True for bare `SubtitlesSheet.tsx:42` or `Dockerfile:10-20` (colon line ref, not a URL scheme). */
export function isBareFileLineRef(value: string): boolean {
  const colon = value.indexOf(":");
  if (colon <= 1) return false;
  const before = value.slice(0, colon);
  const after = value.slice(colon + 1);
  if (DANGEROUS_SCHEMES.has(before.toLowerCase())) return false;
  if (!/^\d+(?::\d+)?(?:-\d+(?::\d+)?)?(?:#.*)?$/.test(after)) return false;
  return before.includes(".") || KNOWN_EXTENSIONLESS_FILES.has(before);
}

const lookupCache = new WeakMap<FileIndex, FileIndexLookup>();

/** Cached O(1) lookup tables over a thread's `FileIndex`. */
export function lookupForIndex(index: FileIndex | undefined): FileIndexLookup | undefined {
  if (!index) return undefined;
  const cached = lookupCache.get(index);
  if (cached) return cached;
  const fileSet = new Set<string>();
  const dirSet = new Set<string>();
  const byBasename = new Map<string, string[]>();
  for (const path of index.paths) {
    fileSet.add(path);
    const slash = path.lastIndexOf("/");
    const base = slash === -1 ? path : path.slice(slash + 1);
    const bucket = byBasename.get(base);
    if (bucket) bucket.push(path);
    else byBasename.set(base, [path]);
    let cut = slash;
    while (cut > 0) {
      const dir = path.slice(0, cut);
      if (dirSet.has(dir)) break;
      dirSet.add(dir);
      cut = dir.lastIndexOf("/");
    }
  }
  const built: FileIndexLookup = { fileSet, dirSet, byBasename };
  lookupCache.set(index, built);
  return built;
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function stripMacPrivate(path: string): string {
  return path.replace(/^\/private(\/(?:var|tmp)(?:\/|$))/, "$1");
}

/** Returns `absPath` relative to `root`, or `undefined` when outside `root`. */
export function relativeToRoot(absPath: string, root: string | undefined): string | undefined {
  if (!root) return undefined;
  const direct = relativeTo(absPath, root);
  if (direct !== undefined) return direct;
  const normPath = stripMacPrivate(absPath);
  const normRoot = stripMacPrivate(root);
  if (normPath !== absPath || normRoot !== root) return relativeTo(normPath, normRoot);
  return undefined;
}

/**
 * Parses `file://...`, `/abs/path`, or `rel/path` with optional `#L12`, `#L12-L20`,
 * `#L12C4-L20C8`, `:12`, `:12:4`, `:12-20`, or `:12:4-20:8`.
 */
export function parseFileLink(href: string): ParsedFileLink | undefined {
  const trimmed = href.trim();
  if (trimmed === "" || trimmed.startsWith("#")) return undefined;

  let rawPath: string;
  let hash = "";
  let absolute = false;

  if (/^file:/i.test(trimmed)) {
    const hashIdx = trimmed.indexOf("#");
    const beforeHash = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
    hash = hashIdx >= 0 ? trimmed.slice(hashIdx + 1) : "";
    let body = beforeHash.replace(/^file:/i, "");
    if (body.startsWith("//localhost/")) body = body.slice("//localhost".length);
    else if (body.startsWith("///")) body = body.slice(2);
    else if (body.startsWith("//")) body = body.slice(1);
    // Windows `file:///C:/foo` → `C:/foo`
    if (/^\/[a-zA-Z]:[\\/]/.test(body)) body = body.slice(1);
    rawPath = safeDecode(body);
    absolute = isAbsolutePath(rawPath);
  } else {
    const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(trimmed);
    if (
      schemeMatch &&
      !(schemeMatch[1]!.length === 1 && /^[a-zA-Z]:[\\/]/.test(trimmed)) &&
      !isBareFileLineRef(trimmed)
    ) {
      return undefined;
    }
    const hashIdx = trimmed.indexOf("#");
    const beforeHash = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
    hash = hashIdx >= 0 ? trimmed.slice(hashIdx + 1) : "";
    rawPath = safeDecode(beforeHash);
    absolute = isAbsolutePath(rawPath);
  }

  let line: number | undefined;
  let column: number | undefined;

  // `#L42`, `#L42-L60`, `#L42C5`, `#L42C5-L60C10`, `#42`
  const hashLine = /^L?(\d+)(?:C(\d+))?(?:-L?\d+(?:C\d+)?)?$/i.exec(hash);
  if (hashLine) {
    line = Number(hashLine[1]);
    if (hashLine[2] !== undefined) column = Number(hashLine[2]);
  }

  // Trailing `:line`, `:line:col`, `:line-end`, `:line:col-end:endCol` (preserving Windows drive `C:`)
  const suffix = /:(\d+)(?::(\d+))?(?:-\d+(?::\d+)?)?$/.exec(rawPath);
  if (suffix && suffix.index > 1) {
    if (line === undefined) line = Number(suffix[1]);
    if (column === undefined && suffix[2] !== undefined) column = Number(suffix[2]);
    rawPath = rawPath.slice(0, suffix.index);
  }

  const isDirHint =
    (rawPath.endsWith("/") || rawPath.endsWith("\\")) && rawPath.length > 1 && !/^[a-zA-Z]:[\\/]$/.test(rawPath);
  if (isDirHint) rawPath = rawPath.replace(/[\\/]+$/, "");

  const cleaned = rawPath.replace(/^\.\//, "");
  if (cleaned === "") return undefined;
  return {
    path: cleaned,
    absolute,
    ...(isDirHint ? { isDirHint: true } : {}),
    ...(line !== undefined && line > 0 ? { line } : {}),
    ...(column !== undefined && column > 0 ? { column } : {}),
  };
}

function hasFileExtension(name: string): boolean {
  const dot = name.lastIndexOf(".");
  return dot > 0 && dot < name.length - 1 && /^[a-zA-Z0-9_-]+$/.test(name.slice(dot + 1));
}

function lineOpts(file: ParsedFileLink): { line?: number; column?: number } {
  return {
    ...(file.line !== undefined ? { line: file.line } : {}),
    ...(file.column !== undefined ? { column: file.column } : {}),
  };
}

function matchRepoRelative(
  candidate: string,
  file: ParsedFileLink,
  lookup: FileIndexLookup,
  allowBare: boolean,
): ResolvedRepoTarget | undefined {
  const pos = lineOpts(file);
  if (!file.isDirHint && lookup.fileSet.has(candidate)) {
    return { kind: "file", path: candidate, ...pos };
  }
  if (lookup.dirSet.has(candidate)) {
    return { kind: "dir", path: candidate };
  }
  const slash = candidate.lastIndexOf("/");
  if (slash > 0) {
    const base = candidate.slice(slash + 1);
    const parent = candidate.slice(0, slash);
    if (!file.isDirHint) {
      const bucket = lookup.byBasename.get(base);
      if (bucket) {
        const suffix = `/${candidate}`;
        const matches = bucket.filter((p) => p.endsWith(suffix));
        if (matches.length === 1) return { kind: "file", path: matches[0]!, ...pos };
        if (matches.length > 1) return { kind: "ambiguous", query: candidate, candidates: matches, ...pos };
      }
    }
    if (lookup.dirSet.has(parent) && base !== "" && base !== "." && base !== "..") {
      if (file.isDirHint) return { kind: "dir", path: candidate };
      if (base.startsWith(".") || hasFileExtension(base)) {
        return { kind: "file", path: candidate, ...pos, unindexed: true };
      }
    }
    return undefined;
  }
  if (allowBare && !file.isDirHint) {
    if (hasFileExtension(candidate) || candidate.startsWith(".") || KNOWN_EXTENSIONLESS_FILES.has(candidate)) {
      const matches = lookup.byBasename.get(candidate);
      if (matches && matches.length === 1) return { kind: "file", path: matches[0]!, ...pos };
      if (matches && matches.length > 1) return { kind: "ambiguous", query: candidate, candidates: matches, ...pos };
    }
  }
  return undefined;
}

/**
 * Resolves an inline `<code>` token against the thread's `FileIndex` so real repo files and
 * directories become clickable without false positives on package names or code expressions.
 */
export function resolveCodePath(
  rawText: string,
  index: FileIndex | undefined,
  roots: RepoRoots,
): ResolvedRepoTarget | undefined {
  const trimmed = rawText.trim();
  if (trimmed === "" || trimmed.includes("\n") || trimmed.includes("\r")) return undefined;
  if (/^(?:https?:|mailto:|#|--|-|@)/i.test(trimmed)) return undefined;
  const isFileScheme = /^file:/i.test(trimmed);
  if (!isFileScheme && CODE_DISALLOWED_CHARS.test(trimmed)) return undefined;

  const parsed = parseFileLink(trimmed);
  if (!parsed) return undefined;

  const lookup = lookupForIndex(index);
  const pos = lineOpts(parsed);

  if (parsed.absolute) {
    const rel = relativeToRoot(parsed.path, roots.worktreePath) ?? relativeToRoot(parsed.path, roots.rootPath);
    if (rel !== undefined) {
      if (lookup) {
        const matched = matchRepoRelative(rel, parsed, lookup, false);
        if (matched) return matched;
      }
      return parsed.isDirHint ? { kind: "dir", path: rel } : { kind: "file", path: rel, ...pos, unindexed: true };
    }
    if (/\s/.test(trimmed) && !isFileScheme) return undefined;
    const base = parsed.path.slice(Math.max(parsed.path.lastIndexOf("/"), parsed.path.lastIndexOf("\\")) + 1);
    const looksExternalFile =
      isFileScheme ||
      /^[a-zA-Z]:[\\/]/.test(parsed.path) ||
      (EXTERNAL_POSIX_ROOT.test(parsed.path) && (parsed.isDirHint === true || hasFileExtension(base)));
    return looksExternalFile ? { kind: "external", file: parsed } : undefined;
  }

  if (!lookup) return undefined;
  const candidate = parsed.path.replace(/\\/g, "/").replace(/\/+$/, "");
  if (candidate === "") return undefined;
  // Relative inline code with spaces is only linked when it matches an exact indexed file or directory
  if (/\s/.test(candidate)) {
    if (!parsed.isDirHint && lookup.fileSet.has(candidate)) return { kind: "file", path: candidate, ...pos };
    if (lookup.dirSet.has(candidate)) return { kind: "dir", path: candidate };
    return undefined;
  }
  return matchRepoRelative(candidate, parsed, lookup, true);
}

/**
 * Resolves an explicit Markdown `<a>` file link (e.g. `[SubtitlesSheet.tsx](SubtitlesSheet.tsx)`
 * or `[android/](modules/tide-video-editor/android/)`) against the thread's `FileIndex`.
 */
export function resolveExplicitLink(
  parsed: ParsedFileLink,
  index: FileIndex | undefined,
  roots: RepoRoots,
): ResolvedRepoTarget {
  const lookup = lookupForIndex(index);
  const pos = lineOpts(parsed);

  if (parsed.absolute) {
    const rel = relativeToRoot(parsed.path, roots.worktreePath) ?? relativeToRoot(parsed.path, roots.rootPath);
    if (rel === undefined) return { kind: "external", file: parsed };
    if (lookup) {
      const matched = matchRepoRelative(rel, parsed, lookup, false);
      if (matched) return matched;
    }
    return parsed.isDirHint ? { kind: "dir", path: rel } : { kind: "file", path: rel, ...pos, unindexed: true };
  }

  const candidate = parsed.path.replace(/\\/g, "/").replace(/\/+$/, "");
  if (lookup) {
    const matched = matchRepoRelative(candidate, parsed, lookup, true);
    if (matched) return matched;
    // Also allow basename matching on explicit links even without a standard extension
    if (!candidate.includes("/") && !parsed.isDirHint) {
      const matches = lookup.byBasename.get(candidate);
      if (matches && matches.length === 1) return { kind: "file", path: matches[0]!, ...pos };
      if (matches && matches.length > 1) return { kind: "ambiguous", query: candidate, candidates: matches, ...pos };
    }
  }
  return parsed.isDirHint ? { kind: "dir", path: candidate } : { kind: "file", path: candidate, ...pos, unindexed: true };
}
