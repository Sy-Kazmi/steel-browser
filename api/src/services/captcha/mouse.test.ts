import type { Page } from "puppeteer-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { highlightRandomText, irregularPath, type Point } from "./mouse.js";

/** Small seeded generator so each test sees the same "random" numbers every run. */
function seeded(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Farthest any point strays from the straight line between `from` and `to`. */
function maxDeviation(path: Point[], from: Point, to: Point): number {
  const len = Math.hypot(to.x - from.x, to.y - from.y);
  return Math.max(
    ...path.map(
      (p) => Math.abs((to.x - from.x) * (from.y - p.y) - (from.x - p.x) * (to.y - from.y)) / len,
    ),
  );
}

describe("irregularPath", () => {
  const from = { x: 100, y: 100 };
  const to = { x: 500, y: 320 };

  it("ends exactly on the target", () => {
    for (let seed = 1; seed <= 20; seed++) {
      const path = irregularPath(from, to, seeded(seed));
      expect(path[path.length - 1]).toEqual(to);
    }
  });

  it("is not a straight line", () => {
    for (let seed = 1; seed <= 20; seed++) {
      const path = irregularPath(from, to, seeded(seed));
      expect(maxDeviation(path, from, to)).toBeGreaterThan(1.5);
    }
  });

  it("differs from one move to the next", () => {
    const a = irregularPath(from, to, seeded(1));
    const b = irregularPath(from, to, seeded(2));
    expect(a).not.toEqual(b);
  });

  it("only produces real, bounded coordinates", () => {
    for (let seed = 1; seed <= 20; seed++) {
      const path = irregularPath(from, to, seeded(seed));
      expect(path.length).toBeGreaterThan(5);
      expect(path.length).toBeLessThan(130);
      for (const p of path) {
        expect(Number.isFinite(p.x)).toBe(true);
        expect(Number.isFinite(p.y)).toBe(true);
        expect(Math.abs(p.x - 300)).toBeLessThan(600);
        expect(Math.abs(p.y - 210)).toBeLessThan(600);
      }
    }
  });

  it("can overshoot a long move and come back", () => {
    const overshoots = Array.from({ length: 60 }, (_, i) =>
      irregularPath(from, to, seeded(i + 1)),
    ).filter((path) => path.some((p) => p.x > to.x + 3 && p.y > to.y + 1));
    expect(overshoots.length).toBeGreaterThan(0);
  });

  it("returns just the target when already there", () => {
    expect(irregularPath(to, { x: to.x + 1, y: to.y }, seeded(1))).toEqual([
      { x: to.x + 1, y: to.y },
    ]);
  });
});

describe("highlightRandomText", () => {
  afterEach(() => vi.useRealTimers());

  /** A stand-in page whose in-page lookup returns `spot` and whose mouse records every call. */
  function fakePage(spot: unknown) {
    const calls: Array<[string, number?, number?]> = [];
    const page = {
      evaluate: async () => spot,
      mouse: {
        move: async (x: number, y: number) => void calls.push(["move", x, y]),
        down: async () => void calls.push(["down"]),
        up: async () => void calls.push(["up"]),
      },
    } as unknown as Page;
    return { page, calls };
  }

  async function run(page: Page, seed: number) {
    vi.useFakeTimers();
    const done = highlightRandomText(page, seeded(seed));
    await vi.runAllTimersAsync();
    return done;
  }

  it("drags from the start of the words to their end", async () => {
    const { page, calls } = fakePage({ left: 200, right: 320, y: 150 });
    expect(await run(page, 1)).toBe(true);

    const names = calls.map((c) => c[0]);
    expect(names.filter((n) => n === "down")).toHaveLength(1);
    expect(names.filter((n) => n === "up")).toHaveLength(1);
    const down = names.indexOf("down");
    const up = names.indexOf("up");
    expect(down).toBeGreaterThan(0); // the mouse travelled to the text first
    expect(up).toBeGreaterThan(down + 1); // and moved while the button was held

    // It presses just inside the left edge and lets go just inside the right edge.
    const [, pressX, pressY] = calls[down - 1];
    const [, releaseX, releaseY] = calls[up - 1];
    expect(pressX).toBeCloseTo(201, 5);
    expect(releaseX).toBeCloseTo(319, 5);
    expect(Math.abs(pressY! - 150)).toBeLessThan(2);
    expect(Math.abs(releaseY! - 150)).toBeLessThan(2);
  });

  it("does nothing when the page has no suitable text", async () => {
    const { page, calls } = fakePage(null);
    expect(await run(page, 1)).toBe(false);
    expect(calls).toEqual([]);
  });

  it("gives up quietly when looking at the page fails", async () => {
    const calls: unknown[] = [];
    const page = {
      evaluate: async () => {
        throw new Error("Execution context was destroyed");
      },
      mouse: { move: async () => void calls.push(1), down: async () => {}, up: async () => {} },
    } as unknown as Page;
    expect(await run(page, 1)).toBe(false);
    expect(calls).toEqual([]);
  });
});
