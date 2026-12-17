/** Small pixel helpers for screenshots, so the puzzle solver needs no image library. */
import { inflateSync } from "node:zlib";

/** One brightness value (0-255) per pixel. */
export interface Gray {
  width: number;
  height: number;
  data: Uint8Array;
}

/** Decode an 8-bit, non-interlaced RGB/RGBA PNG (what Chrome's screenshots are) to gray. */
export function decodePng(png: Buffer): Gray {
  if (png.readUInt32BE(0) !== 0x89504e47) throw new Error("Not a PNG");
  let width = 0;
  let height = 0;
  let channels = 0;
  const parts: Buffer[] = [];
  for (let at = 8; at + 8 <= png.length; ) {
    const length = png.readUInt32BE(at);
    const type = png.toString("latin1", at + 4, at + 8);
    const body = png.subarray(at + 8, at + 8 + length);
    if (type === "IHDR") {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      channels = body[9] === 6 ? 4 : body[9] === 2 ? 3 : 0;
      if (body[8] !== 8 || !channels || body[12] !== 0) throw new Error("Unsupported PNG format");
    } else if (type === "IDAT") parts.push(body);
    at += length + 12;
  }
  const raw = inflateSync(Buffer.concat(parts));
  const stride = width * channels;
  const data = new Uint8Array(width * height);
  let above = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const start = y * (stride + 1);
    const filter = raw[start]!;
    const line = new Uint8Array(stride);
    for (let i = 0; i < stride; i++) {
      const left = i >= channels ? line[i - channels]! : 0;
      const up = above[i]!;
      const corner = i >= channels ? above[i - channels]! : 0;
      let guess = 0;
      if (filter === 1) guess = left;
      else if (filter === 2) guess = up;
      else if (filter === 3) guess = (left + up) >> 1;
      else if (filter === 4) {
        const p = left + up - corner;
        const [a, b, c] = [Math.abs(p - left), Math.abs(p - up), Math.abs(p - corner)];
        guess = a <= b && a <= c ? left : b <= c ? up : corner;
      }
      line[i] = raw[start + 1 + i]! + guess;
    }
    for (let x = 0; x < width; x++) {
      const i = x * channels;
      data[y * width + x] = (line[i]! * 77 + line[i + 1]! * 150 + line[i + 2]! * 29) >> 8;
    }
    above = line;
  }
  return { width, height, data };
}

export interface Span {
  from: number;
  /** Exclusive. */
  to: number;
}

const CHANGED = 12;

/** First and last column that differ between two pictures within the given rows. */
export function changedColumns(a: Gray, b: Gray, rows: Span): Span | null {
  let from = Infinity;
  let to = -1;
  for (let x = 0; x < a.width; x++) {
    let count = 0;
    for (let y = rows.from; y < rows.to; y++) {
      const i = y * a.width + x;
      if (Math.abs(a.data[i]! - b.data[i]!) > CHANGED) count++;
    }
    if (count < 2) continue;
    from = Math.min(from, x);
    to = Math.max(to, x + 1);
  }
  return to < 0 ? null : { from, to };
}

/** The unbroken run of rows around `y` that differ between two pictures. */
export function changedRows(a: Gray, b: Gray, y: number): Span | null {
  const changed = (row: number) => {
    if (row < 0 || row >= a.height) return false;
    let count = 0;
    for (let x = 0; x < a.width; x++) {
      const i = row * a.width + x;
      if (Math.abs(a.data[i]! - b.data[i]!) > CHANGED && ++count >= 2) return true;
    }
    return false;
  };
  // The estimate of y may be a little off the piece, so look for the nearest changed row.
  let near = -1;
  for (let d = 0; d <= a.height * 0.1 && near < 0; d++) {
    if (changed(Math.round(y) - d)) near = Math.round(y) - d;
    else if (changed(Math.round(y) + d)) near = Math.round(y) + d;
  }
  if (near < 0) return null;
  let from = near;
  let to = near + 1;
  while (changed(from - 1)) from--;
  while (changed(to)) to++;
  return { from, to };
}

/**
 * Left edge of a hole `width` wide, near the estimate: the spot where two upright edges
 * stand that far apart. Returns the estimate when no pair of edges stands out.
 */
export function snapToEdges(
  img: Gray,
  rows: Span,
  estimate: number,
  width: number,
  reach: number,
): number {
  const edge = (x: number) => {
    if (x < 1 || x >= img.width) return 0;
    let sum = 0;
    for (let y = rows.from; y < rows.to; y++) {
      const i = y * img.width + x;
      // Capped, so one very bright detail cannot outweigh an edge along the whole side.
      sum += Math.min(40, Math.abs(img.data[i]! - img.data[i - 1]!));
    }
    return sum / Math.max(1, rows.to - rows.from);
  };
  let best = Math.round(estimate);
  let bestScore = 0;
  let total = 0;
  let tried = 0;
  for (let x = Math.round(estimate - reach); x <= estimate + reach; x++) {
    // Both sides must show an edge; the piece's own size may be a pixel or two off.
    const right = Math.max(
      edge(x + width - 2),
      edge(x + width - 1),
      edge(x + width),
      edge(x + width + 1),
    );
    const score = Math.min(edge(x), right);
    total += score;
    tried++;
    if (score > bestScore) {
      bestScore = score;
      best = x;
    }
  }
  return bestScore > 4 && bestScore > (1.8 * total) / tried ? best : Math.round(estimate);
}
