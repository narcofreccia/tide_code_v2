import { describe, expect, it } from "vitest";
import { backgroundAgentsText, backgroundAgentsTip } from "./vocab.ts";

describe("background work wording", () => {
  it("names shell commands apart from agents", () => {
    expect(backgroundAgentsText(2)).toBe("2 agents in background");
    expect(backgroundAgentsText(2, 2)).toBe("2 shell commands in background");
    expect(backgroundAgentsText(3, 1)).toBe("2 agents, 1 shell command in background");
    expect(backgroundAgentsTip(1, 1)).toBe("1 shell command working in the background");
    expect(backgroundAgentsTip(2, 1)).toBe("1 sub-agent, 1 shell command working in the background");
  });
});
