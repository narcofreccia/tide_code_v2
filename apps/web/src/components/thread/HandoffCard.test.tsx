import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { Handoff, ProviderStatusDto } from "@tide/contracts";
import { HandoffCard, handoffCoverage, handoffSideName } from "./HandoffCard.tsx";
import { placeholderStatus, resetProviders, setProvidersForTest } from "../../state/providers.ts";

const handoff: Handoff = {
  id: "h1",
  threadId: "t1",
  sourceThreadId: "t1",
  fromProvider: "claude",
  toProvider: "codex",
  strategy: "full",
  coveredTurnIds: ["a", "b", "c"],
  omittedTurnIds: ["d"],
  text: "history",
  createdAt: 1,
};

const withModels = (kind: ProviderStatusDto["kind"], models: { id: string; label: string }[]): ProviderStatusDto => ({ ...placeholderStatus(kind), installed: true, loggedIn: true, models });

afterEach(() => {
  cleanup();
  resetProviders();
});

describe("HandoffCard", () => {
  it("reads the coverage of the recency selection", () => {
    expect(handoffCoverage(handoff)).toBe("covers 3 turns, 1 omitted");
  });

  it("names each side by the harness's model label, the raw id, or the harness", () => {
    const providers = [withModels("claude", [{ id: "claude-fable-5-2", label: "Fable 5.2" }])];
    expect(handoffSideName(providers, "claude", "claude-fable-5-2")).toBe("Fable 5.2");
    expect(handoffSideName(providers, "claude", "claude-unknown")).toBe("claude-unknown");
    expect(handoffSideName(providers, "codex", undefined)).toBe("Codex");
  });

  it("is a centred divider `Context handoff  Fable 5.2 → 4 Neon` with both harness marks", () => {
    setProvidersForTest([
      withModels("claude", [{ id: "claude-fable-5-2", label: "Fable 5.2" }]),
      withModels("antigravity", [{ id: "gemini-4-neon", label: "4 Neon" }]),
    ]);
    const { container } = render(
      <ul>
        <HandoffCard handoff={{ ...handoff, toProvider: "antigravity", fromModel: "claude-fable-5-2", toModel: "gemini-4-neon" }} delivery="inline" />
      </ul>,
    );
    const divider = screen.getByRole("button", { name: /Context handoff/ });
    expect(divider.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByLabelText("Fable 5.2 to 4 Neon")).toBeDefined();
    expect(screen.getByText("Fable 5.2")).toBeDefined();
    expect(screen.getByText("4 Neon")).toBeDefined();
    const marks = [...container.querySelectorAll("svg[data-provider]")].map((s) => s.getAttribute("data-provider"));
    expect(marks).toEqual(["claude", "antigravity"]);
  });

  it("opens to the strategy, mode, delivery, coverage and the text the harness was given", () => {
    render(
      <ul>
        <HandoffCard handoff={{ ...handoff, mode: "summary", summaryModel: "haiku" }} delivery="inline" />
      </ul>,
    );
    expect(screen.queryByText("history")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Context handoff/ }));
    expect(screen.getByText("summary brief")).toBeDefined();
    expect(screen.getByText("full")).toBeDefined();
    expect(screen.getByText("inline")).toBeDefined();
    expect(screen.getByText("covers 3 turns, 1 omitted")).toBeDefined();
    expect(screen.getByText("brief by haiku")).toBeDefined();
    expect(screen.getByText("history")).toBeDefined();
  });

  it("reads the judge's summary once the handoff was refined", () => {
    const refined: Handoff = { ...handoff, judge: { kept: 9, dropped: 3, source: "jev", confidence: 0.8666, at: 2 } };
    render(<ul><HandoffCard handoff={refined} delivery="inline" /></ul>);
    fireEvent.click(screen.getByRole("button", { name: /Context handoff/ }));
    expect(screen.getByText("12 items, 9 kept by judge (jev 0.87), 3 dropped")).toBeDefined();
    expect(screen.getByText("verbatim")).toBeDefined();
  });
});
