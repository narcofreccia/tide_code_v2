import { describe, expect, it } from "vitest";
import type { FileIndex } from "../state/files.ts";
import { parseFileLink, relativeToRoot, resolveCodePath, resolveExplicitLink } from "./markdownPaths.ts";

const INDEX: FileIndex = {
  paths: [
    "CLAUDE.md",
    "Dockerfile",
    "apps/mobile/app/projects.tsx",
    "apps/mobile/components/ExportSheet.tsx",
    "apps/mobile/components/SubtitlesSheet.tsx",
    "apps/mobile/index.ts",
    "apps/web/index.ts",
    "modules/tide-video-editor/android/build.gradle",
    "packages/core/src/purchases.ts",
  ],
  truncated: false,
};

const ROOTS = { worktreePath: "/tmp/wt/t1", rootPath: "/Users/mac/dev/tide-reel" };

describe("parseFileLink", () => {
  it("parses colon line ranges, column ranges, hash column ranges, bare file:line refs, and directory hints", () => {
    expect(parseFileLink("src/App.tsx:42-50")).toEqual({ path: "src/App.tsx", absolute: false, line: 42 });
    expect(parseFileLink("SubtitlesSheet.tsx:14-22")).toEqual({ path: "SubtitlesSheet.tsx", absolute: false, line: 14 });
    expect(parseFileLink("Dockerfile:10")).toEqual({ path: "Dockerfile", absolute: false, line: 10 });
    expect(parseFileLink("javascript:123")).toBeUndefined();
    expect(parseFileLink("src/App.tsx:42:3-50:9")).toEqual({
      path: "src/App.tsx",
      absolute: false,
      line: 42,
      column: 3,
    });
    expect(parseFileLink("src/App.tsx#L42C5-L60C10")).toEqual({
      path: "src/App.tsx",
      absolute: false,
      line: 42,
      column: 5,
    });
    expect(parseFileLink("modules/tide-video-editor/android/.gradle/")).toEqual({
      path: "modules/tide-video-editor/android/.gradle",
      absolute: false,
      isDirHint: true,
    });
  });

  it("matches macOS /private/tmp and /private/var symlinked roots", () => {
    expect(relativeToRoot("/private/tmp/wt/t1/src/App.tsx", "/tmp/wt/t1")).toBe("src/App.tsx");
    expect(relativeToRoot("/tmp/wt/t1/src/App.tsx", "/private/tmp/wt/t1")).toBe("src/App.tsx");
  });
});

describe("resolveCodePath", () => {
  it("resolves bare filenames, partial paths, exact paths with line ranges, and known extensionless files", () => {
    expect(resolveCodePath("ExportSheet.tsx", INDEX, ROOTS)).toEqual({
      kind: "file",
      path: "apps/mobile/components/ExportSheet.tsx",
    });
    expect(resolveCodePath("components/SubtitlesSheet.tsx:12-20", INDEX, ROOTS)).toEqual({
      kind: "file",
      path: "apps/mobile/components/SubtitlesSheet.tsx",
      line: 12,
    });
    expect(resolveCodePath("Dockerfile", INDEX, ROOTS)).toEqual({
      kind: "file",
      path: "Dockerfile",
    });
  });

  it("resolves indexed directories and untracked/gitignored directories whose parent is in the repo", () => {
    expect(resolveCodePath("modules/tide-video-editor/android/", INDEX, ROOTS)).toEqual({
      kind: "dir",
      path: "modules/tide-video-editor/android",
    });
    expect(resolveCodePath("modules/tide-video-editor/android/.gradle/", INDEX, ROOTS)).toEqual({
      kind: "dir",
      path: "modules/tide-video-editor/android/.gradle",
    });
    expect(resolveCodePath("modules/tide-video-editor/android/.gradle", INDEX, ROOTS)).toEqual({
      kind: "file",
      path: "modules/tide-video-editor/android/.gradle",
      unindexed: true,
    });
  });

  it("reports ambiguous bare filenames so callers can launch QuickOpen", () => {
    expect(resolveCodePath("index.ts", INDEX, ROOTS)).toEqual({
      kind: "ambiguous",
      query: "index.ts",
      candidates: ["apps/mobile/index.ts", "apps/web/index.ts"],
    });
  });

  it("never linkifies npm package specifiers, code expressions, CLI flags, or web routes", () => {
    for (const token of [
      "expo-file-system/legacy",
      "expo-media-library/legacy",
      "console.log",
      "v0.4.2",
      "@tide/contracts",
      "--force",
      "/api/v1/users",
      "Array.from()",
      "foo = bar",
    ]) {
      expect(resolveCodePath(token, INDEX, ROOTS), token).toBeUndefined();
    }
  });

  it("resolves absolute paths inside the repo and external OS file paths", () => {
    expect(resolveCodePath("/Users/mac/dev/tide-reel/packages/core/src/purchases.ts:8", INDEX, ROOTS)).toEqual({
      kind: "file",
      path: "packages/core/src/purchases.ts",
      line: 8,
    });
    expect(resolveCodePath("/Users/mac/.gemini/brain/plan.md", INDEX, ROOTS)).toEqual({
      kind: "external",
      file: { path: "/Users/mac/.gemini/brain/plan.md", absolute: true },
    });
  });
});

describe("resolveExplicitLink", () => {
  it("resolves bare filename markdown links via the thread file index", () => {
    const parsed = parseFileLink("SubtitlesSheet.tsx#L25")!;
    expect(resolveExplicitLink(parsed, INDEX, ROOTS)).toEqual({
      kind: "file",
      path: "apps/mobile/components/SubtitlesSheet.tsx",
      line: 25,
    });
  });

  it("resolves directory markdown links to dir targets", () => {
    const parsed = parseFileLink("modules/tide-video-editor/android/")!;
    expect(resolveExplicitLink(parsed, INDEX, ROOTS)).toEqual({
      kind: "dir",
      path: "modules/tide-video-editor/android",
    });
  });
});
