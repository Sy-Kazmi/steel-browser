/**
 * Generic visual-puzzle solver: ask the vision model what kind of puzzle it sees, then one
 * small question at a time (small models answer those far better than one big one), act,
 * look again. Used for puzzles that have no dedicated solver, and only on domains
 * the operator has approved (CAPTCHA_PUZZLE_DOMAINS).
 *
 * It answers pictures. It does not disguise the browser or imitate human movement, and it
 * stops on checks that judge the visitor instead of an answer (press and hold, Turnstile).
 */
import type { Page } from "puppeteer-core";
import {
  changedColumns,
  decodePng,
  locatePiece,
  matchOutline,
  movedRows,
  snapToEdges,
  type Gray,
} from "./pixels.js";
import type { AskVision } from "./vlm.js";

export type Point = [number, number];
export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type PuzzleKind =
  | "start"
  | "tiles"
  | "points"
  | "slider"
  | "rotate"
  | "answer"
  | "hold"
  | "solved"
  | "unknown";

export interface PuzzleResult {
  solved: boolean;
  status: "solved" | "filled" | "failed" | "unsupported" | "not_allowed";
  rounds: number;
  message: string;
}

const debug = process.env.CAPTCHA_DEBUG === "true" || process.env.CAPTCHA_DEBUG === "1";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Puzzles need more detail than single grid tiles do. */
const PUZZLE_IMAGE_PX = 1024;
const ANSWER_TOKENS = 120;

/** True when the page's host is an approved domain or a subdomain of one. */
export function isDomainAllowed(pageUrl: string, domains: string[]): boolean {
  let host: string;
  try {
    host = new URL(pageUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
  return domains.some((d) => host === d || host.endsWith(`.${d}`));
}

export function parseDomains(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((d) => d.trim().toLowerCase().replace(/^\*\./, ""))
    .filter(Boolean);
}

const KINDS: PuzzleKind[] = [
  "start",
  "tiles",
  "points",
  "slider",
  "rotate",
  "answer",
  "hold",
  "solved",
];

export function parseKind(reply: string): PuzzleKind {
  const word = reply.toLowerCase().match(/[a-z]+/)?.[0];
  return KINDS.find((k) => k === word) ?? "unknown";
}

/** Numbers in a reply, or none if any is outside the 0-1000 the model was asked for. */
function coordinates(reply: string): number[] {
  const numbers = (reply.match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number);
  return numbers.every((n) => n >= 0 && n <= 1000) ? numbers : [];
}

/** Points from "x,y; x,y", however the model brackets them. */
export function parsePoints(reply: string): Point[] {
  const n = coordinates(reply);
  if (n.length % 2 || n.length > 32) return [];
  return n.flatMap((x, i) => (i % 2 ? [] : [[x, n[i + 1]!] as Point]));
}

/** One point; a box (two corners) becomes its center. */
export function parsePoint(reply: string): Point | null {
  const points = parsePoints(reply);
  if (points.length === 1) return points[0]!;
  if (points.length !== 2) return null;
  const [p, q] = points as [Point, Point];
  return [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
}

export interface Grid {
  rows: number;
  cols: number;
  box: Box;
}

/** Work out the grid from its size and the centers of its first and last picture. */
export function gridFrom(
  size: string,
  first: Point | null,
  last: Point | null,
  box: Box,
): Grid | null {
  const [rows, cols, ...rest] = coordinates(size);
  if (!rows || !cols || rest.length || !first || !last) return null;
  if (![rows, cols].every((n) => Number.isInteger(n) && n >= 2 && n <= 6)) return null;
  const [x1, y1] = toPage(first, box);
  const [x2, y2] = toPage(last, box);
  const width = (x2 - x1) / (cols - 1);
  const height = (y2 - y1) / (rows - 1);
  if (width < 20 || height < 20) return null;
  return {
    rows,
    cols,
    box: { x: x1 - width / 2, y: y1 - height / 2, width: width * cols, height: height * rows },
  };
}

/** The model answers in thousandths of the picture; turn that into page pixels. */
export function toPage([x, y]: Point, box: Box): Point {
  return [box.x + (x / 1000) * box.width, box.y + (y / 1000) * box.height];
}

// Strings, so bundlers cannot inject helpers that do not exist inside the page.
const PRESS_AND_HOLD = `(() => {
  if (document.querySelector("#px-captcha, [id^='px-captcha']")) return true;
  // These block pages hold little else; a long page that mentions the words is an article.
  const text = (document.body && document.body.innerText) || "";
  return text.length < 1500 && /\\b(press|click|tap)\\s*(&|and)\\s*hold\\b/i.test(text);
})()`;

const FIND_PUZZLE = `(() => {
  const KEY = /captcha|puzzle|challenge|verify-human|human-check/i;
  const words = (el) => [el.id, typeof el.className === "string" ? el.className : "", el.getAttribute("name"),
    el.getAttribute("title"), el.getAttribute("src"), el.getAttribute("alt"), el.getAttribute("aria-label")].filter(Boolean).join(" ");
  const usable = (el) => {
    const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
    return r.width >= 100 && r.height >= 40 && s.visibility !== "hidden" && s.display !== "none" && Number(s.opacity) > 0.1
      && !el.closest("nav, header, footer, aside, [aria-hidden='true']") && el.querySelectorAll("a[href]").length <= 4
      && r.height <= Math.max(700, innerHeight * 0.9);
  };
  const first = (list) => list.filter(usable).sort((a, b) => {
    const p = a.getBoundingClientRect(), q = b.getBoundingClientRect(); return q.width * q.height - p.width * p.height; })[0];
  // 1. Open puzzles of widgets we know, 2. a captcha picture with the buttons around it,
  // 3. anything named like one, 4. a widget still waiting for its first click.
  const open = first([...document.querySelectorAll(".geetest_box, .geetest_panel_box, iframe[src*='hcaptcha.com'][src*='frame=challenge'], iframe[src*='mtcaptcha.com']")]
    .filter((el) => el.getBoundingClientRect().height >= 100));
  // A part of the page that links to other sites is an article or advert about CAPTCHAs, not one.
  const offsite = (el) => [...el.querySelectorAll("a[href]")].some((a) => { try { return new URL(a.href).host !== location.host; } catch (e) { return false; } });
  const around = () => {
    const label = (b) => (b.innerText || b.value || b.getAttribute("aria-label") || "").trim();
    for (const wanted of [/^(check|verify|submit|confirm|continue|next|ok|done|send)\\b/i, /\\S/]) {
      for (const el of document.querySelectorAll("img, canvas")) {
        if (!KEY.test(words(el)) || !usable(el)) continue;
        for (let up = el.parentElement, i = 0; up && i < 6; up = up.parentElement, i++) {
          if (offsite(up)) break;
          if ([...up.querySelectorAll("button, input[type=submit]")].some((b) => wanted.test(label(b))) && usable(up)) return up;
        }
      }
    }
  };
  // A form around the widget brings its own fields; keep only the part with the puzzle.
  const PICTURE = "img, canvas, image, iframe";
  const widget = (el) => {
    if (el.tagName === "IFRAME" || !el.querySelector("textarea")) return el;
    const parts = [...el.querySelectorAll("div, section, fieldset")].filter((d) => !d.querySelector("textarea"));
    return first(parts.filter((d) => d.querySelector(PICTURE))) || first(parts.filter((d) => d.querySelector("button, input"))) || el;
  };
  const named = () => {
    const all = [...new Set([...document.querySelectorAll("iframe, form, section, dialog, div")].filter((el) => KEY.test(words(el))).map(widget))]
      .filter((el) => el.tagName === "IFRAME" || !offsite(el));
    return first(all.filter((el) => el.tagName === "IFRAME" || el.querySelector(PICTURE)))
      || first(all.filter((el) => el.querySelector("svg, input, button")))
      || first(all);
  };
  const waiting = () => first([...document.querySelectorAll(".geetest_holder, .geetest_captcha, .geetest_radar_tip")]);
  const el = open || around() || waiting() || named();
  if (!el) return null;
  let r = el.getBoundingClientRect();
  if (r.top < 0 || r.bottom > innerHeight) { el.scrollIntoView({ block: "center", behavior: "instant" }); r = el.getBoundingClientRect(); }
  const x = Math.max(0, r.left - 8), y = Math.max(0, r.top - 8);
  const box = { x, y, width: Math.min(innerWidth, r.right + 8) - x, height: Math.min(innerHeight, r.bottom + 8) - y };
  return box.width >= 100 && box.height >= 40 ? box : null;
})()`;

/** Short messages on the page that say a check was passed. */
const SUCCESS_TEXT = `(() => {
  const out = [];
  const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walk.nextNode()) {
    const t = walk.currentNode.data.trim(); const el = walk.currentNode.parentElement;
    if (t.length < 4 || t.length > 80 || !el || !el.getClientRects().length) continue;
    if (/\\b(success(ful|fully)?|verified|passed|correct)\\b|\\bcompleted?[.!]?$/i.test(t) && !/\\b(not|un|in|fail|error|please|must|should)/i.test(t)) out.push(t);
  }
  return out;
})()`;

export async function successMessages(page: Page): Promise<string[]> {
  return ((await page.evaluate(SUCCESS_TEXT).catch(() => [])) as string[] | null) ?? [];
}

/** True once the page shows a success message it did not show before. */
export async function newSuccess(page: Page, before: string[]): Promise<boolean> {
  return (await successMessages(page)).some((m) => !before.includes(m));
}

const HAS_TOKEN = `Array.from(document.querySelectorAll("[name='h-captcha-response'], [name='g-recaptcha-response'], .mtcaptcha-verifiedtoken, [name='geetest_validate']")).some((el) => el.value)`;

export async function isPressAndHold(page: Page): Promise<boolean> {
  return Boolean(await page.evaluate(PRESS_AND_HOLD).catch(() => false));
}

/** Visible part of the puzzle on the page, or null when there is none. */
export async function findPuzzle(page: Page): Promise<Box | null> {
  return (await page.evaluate(FIND_PUZZLE).catch(() => null)) as Box | null;
}

/**
 * Screenshot part of what is visible. Page code and the mouse measure from the top of the
 * window, screenshots from the top of the document, so the scroll position is added. Capturing
 * beyond the viewport is off because it makes some pages move their content.
 */
export async function capture(page: Page, box: Box, scale: number): Promise<string> {
  const [left, top] = ((await page.evaluate("[window.scrollX, window.scrollY]")) as
    | [number, number]
    | null) ?? [0, 0];
  return (await page.screenshot({
    encoding: "base64",
    captureBeyondViewport: false,
    clip: { ...box, x: box.x + left, y: box.y + top, scale },
  })) as string;
}

async function shoot(page: Page, box: Box, zoom = 1): Promise<string> {
  return capture(page, box, Math.min(zoom, PUZZLE_IMAGE_PX / Math.max(box.width, box.height)));
}

const XY = "Coordinates go from 0 to 1000, measured from the top left of the picture.";

const KIND_PROMPT = `This picture shows a visual puzzle on a web page. Read its instruction. Which kind is it?
start - only a button or checkbox such as "Click to verify"; no puzzle is showing yet
tiles - choose the matching pictures from a grid of separate pictures
points - click one or more objects, letters or places inside a single picture
slider - drag a slider or a puzzle piece into place
rotate - turn a picture with arrow buttons until it is the right way up
answer - type letters, a number or a word into a box
hold - press a button and keep holding it
solved - the page says the check has passed
Reply with one word: start, tiles, points, slider, rotate, answer, hold or solved.`;

const TARGET_PROMPT =
  "Read the instruction text in this puzzle. Which object does it ask for? Copy only the name of the object from the instruction; do not describe the pictures.";
const GRID_SIZE_PROMPT =
  "This puzzle has a grid of separate pictures. How many rows and how many columns of pictures? Reply with only two numbers: rows, columns.";
const FIRST_TILE_PROMPT = `Point to the center of the top left picture in the grid of pictures. Reply with only x,y. ${XY}`;
const LAST_TILE_PROMPT = `Point to the center of the bottom right picture in the grid of pictures (not a button). Reply with only x,y. ${XY}`;
const POINTS_PROMPT = `Read the instruction in this puzzle and find each thing it asks for. Reply with only the center points to click, in the order asked, as x,y; x,y. ${XY}`;
const GRID_PLACE =
  /^(the )?(top|middle|center|bottom|left|right)([ -](left|middle|center|right))?$/i;
const NAMES_PROMPT =
  "This puzzle asks for things to be clicked in its picture. Name each one in the order the instruction gives, reading the instruction's small icons or words from left to right. Reply with only the names, separated by commas.";
const ANSWER_PROMPT =
  "What must be typed into the box of this puzzle? If it shows distorted characters, read them exactly as drawn, ignoring lines and background. If it asks a question, answer it. Reply with only the answer.";
const FIELD_PROMPT = `Point to the center of the empty box where the answer is typed. Reply with only x,y. ${XY}`;
const BUTTON_PROMPT = `Point to the center of the button that submits or verifies the answer. Reply with only x,y, or none if there is no such button. ${XY}`;
const START_PROMPT = `Point to the center of the button or checkbox that starts the check. Reply with only x,y. ${XY}`;
const TURN_PROMPT = `Point to the center of the arrow button that turns the picture, the one on the right. Reply with only x,y. ${XY}`;
const UPRIGHT_PROMPT =
  "Look only at the animal or object in the round picture. Is it the right way up, standing as it would on level ground? Answer only yes or no.";
const FLOOR_PROMPT =
  "If a horizontal floor were drawn under this animal or object, would all of its feet or its whole base touch it at once? Answer only yes or no.";
const CHARACTERS_PROMPT =
  "What does this picture ask to be typed? If it shows distorted characters, read them from left to right exactly as drawn; upper and lower case matter. If it asks a question, answer it. Reply with only the answer.";
const RESET_PROMPT = `Point to the center of the button that clears, resets or reloads this puzzle. Reply with only x,y, or none if there is no such button. ${XY}`;
const HANDLE_PROMPT = `Point to the center of the handle that must be dragged: the knob on the slider track, usually below the picture. If there is no track, point to the loose puzzle piece. Reply with only x,y. ${XY}`;
const HOLE_PROMPT = `Point to the center of the empty dark hole in the picture where the puzzle piece belongs. Reply with only x,y. ${XY}`;

/** Everything one round needs: a question about what the puzzle looks like right now. */
type Look = (prompt: string) => Promise<string>;

/** Yes/no for each picture in the grid, asked one picture at a time. */
async function matchingTiles(page: Page, ask: AskVision, grid: Grid, target: string) {
  const picks: number[] = [];
  const shots: string[] = [];
  const width = grid.box.width / grid.cols;
  const height = grid.box.height / grid.rows;
  for (let i = 0; i < grid.rows * grid.cols; i++) {
    const shot = await shoot(page, {
      x: grid.box.x + (i % grid.cols) * width,
      y: grid.box.y + Math.floor(i / grid.cols) * height,
      width,
      height,
    });
    shots.push(shot);
    const reply = await ask(
      `This is one picture from a puzzle. Does it show ${target}, even partly? Answer only yes or no.`,
      shot,
    );
    if (/^\s*yes\b/i.test(reply)) picks.push(i);
  }
  return { picks, shots };
}

/**
 * Drag a slider so its piece lands in the hole. The model finds the handle and the hole;
 * the piece is measured from which pixels change during two short test moves.
 */
async function dragIntoPlace(
  page: Page,
  ask: AskVision,
  box: Box,
  look: Look,
  tried: Set<number>,
): Promise<boolean> {
  const handle = parsePoint(await look(HANDLE_PROMPT));
  if (!handle) return false;

  const picture = async (): Promise<Gray> =>
    decodePng(Buffer.from(await shoot(page, box), "base64"));
  const moveTo = async (x: number, y: number) => {
    await page.mouse.move(Math.min(box.x + box.width, x), y, { steps: 10 });
    await sleep(250);
  };

  // Pictures may still be loading, which would look like something moving.
  for (let i = 0, last = ""; i < 8; i++) {
    const shot = await shoot(page, box);
    if (shot === last) break;
    last = shot;
    await sleep(500);
  }

  // Models point near the handle, not always on it: a little to the side, at the middle of
  // the track, or at the piece above it. If nothing moves, try those places in turn.
  const beside = ([x, y]: Point): Point[] => [
    [x, y],
    ...[0.04, 0.08, -0.04].map((n): Point => [x + n * box.width, y]),
    ...[0.06, 0.1, 0.14].map((n): Point => [box.x + n * box.width, y]),
  ];
  const below: Box = { ...box, y: box.y + box.height * 0.65, height: box.height * 0.35 };
  async function* places(): AsyncGenerator<Point> {
    const found = beside(toPage(handle!, box));
    // Handles start at the left; a point in the middle is the track's label.
    yield* handle![0] > 400 ? [...found.slice(4), ...found.slice(0, 4)] : found;
    const second = parsePoint(
      await ask(HANDLE_PROMPT, await shoot(page, below, 2), { maxTokens: ANSWER_TOKENS }),
    );
    if (second) yield* beside(toPage(second, below));
  }

  for await (const [startX, y] of places()) {
    const [step1, step2] = [box.width * 0.1, box.width * 0.2];
    if (startX + step2 > box.x + box.width) continue;
    await page.mouse.move(startX, y);
    await sleep(100);
    const rest = await picture();
    const px = rest.width / box.width;
    await page.mouse.down();
    try {
      await moveTo(startX + step1, y);
      const first = await picture();
      // What moved above the handle is the piece; the handle itself moves too.
      const rows = movedRows(rest, first, (y - box.y) * px);
      if (!rows) continue;
      await moveTo(startX + step2, y);
      const second = await picture();

      const a = changedColumns(rest, first, rows);
      const b = changedColumns(rest, second, rows);
      const c = changedColumns(first, second, rows);
      if (!a || !b || !c) continue;
      const width = a.to - c.from; // right edge after the first move - its left edge there
      const ratio = (b.to - a.to) / ((step2 - step1) * px);
      if (width < 8 || width > rest.width / 2 || ratio < 0.3 || ratio > 3) continue;

      // The hole is level with the piece, so only that strip, right of the piece, is searched.
      const margin = 8;
      const strip: Box = {
        x: box.x + a.from / px + width / px + 2,
        y: box.y + rows.from / px - margin,
        width: box.width - (a.from + width) / px - 2,
        height: (rows.to - rows.from) / px + margin * 2,
      };
      await moveTo(startX, y);
      // The outline is exact when it fits; the model is asked when it does not.
      let holeLeft = matchOutline(rest, second, rows, { from: a.from, to: a.from + width }, tried);
      const matched = holeLeft !== null;
      if (holeLeft === null) {
        const hole = parsePoint(
          await ask(HOLE_PROMPT, await shoot(page, strip, 4), { maxTokens: ANSWER_TOKENS }),
        );
        if (!hole) return false;
        // Only the middle rows: a round hole has upright edges nowhere else.
        const middle = (rows.from + rows.to) / 2;
        const reach = Math.max(2, (rows.to - rows.from) * 0.2);
        holeLeft = snapToEdges(
          rest,
          { from: Math.round(middle - reach), to: Math.round(middle + reach) },
          (toPage(hole, strip)[0] - box.x) * px - width / 2,
          width,
          12 * px,
        );
      }
      tried.add(holeLeft);
      let travel = (holeLeft - a.from) / ratio / px;
      if (debug) {
        console.log(
          `[captcha]   slider: piece ${a.from}+${width}, hole at ${holeLeft} (${
            matched ? "outline" : "model"
          }), ratio ${ratio.toFixed(2)}, dragging ${travel.toFixed(0)}px`,
        );
      }
      // Check where the piece landed and correct it before letting go.
      for (let i = 0; i < 2; i++) {
        await moveTo(startX + travel, y);
        const now = await picture();
        const home = { from: a.from, to: a.from + width };
        const at = locatePiece(rest, second, now, rows, home, holeLeft, 14 * px);
        const landed = at === null ? changedColumns(rest, now, rows) : null;
        const off = at !== null ? holeLeft - at : landed ? holeLeft + width - landed.to : 0;
        // A big difference means the piece blends in with the hole; trust the sum.
        if (Math.abs(off) < 1.5 || Math.abs(off) > 12 * px) break;
        if (debug) console.log(`[captcha]   slider: ${off}px short, correcting`);
        travel += off / ratio / px;
      }
      await moveTo(startX + travel, y);
      return true;
    } finally {
      await page.mouse.up();
    }
  }
  return false;
}

/** Turn a picture one full circle, asking at each stop whether it is upright, then go back to the best. */
async function turnUpright(page: Page, ask: AskVision, box: Box, look: Look): Promise<boolean> {
  const arrow = parsePoint(await look(TURN_PROMPT));
  if (!arrow) return false;
  const [x, y] = toPage(arrow, box);
  const upright: boolean[] = [];
  const shots: string[] = [];
  // Only the round picture: the space between the two arrows, as tall as it is wide.
  const side = Math.min(box.width * 0.5, box.height);
  const pictureOf = () =>
    shoot(
      page,
      {
        x: box.x + (box.width - side) / 2,
        y: Math.max(box.y, Math.min(y - side / 2, box.y + box.height - side)),
        width: side,
        height: side,
      },
      1.5,
    );
  const start = await shoot(page, box);
  let shot = start;
  for (let turn = 0; turn < 36; turn++) {
    const close = await pictureOf();
    shots.push(close);
    upright.push(/^\s*yes\b/i.test(await ask(UPRIGHT_PROMPT, close)));
    await clickAt(page, x, y);
    await page.mouse.move(box.x + 2, box.y + 2); // a highlighted button would look like a change
    await sleep(500);
    const next = await shoot(page, box);
    if (next === shot && turn === 0) return false; // not the button that turns it
    shot = next;
    if (turn > 1 && sameness(start, shot)) break;
  }
  let stop = middleOfLongestRun(upright);
  if (stop !== null) {
    // "Upright" covers a few neighbouring stops; the one that stands level is the answer.
    const n = upright.length;
    for (const i of [stop, stop - 1, stop + 1, stop - 2, stop + 2].map((i) => (i + n) % n)) {
      if (!/^\s*yes\b/i.test(await ask(FLOOR_PROMPT, shots[i]!))) continue;
      stop = i;
      break;
    }
  }
  if (debug) console.log(`[captcha]   upright at ${upright.map(Number).join("")} -> stop ${stop}`);
  if (stop === null) return false;
  for (let i = 0; i < stop; i++) {
    await clickAt(page, x, y);
    await sleep(250);
  }
  return true;
}

/** Nearly identical pictures: text smoothing can differ by a few pixels after a full turn. */
function sameness(a: string, b: string): boolean {
  if (a === b) return true;
  const [p, q] = [decodePng(Buffer.from(a, "base64")), decodePng(Buffer.from(b, "base64"))];
  if (p.data.length !== q.data.length) return false;
  let changed = 0;
  for (let i = 0; i < p.data.length; i++) if (Math.abs(p.data[i]! - q.data[i]!) > 40) changed++;
  return changed < p.data.length * 0.003;
}

/**
 * Two names that landed on the same object mean one was misread (an axe called a wrench).
 * Send the later one to a found object that nothing else points at.
 */
export function spreadOut(points: Point[], everything: Point[]): Point[] {
  const near = (a: Point, b: Point) => Math.hypot(a[0] - b[0], a[1] - b[1]) < 60;
  const free = everything.filter((e) => !points.some((p) => near(e, p)));
  return points.map((p, i) => (points.slice(0, i).some((q) => near(p, q)) ? free.shift() ?? p : p));
}

/** Middle of the longest unbroken run of true on a circle; null when there is none. */
export function middleOfLongestRun(values: boolean[]): number | null {
  const n = values.length;
  let best: [number, number] | null = null;
  for (let from = 0; from < n; from++) {
    let length = 0;
    while (length < n && values[(from + length) % n]) length++;
    if (length && (!best || length > best[1])) best = [from, length];
  }
  return best ? (best[0] + Math.floor((best[1] - 1) / 2)) % n : null;
}

/** The link under a point, if a click there would open another page. */
const LINK_AT = (x: number, y: number) => `(() => {
  const a = document.elementFromPoint(${x}, ${y})?.closest("a[href]");
  if (!a) return null;
  const href = a.getAttribute("href") || "";
  if (!href || href.startsWith("#") || /^javascript:/i.test(href)) return null;
  const u = new URL(a.href, location.href);
  return u.href.split("#")[0] === location.href.split("#")[0] ? null : u.href;
})()`;

/**
 * Click a point the model chose, unless it is on a link: a puzzle never needs one, and models
 * sometimes point at a nearby "Add to Chrome" or privacy link, which leaves the page.
 */
export async function clickAt(page: Page, x: number, y: number, clickCount = 1): Promise<boolean> {
  const link = await page.evaluate(LINK_AT(x, y)).catch(() => null);
  if (link) {
    if (debug) console.log(`[captcha]   not clicking a link (${String(link).slice(0, 80)})`);
    return false;
  }
  if (clickCount > 1) await page.mouse.click(x, y, { clickCount });
  else await page.mouse.click(x, y);
  return true;
}

async function submit(page: Page, box: Box, look: Look): Promise<boolean> {
  const button = parsePoint(await look(BUTTON_PROMPT));
  if (button) return clickAt(page, ...toPage(button, box));
  return false;
}

export async function solvePuzzle(
  page: Page,
  ask: AskVision,
  options: { maxRounds: number; domains: string[] },
): Promise<PuzzleResult> {
  const result = (
    status: PuzzleResult["status"],
    rounds: number,
    message: string,
  ): PuzzleResult => ({ solved: status === "solved", status, rounds, message });

  const allowed = () => isDomainAllowed(page.url(), options.domains);
  if (!allowed()) {
    return result(
      "not_allowed",
      0,
      "This domain is not in CAPTCHA_PUZZLE_DOMAINS. Add it only if you own the site or may automate it.",
    );
  }

  const startUrl = page.url();
  const before = await successMessages(page);
  let acted = false;
  let waited = false;
  const tried = new Set<number>();
  const gone = (rounds: number): PuzzleResult => {
    if (!acted) return result("failed", rounds, "The puzzle disappeared before it was answered.");
    // Leaving the page can mean success or a stray click on a link, so it is not called solved.
    return page.url() === startUrl
      ? result("solved", rounds, `The puzzle closed after ${rounds} round(s).`)
      : result(
          "filled",
          rounds,
          "The page moved on after the answer. Check whether it was accepted.",
        );
  };
  let selected: { picks: number[]; shots: string[] } | null = null;
  let startedAt = 0;
  let wentBack = false;
  for (let round = 1; round <= options.maxRounds; round++) {
    // A start click that opened another page was a mistake, not an answer: go back once.
    if (page.url() !== startUrl && startedAt === round - 1 && !acted && !wentBack) {
      wentBack = true;
      if (debug) console.log(`[captcha] left the page for ${page.url()}, going back`);
      await page.goBack({ waitUntil: "domcontentloaded", timeout: 15_000 }).catch(() => null);
      await sleep(2_000);
      if (page.url() !== startUrl) {
        return result(
          "failed",
          round - 1,
          "A click left the page and going back did not return to it.",
        );
      }
    }
    // A step can navigate, so the domain is checked again before every look.
    if (!allowed()) return result("failed", round - 1, "The page moved to a domain not approved.");
    if (await isPressAndHold(page)) return result("unsupported", round - 1, HOLD_MESSAGE);
    const box = await findPuzzle(page);
    if (!box) return gone(round - 1);

    const look: Look = async (prompt) => {
      const reply = await ask(prompt, await shoot(page, box, 3), { maxTokens: ANSWER_TOKENS });
      if (debug)
        console.log(
          `[captcha]   ${prompt.slice(0, 44)}... -> ${reply.replace(/\s+/g, " ").slice(0, 120)}`,
        );
      return reply;
    };

    // A tall widget that was already started shows the puzzle itself, not a start button.
    const started = round > 1 && box.height >= 150;
    const prompt = started
      ? KIND_PROMPT.replace(/^start - .*\n/m, "").replace("word: start, ", "word: ")
      : KIND_PROMPT;
    let kind = parseKind(await look(prompt));
    let names: string[] = [];
    if (kind === "points") {
      if (round > 1 && acted) {
        // Clicks from the last try may still be marked on the picture.
        const reset = parsePoint(await look(RESET_PROMPT));
        if (reset) {
          await clickAt(page, ...toPage(reset, box));
          await sleep(1_500);
        }
      }
      // Asked for everything at once, models list things from top to bottom instead of in
      // the order wanted, so get the order first and then find the things one by one.
      names = (await look(NAMES_PROMPT))
        .split(/[,\n]/)
        .map((n) => n.trim().slice(0, 40))
        .filter(Boolean);
      // "top left, middle, bottom right": it is a grid after all.
      if (names.length > 1 && names.every((n) => GRID_PLACE.test(n))) kind = "tiles";
    }
    if (debug) console.log(`[captcha] puzzle round ${round}: ${kind}`);
    if (kind === "hold") return result("unsupported", round, HOLD_MESSAGE);
    if (kind === "solved") {
      // It may only be between two attempts ("Try again in 3 seconds"), so look once more.
      if (acted && !waited && round < options.maxRounds) {
        waited = true;
        await sleep(3_500);
        continue;
      }
      if (
        acted &&
        ((await page.evaluate(HAS_TOKEN).catch(() => false)) || (await newSuccess(page, before)))
      ) {
        return result("solved", round, `Solved in ${round} round(s).`);
      }
      return result(
        "filled",
        round,
        "The model sees the puzzle as solved; the site has not confirmed it.",
      );
    }

    if (kind === "start") {
      const button = parsePoint(await look(START_PROMPT));
      if (!button) continue;
      if (await clickAt(page, ...toPage(button, box))) startedAt = round;
      await sleep(2_500);
    } else if (kind === "tiles") {
      const target = (await look(TARGET_PROMPT)).trim().slice(0, 60);
      const grid = gridFrom(
        await look(GRID_SIZE_PROMPT),
        parsePoint(await look(FIRST_TILE_PROMPT)),
        parsePoint(await look(LAST_TILE_PROMPT)),
        box,
      );
      if (!grid || !target) continue;
      const now = await matchingTiles(page, ask, grid, target);
      // Tiles ticked in an earlier round stay ticked unless the site dealt new pictures;
      // an unticked tile that looks the same as before means it did not.
      const before = selected;
      const same = before?.shots.some((s, i) => !before.picks.includes(i) && s === now.shots[i]);
      const ticked = same && before ? before.picks : [];
      const toClick = [
        ...now.picks.filter((i) => !ticked.includes(i)),
        ...ticked.filter((i) => !now.picks.includes(i)),
      ];
      if (debug) console.log(`[captcha]   ${grid.rows}x${grid.cols} "${target}" -> ${now.picks}`);
      for (const i of toClick) {
        await page.mouse.click(
          grid.box.x + ((i % grid.cols) + 0.5) * (grid.box.width / grid.cols),
          grid.box.y + (Math.floor(i / grid.cols) + 0.5) * (grid.box.height / grid.rows),
        );
        await sleep(200);
      }
      selected = now;
      acted = (await submit(page, box, look)) || toClick.length > 0 || acted;
    } else if (kind === "points") {
      let points: Point[] = [];
      if (names.length > 1 && names.length <= 8) {
        for (const name of names) {
          const point = parsePoint(
            await look(
              `Find the ${name} inside the main picture, not in the instruction above it. Reply with only its center as x,y. ${XY}`,
            ),
          );
          if (point) points.push(point);
        }
      }
      const everything = parsePoints(await look(POINTS_PROMPT));
      points =
        points.length > 1 && points.length === names.length
          ? spreadOut(points, everything)
          : everything;
      for (const point of points) {
        if (!(await clickAt(page, ...toPage(point, box)))) continue;
        acted = true;
        await sleep(250);
      }
      await sleep(600);
      if (await findPuzzle(page)) await submit(page, box, look);
    } else if (kind === "slider") {
      acted = (await dragIntoPlace(page, ask, box, look, tried)) || acted;
    } else if (kind === "rotate") {
      if (await turnUpright(page, ask, box, look)) {
        acted = true;
        await submit(page, box, look);
      }
    } else if (kind === "answer") {
      const field = parsePoint(await look(FIELD_PROMPT));
      if (!field) continue;
      const [x, y] = toPage(field, box);
      // Characters read far better from just the picture above the box than from the whole puzzle.
      const above: Box = { ...box, height: y - 18 - box.y };
      const reply =
        above.height >= 40
          ? await ask(CHARACTERS_PROMPT, await shoot(page, above, 3), { maxTokens: ANSWER_TOKENS })
          : await look(ANSWER_PROMPT);
      const answer = reply.trim().split("\n")[0]!.slice(0, 64);
      if (debug) console.log(`[captcha]   typing "${answer}"`);
      if (!answer) continue;
      if (!(await clickAt(page, x, y, 3))) continue;
      await page.keyboard.type(answer, { delay: 30 });
      acted = true;
      // Some widgets check by themselves as soon as the text is complete.
      await sleep(2_000);
      if (!(await page.evaluate(HAS_TOKEN).catch(() => false))) {
        if (!(await submit(page, box, look))) await page.keyboard.press("Enter");
      }
    }

    await sleep(1_800);
    if (
      page.url() === startUrl &&
      ((await page.evaluate(HAS_TOKEN).catch(() => false)) || (await newSuccess(page, before)))
    ) {
      return result("solved", round, `Solved in ${round} round(s).`);
    }
  }
  return acted && !(await findPuzzle(page))
    ? gone(options.maxRounds)
    : result("failed", options.maxRounds, `Not solved after ${options.maxRounds} round(s).`);
}

export const HOLD_MESSAGE =
  "This press-and-hold check judges the browser and visitor, not an answer, so the solver stops here. " +
  "Do not retry: ask the site owner for access or allowlisting.";
