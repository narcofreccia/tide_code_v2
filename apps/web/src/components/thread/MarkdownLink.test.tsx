import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const rpcCalls: { method: string; params: unknown; opts: unknown }[] = [];
let rpcReply: () => Promise<{ ok: boolean; error?: string }> = async () => ({ ok: true });
vi.mock("../../state/model.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/model.ts")>()),
  call: (method: string, params: unknown, opts: unknown) => {
    rpcCalls.push({ method, params, opts });
    return rpcReply();
  },
}));

import { useEnvironments } from "../../state/environments.ts";
import { resetFiles, useFiles } from "../../state/files.ts";
import { useUi } from "../../state/ui.ts";
import { activeTab, threadTabs, useWorkbench } from "../../state/workbench.ts";
import { attachFakeStore, makeThread, modelWith, resetUi } from "../../testHarness.ts";
import { Markdown } from "./Markdown.tsx";
import { MarkdownThreadContext, markdownUrlTransform, parseFileLink, relativeToRoot } from "./MarkdownLink.tsx";

afterEach(() => {
  cleanup();
  resetUi();
  resetFiles();
  rpcCalls.length = 0;
  rpcReply = async () => ({ ok: true });
  useWorkbench.setState({ tabs: {}, active: {}, reveal: {}, treeVisible: false, quickOpen: false, quickOpenQuery: "" });
  useEnvironments.setState({ primaryId: undefined, environments: [], statuses: {} } as never);
  vi.restoreAllMocks();
});

describe("markdownUrlTransform & parseFileLink", () => {
  it("keeps file:, http(s):, vscode:, cursor:, and relative links while blocking javascript:/data:", () => {
    expect(markdownUrlTransform("file:///Users/mac/app/Menu.jsx#L42")).toBe("file:///Users/mac/app/Menu.jsx#L42");
    expect(markdownUrlTransform("https://example.com/docs")).toBe("https://example.com/docs");
    expect(markdownUrlTransform("src/components/Menu.jsx#L10-L20")).toBe("src/components/Menu.jsx#L10-L20");
    expect(markdownUrlTransform("javascript:alert(1)")).toBe("");
    expect(markdownUrlTransform("data:text/html,<script>1</script>")).toBe("");
  });

  it("parses file:// URLs, line ranges, colon line numbers, and percent-encoded paths", () => {
    expect(parseFileLink("file:///Users/mac/my%20app/Menu.jsx#L42-L60")).toEqual({
      path: "/Users/mac/my app/Menu.jsx",
      absolute: true,
      line: 42,
    });
    expect(parseFileLink("file:///Users/mac/app/a.ts:15:3")).toEqual({
      path: "/Users/mac/app/a.ts",
      absolute: true,
      line: 15,
      column: 3,
    });
    expect(parseFileLink("./src/App.tsx#L8")).toEqual({
      path: "src/App.tsx",
      absolute: false,
      line: 8,
    });
  });

  it("computes paths relative to a thread worktree or project root", () => {
    expect(relativeToRoot("/repo/src/Menu.jsx", "/repo")).toBe("src/Menu.jsx");
    expect(relativeToRoot("/Users/mac/.gemini/brain/plan.md", "/repo")).toBeUndefined();
    expect(relativeToRoot("C:\\wt\\t1\\src\\Menu.jsx", "C:\\wt\\t1")).toBe("src/Menu.jsx");
    expect(relativeToRoot("c:/WT/t1/src/Menu.jsx", "C:\\wt\\t1\\")).toBe("src/Menu.jsx");
    expect(relativeToRoot("\\\\nas\\repo\\a.ts", "\\\\nas\\repo")).toBe("a.ts");
    expect(relativeToRoot("C:\\wt\\t10\\a.ts", "C:\\wt\\t1")).toBeUndefined();
    expect(parseFileLink("\\\\nas\\repo\\a.ts")?.absolute).toBe(true);
  });
});

describe("Markdown link clicks", () => {
  it("preserves file:// href (never blank href='') and opens an in-repo file in the Workbench + switches to split view", async () => {
    const thread = makeThread("t1", { projectId: "p1", worktreePath: "/tmp/wt/t1" });
    attachFakeStore(
      modelWith({
        projects: { p1: { id: "p1", title: "Demo", rootPath: "/Users/mac/dev/demo", createdAt: 1, updatedAt: 1 } },
        threads: { t1: thread },
      }),
    );
    useUi.setState({ view: "thread", selectedThreadId: "t1", focusMode: "thread" });

    render(<Markdown text="Fixed in [MenuGraphicStudioDialog.jsx](file:///Users/mac/dev/demo/src/MenuGraphicStudioDialog.jsx#L42)." />);
    const link = screen.getByRole("link", { name: "MenuGraphicStudioDialog.jsx" });
    expect(link.getAttribute("href")).toBe("file:///Users/mac/dev/demo/src/MenuGraphicStudioDialog.jsx#L42");

    fireEvent.click(link);
    await waitFor(() => {
      expect(threadTabs("t1").some((tab) => tab.kind === "file" && tab.path === "src/MenuGraphicStudioDialog.jsx")).toBe(true);
    });
    expect(activeTab("t1")).toEqual({ kind: "file", path: "src/MenuGraphicStudioDialog.jsx" });
    expect(useWorkbench.getState().reveal["t1:src/MenuGraphicStudioDialog.jsx"]).toMatchObject({ line: 42 });
    expect(useUi.getState().focusMode).toBe("split");
  });

  it("opens out-of-workspace file:// links (like Antigravity artifacts) via workspace.openExternal without reloading", async () => {
    attachFakeStore(modelWith({ threads: { t1: makeThread("t1") } }));
    useEnvironments.setState({
      primaryId: "env-local",
      environments: [
        {
          id: "env-local",
          name: "Local",
          isLocal: true,
          routes: [{ kind: "local", wsUrl: "ws://127.0.0.1:3777/ws" }],
        },
      ],
      statuses: { "env-local": { state: "connected" } },
    } as never);
    useUi.setState({ view: "thread", selectedThreadId: "t1", focusMode: "thread" });

    render(<Markdown text="Review [creative_upgrade_plan.md](file:///Users/mac/.gemini/antigravity-cli/brain/abc/creative_upgrade_plan.md)." />);
    const link = screen.getByRole("link", { name: "creative_upgrade_plan.md" });
    fireEvent.click(link);

    await waitFor(() => {
      expect(rpcCalls).toEqual([
        {
          method: "workspace.openExternal",
          params: { url: "vscode://file/Users/mac/.gemini/antigravity-cli/brain/abc/creative_upgrade_plan.md" },
          opts: { envId: "env-local" },
        },
      ]);
    });
  });

  it("opens https:// links via workspace.openExternal locally and falls back to window.open when unavailable", async () => {
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
    attachFakeStore(modelWith({}));
    render(<Markdown text="See [docs](https://example.com/guide)." />);
    const link = screen.getByRole("link", { name: "docs" });
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.hasAttribute("node")).toBe(false);
    fireEvent.click(link);
    await waitFor(() => {
      expect(rpcCalls).toEqual([{ method: "workspace.openExternal", params: { url: "https://example.com/guide" }, opts: undefined }]);
    });

    rpcReply = async () => ({ ok: false, error: "unavailable" });
    fireEvent.click(link);
    await waitFor(() => {
      expect(openSpy).toHaveBeenCalledWith("https://example.com/guide", "_blank", "noopener,noreferrer");
    });
  });

  it("resolves bare filename markdown links against the thread file index", async () => {
    const thread = makeThread("t1", { projectId: "p1", worktreePath: "/tmp/wt/t1" });
    attachFakeStore(
      modelWith({
        projects: { p1: { id: "p1", title: "Demo", rootPath: "/Users/mac/dev/demo", createdAt: 1, updatedAt: 1 } },
        threads: { t1: thread },
      }),
    );
    useFiles.setState({
      indexes: {
        t1: {
          loading: false,
          data: {
            paths: ["apps/mobile/components/SubtitlesSheet.tsx", "apps/mobile/components/ExportSheet.tsx"],
            truncated: false,
          },
        },
      },
    });
    useUi.setState({ view: "thread", selectedThreadId: "t1", focusMode: "thread" });

    render(
      <MarkdownThreadContext.Provider value="t1">
        <Markdown text="See [SubtitlesSheet.tsx](SubtitlesSheet.tsx:14-22)." />
      </MarkdownThreadContext.Provider>,
    );
    fireEvent.click(screen.getByRole("link", { name: "SubtitlesSheet.tsx" }));

    await waitFor(() => {
      expect(activeTab("t1")).toEqual({ kind: "file", path: "apps/mobile/components/SubtitlesSheet.tsx" });
    });
    expect(useWorkbench.getState().reveal["t1:apps/mobile/components/SubtitlesSheet.tsx"]).toMatchObject({ line: 14 });
    expect(useUi.getState().focusMode).toBe("split");
  });

  it("linkifies inline code repo files and directories, skips package imports and fenced blocks, and opens QuickOpen on ambiguity", async () => {
    const thread = makeThread("t1", { projectId: "p1", worktreePath: "/tmp/wt/t1" });
    attachFakeStore(
      modelWith({
        projects: { p1: { id: "p1", title: "Demo", rootPath: "/Users/mac/dev/demo", createdAt: 1, updatedAt: 1 } },
        threads: { t1: thread },
      }),
    );
    useFiles.setState({
      indexes: {
        t1: {
          loading: false,
          data: {
            paths: [
              "apps/mobile/components/ExportSheet.tsx",
              "apps/mobile/index.ts",
              "apps/web/index.ts",
              "modules/tide-video-editor/android/build.gradle",
            ],
            truncated: false,
          },
        },
      },
    });
    useUi.setState({ view: "thread", selectedThreadId: "t1", focusMode: "thread" });

    const text = [
      "- 12 files import `expo-file-system/legacy` (+ `ExportSheet.tsx` imports `expo-media-library/legacy`).",
      "- Untracked `modules/tide-video-editor/android/.gradle/` and ambiguous `index.ts`.",
      "- Already linked [`ExportSheet.tsx`](apps/mobile/components/ExportSheet.tsx).",
      "",
      "```",
      "ExportSheet.tsx",
      "```",
    ].join("\n");

    const { container } = render(
      <MarkdownThreadContext.Provider value="t1">
        <Markdown text={text} />
      </MarkdownThreadContext.Provider>,
    );

    // Package specifiers stay plain <code>, never links
    expect(screen.queryByRole("link", { name: "expo-file-system/legacy" })).toBeNull();
    expect(screen.queryByRole("link", { name: "expo-media-library/legacy" })).toBeNull();

    // Fenced code block stays plain <code> inside <pre>, never a link
    const pre = container.querySelector("pre")!;
    expect(pre.querySelector("a")).toBeNull();

    // Nested `code` inside an explicit markdown link does not create nested <a> tags
    expect(container.querySelector("a a")).toBeNull();

    // Clicking inline `ExportSheet.tsx` opens the resolved file tab
    const codeLink = container.querySelector<HTMLAnchorElement>("a[data-code-link][href='apps/mobile/components/ExportSheet.tsx']")!;
    expect(codeLink).toBeTruthy();
    fireEvent.click(codeLink);
    await waitFor(() => {
      expect(activeTab("t1")).toEqual({ kind: "file", path: "apps/mobile/components/ExportSheet.tsx" });
    });
    expect(useUi.getState().focusMode).toBe("split");

    // Clicking inline `modules/tide-video-editor/android/.gradle/` reveals it in the file tree
    useUi.setState({ focusMode: "thread" });
    const dirLink = container.querySelector<HTMLAnchorElement>(
      "a[data-code-link][href='modules/tide-video-editor/android/.gradle/']",
    )!;
    expect(dirLink).toBeTruthy();
    fireEvent.click(dirLink);
    await waitFor(() => {
      expect(useUi.getState().focusMode).toBe("split");
      expect(useWorkbench.getState().treeVisible).toBe(true);
      expect(useFiles.getState().selected["t1"]).toBe("modules/tide-video-editor/android/.gradle");
      expect(useFiles.getState().expanded["t1:modules/tide-video-editor/android/.gradle"]).toBe(true);
    });

    // Clicking ambiguous `index.ts` opens QuickOpen pre-filled with `index.ts`
    const ambigLink = container.querySelector<HTMLAnchorElement>("a[data-code-link][href='index.ts']")!;
    expect(ambigLink).toBeTruthy();
    fireEvent.click(ambigLink);
    await waitFor(() => {
      expect(useWorkbench.getState().quickOpen).toBe(true);
      expect(useWorkbench.getState().quickOpenQuery).toBe("index.ts");
    });
  });

  it("does not navigate when clicking an inline code link while text is selected (Cite)", () => {
    const thread = makeThread("t1", { projectId: "p1", worktreePath: "/tmp/wt/t1" });
    attachFakeStore(modelWith({ threads: { t1: thread } }));
    useFiles.setState({
      indexes: { t1: { loading: false, data: { paths: ["src/ExportSheet.tsx"], truncated: false } } },
    });
    useUi.setState({ view: "thread", selectedThreadId: "t1", focusMode: "thread" });
    vi.spyOn(window, "getSelection").mockReturnValue({ toString: () => "ExportSheet.tsx" } as Selection);

    render(
      <MarkdownThreadContext.Provider value="t1">
        <Markdown text="Check `ExportSheet.tsx`." />
      </MarkdownThreadContext.Provider>,
    );
    fireEvent.click(screen.getByRole("link", { name: "ExportSheet.tsx" }));
    expect(threadTabs("t1").some((tab) => tab.kind === "file")).toBe(false);
    expect(useUi.getState().focusMode).toBe("thread");
  });
});
