import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { TimelineDivider } from "./TimelineDivider.tsx";

afterEach(cleanup);

describe("TimelineDivider", () => {
  it("is a quiet centred label with its detail, not a control, when it opens nothing", () => {
    render(
      <ul>
        <TimelineDivider icon="circleStop" label="Run interrupted" detail="· Stopped by user" tone="danger" testId="d" />
      </ul>,
    );
    expect(screen.getByText("Run interrupted")).toBeDefined();
    expect(screen.getByText("· Stopped by user")).toBeDefined();
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByTestId("d").getAttribute("data-tone")).toBe("danger");
  });

  it("becomes a toggle that shows its drawer only while expanded", () => {
    const onClick = vi.fn();
    const { rerender } = render(
      <ul>
        <TimelineDivider icon="arrowsSwap" label="Context handoff" expanded={false} onClick={onClick}>
          <p>drawer</p>
        </TimelineDivider>
      </ul>,
    );
    const button = screen.getByRole("button", { name: /Context handoff/ });
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("drawer")).toBeNull();
    fireEvent.click(button);
    expect(onClick).toHaveBeenCalledOnce();
    rerender(
      <ul>
        <TimelineDivider icon="arrowsSwap" label="Context handoff" expanded onClick={onClick}>
          <p>drawer</p>
        </TimelineDivider>
      </ul>,
    );
    expect(screen.getByText("drawer")).toBeDefined();
  });
});
