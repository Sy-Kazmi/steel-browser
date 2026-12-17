import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { changedColumns, changedRows, decodePng, snapToEdges, type Gray } from "./pixels.js";

function chunk(type: string, body: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length, 0);
  head.write(type, 4, "latin1");
  return Buffer.concat([head, body, Buffer.alloc(4)]);
}

/** A gray picture with a lighter box in it. */
function picture(boxes: Array<{ x: number; y: number; w: number; h: number; v: number }>): Gray {
  const img: Gray = { width: 200, height: 60, data: new Uint8Array(200 * 60).fill(100) };
  for (const b of boxes) {
    for (let y = b.y; y < b.y + b.h; y++) img.data.fill(b.v, y * 200 + b.x, y * 200 + b.x + b.w);
  }
  return img;
}

describe("decodePng", () => {
  it("decodes every row filter", () => {
    const header = Buffer.alloc(13);
    header.writeUInt32BE(2, 0);
    header.writeUInt32BE(5, 4);
    header[8] = 8;
    header[9] = 2;
    // Each row decodes to two pixels of 10 and 20, written with filters 0 to 4.
    const raw = Buffer.from([
      ...[0, 10, 10, 10, 20, 20, 20],
      ...[1, 10, 10, 10, 10, 10, 10],
      ...[2, 0, 0, 0, 0, 0, 0],
      ...[3, 5, 5, 5, 5, 5, 5],
      ...[4, 0, 0, 0, 0, 0, 0],
    ]);
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", header),
      chunk("IDAT", deflateSync(raw)),
      chunk("IEND", Buffer.alloc(0)),
    ]);
    const img = decodePng(png);
    expect([img.width, img.height]).toEqual([2, 5]);
    expect([...img.data]).toEqual([10, 20, 10, 20, 10, 20, 10, 20, 10, 20]);
  });
  it("rejects other data", () => {
    expect(() => decodePng(Buffer.from("not a png at all"))).toThrow("Not a PNG");
  });
});

describe("measuring a moved piece", () => {
  const rest = picture([{ x: 10, y: 20, w: 30, h: 15, v: 200 }]);
  const moved = picture([{ x: 60, y: 20, w: 30, h: 15, v: 200 }]);
  it("finds the rows and columns that changed", () => {
    const rows = changedRows(rest, moved, 24)!;
    expect(rows).toEqual({ from: 20, to: 35 });
    expect(changedColumns(rest, moved, rows)).toEqual({ from: 10, to: 90 });
  });
  it("reports nothing when nothing moved", () => {
    expect(changedRows(rest, rest, 24)).toBeNull();
    expect(changedColumns(rest, rest, { from: 0, to: 60 })).toBeNull();
  });
});

describe("snapToEdges", () => {
  it("moves a rough estimate onto the hole", () => {
    const img = picture([{ x: 120, y: 20, w: 30, h: 15, v: 40 }]);
    expect(snapToEdges(img, { from: 20, to: 35 }, 127, 30, 12)).toBe(120);
  });
  it("keeps the estimate when there are no edges", () => {
    expect(snapToEdges(picture([]), { from: 20, to: 35 }, 127, 30, 12)).toBe(127);
  });
});
