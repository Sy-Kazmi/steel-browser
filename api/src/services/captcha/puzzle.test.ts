import { describe, expect, it, vi } from "vitest";
import {
  gridFrom,
  isDomainAllowed,
  parseDomains,
  parseKind,
  parsePoint,
  parsePoints,
  solvePuzzle,
  toPage,
} from "./puzzle.js";

const box = { x: 100, y: 50, width: 400, height: 200 };

describe("approved domains", () => {
  it("matches the domain and its subdomains only", () => {
    const domains = parseDomains(" Example.com, *.client.test ,");
    expect(domains).toEqual(["example.com", "client.test"]);
    expect(isDomainAllowed("https://www.example.com/x", domains)).toBe(true);
    expect(isDomainAllowed("https://client.test", domains)).toBe(true);
    expect(isDomainAllowed("https://notexample.com", domains)).toBe(false);
    expect(isDomainAllowed("https://example.com.evil.test", domains)).toBe(false);
    expect(isDomainAllowed("about:blank", domains)).toBe(false);
  });
  it("allows nothing when the list is empty", () => {
    expect(isDomainAllowed("https://example.com", parseDomains(undefined))).toBe(false);
  });
});

describe("reading replies", () => {
  it("reads the kind of puzzle", () => {
    expect(parseKind(" Tiles.\n")).toBe("tiles");
    expect(parseKind("hold")).toBe("hold");
    expect(parseKind("I am not sure")).toBe("unknown");
  });
  it("reads points however the model brackets them", () => {
    const points = [
      [689, 237],
      [427, 737],
    ];
    expect(parsePoints("689,237; 427,737")).toEqual(points);
    expect(parsePoints("[[[689, 237], [427, 737]]")).toEqual(points);
    expect(parsePoints("none")).toEqual([]);
  });
  it("rejects coordinates outside the picture and odd counts", () => {
    expect(parsePoints("10,2000")).toEqual([]);
    expect(parsePoints("1,2,3")).toEqual([]);
  });
  it("turns a box into its center when one point is wanted", () => {
    expect(parsePoint("(100,200)")).toEqual([100, 200]);
    expect(parsePoint("[100,200],[300,400]")).toEqual([200, 300]);
    expect(parsePoint("none")).toBeNull();
  });
  it("works out the grid from its first and last picture", () => {
    expect(gridFrom("3, 3", [200, 200], [800, 800], box)).toEqual({
      rows: 3,
      cols: 3,
      box: { x: 120, y: 60, width: 360, height: 180 },
    });
    expect(gridFrom("30, 3", [200, 200], [800, 800], box)).toBeNull();
    expect(gridFrom("3, 3", [800, 800], [200, 200], box)).toBeNull();
    expect(gridFrom("3, 3", null, [800, 800], box)).toBeNull();
  });
  it("maps thousandths of the picture to page pixels", () => {
    expect(toPage([500, 500], box)).toEqual([300, 150]);
  });
});

describe("solvePuzzle", () => {
  function fakePage(url: string, opts: { hold?: boolean; closesAfterClick?: boolean } = {}) {
    let open = true;
    const click = vi.fn(async () => {
      if (opts.closesAfterClick) open = false;
    });
    const page = {
      url: () => url,
      evaluate: async (script: string) => {
        if (script.includes("px-captcha")) return Boolean(opts.hold);
        if (script.includes("getBoundingClientRect")) return open ? box : null;
        return false;
      },
      screenshot: async () => "png",
      mouse: { click },
    };
    return { page: page as any, click };
  }

  it("never looks at a page on a domain that is not approved", async () => {
    const { page } = fakePage("https://other.test");
    const ask = vi.fn();
    const result = await solvePuzzle(page, ask, { maxRounds: 3, domains: ["mine.test"] });
    expect(result.status).toBe("not_allowed");
    expect(ask).not.toHaveBeenCalled();
  });
  it("stops on press and hold without touching the page", async () => {
    const { page, click } = fakePage("https://mine.test", { hold: true });
    const ask = vi.fn();
    const result = await solvePuzzle(page, ask, { maxRounds: 3, domains: ["mine.test"] });
    expect(result.status).toBe("unsupported");
    expect(ask).not.toHaveBeenCalled();
    expect(click).not.toHaveBeenCalled();
  });
  it("clicks where the model says and reports solved once the puzzle closes", async () => {
    const { page, click } = fakePage("https://mine.test", { closesAfterClick: true });
    const ask = vi.fn(async (prompt: string) =>
      prompt.includes("Which kind") ? "points" : "500,500",
    );
    const result = await solvePuzzle(page, ask, { maxRounds: 3, domains: ["mine.test"] });
    expect(click).toHaveBeenCalledWith(300, 150);
    expect(result).toMatchObject({ solved: true, status: "solved", rounds: 1 });
  });
  it("does not call the model's own word for it solved", async () => {
    const { page } = fakePage("https://mine.test");
    const ask = vi.fn(async () => "solved");
    const result = await solvePuzzle(page, ask, { maxRounds: 3, domains: ["mine.test"] });
    expect(result).toMatchObject({ solved: false, status: "filled" });
  });
});
