import type { ElementHandle, Frame, Page } from "puppeteer-core";
import { decodePng, matchOutline, type Gray } from "./pixels.js";
import {
  capture,
  clickAt,
  parsePoint,
  parsePoints,
  toPage,
  type Box,
  type PuzzleResult,
} from "./puzzle.js";
import type { AskVision } from "./vlm.js";

/**
 * Tencent CAPTCHA (TCaptcha), which opens in a frame from turing.captcha.qcloud.com (or its CDN,
 * turing.captcha.gtimg.com):
 *  - slide ("拖动下方滑块完成拼图", drag the slider to complete the puzzle): the piece's outline is
 *    taken from the pixels that change when the slider is moved a little, and the hole with that
 *    outline is found in the picture (no model; the model is asked only when no place fits).
 *  - click ("请依次点击：" and small icons, or a written instruction): the model points at the
 *    things in the picture, in order, and the frame's confirm button (确定) is pressed.
 * The ticket goes to the site's own callback, so success is read from the frame: its success
 * cover, or the popup closing after an answer without showing a failure.
 * Drags and clicks are plain and straight; Tencent also judges how the pointer moves, so a site
 * that wants more than that fails here and the message says so.
 */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const debug = process.env.CAPTCHA_DEBUG === "true" || process.env.CAPTCHA_DEBUG === "1";

const isTencentFrame = (f: Frame) =>
  /^https:\/\/([a-z0-9-]+\.)*(captcha\.qcloud\.com|captcha\.gtimg\.com|captcha\.qq\.com)\//.test(
    f.url(),
  );

/** Visible box of an element (also inside a frame), in page pixels, or null. */
async function boxOf(el: ElementHandle | null | undefined): Promise<Box | null> {
  const box = el ? await el.boundingBox().catch(() => null) : null;
  return box && box.width >= 10 && box.height >= 10 ? box : null;
}

export interface TencentChallenge {
  frame: Frame;
  kind: "slide" | "click";
  instruction: string;
  picture: Box;
}

/** The open Tencent challenge, or null when none is showing. */
export async function tencentChallenge(page: Page): Promise<TencentChallenge | null> {
  for (const frame of page.frames().filter(isTencentFrame)) {
    const holder = await boxOf(await frame.frameElement().catch(() => null));
    // While loading, the frame is parked far off screen.
    if (
      !holder ||
      holder.height < 100 ||
      holder.x + holder.width < 0 ||
      holder.y + holder.height < 0
    )
      continue;
    const picture = await boxOf(await frame.$("#slideBg, .tc-bg-img").catch(() => null));
    if (!picture) continue;
    const instruction =
      ((await frame
        .evaluate(
          `((document.querySelector("#instructionText, .tc-instruction-text, .tc-title") || {}).innerText || "").trim().replace(/\\s+/g, " ")`,
        )
        .catch(() => "")) as string) || "";
    const slider = await frame.$(".tc-slider-normal").catch(() => null);
    return { frame, kind: slider ? "slide" : "click", instruction, picture };
  }
  return null;
}

/** "success" once the frame shows its success cover, "fail" while it shows a failure, else "open". */
const STATUS = `(() => {
  const shown = (sel) => [...document.querySelectorAll(sel)].some((el) => {
    const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.display !== "none" && s.visibility !== "hidden" && Number(s.opacity) > 0.1;
  });
  if (shown(".tc-cover.tc-success")) return "success";
  if (shown(".tc-cover.tc-fail, .tc-cover.tc-error")) return "fail";
  return "open";
})()`;

async function outcome(page: Page, frame: Frame, ms: number): Promise<"success" | "fail" | "open"> {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    await sleep(300);
    const status = frame.isDetached()
      ? null
      : ((await frame.evaluate(STATUS).catch(() => null)) as string | null);
    if (status === "success") return "success";
    if (status === "fail") return "fail";
    // The popup closing after an answer, without a failure, means it was accepted.
    if (status === null || !(await tencentChallenge(page))) return "success";
  }
  return "open";
}

/**
 * Rest the pointer on a spot before pressing there: a press that comes with the pointer's first
 * move into another site's frame can land at the wrong place inside it.
 */
async function hover(page: Page, x: number, y: number): Promise<void> {
  await page.mouse.move(x - 4, y);
  await page.mouse.move(x, y, { steps: 2 });
  await sleep(100);
}

const gray = async (page: Page, box: Box): Promise<Gray> =>
  decodePng(Buffer.from(await capture(page, box, 1), "base64"));

/** True when a picture is mostly one flat color, as one that has not been drawn yet is. */
function flat(img: Gray): boolean {
  let sum = 0;
  let squares = 0;
  for (const v of img.data) {
    sum += v;
    squares += v * v;
  }
  const mean = sum / img.data.length;
  return squares / img.data.length - mean * mean < 300;
}

/** A shot of the box once its picture is drawn and has held still (up to 10 s), or null. */
async function steady(page: Page, box: Box): Promise<string | null> {
  const scale = Math.min(2, 1024 / Math.max(box.width, box.height));
  let last = "";
  for (const end = Date.now() + 10_000; Date.now() < end; ) {
    const now = await capture(page, box, scale);
    if (now === last && !flat(decodePng(Buffer.from(now, "base64")))) return now;
    last = now;
    await sleep(500);
  }
  return null;
}

const HOLE_PROMPT =
  "Point to the center of the empty hole in this picture where the puzzle piece belongs (not the loose piece at the left). Reply with only x,y. Coordinates go from 0 to 1000, measured from the top left of the picture.";

/** The loose piece: the square-ish fg item over the picture, not the handle or the track. */
async function pieceBox(frame: Frame, picture: Box): Promise<Box | null> {
  for (const el of await frame.$$(".tc-fg-item:not(.tc-slider-normal)").catch(() => [])) {
    const b = await boxOf(el);
    if (!b) continue;
    const square = b.width / b.height > 0.6 && b.width / b.height < 1.6;
    const over = b.y >= picture.y - 2 && b.y + b.height <= picture.y + picture.height + 2;
    if (square && over && b.width < picture.width / 2) return b;
  }
  return null;
}

/** One slide round. Returns a reason when it could not be tried, else null. */
async function slide(page: Page, ask: AskVision, open: TencentChallenge): Promise<string | null> {
  const { frame, picture } = open;
  const handleEl = await frame.$(".tc-slider-normal");
  const handle = await boxOf(handleEl);
  // Let the picture finish drawing.
  let piece: Box | null = null;
  let rest: Gray | null = null;
  for (let i = 0, last = ""; i < 10; i++) {
    piece = await pieceBox(frame, picture);
    const shot = await capture(page, picture, 1);
    if (piece && shot === last) {
      rest = decodePng(Buffer.from(shot, "base64"));
      break;
    }
    last = shot;
    await sleep(400);
  }
  if (!handle || !piece || !rest) return "Tencent's slider or piece was not found.";
  const px = rest.width / picture.width;
  const rows = {
    from: Math.max(0, Math.round((piece.y - picture.y) * px)),
    to: Math.min(rest.height, Math.round((piece.y + piece.height - picture.y) * px)),
  };
  const home = {
    from: Math.max(0, Math.round((piece.x - picture.x) * px)),
    to: Math.round((piece.x + piece.width - picture.x) * px),
  };
  const pieceAt = async () => (await pieceBox(frame, picture))?.x ?? piece!.x;

  const x = handle.x + handle.width / 2;
  const y = handle.y + handle.height / 2;
  await hover(page, x, y);
  await page.mouse.down();
  try {
    // Move the piece well clear of home: what changed there is its outline.
    let at = x + piece.width * 1.3;
    await page.mouse.move(at, y, { steps: 10 });
    await sleep(300);
    const moved = await gray(page, picture);
    const now = await pieceAt();
    const ratio = now - piece.x > 5 ? (now - piece.x) / (at - x) : 1;
    let holeLeft = matchOutline(rest, moved, rows, home);
    let how = "outline";
    if (holeLeft === null) {
      const hole = parsePoint(
        await ask(HOLE_PROMPT, await capture(page, picture, 2), { maxTokens: 60 }),
      );
      if (!hole) return "Neither the picture nor the model showed where the hole is.";
      holeLeft = (toPage(hole, picture)[0] - picture.x) * px - (home.to - home.from) / 2;
      how = "model";
    }
    const target = picture.x + holeLeft / px;
    let where = now;
    for (let move = 0; move < 3; move++) {
      const off = target - where;
      if (Math.abs(off) < 1) break;
      if (move > 0 && Math.abs(off) > 15) break;
      at += off / ratio;
      await page.mouse.move(at, y, { steps: move ? 3 : 20 });
      await sleep(250);
      where = await pieceAt();
    }
    if (debug)
      console.log(
        `[captcha]   tencent slide: hole at ${(target - picture.x).toFixed(
          0,
        )}px (${how}), piece at ${(where - picture.x).toFixed(1)}px, ratio ${ratio.toFixed(2)}`,
      );
    await sleep(200);
  } finally {
    await page.mouse.up();
  }
  return null;
}

const XY = "Coordinates go from 0 to 1000, measured from the top left of the picture.";

/** One click round: the instruction (with its icons) and the picture go to the model as one shot. */
async function clicks(page: Page, ask: AskVision, open: TencentChallenge): Promise<string | null> {
  const { frame, picture, instruction } = open;
  const header = await boxOf(await frame.$("#instructionWrap, .tc-title-wrap").catch(() => null));
  const top = header ? Math.min(header.y, picture.y) : picture.y;
  const shotBox: Box = { ...picture, y: top, height: picture.y + picture.height - top };
  const image = await steady(page, shotBox);
  if (!image) return "Tencent's picture did not load.";
  const question =
    `This CAPTCHA's instruction (at the top) is "${instruction}". ` +
    `If it shows small icons or characters after the instruction, find each of them in the big picture below, in that order (left to right); ` +
    `otherwise find what the instruction asks for. Reply with only the center points to click in the big picture, in order, as x,y; x,y. ${XY}`;
  const reply = await ask(question, image, { maxTokens: 160 });
  if (debug) console.log(`[captcha]   tencent click: "${instruction}" -> ${reply.slice(0, 120)}`);
  const points = parsePoints(reply)
    .map((p) => toPage(p, shotBox))
    .filter(([, py]) => py >= picture.y && py <= picture.y + picture.height);
  if (!points.length) return "The model found nothing to click.";
  for (const [px, py] of points) {
    await hover(page, px, py);
    await clickAt(page, px, py);
    await sleep(300);
  }
  // There is a hidden copy of the confirm button for the embedded layout; the shown one counts.
  let confirm: Box | null = null;
  for (const el of await frame.$$(".verify-btn").catch(() => [])) confirm ??= await boxOf(el);
  if (confirm) {
    const [cx, cy] = [confirm.x + confirm.width / 2, confirm.y + confirm.height / 2];
    await hover(page, cx, cy);
    await clickAt(page, cx, cy);
  }
  return null;
}

/**
 * Tencent CAPTCHA, once its popup is open: answer it, and the next one after a miss.
 * Returns null when no Tencent challenge is showing, so the caller can try the generic solver.
 */
export async function solveTencent(
  page: Page,
  ask: AskVision,
  maxRounds: number,
): Promise<PuzzleResult | null> {
  const result = (status: PuzzleResult["status"], rounds: number, message: string) => ({
    solved: status === "solved",
    status,
    rounds,
    message,
  });
  if (!(await tencentChallenge(page))) return null;
  let slides = 0;
  for (let round = 1; round <= maxRounds; round++) {
    const open = await tencentChallenge(page);
    if (!open) return result("solved", round - 1, `Solved in ${round - 1} round(s).`);
    if (debug) console.log(`[captcha] tencent round ${round}: ${open.kind} "${open.instruction}"`);
    if (open.kind === "slide") slides++;
    const problem =
      open.kind === "slide" ? await slide(page, ask, open) : await clicks(page, ask, open);
    if (problem) return result("failed", round - 1, problem);
    const after = await outcome(page, open.frame, 4_000);
    if (after === "success") return result("solved", round, `Solved in ${round} round(s).`);
    // A miss shows a new picture after a moment.
    await sleep(2_000);
  }
  return result(
    "failed",
    maxRounds,
    slides
      ? `Tencent did not accept the answer after ${maxRounds} round(s). The slide piece was placed by the picture's own pixels, so it most likely judged the drag itself.`
      : `Tencent did not accept the model's answers after ${maxRounds} round(s).`,
  );
}
