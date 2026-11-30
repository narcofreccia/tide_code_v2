import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { emptyReadModel } from "@tide/contracts";
import { CompareView } from "./CompareView.tsx";
import { CompareChip } from "./CompareChip.tsx";
import { NewThreadDialogHost } from "../shell/NewThreadPopover.tsx";
import { attachFakeStore, makeMessage, makeThread, mockRpc, modelWith, resetUi } from "../../testHarness.ts";
import { useModel } from "../../state/model.ts";
import { resetProviders, setProvidersForTest } from "../../state/providers.ts";
import { PROVIDER_FIXTURE } from "../settings/fixtures.ts";
import { useUi } from "../../state/ui.ts";

afterEach(() => {
  cleanup();
  resetUi();
  resetProviders();
  useModel.setState({ model: emptyReadModel() });
  vi.clearAllMocks();
});

const project = { id: "p1", title: "Tide", rootPath: "/src/tide", createdAt: 1, updatedAt: 1 };

function race() {
  const a = makeThread("a", { title: "Race · Claude", projectId: "p1", compareGroupId: "g", createdAt: 1, status: "idle", totalCostUsd: 0.5, branch: "tide/a" });
  const b = makeThread("b", { title: "Race · Codex", projectId: "p1", compareGroupId: "g", createdAt: 2, status: "running", provider: "codex", branch: "tide/b" });
  const model = modelWith({
    projects: { p1: project },
    threads: { a, b },
    messages: {
      ma: makeMessage("ma", { threadId: "a", role: "assistant", text: "Added the limiter." }),
      mu: makeMessage("mu", { threadId: "a", role: "user", text: "Add rate limiting" }),
    },
    threadMessages: { a: ["mu", "ma"] },
  });
  return { fake: attachFakeStore(model), model };
}

const diff = {
  base: "x",
  head: "y",
  files: [
    { path: "src/limit.ts", status: "added", additions: 30, deletions: 0 },
    { path: "src/app.ts", status: "modified", additions: 2, deletions: 1 },
  ],
};

describe("CompareView", () => {
  it("renders each contender with cost, branch and a live diff summary", async () => {
    race();
    const rpc = mockRpc({ "vcs.threadDiff": () => diff });
    render(<CompareView groupId="g" />);
    expect(screen.getByText("Compare · 2 contenders")).toBeDefined();
    expect(screen.getByText("Add rate limiting")).toBeDefined();
    expect(screen.getByText("Added the limiter.")).toBeDefined();
    expect(screen.getByText("$0.50")).toBeDefined();
    expect(screen.getByText("tide/b")).toBeDefined();
    expect((await screen.findAllByText(/2 files/)).length).toBe(2);
    expect(screen.getAllByText("+32").length).toBe(2);
    expect(rpc).toHaveBeenCalledWith("vcs.threadDiff", { threadId: "a" });
  });

  it("picking a winner archives the siblings and opens the winner", async () => {
    const { fake } = race();
    mockRpc({ "vcs.threadDiff": () => diff });
    render(<CompareView groupId="g" />);
    fireEvent.click(within0(screen.getByRole("region", { name: "Race · Claude" }), "Pick winner"));
    fireEvent.click(within0(screen.getByRole("dialog"), "Pick winner"));
    await waitFor(() => expect(fake.dispatch).toHaveBeenCalled());
    const commands = fake.dispatch.mock.calls.map((c) => c[0] as { type: string; threadId: string });
    expect(commands).toEqual([expect.objectContaining({ type: "thread.archive", threadId: "b" })]);
    expect(useUi.getState().selectedThreadId).toBe("a");
  });

  it("shows a jump chip only while two contenders remain", () => {
    const { model } = race();
    render(<CompareChip thread={model.threads["a"]!} />);
    fireEvent.click(screen.getByRole("button", { name: "Compare (2)" }));
    expect(useUi.getState().selectedCompareGroupId).toBe("g");
    expect(useUi.getState().view).toBe("compare");
    cleanup();
    render(<CompareChip thread={{}} />);
    expect(screen.queryByRole("button")).toBeNull();
  });
});

function within0(section: HTMLElement, name: string): HTMLElement {
  const button = Array.from(section.querySelectorAll("button")).find((b) => b.textContent === name);
  if (!button) throw new Error(`no ${name} button`);
  return button;
}

describe("NewCompareFields", () => {
  it("fans one prompt out to N worktree threads sharing a compareGroupId", async () => {
    const fake = attachFakeStore(modelWith({ projects: { p1: project } }));
    let n = 0;
    fake.dispatch.mockImplementation(async (command: unknown) => {
      const type = (command as { type: string }).type;
      if (type !== "thread.create") return { seq: 0, events: [] };
      n += 1;
      return { seq: n, events: [{ seq: n, event: { type: "thread.created", thread: { id: `n${n}` } } }] };
    });
    setProvidersForTest(PROVIDER_FIXTURE);
    mockRpc({ "vcs.threadDiff": () => diff });
    render(<NewThreadDialogHost />);
    act(() => useUi.getState().openNewThread({ projectId: "p1", tab: "compare" }));
    fireEvent.change(screen.getByLabelText("Compare prompt"), { target: { value: "Add rate limiting" } });
    fireEvent.click(screen.getByRole("button", { name: "Start compare (2)" }));
    await waitFor(() => expect(useUi.getState().view).toBe("compare"));
    await waitFor(() => expect(fake.dispatch.mock.calls.filter((c) => (c[0] as { type: string }).type === "turn.request").length).toBe(2));
    const calls = fake.dispatch.mock.calls.map((c) => c[0] as Record<string, unknown>);
    const creates = calls.filter((c) => c["type"] === "thread.create");
    expect(creates.length).toBe(2);
    expect(new Set(creates.map((c) => c["compareGroupId"])).size).toBe(1);
    expect(creates.every((c) => c["useWorktree"] === true)).toBe(true);
    expect(useUi.getState().selectedCompareGroupId).toBe(creates[0]?.["compareGroupId"]);
    const turns = calls.filter((c) => c["type"] === "turn.request");
    expect(turns.map((t) => t["threadId"]).sort()).toEqual(["n1", "n2"]);
    expect(turns.every((t) => t["text"] === "Add rate limiting")).toBe(true);
  });
});
