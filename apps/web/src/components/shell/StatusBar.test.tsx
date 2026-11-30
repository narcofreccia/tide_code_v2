import { afterEach, describe, expect, it } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { StatusBar } from "./StatusBar.tsx";
import { attachFakeStore, makeThread, mockStream, modelWith, resetUi } from "../../testHarness.ts";
import { resetRun, useRun } from "../../state/run.ts";
import { session, status } from "../workbench/run/fixtures.ts";
import { useUi } from "../../state/ui.ts";
import { useServerSettings } from "../../state/serverSettings.ts";

afterEach(() => {
  cleanup();
  resetRun();
  resetUi();
});

describe("StatusBar", () => {
  it("reports the thread only while the thread is what the view shows", () => {
    attachFakeStore(modelWith({ threads: { t1: makeThread("t1", { worktreePath: "/w/t1", branch: "tide/t1" }) } }));
    useUi.setState({ selectedThreadId: "t1", view: "thread" });
    render(<StatusBar />);
    expect(screen.getByText(/thread:/)).toBeDefined();
    act(() => useUi.setState({ view: "mission" }));
    expect(screen.queryByText(/thread:/)).toBeNull();
    expect(screen.queryByText(/tide\/t1/)).toBeNull();
    act(() => useUi.setState({ view: "settings" }));
    expect(screen.queryByText(/thread:/)).toBeNull();
  });

  it("shows the tightest harness limit per window and hides it when the setting is off", () => {
    attachFakeStore(
      modelWith({
        threads: {
          t1: makeThread("t1", { rateLimit: { status: "ok", remainingPct: 38, note: "five_hour 62% used", at: 10 } }),
          t2: makeThread("t2", { rateLimit: { status: "ok", remainingPct: 82, note: "seven_day 18% used", at: 11 } }),
          t3: makeThread("t3", {
            provider: "codex",
            rateLimit: { status: "ok", remainingPct: 90, note: "codex 10% used (5h window)", at: 12 },
          }),
        },
      }),
    );
    render(<StatusBar />);
    const item = screen.getByRole("button", { name: "Claude 5h 62% · wk 18%" });
    act(() => item.click());
    expect(useUi.getState().view).toBe("usage");

    act(() =>
      useServerSettings.setState((s) => ({
        settings: { ...s.settings, glassBox: { ...s.settings.glassBox, limitsInStatusBar: false } },
      })),
    );
    expect(screen.queryByText(/5h 62%/)).toBeNull();
  });

  it("formats thread cost with formatUsd", () => {
    attachFakeStore(modelWith({ threads: { t1: makeThread("t1", { totalCostUsd: 0.004 }) } }));
    useUi.setState({ selectedThreadId: "t1", view: "thread" });
    render(<StatusBar />);
    expect(screen.getByText("<$0.01")).toBeDefined();
  });

  it("shows the stack chip while services are up or starting and opens the Run panel", () => {
    attachFakeStore(modelWith({ threads: { t1: makeThread("t1", { projectId: "p1" }) } }));
    useUi.setState({ selectedThreadId: "t1", view: "thread" });
    useUi.getState().setFocusMode("thread");
    const { streams } = mockStream();
    render(<StatusBar />);
    expect(screen.queryByTitle(/^Run stack:/)).toBeNull();
    const push = (chunk: unknown): void => act(() => streams.find((s) => s.method === "run.subscribe")?.push(chunk));
    push({ kind: "snapshot", session: session({ "backend.api": status("starting"), "frontend.web": status("starting") }) });
    expect(screen.getByTitle(/^Run stack:/).textContent).toBe("0/2");
    push({ kind: "service", key: "backend.api", status: status("running") });
    const chip = screen.getByTitle(/^Run stack:/);
    expect(chip.textContent).toBe("1/2");
    fireEvent.click(chip);
    expect(useUi.getState().focusMode).toBe("split");
    expect(useRun.getState().panelOpen.t1).toBe(true);
  });
});
