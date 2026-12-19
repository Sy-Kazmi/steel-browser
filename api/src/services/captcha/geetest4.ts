import type { Page } from "puppeteer-core";
import { parsePoints, toPage, type Box, type PuzzleResult } from "./puzzle.js";
import type { AskVision } from "./vlm.js";

/**
 * GeeTest v4 ("adaptive CAPTCHA"). Its class names carry a version hash (geetest_box_59561f78)
 * next to the plain name (geetest_box), so the plain names are used. The challenge opens in a
 * box after "Click to verify":
 *  - slide: a background with holes (one real, others decoys of other shapes) and a piece. The
 *    hole is found from the widget's own two images, by the piece's outline; no model.
 *  - icon / word: "click the icons in order"; the model points at them in the picture.
 *  - nine: a 3x3 grid of pictures to pick from; the model points at the ones that match.
 *  - gobang ("winlinze", line up five): a 5x5 board; each cell names its picture, so the one
 *    drag that completes a line of five is worked out; no model.
 *  - match ("IconCrush", line up three): a 3x3 board; the one swap of neighbours that makes
 *    three in a row is worked out from the cells' picture classes; no model.
 *  - "No CAPTCHA": GeeTest decides from the click alone; the solver waits for its success.
 *  - others: not handled, the solver says so.
 * A challenge that cannot be read (pictures not loaded, an instruction icon missing) is refreshed
 * with GeeTest's own refresh button and tried again, up to maxRounds.
 * Drags and clicks are plain and straight. GeeTest also judges how the pointer moves; a site that
 * wants more than that fails here and the message says so. Page code is kept in strings so
 * bundlers cannot inject helpers that do not exist inside the page.
 */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const debug = process.env.CAPTCHA_DEBUG === "true" || process.env.CAPTCHA_DEBUG === "1";

export type GeetestV4State =
  | "idle"
  | "slide"
  | "click"
  | "nine"
  | "gobang"
  | "match"
  | "other"
  | "loading"
  | "done"
  | "error";

const GT4_STATE = `(() => {
  // v4 only: v3 has neither of these (its start button is geetest_radar_btn).
  if (!document.querySelector(".geetest_btn_click, .geetest_box_wrap")) return null;
  const all = (sel) => [...document.querySelectorAll(sel)];
  if (all(".geetest_captcha, .geetest_holder, .geetest_btn_click").some((el) => /geetest_success/.test(el.className))) return "done";
  // "No CAPTCHA" passes without a challenge; its success mark sits on another element.
  if (all('[class*="geetest_success"], [class*="geetest_lock_success"]').some((el) => el.getBoundingClientRect().width > 0)) return "done";
  // Gobang (and possibly others) only say so in the tip next to the button.
  if (all(".geetest_tip").some((el) => /success|成功/i.test(el.innerText || ""))) return "done";
  const shown = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none" && Number(s.opacity) > 0.05; };
  const err = all(".geetest_err_tips, .geetest_error_tips").find((el) => shown(el) && (el.innerText || "").trim());
  if (err) return "error";
  const box = all(".geetest_box").find(shown);
  if (!box) return "idle";
  const item = all(".geetest_subitem").find(shown);
  if (!item) return "loading";
  const kind = item.className;
  if (/geetest_slide/.test(kind)) return shown(box.querySelector(".geetest_slice_bg, .geetest_slice")) ? "slide" : "loading";
  if (/geetest_nine/.test(kind)) return "nine";
  if (/geetest_winlinze/.test(kind)) return "gobang";
  if (/geetest_match/.test(kind)) return "match";
  if (/geetest_(icon|word|space|phrase|click)/.test(kind)) return "click";
  return "other";
})()`;

/** The state of a GeeTest v4 widget on the page, or null when there is none. */
export async function geetestV4State(page: Page): Promise<GeetestV4State | null> {
  return (await page.evaluate(GT4_STATE).catch(() => null)) as GeetestV4State | null;
}

/**
 * Where the slide piece must go, from the widget's own images: the background (with the real
 * hole and decoys) and the piece. The piece's outline is slid along the background, level with
 * the piece, and the place where the background has edges all along that outline is the hole.
 * Returns the hole's left edge and the piece's left edge now, in page pixels from the
 * background's left, or null when the images cannot be read or no place fits clearly.
 */
const GT4_GAP = `(async () => {
  const bgEl = document.querySelector(".geetest_bg"), sliceEl = document.querySelector(".geetest_slice_bg");
  if (!bgEl || !sliceEl) return null;
  const url = (el) => (getComputedStyle(el).backgroundImage.match(/url\\("?([^")]*)"?\\)/) || [])[1];
  const get = (src) => new Promise((ok) => { const i = new Image(); i.crossOrigin = "anonymous"; i.onload = () => ok(i); i.onerror = () => ok(null); i.src = src; });
  // The copy the widget loaded is cached without the header that lets the page read it, so a
  // second, separate copy is asked for when the first try fails.
  const load = async (src) => !src ? null : (await get(src)) || (src.startsWith("data:") ? null : get(src + (src.includes("?") ? "&" : "?") + "read"));
  const [bgImg, sliceImg] = await Promise.all([load(url(bgEl)), load(url(sliceEl))]);
  if (!bgImg || !sliceImg) return null;
  const b = bgEl.getBoundingClientRect(), s = sliceEl.getBoundingClientRect();
  // Both are drawn at "100% auto": as wide as their element, in proportion.
  const pixels = (img, w, h) => { const c = document.createElement("canvas"); c.width = w; c.height = h; const g = c.getContext("2d"); g.drawImage(img, 0, 0, w, img.height * w / img.width); try { return g.getImageData(0, 0, w, h).data; } catch (e) { return null; } };
  const W = Math.round(b.width), H = Math.round(b.height), sw = Math.round(s.width), sh = Math.round(s.height);
  if (W < 50 || H < 50 || sw < 10 || sh < 10) return null;
  const bg = pixels(bgImg, W, H), sl = pixels(sliceImg, sw, sh);
  if (!bg || !sl) return null;
  const gray = new Float32Array(W * H);
  for (let i = 0; i < W * H; i++) gray[i] = (bg[i * 4] * 3 + bg[i * 4 + 1] * 6 + bg[i * 4 + 2]) / 10;
  const grad = new Float32Array(W * H);
  for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) { const i = y * W + x; grad[i] = Math.abs(gray[i + 1] - gray[i - 1]) + Math.abs(gray[i + W] - gray[i - W]); }
  // The hole's edge may sit a pixel off the piece's: the strongest edge within one pixel counts.
  const near = new Float32Array(W * H);
  for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) { let m = 0; for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) m = Math.max(m, grad[(y + dy) * W + x + dx]); near[y * W + x] = m; }
  const inside = (x, y) => x >= 0 && y >= 0 && x < sw && y < sh && sl[(y * sw + x) * 4 + 3] > 128;
  const edge = [];
  for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) if (inside(x, y) && (!inside(x - 1, y) || !inside(x + 1, y) || !inside(x, y - 1) || !inside(x, y + 1))) edge.push([x, y]);
  if (edge.length < 20) return null;
  const top = Math.round(s.top - b.top), home = s.left - b.left;
  const scores = [];
  for (let x = 0; x + sw <= W; x++) {
    let sum = 0;
    for (const [ex, ey] of edge) { const y = top + ey; if (y > 0 && y < H - 1) sum += Math.min(80, near[y * W + x + ex]); }
    scores.push(sum / edge.length);
  }
  // The hole is never under the piece's starting place.
  const from = Math.max(0, Math.round(home + sw / 2));
  let best = -1;
  for (let x = from; x < scores.length; x++) if (best < 0 || scores[x] > scores[best]) best = x;
  if (best < 0) return null;
  const rest = scores.slice(from).filter((v, i) => Math.abs(from + i - best) > sw / 4);
  const mean = rest.reduce((p, q) => p + q, 0) / Math.max(1, rest.length);
  const runnerUp = Math.max(0, ...rest);
  if (scores[best] < 2 * mean || scores[best] < 1.15 * runnerUp) return null;
  return { hole: best, piece: home, score: Math.round(scores[best]), runnerUp: Math.round(runnerUp) };
})()`;

/** Center of the first visible element matching the selector, in page pixels. */
const CENTER = (selector: string) => `(() => {
  for (const el of document.querySelectorAll(${JSON.stringify(selector)})) {
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) return [r.left + r.width / 2, r.top + r.height / 2];
  }
  return null;
})()`;

/** Visible box of the first element matching the selector, in page pixels. */
const BOX = (selector: string) => `(() => {
  for (const el of document.querySelectorAll(${JSON.stringify(selector)})) {
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) return { x: r.left, y: r.top, width: r.width, height: r.height };
  }
  return null;
})()`;

const PIECE_LEFT = `(() => { const s = document.querySelector(".geetest_slice_bg"), b = document.querySelector(".geetest_bg");
  return s && b ? s.getBoundingClientRect().left - b.getBoundingClientRect().left : null; })()`;

const INSTRUCTION = `((document.querySelector(".geetest_box .geetest_text_tips") || document.querySelector(".geetest_box .geetest_title") || {}).innerText || "").trim().replace(/\\s+/g, " ")`;

const result = (status: PuzzleResult["status"], rounds: number, message: string): PuzzleResult => ({
  solved: status === "solved",
  status,
  rounds,
  message,
});

async function waitFor(page: Page, want: GeetestV4State[], ms: number) {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    const s = await geetestV4State(page);
    if (s && want.includes(s)) return s;
    await sleep(300);
  }
  return geetestV4State(page);
}

interface Gap {
  hole: number;
  piece: number;
  score: number;
  runnerUp: number;
}

/**
 * The slide: press the slider button, move a short way to see how far the piece goes for each
 * pixel the button goes, carry on straight to the hole, correct by the piece's real place, let go.
 * Returns false when the pictures could not be read.
 */
async function slide(page: Page, round: number): Promise<boolean> {
  // The images load after the box opens: trust a reading only once two agree.
  let gap: Gap | null = null;
  for (let last: Gap | null = null, end = Date.now() + 8_000; Date.now() < end; ) {
    await sleep(500);
    const now = (await page.evaluate(GT4_GAP).catch(() => null)) as Gap | null;
    if (now && last && now.hole === last.hole) {
      gap = now;
      break;
    }
    last = now;
  }
  const start = (await page.evaluate(CENTER(".geetest_btn"))) as [number, number] | null;
  if (!gap || !start) return false;
  const [x, y] = start;
  const pieceAt = async () => ((await page.evaluate(PIECE_LEFT).catch(() => null)) as number) ?? 0;
  if (debug)
    console.log(
      `[captcha] geetest v4 round ${round}: hole at ${gap.hole}px (score ${gap.score}, next ${
        gap.runnerUp
      }), piece at ${gap.piece.toFixed(1)}px`,
    );
  await page.mouse.move(x, y);
  await page.mouse.down();
  try {
    // The piece may jump a few pixels when it is picked up, so the ratio is measured between
    // two places after the start, and every move is worked out from where the piece is now.
    let at = x + 10;
    await page.mouse.move(at, y, { steps: 3 });
    await sleep(200);
    const first = await pieceAt();
    at += 20;
    await page.mouse.move(at, y, { steps: 5 });
    await sleep(200);
    const second = await pieceAt();
    const ratio = second - first > 5 ? (second - first) / 20 : 1;
    let now = second;
    for (let move = 0; move < 3; move++) {
      const off = gap.hole - now;
      if (Math.abs(off) < 1) break;
      if (move > 0 && Math.abs(off) > 15) break;
      at += off / ratio;
      await page.mouse.move(at, y, { steps: move ? 3 : 25 });
      await sleep(250);
      now = await pieceAt();
    }
    if (debug)
      console.log(
        `[captcha]   geetest v4: ratio ${ratio.toFixed(2)}, dragged ${(at - x).toFixed(
          0,
        )}px, piece at ${now.toFixed(1)}px`,
      );
    await sleep(200);
  } finally {
    await page.mouse.up();
  }
  return true;
}

/** A board cell: its picture (null when empty) and its center in page pixels. */
export interface Cell {
  row: number;
  col: number;
  pic: string | null;
  x: number;
  y: number;
}

/**
 * Gobang: one drag of a picture into an empty cell that leaves five identical pictures in a row,
 * a column or a diagonal. The picture moved comes from outside that line. Null when there is none.
 */
export function planGobang(cells: Cell[]): { from: Cell; to: Cell } | null {
  const n = Math.round(Math.sqrt(cells.length));
  if (n < 3 || n * n !== cells.length) return null;
  const at = (r: number, c: number) => cells.find((x) => x.row === r && x.col === c)!;
  const lines: Cell[][] = [];
  for (let i = 0; i < n; i++) {
    lines.push([...Array(n).keys()].map((j) => at(i, j)));
    lines.push([...Array(n).keys()].map((j) => at(j, i)));
  }
  lines.push([...Array(n).keys()].map((j) => at(j, j)));
  lines.push([...Array(n).keys()].map((j) => at(j, n - 1 - j)));
  for (const line of lines) {
    const empty = line.filter((c) => !c.pic);
    if (empty.length !== 1) continue;
    const pics = new Set(line.filter((c) => c.pic).map((c) => c.pic));
    if (pics.size !== 1) continue;
    const pic = [...pics][0];
    const from = cells.find((c) => c.pic === pic && !line.includes(c));
    if (from) return { from, to: empty[0]! };
  }
  return null;
}

/**
 * IconCrush: one swap of two neighbouring cells (side by side or one above the other) that
 * leaves three identical pictures in a row or a column. Null when there is none.
 */
export function planMatch(cells: Cell[]): [Cell, Cell] | null {
  const n = Math.round(Math.sqrt(cells.length));
  if (n < 3 || n * n !== cells.length) return null;
  const grid = (list: Cell[]) => {
    const g: (string | null)[][] = [...Array(n)].map(() => Array(n).fill(null));
    for (const c of list) g[c.row]![c.col] = c.pic;
    return g;
  };
  const threes = (g: (string | null)[][]) => {
    for (let i = 0; i < n; i++)
      for (let j = 0; j + 2 < n; j++) {
        const r = g[i]![j];
        if (r && r === g[i]![j + 1] && r === g[i]![j + 2]) return true;
        const c = g[j]![i];
        if (c && c === g[j + 1]![i] && c === g[j + 2]![i]) return true;
      }
    return false;
  };
  for (const a of cells)
    for (const b of cells) {
      if (Math.abs(a.row - b.row) + Math.abs(a.col - b.col) !== 1 || a.pic === b.pic) continue;
      if (a.row * n + a.col > b.row * n + b.col) continue;
      const g = grid(cells);
      g[a.row]![a.col] = b.pic;
      g[b.row]![b.col] = a.pic;
      if (threes(g)) return [a, b];
    }
  return null;
}

/**
 * The board of a gobang or match challenge, from the cells' own markup: gobang cells are
 * geetest_item-R-C (geetest_isEmpty, or a background picture); match cells are geetest_item-X-Y
 * (X = column, Y = row) holding a picture with a geetest_item_K class.
 */
const BOARD = `(() => {
  const out = [];
  const center = (el) => { const r = el.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2, r.width]; };
  for (const el of document.querySelectorAll(".geetest_box .geetest_winlinze .geetest_itemimg")) {
    const m = el.className.match(/geetest_item-(\\d+)-(\\d+)(?!-)/); if (!m) continue;
    const [x, y, w] = center(el); if (!w) continue;
    const pic = /geetest_isEmpty/.test(el.className) ? null : ((getComputedStyle(el).backgroundImage.match(/url\\("?([^")]*)"?\\)/) || [])[1] || "?");
    out.push({ row: +m[1], col: +m[2], pic, x, y });
  }
  if (out.length) return out;
  for (const el of document.querySelectorAll(".geetest_box .geetest_match .geetest_backimg")) {
    const m = el.className.match(/geetest_item-(\\d+)-(\\d+)(?!-)/); if (!m) continue;
    const img = el.querySelector('[class*="geetest_item_"]');
    const k = img && (img.className.match(/geetest_item_(\\d+)/) || [])[1];
    const [x, y, w] = center(el); if (!w) continue;
    out.push({ row: +m[2], col: +m[1], pic: k != null ? "k" + k : ((img && getComputedStyle(img).backgroundImage) || null), x, y });
  }
  return out;
})()`;

async function readBoard(page: Page): Promise<Cell[]> {
  return ((await page.evaluate(BOARD).catch(() => [])) as Cell[]) ?? [];
}

/**
 * Gobang: "click and drop" is two clicks, the picture and then the gap (live on geetest.com a
 * drag is not taken). Returns false when the board gives no move.
 */
async function gobang(page: Page): Promise<boolean> {
  const plan = planGobang(await readBoard(page));
  if (debug) console.log(`[captcha]   geetest v4 gobang: ${plan ? `(${plan.from.row},${plan.from.col}) -> (${plan.to.row},${plan.to.col})` : "no move"}`);
  if (!plan) return false;
  for (const c of [plan.from, plan.to]) {
    await page.mouse.move(c.x, c.y, { steps: 12 });
    await sleep(120);
    await page.mouse.click(c.x, c.y);
    await sleep(400);
  }
  return true;
}

/** IconCrush: click one picture, then its neighbour, to swap them. False when there is no swap. */
async function match(page: Page): Promise<boolean> {
  const plan = planMatch(await readBoard(page));
  if (debug) console.log(`[captcha]   geetest v4 match: ${plan ? `(${plan[0].row},${plan[0].col}) <-> (${plan[1].row},${plan[1].col})` : "no swap"}`);
  if (!plan) return false;
  for (const c of plan) {
    await page.mouse.move(c.x, c.y, { steps: 12 });
    await sleep(120);
    await page.mouse.click(c.x, c.y);
    await sleep(400);
  }
  return true;
}

/** Press GeeTest's own refresh button for a new challenge. */
async function refresh(page: Page): Promise<boolean> {
  const at = (await page.evaluate(CENTER(".geetest_box .geetest_refresh"))) as [number, number] | null;
  if (!at) return false;
  await page.mouse.move(at[0], at[1], { steps: 8 });
  await page.mouse.click(at[0], at[1]);
  await sleep(1_500);
  return true;
}

/**
 * Positions (1-based) of the instruction's small icons that failed to load. GeeTest's own server
 * sometimes fails one; the model is told which, and that it is the picture's left-over object.
 */
const ICONS_MISSING = `[...document.querySelectorAll(".geetest_box .geetest_ques_tips img")].map((i, n) => (i.complete && i.naturalWidth === 0 ? n + 1 : 0)).filter(Boolean)`;

const XY = "Coordinates go from 0 to 1000, measured from the top left of the picture.";

/**
 * Icon and word clicks: the instruction and its small icons sit above the picture, so the model
 * gets both in one picture and points at each thing in the picture, in order. Nine: the model
 * points at the matching pictures of the grid, and each point is snapped to its square.
 */
async function clickAnswers(
  page: Page,
  ask: AskVision,
  kind: "click" | "nine",
): Promise<string | null> {
  const area = (await page.evaluate(BOX(".geetest_box .geetest_container"))) as Box | null;
  const header = (await page.evaluate(BOX(".geetest_box .geetest_header"))) as Box | null;
  const picture = (await page.evaluate(BOX(".geetest_box .geetest_window"))) as Box | null;
  const target = picture ?? area;
  if (!target) return "GeeTest's picture was not found.";
  // The header (instruction and icons) and the picture, as one shot.
  const top = header ? Math.min(header.y, target.y) : target.y;
  const shotBox: Box = {
    x: target.x,
    y: top,
    width: target.width,
    height: target.y + target.height - top,
  };
  const [left, scrollTop] = ((await page.evaluate("[window.scrollX, window.scrollY]")) as [
    number,
    number,
  ]) ?? [0, 0];
  const scale = Math.min(2, 1024 / Math.max(shotBox.width, shotBox.height));
  const image = (await page.screenshot({
    encoding: "base64",
    captureBeyondViewport: false,
    clip: { ...shotBox, x: shotBox.x + left, y: shotBox.y + scrollTop, scale },
  })) as string;
  const instruction = ((await page.evaluate(INSTRUCTION).catch(() => "")) as string) || "";
  const missing = kind === "click" ? (((await page.evaluate(ICONS_MISSING).catch(() => [])) as number[]) ?? []) : [];
  if (missing.length > 1) return "More than one of GeeTest's instruction icons did not load.";
  const gap = missing.length
    ? ` Icon number ${missing[0]} at the top did not load and shows as a blank box: it is the one ` +
      `object in the big picture that is none of the other icons; use it for position ${missing[0]}.`
    : "";
  const question =
    kind === "nine"
      ? `This CAPTCHA's instruction is "${instruction}", with a small example picture at the top. ` +
        `Below is a grid of pictures. Point to the center of every picture in the grid that matches. ` +
        `Reply with only x,y; x,y. ${XY}`
      : `This CAPTCHA's instruction is "${instruction}". The small icons or characters at the top ` +
        `must be clicked in the big picture below, in the order shown (left to right). ` +
        `Point to the center of each one in the big picture, in that order.${gap} Reply with only x,y; x,y. ${XY}`;
  const reply = await ask(question, image, { maxTokens: 160 });
  if (debug)
    console.log(`[captcha]   geetest v4 ${kind}: "${instruction}" -> ${reply.slice(0, 120)}`);
  const points = parsePoints(reply)
    .map((p) => toPage(p, shotBox))
    .filter(([, py]) => py >= target.y);
  if (!points.length) return "The model found nothing to click.";
  let clicks = points;
  if (kind === "nine") {
    const tiles = (await page.evaluate(`[...document.querySelectorAll(".geetest_box .geetest_item")]
      .map((el) => el.getBoundingClientRect()).filter((r) => r.width > 0)
      .map((r) => [r.left + r.width / 2, r.top + r.height / 2, r.width, r.height])`)) as number[][];
    if (tiles.length) {
      const picked = new Set<number>();
      for (const [px, py] of points) {
        const i = tiles.findIndex(
          ([cx, cy, w, h]) => Math.abs(px - cx!) <= w! / 2 && Math.abs(py - cy!) <= h! / 2,
        );
        if (i >= 0) picked.add(i);
      }
      clicks = [...picked].map((i) => [tiles[i]![0]!, tiles[i]![1]!] as [number, number]);
    }
  }
  for (const [px, py] of clicks) {
    await page.mouse.move(px, py, { steps: 10 });
    await sleep(100);
    await page.mouse.click(px, py);
    await sleep(300);
  }
  const submit = (await page.evaluate(CENTER(".geetest_box .geetest_submit"))) as
    | [number, number]
    | null;
  if (submit) {
    await page.mouse.move(submit[0], submit[1], { steps: 10 });
    await page.mouse.click(submit[0], submit[1]);
  }
  return null;
}

/**
 * GeeTest v4: click "Click to verify", then answer what opens. A miss brings a new challenge,
 * answered the same way, up to maxRounds.
 */
export async function solveGeetestV4(
  page: Page,
  ask: AskVision,
  maxRounds: number,
): Promise<PuzzleResult> {
  const failure = (rounds: number) =>
    result(
      "failed",
      rounds,
      "GeeTest showed an error: its server ended this check. Reload the page for a new one, then solve again.",
    );
  let state = await geetestV4State(page);
  if (state === "done") return result("solved", 0, "GeeTest had already accepted this browser.");
  if (state === "error") return failure(0);
  let slides = 0;
  for (let round = 1; round <= maxRounds; round++) {
    if ((await geetestV4State(page)) === "idle") {
      const button = await page.$(".geetest_btn_click");
      if (!button) return result("failed", round - 1, "GeeTest's start button was not found.");
      await button.click();
    }
    state = await waitFor(page, ["slide", "click", "nine", "gobang", "match", "other", "done", "error"], 8_000);
    // "No CAPTCHA": no challenge opens; GeeTest checks the click and marks success a moment later.
    if (state === "loading" || state === "idle") state = await waitFor(page, ["slide", "click", "nine", "gobang", "match", "other", "done", "error"], 8_000);
    if (state === "done") return result("solved", round - 1, round - 1 ? `Solved in ${round - 1} round(s).` : "GeeTest accepted the click (no challenge).");
    if (state === "error") return failure(round - 1);
    if (state === "other" || state === "loading" || state === "idle" || state === null) {
      const kind = (await page
        .evaluate(
          `([...document.querySelectorAll(".geetest_box .geetest_subitem")].map((e) => e.className.match(/geetest_(?!subitem)[a-z]+/g)).flat().filter(Boolean)[0] || "")`,
        )
        .catch(() => "")) as string;
      return result(
        "unsupported",
        round - 1,
        `This GeeTest v4 challenge${
          kind ? ` (${kind.replace("geetest_", "")})` : ""
        } is not supported; slide, icon, word, nine-picture, gobang and match challenges are.`,
      );
    }
    // A challenge that cannot be read is swapped for a new one (GeeTest's refresh), not given up on.
    let unreadable: string | null = null;
    if (state === "slide") {
      slides++;
      if (!(await slide(page, round))) unreadable = "GeeTest's slide pictures could not be read.";
    } else if (state === "gobang") {
      if (!(await gobang(page))) unreadable = "No move completes a line of five on GeeTest's board.";
    } else if (state === "match") {
      if (!(await match(page))) unreadable = "No swap makes three in a row on GeeTest's board.";
    } else {
      unreadable = await clickAnswers(page, ask, state);
    }
    if (unreadable) {
      if (debug) console.log(`[captcha]   geetest v4 round ${round}: ${unreadable} Refreshing.`);
      if (round === maxRounds || !(await refresh(page))) return result("failed", round, unreadable);
      continue;
    }
    const after = await waitFor(page, ["done", "error"], 4_000);
    if (after === "done") return result("solved", round, `Solved in ${round} round(s).`);
    if (after === "error") return failure(round);
    // A miss shows a new challenge after a moment.
    await sleep(2_000);
  }
  return result(
    "failed",
    maxRounds,
    slides
      ? `GeeTest did not accept the answer after ${maxRounds} round(s). The slide piece was placed by the widget's own pictures, so it most likely judged the drag itself.`
      : `GeeTest did not accept the model's answers after ${maxRounds} round(s).`,
  );
}
