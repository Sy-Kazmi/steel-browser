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

/**
 * Rows of the piece that moved with a slider handle: the tallest unbroken run of changed rows
 * that does not include the handle's own row. When the piece itself is dragged, the only run
 * is the one under the mouse, and that is returned.
 */
export function movedRows(a: Gray, b: Gray, handleY: number): Span | null {
  const runs: Span[] = [];
  for (let row = 0; row < a.height; row++) {
    let count = 0;
    for (let x = 0; x < a.width && count < 2; x++) {
      const i = row * a.width + x;
      if (Math.abs(a.data[i]! - b.data[i]!) > CHANGED) count++;
    }
    if (count < 2) continue;
    const last = runs.at(-1);
    // A row or two that happen to match do not split the piece.
    if (last && row - last.to <= 3) last.to = row + 1;
    else runs.push({ from: row, to: row + 1 });
  }
  const tallest = (list: Span[]) =>
    list.filter((r) => r.to - r.from >= 12).sort((p, q) => q.to - q.from - (p.to - p.from))[0] ??
    null;
  return tallest(runs.filter((r) => handleY < r.from || handleY >= r.to)) ?? tallest(runs);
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

/** Filled shape of the piece: for each pixel of its box, 1 where the piece is. */
function pieceShape(rest: Gray, moved: Gray, rows: Span, piece: Span, brighter: boolean) {
  const w = piece.to - piece.from;
  const h = rows.to - rows.from;
  const across = new Uint8Array(w * h);
  const down = new Uint8Array(w * h);
  const is = (x: number, y: number) => {
    const i = (rows.from + y) * rest.width + piece.from + x;
    const change = rest.data[i]! - moved.data[i]!;
    return brighter ? change > CHANGED : Math.abs(change) > CHANGED;
  };
  // Fill between the outermost pixels, both ways, so a piece that partly matches its
  // background has no gaps while notches in its sides stay open.
  for (let y = 0; y < h; y++) {
    let [first, last] = [-1, -1];
    for (let x = 0; x < w; x++) if (is(x, y)) [first, last] = [first < 0 ? x : first, x];
    if (first >= 0) across.fill(1, y * w + first, y * w + last + 1);
  }
  for (let x = 0; x < w; x++) {
    let [first, last] = [-1, -1];
    for (let y = 0; y < h; y++) if (is(x, y)) [first, last] = [first < 0 ? y : first, y];
    for (let y = first; first >= 0 && y <= last; y++) down[y * w + x] = 1;
  }
  return { w, h, data: across.map((v, i) => v & down[i]!) };
}

/**
 * Find the hole with the same outline as the piece. `rest` shows the piece at home and `moved`
 * shows it well clear of there, so the pixels that changed at home are its shape. That outline
 * is slid over the picture; a hole is darker, or lighter, just inside it all the way round. The shape is
 * also tried without pixels the piece made darker, which are its shadow.
 * Places in `skip` were already tried and wrong.
 * Returns the hole's left edge, or null when no place fits clearly.
 */
export function matchOutline(
  rest: Gray,
  moved: Gray,
  rows: Span,
  piece: Span,
  skip: Iterable<number> = [],
): number | null {
  const wrong = [...skip];
  // The piece itself, still at home, is not part of the picture that is searched.
  const at = (x: number, y: number) =>
    x >= piece.to && y >= 0 && x < rest.width && y < rest.height
      ? rest.data[y * rest.width + x]!
      : null;
  let best: { x: number; score: number } | null = null;

  for (const brighter of [false, true]) {
    const { w, h, data } = pieceShape(rest, moved, rows, piece, brighter);
    const filled = (x: number, y: number) =>
      x >= 0 && y >= 0 && x < w && y < h && Boolean(data[y * w + x]);
    const outline: { x: number; y: number; dx: number; dy: number }[] = [];
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (!filled(x, y)) continue;
        for (const [dx, dy] of [
          [-1, 0],
          [1, 0],
          [0, -1],
          [0, 1],
        ] as const) {
          if (!filled(x + dx, y + dy)) outline.push({ x, y, dx, dy });
        }
      }
    }
    if (outline.length < 40) continue;

    const scores: { x: number; score: number }[] = [];
    for (let left = piece.to + 2; left + w <= rest.width + w / 4; left++) {
      if (wrong.some((x) => Math.abs(x - left) < w / 8)) continue;
      let top = 0;
      for (let shift = -3; shift <= 3; shift++) {
        let sum = 0;
        for (const { x, y, dx, dy } of outline) {
          const [px, py] = [left + x, rows.from + y + shift];
          const inside = at(px - dx * 2, py - dy * 2);
          const outside = at(px + dx * 3, py + dy * 3);
          // Capped, so a few very bright details cannot outweigh a whole outline.
          if (inside !== null && outside !== null) {
            sum += Math.max(-25, Math.min(25, outside - inside));
          }
        }
        top = Math.max(top, Math.abs(sum) / outline.length);
      }
      scores.push({ x: left, score: top });
    }
    const found = scores.reduce((p, q) => (q.score > p.score ? q : p), { x: 0, score: 0 });
    const rival = Math.max(
      0,
      ...scores.filter((s) => Math.abs(s.x - found.x) > w / 4).map((s) => s.score),
    );
    if (found.score >= 4 && found.score > rival * 1.05 && found.score > (best?.score ?? 0)) {
      best = found;
    }
  }
  return best?.x ?? null;
}

/** Where the piece is now, looking for its own picture within `reach` of the expected place. */
export function locatePiece(
  rest: Gray,
  moved: Gray,
  now: Gray,
  rows: Span,
  piece: Span,
  expected: number,
  reach: number,
): number | null {
  const { w, h, data } = pieceShape(rest, moved, rows, piece, false);
  let best: { x: number; difference: number } | null = null;
  for (let x = Math.round(expected - reach); x <= expected + reach; x++) {
    let sum = 0;
    let count = 0;
    for (let row = 0; row < h; row++) {
      for (let col = 0; col < w; col++) {
        if (!data[row * w + col] || x + col < 0 || x + col >= now.width) continue;
        const y = (rows.from + row) * now.width;
        sum += Math.abs(now.data[y + x + col]! - rest.data[y + piece.from + col]!);
        count++;
      }
    }
    const difference = count ? sum / count : Infinity;
    if (!best || difference < best.difference) best = { x, difference };
  }
  return best && best.difference < 45 ? best.x : null;
}
