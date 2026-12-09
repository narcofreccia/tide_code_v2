import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import type { ProviderKind } from "@tide/contracts";
import { ProviderLogo, brandToneClass } from "./ProviderLogo.tsx";

afterEach(cleanup);

const KINDS: ProviderKind[] = ["claude", "codex", "antigravity", "opencode", "pi", "acp"];

describe("ProviderLogo", () => {
  it.each(KINDS)("draws a distinct %s mark at the asked size, hidden from assistive tech by default", (kind) => {
    const { container } = render(<ProviderLogo provider={kind} size={20} />);
    const svg = container.querySelector("svg")!;
    expect(svg.getAttribute("data-provider")).toBe(kind);
    expect(svg.getAttribute("width")).toBe("20");
    expect(svg.getAttribute("aria-hidden")).toBe("true");
    expect(svg.innerHTML).not.toBe("");
  });

  it("gives every harness its own drawing", () => {
    const drawings = KINDS.map((kind) => {
      const { container, unmount } = render(<ProviderLogo provider={kind} mono />);
      const html = container.querySelector("svg")!.innerHTML;
      unmount();
      return html;
    });
    expect(new Set(drawings).size).toBe(KINDS.length);
  });

  it("is a labelled image when given a label", () => {
    render(<ProviderLogo provider="claude" label="Claude Code" />);
    expect(screen.getByRole("img", { name: "Claude Code" })).toBeDefined();
  });

  it("shows an ACP agent's registry icon instead of the generic mark", () => {
    const { container } = render(<ProviderLogo provider="acp" iconUrl="https://cdn.example/gemini.svg" size={14} label="Gemini CLI" />);
    const img = container.querySelector("img")!;
    expect(img.getAttribute("src")).toBe("https://cdn.example/gemini.svg");
    expect(img.getAttribute("alt")).toBe("Gemini CLI");
    expect(container.querySelector("svg")).toBeNull();
  });

  it("brand tones differ per harness", () => {
    expect(brandToneClass("claude")).not.toBe(brandToneClass("antigravity"));
  });
});
