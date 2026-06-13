import { createServer } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { tryPickPort } from "../src/main/core/port-picker";

async function occupyPort(port: number): Promise<{ close: () => Promise<void> }> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve());
  });
  return {
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      })
  };
}

describe("tryPickPort", () => {
  it("returns the preferred port when it is free", async () => {
    const result = await tryPickPort(18716);
    expect(result.port).toBe(18716);
    expect(result.message).toBeNull();
  });

  it("returns the next available port when preferred is occupied", async () => {
    const lock = await occupyPort(18717);
    const result = await tryPickPort(18717, 5);
    expect(result.port).not.toBe(18717);
    expect(result.port).toBeGreaterThanOrEqual(18718);
    expect(result.port).toBeLessThanOrEqual(18722);
    expect(result.message).toContain("被占用");
    expect(result.message).toContain("18717");
    expect(result.message).toContain(String(result.port));
    await lock.close();
  });

  it("returns an OS-assigned port when preferred and all candidates are occupied", async () => {
    const locks: { close: () => Promise<void> }[] = [];
    for (let p = 18730; p <= 18740; p++) {
      locks.push(await occupyPort(p));
    }
    const result = await tryPickPort(18730, 10);
    // OS should assign some free ephemeral port when all candidates are taken
    expect(result.port).toBeGreaterThan(0);
    expect(result.port).not.toBe(18730);
    expect(result.message).toContain("均被占用");
    for (const lock of locks) {
      await lock.close();
    }
  });

  it("makes a second attempt clean the first occupied port after release", async () => {
    const lock = await occupyPort(18750);
    const first = await tryPickPort(18750, 3);
    expect(first.port).not.toBe(18750);
    await lock.close();

    // Now 18750 is free again
    const second = await tryPickPort(18750, 3);
    expect(second.port).toBe(18750);
    expect(second.message).toBeNull();
  });
});
