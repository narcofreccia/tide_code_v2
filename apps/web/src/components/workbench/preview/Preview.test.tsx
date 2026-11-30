import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { NO_SERVER, PreviewMenu, SERVER_HELP, manualPreviewUrl } from "./PreviewMenu.tsx";
import { PreviewTab, normalizePreviewUrl, previewSandbox } from "./PreviewTab.tsx";
import { activeTab, openPreviewTab, resetWorkbench, threadTabs } from "../../../state/workbench.ts";
import { attachFakeStore, makeThread, mockRpc, mockStream, modelWith, resetUi } from "../../../testHarness.ts";
import { useModel } from "../../../state/model.ts";
import { resetRun, useRun } from "../../../state/run.ts";
import { emptyReadModel } from "@tide/contracts";
import { act, waitFor } from "@testing-library/react";
import { getDraft } from "../../../state/drafts.ts";
import { formatInspectedElement } from "./inspectPrompt.ts";
import { useEnvironments } from "../../../state/environments.ts";

const owners = vi.hoisted(() => ({ projects: {} as Record<string, string>, threads: {} as Record<string, string> }));
vi.mock("../../../state/environments.ts", async (importActual) => ({
  ...(await importActual<typeof import("../../../state/environments.ts")>()),
  envOfProject: (id: string) => owners.projects[id],
  envOfThread: (id: string) => owners.threads[id],
}));

afterEach(() => {
  cleanup();
  resetRun();
  resetUi();
  useModel.setState({ model: emptyReadModel() });
  owners.projects = {};
  owners.threads = {};
  useEnvironments.setState({ environments: [], statuses: {}, primaryId: undefined });
  resetWorkbench();
});

describe("Preview", () => {
  it("lists the thread's ports and opens one as a preview tab", async () => {
    const rpc = mockRpc({
      "ports.list": () => ({ ports: [{ port: 5173, pid: 42, command: "vite", url: "http://localhost:5173" }] }),
    });
    render(<PreviewMenu threadId="t1" />);
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /5173/ }));
    expect(rpc).toHaveBeenCalledWith("ports.list", { threadId: "t1" });
    expect(activeTab("t1")).toEqual({ kind: "preview", url: "http://localhost:5173" });
  });

  it("says how to get a dev server when none listens, refreshes, and previews a typed URL", async () => {
    const rpc = mockRpc({ "ports.list": () => ({ ports: [] }) });
    render(<PreviewMenu threadId="t1" />);
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(await screen.findByText(NO_SERVER)).toBeDefined();
    const before = rpc.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(rpc.mock.calls.length).toBe(before + 1);
    const field = screen.getByLabelText("Preview a URL");
    fireEvent.change(field, { target: { value: "4321" } });
    fireEvent.submit(field.closest("form") as HTMLFormElement);
    expect(activeTab("t1")).toEqual({ kind: "preview", url: "http://localhost:4321" });
    expect(manualPreviewUrl("localhost:3000/x")).toBe("http://localhost:3000/x");
  });

  it("points ports and bare port numbers at the thread's remote host", async () => {
    useEnvironments.setState({ environments: [{ id: "env-R", name: "R", routes: [{ kind: "lan", url: "ws://192.168.1.20:3777/ws", priority: 0 }], addedAt: 1 }] });
    owners.projects = {};
    owners.threads = { t1: "env-R" };
    mockRpc({ "ports.list": () => ({ ports: [{ port: 5173, pid: 42, command: "vite", url: "http://127.0.0.1:5173" }] }) });
    render(<PreviewMenu threadId="t1" />);
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(screen.getByLabelText("Preview a URL").getAttribute("placeholder")).toBe("http://192.168.1.20:3000");
    fireEvent.click(await screen.findByRole("menuitem", { name: /5173/ }));
    expect(activeTab("t1")).toEqual({ kind: "preview", url: "http://192.168.1.20:5173/" });
    expect(manualPreviewUrl("4321", "env-R")).toBe("http://192.168.1.20:4321");
  });

  it("keeps one preview tab per thread and retargets it from the URL bar", () => {
    openPreviewTab("t1", "http://localhost:3000");
    render(<PreviewTab threadId="t1" url="http://localhost:3000" />);
    const frame = screen.getByTitle("Preview") as HTMLIFrameElement;
    expect(frame.getAttribute("src")).toBe("http://localhost:3000");
    expect(screen.getByRole("link", { name: "Open in browser" }).getAttribute("href")).toBe("http://localhost:3000");
    const url = screen.getByLabelText("Preview URL");
    fireEvent.change(url, { target: { value: "localhost:3000/about" } });
    fireEvent.submit(url.closest("form") as HTMLFormElement);
    expect(threadTabs("t1").filter((t) => t.kind === "preview")).toEqual([
      { kind: "preview", url: "http://localhost:3000/about" },
    ]);
  });

  it("never grants same-origin to a page on Tide's own origin", () => {
    expect(previewSandbox("http://127.0.0.1:59999/")).toContain("allow-same-origin");
    expect(previewSandbox(window.location.origin)).not.toContain("allow-same-origin");
    expect(normalizePreviewUrl(" https://x.dev ")).toBe("https://x.dev");
  });

  it("offers a one-click Run stack in the empty state (no embedded panel), and the strip above a live preview", async () => {
    attachFakeStore(modelWith({ threads: { t1: makeThread("t1", { projectId: "p1" }) } }));
    // no profile: nothing to start, so the click opens the Run panel instead
    const rpc = mockRpc({ "ports.list": () => ({ ports: [] }), "run.profiles.get": () => ({ repos: [] }) });
    mockStream();
    render(<PreviewMenu threadId="t1" />);
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    const run = await screen.findByRole("button", { name: /Run stack/ });
    expect(screen.queryByLabelText("Run stack")).toBeNull();
    fireEvent.click(run);
    expect(screen.queryByText(NO_SERVER)).toBeNull();
    await waitFor(() => expect(useRun.getState().panelOpen.t1).toBe(true));
    expect(rpc).toHaveBeenCalledWith("run.profiles.get", { projectId: "p1" });
    cleanup();
    render(<PreviewTab threadId="t1" url="http://localhost:3000" />);
    const strip = screen.getByLabelText("Run stack");
    // folded by default over a live preview
    expect(screen.getByRole("button", { name: "Run" }).getAttribute("aria-expanded")).toBe("false");
    expect(strip.textContent).toContain("0/0 up");
  });

  it("opens as a wide panel on the button's end edge with a one-line empty state and the help under the URL field", async () => {
    mockRpc({ "ports.list": () => ({ ports: [] }) });
    render(<PreviewMenu threadId="t1" />);
    const trigger = screen.getByRole("button", { name: "Preview" });
    (trigger.parentElement as HTMLElement).getBoundingClientRect = () => ({ top: 0, bottom: 28, left: 700, right: 760, width: 60, height: 28, x: 700, y: 0, toJSON: () => ({}) });
    fireEvent.click(trigger);
    const panel = screen.getByRole("dialog");
    expect(panel.className).toMatch(/panel/);
    expect(panel.style.left).toBe("760px");
    const note = await screen.findByText(NO_SERVER);
    expect(note.getAttribute("title")).toBe(SERVER_HELP);
    expect(note.className).toMatch(/note/);
    const form = screen.getByLabelText("Preview a URL").closest("form") as HTMLFormElement;
    expect(form.textContent).toContain(SERVER_HELP);
  });

  describe("Proxy and Inspect", () => {
    const ticket = { ticket: "tk", expiresAt: Date.now() + 60_000, pathPrefix: "/api/preview/tk/3000/" };
    const element = {
      selector: "#root > button:nth-of-type(1)",
      tag: "button",
      outerHTML: "<button>Go</button>",
      computedStyles: { color: "red" },
      boundingBox: { x: 1, y: 2, width: 30, height: 10 },
      consoleErrors: ["boom"],
    };
    const frameOf = () => screen.getByTitle("Preview") as HTMLIFrameElement;
    const message = (source: MessageEventSource | null, data: unknown) =>
      act(() => {
        window.dispatchEvent(new MessageEvent("message", { data, source }));
      });

    it("Proxy fetches a ticket and rewrites the iframe src; off restores the direct URL", async () => {
      const rpc = mockRpc({ "preview.ticket": () => ticket });
      render(<PreviewTab threadId="t1" url="http://localhost:3000/app?x=1" />);
      expect(frameOf().getAttribute("src")).toBe("http://localhost:3000/app?x=1");
      const proxy = screen.getByRole("button", { name: "Proxy" });
      expect(proxy.getAttribute("aria-pressed")).toBe("false");
      fireEvent.click(proxy);
      await waitFor(() => expect(frameOf().getAttribute("src")).toContain("/api/preview/tk/3000/app?x=1"));
      expect(rpc).toHaveBeenCalledWith("preview.ticket", { port: 3000 });
      expect(frameOf().getAttribute("src")).not.toContain("__tide_inspect");
      fireEvent.click(proxy);
      expect(frameOf().getAttribute("src")).toBe("http://localhost:3000/app?x=1");
    });

    it("shows an inline error when the ticket is refused", async () => {
      mockRpc({ "preview.ticket": () => { throw new Error("cannot proxy Tide's own port"); } });
      render(<PreviewTab threadId="t1" url="http://localhost:3000" />);
      fireEvent.click(screen.getByRole("button", { name: "Proxy" }));
      expect((await screen.findByRole("alert")).textContent).toContain("own port");
      expect(frameOf().getAttribute("src")).toBe("http://localhost:3000");
    });

    it("disables both toggles when the URL has no port", () => {
      render(<PreviewTab threadId="t1" url="http://example.com" />);
      expect((screen.getByRole("button", { name: "Proxy" }) as HTMLButtonElement).disabled).toBe(true);
      expect((screen.getByRole("button", { name: "Inspect" }) as HTMLButtonElement).disabled).toBe(true);
    });

    it("Inspect turns Proxy on, loads with the nonce, and adds a picked element to the composer", async () => {
      mockRpc({ "preview.ticket": () => ticket });
      render(<PreviewTab threadId="t1" url="http://localhost:3000/" />);
      fireEvent.click(screen.getByRole("button", { name: "Inspect" }));
      await waitFor(() => expect(frameOf().getAttribute("src")).toContain("__tide_inspect=1"));
      expect(screen.getByRole("button", { name: "Proxy" }).getAttribute("aria-pressed")).toBe("true");
      expect(screen.getByRole("button", { name: "Inspect" }).getAttribute("aria-pressed")).toBe("true");
      const nonce = new URL(frameOf().getAttribute("src") as string).searchParams.get("__tide_nonce") as string;
      expect(nonce).toMatch(/^[a-z0-9]+$/i);
      const win = frameOf().contentWindow as Window;

      message(win, { type: "tide:inspect-select", nonce: "wrong", element });
      message(window, { type: "tide:inspect-select", nonce, element });
      expect(getDraft("t1")?.text ?? "").toBe("");

      message(win, { type: "tide:inspect-select", nonce, element });
      expect(getDraft("t1")?.text).toBe(formatInspectedElement(element, "http://localhost:3000/"));
      expect(screen.getByText("Element added to composer")).toBeDefined();

      message(win, { type: "tide:inspect-paused", nonce });
      expect(screen.getByRole("button", { name: "Inspect" }).getAttribute("aria-pressed")).toBe("false");
    });
  });
});
