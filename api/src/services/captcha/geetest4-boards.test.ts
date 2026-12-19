import { describe, expect, it } from "vitest";
import { planGobang, planMatch, type Cell } from "./geetest4.js";

/** A board from rows of letters: "." is an empty cell. */
const board = (rows: string[]): Cell[] =>
  rows.flatMap((line, row) =>
    [...line].map((ch, col) => ({ row, col, pic: ch === "." ? null : ch, x: col * 10, y: row * 10 })),
  );

describe("GeeTest v4 gobang (line up five)", () => {
  it("fills the gap in a row with the same picture from elsewhere", () => {
    const plan = planGobang(board(["AAAA.", "B.C..", "..B..", "C..A.", "....B"]));
    // Row 0 has four A and a gap at col 4; the spare A is at (3,3).
    expect(plan).toMatchObject({ from: { row: 3, col: 3, pic: "A" }, to: { row: 0, col: 4 } });
  });

  it("finds columns and diagonals too", () => {
    const diag = planGobang(board(["B...A", ".B...", ".....", "...B.", "..B.B"]));
    expect(diag).toMatchObject({ from: { row: 4, col: 2 }, to: { row: 2, col: 2 } });
    expect(planGobang(board(["B...A", ".B...", ".....", "...B.", "....B"]))).toBeNull(); // no spare B
    const col = planGobang(board(["A.C..", "A....", ".CA..", "A....", "A...C"]));
    expect(col).toMatchObject({ to: { row: 2, col: 0 } });
    expect(col!.from.pic).toBe("A");
    expect(col!.from.col).not.toBe(0);
  });

  it("solves a board shaped like geetest.com's demo (pictures 1, 2, 4)", () => {
    // Column 3 holds four 2s with a gap at the bottom; spare 2s sit at (0,2) and (5th row none).
    const plan = planGobang(board(["..22.", ".1124", "..12.", "4..2.", "....."]));
    expect(plan).toMatchObject({ from: { row: 0, col: 2, pic: "2" }, to: { row: 4, col: 3 } });
  });

  it("gives no move when none completes a line", () => {
    expect(planGobang(board(["A....", ".B...", "..C..", "...A.", "....B"]))).toBeNull();
  });
});

describe("GeeTest v4 match (IconCrush, line up three)", () => {
  it("swaps two neighbours to make three in a row", () => {
    // The live board: k1 k0 k3 / k3 k2 k0 / k1 k1 k0 by (row, col).
    const plan = planMatch(board(["103", "320", "110"]));
    expect(plan).not.toBeNull();
    const [a, b] = plan!;
    expect(Math.abs(a.row - b.row) + Math.abs(a.col - b.col)).toBe(1);
  });

  it("gives no swap when no neighbour swap makes three", () => {
    expect(planMatch(board(["ABC", "BCA", "CAB"]))).toBeNull();
  });

  it("makes a column of three", () => {
    const rows = ["ABC", "CAB", "ACB"];
    const plan = planMatch(board(rows));
    expect(plan).not.toBeNull();
    // Apply the swap: some row or column must then hold three of one picture.
    const g = rows.map((r) => [...r]);
    const [a, b] = plan!;
    [g[a.row]![a.col], g[b.row]![b.col]] = [g[b.row]![b.col]!, g[a.row]![a.col]!];
    const lines = [...g.map((r) => r.join("")), ...[0, 1, 2].map((c) => g.map((r) => r[c]).join(""))];
    expect(lines.some((l) => /^(.)\1\1$/.test(l))).toBe(true);
  });
});
