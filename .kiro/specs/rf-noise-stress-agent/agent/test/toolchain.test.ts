import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { AGENT_NAME } from "../src/index.js";

// Trivial smoke test to confirm Vitest + fast-check + TypeScript are wired up.
describe("toolchain", () => {
  it("imports the agent module", () => {
    expect(AGENT_NAME).toBe("rf-noise-stress-agent");
  });

  it("runs a fast-check property", () => {
    fc.assert(
      fc.property(fc.integer(), fc.integer(), (a, b) => {
        return a + b === b + a;
      }),
      { numRuns: 100 },
    );
  });
});
