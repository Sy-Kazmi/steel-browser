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
import { changedColumns, changedRows, decodePng, snapToEdges, type Gray } from "./pixels.js";
import type { AskVision } from "./vlm.js";

export type Point = [number, number];
export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type PuzzleKind = "tiles" | "points" | "slider" | "answer" | "hold" | "solved" | "unknown";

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

const KINDS: PuzzleKind[] = ["tiles", "points", "slider", "answer", "hold", "solved"];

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
  const words = (el) => [el.id, String(el.className && el.className.baseVal === undefined ? el.className : ""),
    el.getAttribute("name"), el.getAttribute("title"), el.getAttribute("src"), el.getAttribute("aria-label")].filter(Boolean).join(" ");
  const boxes = Array.from(document.querySelectorAll("iframe, form, section, dialog, div"))
    .filter((el) => /captcha|puzzle|challenge|verify-human|human-check/i.test(words(el)))
    .map((el) => {
      const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
      return { x: r.left, y: r.top, width: r.width, height: r.height, shown: s.visibility !== "hidden" && s.display !== "none" && Number(s.opacity) > 0.1 };
    })
    .filter((b) => b.shown && b.width >= 120 && b.height >= 60 && b.x + b.width > 0 && b.y + b.height > 0 && b.x < innerWidth && b.y < innerHeight)
    .sort((a, b) => b.width * b.height - a.width * a.height);
  if (!boxes.length) return null;
  const x = Math.max(0, boxes[0].x - 8), y = Math.max(0, boxes[0].y - 8);
  return { x, y, width: Math.min(innerWidth, boxes[0].x + boxes[0].width + 8) - x, height: Math.min(innerHeight, boxes[0].y + boxes[0].height + 8) - y };
})()`;

const HAS_TOKEN = `Array.from(document.querySelectorAll("[name='h-captcha-response'], [name='g-recaptcha-response']")).some((el) => el.value)`;

export async function isPressAndHold(page: Page): Promise<boolean> {
  return Boolean(await page.evaluate(PRESS_AND_HOLD).catch(() => false));
}

/** Visible part of the puzzle on the page, or null when there is none. */
export async function findPuzzle(page: Page): Promise<Box | null> {
  return (await page.evaluate(FIND_PUZZLE).catch(() => null)) as Box | null;
}

async function shoot(page: Page, box: Box, zoom = 1): Promise<string> {
  const scale = Math.min(zoom, PUZZLE_IMAGE_PX / Math.max(box.width, box.height));
  return (await page.screenshot({ encoding: "base64", clip: { ...box, scale } })) as string;
}

const XY = "Coordinates go from 0 to 1000, measured from the top left of the picture.";

const KIND_PROMPT = `This picture shows a visual puzzle on a web page. Read its instruction. Which kind is it?
tiles - choose the matching pictures from a grid of separate pictures
points - click one or more objects, letters or places inside a single picture
slider - drag a slider or a puzzle piece into place
answer - type letters, a number or a word into a box
hold - press a button and keep holding it
solved - the page says the check has passed
Reply with one word: tiles, points, slider, answer, hold or solved.`;

const TARGET_PROMPT =
  "Read the instruction text in this puzzle. Which object does it ask for? Copy only the name of the object from the instruction; do not describe the pictures.";
const GRID_SIZE_PROMPT =
  "This puzzle has a grid of separate pictures. How many rows and how many columns of pictures? Reply with only two numbers: rows, columns.";
const FIRST_TILE_PROMPT = `Point to the center of the top left picture in the grid of pictures. Reply with only x,y. ${XY}`;
const LAST_TILE_PROMPT = `Point to the center of the bottom right picture in the grid of pictures (not a button). Reply with only x,y. ${XY}`;
const POINTS_PROMPT = `Read the instruction in this puzzle and find each thing it asks for. Reply with only the center points to click, in the order asked, as x,y; x,y. ${XY}`;
const ANSWER_PROMPT =
  "Read this puzzle and work out the answer that must be typed in. Reply with only the answer, no explanation.";
const FIELD_PROMPT = `Point to the center of the empty box where the answer is typed. Reply with only x,y. ${XY}`;
const BUTTON_PROMPT = `Point to the center of the button that submits or verifies the answer. Reply with only x,y, or none if there is no such button. ${XY}`;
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

/** Center of the hole: a first look at the whole puzzle, then a closer one around it. */
async function findHole(page: Page, ask: AskVision, box: Box, look: Look): Promise<Point | null> {
  const rough = parsePoint(await look(HOLE_PROMPT));
  if (!rough) return null;
  const [x, y] = toPage(rough, box);
  const size = Math.min(box.width, box.height, Math.max(120, box.width * 0.35));
  const near: Box = {
    x: Math.min(box.x + box.width - size, Math.max(box.x, x - size / 2)),
    y: Math.min(box.y + box.height - size, Math.max(box.y, y - size / 2)),
    width: size,
    height: size,
  };
  const closer = parsePoint(
    await ask(HOLE_PROMPT, await shoot(page, near, 4), { maxTokens: ANSWER_TOKENS }),
  );
  const [cx, cy] = closer ? toPage(closer, near) : [x, y];
  // A closer look that lands far away has found something else.
  return Math.abs(cx - x) < size / 4 ? [cx, cy] : [x, y];
}

/**
 * Drag a slider so its piece lands in the hole. The model finds the handle and the hole;
 * the piece is measured from which pixels change during two short test moves.
 */
async function dragIntoPlace(page: Page, ask: AskVision, box: Box, look: Look): Promise<boolean> {
  const handle = parsePoint(await look(HANDLE_PROMPT));
  const hole = await findHole(page, ask, box, look);
  if (!handle || !hole) return false;

  const picture = async (): Promise<Gray> =>
    decodePng(Buffer.from(await shoot(page, box), "base64"));
  const moveTo = async (x: number, y: number) => {
    await page.mouse.move(Math.min(box.x + box.width, x), y, { steps: 10 });
    await sleep(250);
  };

  // Models point near the handle, not always on it: a little to the side, at the middle of
  // the track, or at the piece above it. If nothing moves, try those places in turn.
  const beside = ([x, y]: Point): Point[] => [
    [x, y],
    ...[0.04, 0.08, -0.04].map((n): Point => [x + n * box.width, y]),
    ...[0.06, 0.1, 0.14].map((n): Point => [box.x + n * box.width, y]),
  ];
  const below: Box = { ...box, y: box.y + box.height * 0.65, height: box.height * 0.35 };
  async function* places(): AsyncGenerator<Point> {
    yield* beside(toPage(handle!, box));
    const second = parsePoint(
      await ask(HANDLE_PROMPT, await shoot(page, below, 2), { maxTokens: ANSWER_TOKENS }),
    );
    if (second) yield* beside(toPage(second, below));
  }

  for await (const [startX, y] of places()) {
    const distance = hole[0] - startX;
    if (distance < 20) continue;
    await page.mouse.move(startX, y);
    await sleep(100);
    const rest = await picture();
    const px = rest.width / box.width;
    await page.mouse.down();
    try {
      const [step1, step2] = [distance * 0.25, distance * 0.5];
      await moveTo(startX + step1, y);
      const first = await picture();
      const rows = changedRows(rest, first, (hole[1] - box.y) * px);
      if (!rows) continue;
      await moveTo(startX + step2, y);
      const second = await picture();

      const a = changedColumns(rest, first, rows);
      const b = changedColumns(rest, second, rows);
      const c = changedColumns(first, second, rows);
      let travel = distance;
      if (a && b && c) {
        const width = a.to - c.from; // right edge after the first move - its left edge there
        const ratio = (b.to - a.to) / ((step2 - step1) * px);
        if (width > 8 && width < rest.width / 2 && ratio > 0.3 && ratio < 3) {
          const estimate = (hole[0] - box.x) * px - width / 2;
          // Only the middle rows: a round hole has upright edges nowhere else.
          const middle = (rows.from + rows.to) / 2;
          const reach = Math.max(2, (rows.to - rows.from) * 0.2);
          const holeLeft = snapToEdges(
            rest,
            { from: Math.round(middle - reach), to: Math.round(middle + reach) },
            estimate,
            width,
            12 * px,
          );
          travel = (holeLeft - a.from) / ratio / px;
          if (debug) {
            console.log(
              `[captcha]   slider: piece ${a.from}+${width}, hole at ${estimate.toFixed(
                0,
              )} -> ${holeLeft}, ratio ${ratio.toFixed(2)}, dragging ${travel.toFixed(0)}px`,
            );
          }
          // Check where the piece landed and correct it before letting go.
          for (let i = 0; i < 2; i++) {
            await moveTo(startX + travel, y);
            const landed = changedColumns(rest, await picture(), rows);
            const off = landed ? holeLeft + width - landed.to : 0;
            // A big difference means the piece blends in with the hole; trust the sum.
            if (Math.abs(off) < 1.5 || Math.abs(off) > 12 * px) break;
            if (debug) console.log(`[captcha]   slider: ${off}px short, correcting`);
            travel += off / ratio / px;
          }
        }
      }
      await moveTo(startX + travel, y);
      return true;
    } finally {
      await page.mouse.up();
    }
  }
  return false;
}

async function submit(page: Page, box: Box, look: Look): Promise<boolean> {
  const button = parsePoint(await look(BUTTON_PROMPT));
  if (button) await page.mouse.click(...toPage(button, box));
  return Boolean(button);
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

  let acted = false;
  let selected: { picks: number[]; shots: string[] } | null = null;
  for (let round = 1; round <= options.maxRounds; round++) {
    // A step can navigate, so the domain is checked again before every look.
    if (!allowed()) return result("failed", round - 1, "The page moved to a domain not approved.");
    if (await isPressAndHold(page)) return result("unsupported", round - 1, HOLD_MESSAGE);
    const box = await findPuzzle(page);
    if (!box) {
      return acted
        ? result("solved", round - 1, `The puzzle closed after ${round - 1} round(s).`)
        : result("failed", round - 1, "The puzzle disappeared before it was answered.");
    }

    const look: Look = async (prompt) => {
      const reply = await ask(prompt, await shoot(page, box), { maxTokens: ANSWER_TOKENS });
      if (debug)
        console.log(
          `[captcha]   ${prompt.slice(0, 44)}... -> ${reply.replace(/\s+/g, " ").slice(0, 120)}`,
        );
      return reply;
    };

    const kind = parseKind(await look(KIND_PROMPT));
    if (debug) console.log(`[captcha] puzzle round ${round}: ${kind}`);
    if (kind === "hold") return result("unsupported", round, HOLD_MESSAGE);
    if (kind === "solved") {
      return result(
        "filled",
        round,
        "The model sees the puzzle as solved; the site has not confirmed it.",
      );
    }

    if (kind === "tiles") {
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
      for (const point of parsePoints(await look(POINTS_PROMPT))) {
        await page.mouse.click(...toPage(point, box));
        acted = true;
        await sleep(250);
      }
      await sleep(600);
      if (await findPuzzle(page)) await submit(page, box, look);
    } else if (kind === "slider") {
      acted = (await dragIntoPlace(page, ask, box, look)) || acted;
    } else if (kind === "answer") {
      const answer = (await look(ANSWER_PROMPT)).trim().split("\n")[0]!.slice(0, 64);
      const field = parsePoint(await look(FIELD_PROMPT));
      if (!answer || !field) continue;
      await page.mouse.click(...toPage(field, box), { clickCount: 3 });
      await page.keyboard.type(answer);
      acted = true;
      if (!(await submit(page, box, look))) await page.keyboard.press("Enter");
    }

    await sleep(1_200);
    if (await page.evaluate(HAS_TOKEN).catch(() => false)) {
      return result("solved", round, `Solved in ${round} round(s).`);
    }
  }
  return acted && !(await findPuzzle(page))
    ? result("solved", options.maxRounds, `The puzzle closed after ${options.maxRounds} round(s).`)
    : result("failed", options.maxRounds, `Not solved after ${options.maxRounds} round(s).`);
}

export const HOLD_MESSAGE =
  "This press-and-hold check judges the browser and visitor, not an answer, so the solver stops here. " +
  "Do not retry: ask the site owner for access or allowlisting.";
