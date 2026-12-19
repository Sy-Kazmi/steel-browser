import type { CDPSession } from "puppeteer-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { click, drag, hover, type InputContext } from "./pointer.js";

afterEach(() => vi.unstubAllEnvs());

interface Sent {
  type: string;
  x: number;
  y: number;
}

/** A context that never halts, and a session that records every mouse event it is sent. */
function setup() {
  const sent: Sent[] = [];
  const pauses: number[] = [];
  const context = {
    inputTimeoutMs: 1000,
    blocked: () => ({ promise: new Promise<void>(() => {}), stop() {} }),
    touch() {},
    modifiers: () => 0,
    moved() {},
    press() {},
    holdKey() {},
    release: async () => {},
    halted: () => false,
    crashed: () => false,
    pause: async (ms: number) => void pauses.push(ms),
  } as InputContext;
  const session = {
    send: async (_method: string, params: Sent) => void sent.push(params),
  } as unknown as CDPSession;
  return { context, session, sent, pauses };
}

const ofType = (sent: Sent[], type: string) => sent.filter((e) => e.type === type);

describe("pointer commands with human-like movement", () => {
  it("click walks to the point, then presses and releases exactly there", async () => {
    vi.stubEnv("IRREGULAR_MOUSE", "true");
    const { context, session, sent, pauses } = setup();
    await click(context, session, { x: 300, y: 200 }, async () => {});

    const moves = ofType(sent, "mouseMoved");
    expect(moves.length).toBeGreaterThan(6);
    expect(moves[moves.length - 1]).toMatchObject({ x: 300, y: 200 });
    expect(ofType(sent, "mousePressed")).toHaveLength(1);
    expect(ofType(sent, "mouseReleased")).toHaveLength(1);
    expect(ofType(sent, "mousePressed")[0]).toMatchObject({ x: 300, y: 200 });
    // Every move comes before the press, and it waited before pressing and before letting go.
    expect(sent.findIndex((e) => e.type === "mousePressed")).toBe(moves.length);
    expect(pauses.some((ms) => ms >= 40)).toBe(true);
  });

  it("hover walks to the point", async () => {
    vi.stubEnv("IRREGULAR_MOUSE", "true");
    const { context, session, sent } = setup();
    await hover(context, session, { x: 500, y: 120 });
    const moves = ofType(sent, "mouseMoved");
    expect(moves.length).toBeGreaterThan(6);
    expect(moves[moves.length - 1]).toMatchObject({ x: 500, y: 120 });
  });

  it("starts the next move from where the last one ended", async () => {
    vi.stubEnv("IRREGULAR_MOUSE", "true");
    const { context, session, sent } = setup();
    await hover(context, session, { x: 500, y: 120 });
    sent.length = 0;
    await hover(context, session, { x: 501, y: 121 }); // under 3 px away: no walk needed
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: "mouseMoved", x: 501, y: 121 });

    sent.length = 0;
    await hover(context, session, { x: 520, y: 140 }); // 25 px away: walks
    expect(sent.length).toBeGreaterThan(1);
    expect(sent[sent.length - 1]).toMatchObject({ x: 520, y: 140 });
  });

  it("drag walks to the start, then keeps its own straight, even steps", async () => {
    vi.stubEnv("IRREGULAR_MOUSE", "true");
    const { context, session, sent } = setup();
    await drag(context, session, { x: 100, y: 100 }, { x: 200, y: 100 }, async () => {}, 5);

    const pressed = sent.findIndex((e) => e.type === "mousePressed");
    expect(pressed).toBeGreaterThan(6);
    expect(sent[pressed - 1]).toMatchObject({ type: "mouseMoved", x: 100, y: 100 });

    const dragged = sent.slice(pressed + 1, -1);
    expect(dragged.map((e) => [e.x, e.y])).toEqual([
      [120, 100],
      [140, 100],
      [160, 100],
      [180, 100],
      [200, 100],
    ]);
    expect(sent[sent.length - 1]).toMatchObject({ type: "mouseReleased", x: 200, y: 100 });
  });

  it("sends the plain single move and no pauses when switched off", async () => {
    vi.stubEnv("IRREGULAR_MOUSE", "false");
    const { context, session, sent, pauses } = setup();
    await click(context, session, { x: 300, y: 200 }, async () => {});
    expect(sent.map((e) => e.type)).toEqual(["mouseMoved", "mousePressed", "mouseReleased"]);
    expect(pauses).toEqual([]);
  });
});
