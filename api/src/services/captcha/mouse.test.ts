import type { Page } from "puppeteer-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  highlightRandomText,
  humanMouseEnabled,
  installHumanMouse,
  irregularPath,
  type Point,
} from "./mouse.js";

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

describe("humanMouseEnabled", () => {
  it("is on unless switched off", () => {
    expect(humanMouseEnabled({})).toBe(true);
    expect(humanMouseEnabled({ IRREGULAR_MOUSE: "true" })).toBe(true);
    expect(humanMouseEnabled({ IRREGULAR_MOUSE: "false" })).toBe(false);
    expect(humanMouseEnabled({ IRREGULAR_MOUSE: " Off " })).toBe(false);
    expect(humanMouseEnabled({ IRREGULAR_MOUSE: "0" })).toBe(false);
  });
});

describe("installHumanMouse", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  type Event = ["move", number, number] | ["down"] | ["up"];

  /** A mouse that records events and clicks the way Puppeteer's does: move, press, wait, release. */
  function fakePage() {
    const events: Event[] = [];
    const moveOptions: unknown[] = [];
    const mouse = {
      async move(x: number, y: number, options?: unknown) {
        events.push(["move", x, y]);
        moveOptions.push(options);
      },
      async down() {
        events.push(["down"]);
      },
      async up() {
        events.push(["up"]);
      },
      async click(x: number, y: number, options: { delay?: number } = {}) {
        await this.move(x, y);
        await this.down();
        if (options.delay) await new Promise((r) => setTimeout(r, options.delay));
        await this.up();
      },
    };
    return { page: { mouse } as unknown as Page, events, moveOptions };
  }

  async function settle<T>(work: Promise<T>): Promise<T> {
    await vi.runAllTimersAsync();
    return work;
  }

  const moves = (events: Event[]) =>
    events.filter((e): e is ["move", number, number] => e[0] === "move");

  it("turns a jump into a curved walk that ends exactly on the target", async () => {
    vi.stubEnv("IRREGULAR_MOUSE", "true");
    vi.useFakeTimers();
    const { page, events } = fakePage();
    installHumanMouse(page, seeded(1));
    await settle(page.mouse.move(400, 300));
    const path = moves(events);
    expect(path.length).toBeGreaterThan(6);
    expect(path[path.length - 1]).toEqual(["move", 400, 300]);
  });

  it("leaves a tiny move alone", async () => {
    vi.stubEnv("IRREGULAR_MOUSE", "true");
    vi.useFakeTimers();
    const { page, events } = fakePage();
    installHumanMouse(page, seeded(1));
    await settle(page.mouse.move(400, 300));
    events.length = 0;
    await settle(page.mouse.move(401, 301));
    expect(events).toEqual([["move", 401, 301]]);
  });

  it("clicks near the requested point, pausing before it presses", async () => {
    vi.stubEnv("IRREGULAR_MOUSE", "true");
    vi.useFakeTimers();
    const { page, events } = fakePage();
    installHumanMouse(page, seeded(2));
    await settle(page.mouse.click(250, 180));

    expect(events.filter((e) => e[0] === "down")).toHaveLength(1);
    expect(events.filter((e) => e[0] === "up")).toHaveLength(1);
    const down = events.findIndex((e) => e[0] === "down");
    expect(down).toBeGreaterThan(6); // it travelled there first
    const [, x, y] = events[down - 1] as ["move", number, number];
    expect(Math.abs(x - 250)).toBeLessThanOrEqual(2.5);
    expect(Math.abs(y - 180)).toBeLessThanOrEqual(2.5);
    expect(events[events.length - 1]).toEqual(["up"]);
  });

  it("leaves a drag exactly as asked while the button is held", async () => {
    vi.stubEnv("IRREGULAR_MOUSE", "true");
    vi.useFakeTimers();
    const { page, events, moveOptions } = fakePage();
    installHumanMouse(page, seeded(3));
    await settle(page.mouse.move(100, 100));
    events.length = 0;
    moveOptions.length = 0;

    await page.mouse.down();
    await page.mouse.move(180, 100, { steps: 10 });
    await page.mouse.move(260, 100, { steps: 10 });
    await page.mouse.up();

    expect(events).toEqual([["down"], ["move", 180, 100], ["move", 260, 100], ["up"]]);
    expect(moveOptions).toEqual([{ steps: 10 }, { steps: 10 }]);
  });

  it("does nothing different when switched off", async () => {
    vi.stubEnv("IRREGULAR_MOUSE", "false");
    vi.useFakeTimers();
    const { page, events } = fakePage();
    installHumanMouse(page, seeded(4));
    await settle(page.mouse.move(400, 300));
    await settle(page.mouse.click(10, 20));
    expect(events).toEqual([["move", 400, 300], ["move", 10, 20], ["down"], ["up"]]);
  });

  it("can be installed twice without doubling up", async () => {
    vi.stubEnv("IRREGULAR_MOUSE", "true");
    vi.useFakeTimers();
    const { page, events } = fakePage();
    installHumanMouse(page, seeded(5));
    installHumanMouse(page, seeded(5));
    await settle(page.mouse.click(250, 180));
    expect(events.filter((e) => e[0] === "down")).toHaveLength(1);
    expect(events.filter((e) => e[0] === "up")).toHaveLength(1);
  });

  it("ignores a page that has no mouse", () => {
    expect(() => installHumanMouse({} as Page)).not.toThrow();
  });
});
