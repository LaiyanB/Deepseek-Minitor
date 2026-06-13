import { describe, expect, it } from "vitest";

describe("collector index", () => {
  it("exports expected functions", async () => {
    const mod = await import("../src/main/collectors/index");
    expect(typeof mod.runCollectors).toBe("function");
    expect(typeof mod.getCollectorStatus).toBe("function");
  });

  it("getCollectorStatus returns status for all three sources", async () => {
    const mod = await import("../src/main/collectors/index");
    const status = await mod.getCollectorStatus();
    expect(status).toHaveProperty("reasonix");
    expect(status).toHaveProperty("opencode");
    expect(status).toHaveProperty("hermes");
    expect(typeof status.reasonix.available).toBe("boolean");
    expect(typeof status.opencode.count).toBe("number");
  });
});
