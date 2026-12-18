import type { Page } from "puppeteer-core";
import { decodePng } from "./pixels.js";
import { capture, parsePoint, toPage, type Box, type PuzzleResult } from "./puzzle.js";
import type { AskVision } from "./vlm.js";

/**
 * Lemin cropped CAPTCHA: a picture with a piece cut out and the loose piece beside it, drawn by
 * api.leminnow.com into a container (by default #lemin-cropped-captcha). Dragging the piece into
 * the gap fills the hidden fields lemin_answer and lemin_challenge_id, which the site reads.
 * Lemin's pictures are not exposed as separate images, so the model finds the piece and the gap
 * (one question each), and the piece is dragged straight there. The site's own form is not sent.
 * Lemin's service had stopped serving its widget when this was written (the scripts on its own
 * and on 2captcha's demo pages answer "The captcha is not active"), so this follows its known
 * markup and was tested only against a stand-in.
 */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const debug = process.env.CAPTCHA_DEBUG === "true" || process.env.CAPTCHA_DEBUG === "1";

/** The widget's box: its container, or the part around its answer field that holds a picture. */
const LEMIN_BOX = `(() => {
  const answer = document.querySelector("[name='lemin_answer']");
  const candidates = [...document.querySelectorAll("#lemin-cropped-captcha, [id^='lemin-'], [id^='lemin_'], [class*='lemin-captcha']")];
  for (let up = answer && answer.parentElement, i = 0; up && i < 4; up = up.parentElement, i++) candidates.push(up);
  for (const el of candidates) {
    if (!el.querySelector("canvas, img, iframe, [style*='background']")) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 100 || r.height < 80) continue;
    if (r.top < 0 || r.bottom > innerHeight) el.scrollIntoView({ block: "center", behavior: "instant" });
    const q = el.getBoundingClientRect();
    return { x: q.left, y: q.top, width: q.width, height: q.height };
  }
  return null;
})()`;

const LEMIN_ANSWER = `Boolean((document.querySelector("[name='lemin_answer']") || {}).value)`;

/** The Lemin widget's box on the page, or null when there is none. */
export async function leminWidget(page: Page): Promise<Box | null> {
  return (await page.evaluate(LEMIN_BOX).catch(() => null)) as Box | null;
}

const XY = "Coordinates go from 0 to 1000, measured from the top left of the picture.";
const PIECE_PROMPT = `This CAPTCHA shows a picture with a piece cut out of it, and the loose piece that fills the gap. Point to the center of the loose piece. Reply with only x,y. ${XY}`;
const GAP_PROMPT = (piece: [number, number]) =>
  `This CAPTCHA shows a picture with a piece cut out of it. The loose piece is at ${piece[0]},${piece[1]}. ` +
  `Point to the center of the empty gap in the picture where that piece belongs. Reply with only x,y. ${XY}`;

/** True when a picture is mostly one flat color, as one that has not been drawn yet is. */
function flat(png: string): boolean {
  const { data } = decodePng(Buffer.from(png, "base64"));
  let sum = 0;
  let squares = 0;
  for (const v of data) {
    sum += v;
    squares += v * v;
  }
  const mean = sum / data.length;
  return squares / data.length - mean * mean < 100;
}

/** A shot of the widget once its picture is drawn and has held still (up to 10 s). */
async function steady(page: Page): Promise<{ box: Box; shot: string } | null> {
  let last = "";
  for (const end = Date.now() + 10_000; Date.now() < end; ) {
    const box = await leminWidget(page);
    const shot = box
      ? await capture(page, box, Math.min(2, 1024 / Math.max(box.width, box.height)))
      : "";
    if (box && shot && shot === last && !flat(shot)) return { box, shot };
    last = shot;
    await sleep(500);
  }
  return null;
}

/** Lemin: find the piece and the gap, drag the piece straight into it, check the answer field. */
export async function solveLemin(
  page: Page,
  ask: AskVision,
  maxRounds: number,
): Promise<PuzzleResult> {
  const result = (status: PuzzleResult["status"], rounds: number, message: string) => ({
    solved: status === "solved",
    status,
    rounds,
    message,
  });
  const answered = async () => Boolean(await page.evaluate(LEMIN_ANSWER).catch(() => false));
  if (await answered()) return result("solved", 0, "Lemin's answer field was already filled.");
  for (let round = 1; round <= maxRounds; round++) {
    const seen = await steady(page);
    if (!seen) return result("failed", round - 1, "Lemin's picture was not found or did not load.");
    const piece = parsePoint(await ask(PIECE_PROMPT, seen.shot, { maxTokens: 60 }));
    const gap = piece
      ? parsePoint(await ask(GAP_PROMPT(piece), seen.shot, { maxTokens: 60 }))
      : null;
    if (debug)
      console.log(
        `[captcha] lemin round ${round}: piece ${piece?.join(",")} -> gap ${gap?.join(",")}`,
      );
    if (!piece || !gap)
      return result("failed", round - 1, "The model could not find the piece or the gap.");
    const [fx, fy] = toPage(piece, seen.box);
    const [tx, ty] = toPage(gap, seen.box);
    // The widget may sit in another site's frame: rest on the piece before pressing.
    await page.mouse.move(fx - 4, fy);
    await page.mouse.move(fx, fy, { steps: 2 });
    await sleep(100);
    await page.mouse.down();
    await page.mouse.move(tx, ty, { steps: 25 });
    await sleep(200);
    await page.mouse.up();
    for (const end = Date.now() + 4_000; Date.now() < end; ) {
      await sleep(400);
      if (await answered()) return result("solved", round, `Solved in ${round} round(s).`);
    }
    // A miss shows a new picture after a moment.
    await sleep(1_500);
  }
  return result(
    "failed",
    maxRounds,
    `Lemin did not accept the piece after ${maxRounds} round(s). The model may have misplaced it, or Lemin judged the drag itself.`,
  );
}
