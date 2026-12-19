import type { Page } from "puppeteer-core";
import { capture, newSuccess, successMessages, type Box, type PuzzleResult } from "./puzzle.js";
import type { AskVision } from "./vlm.js";

/**
 * Rotate CAPTCHA: a picture shown turned the wrong way, with buttons that turn it ("Rotate left",
 * "Rotate right", or arrows with such a label), and a button that checks the answer (Check,
 * Verify, Submit). 2captcha's demo is one; FunCaptcha-style "turn the animal upright" widgets
 * built from page elements are the same.
 *
 * The model does not have to estimate an angle. The picture is drawn, in the page, at several
 * turns side by side, each numbered, and the model only says which one stands the right way up.
 * A first grid is 30 degrees apart; a second one, around the pick, uses the widget's own step.
 * One click of a button is measured first (the turn it adds to the picture's transform), then the
 * buttons are clicked that many times, and the answer is checked. Success is a new success message
 * on the page ("Captcha is passed successfully!").
 */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const debug = process.env.CAPTCHA_DEBUG === "true" || process.env.CAPTCHA_DEBUG === "1";

export interface RotateWidget {
  image: Box;
  /** Current turn of the picture from its CSS transform, in degrees clockwise. */
  angle: number;
  left: [number, number] | null;
  right: [number, number] | null;
  check: [number, number] | null;
}

/**
 * The widget: a visible picture (img, canvas or an element with a background picture) with a CSS
 * rotation or turn buttons next to it, inside a container (up to 4 levels up) that has buttons
 * labelled to rotate or turn. Labels are read from text, aria-label and title.
 */
const ROTATE_WIDGET = `(() => {
  const label = (el) => [el.innerText, el.getAttribute("aria-label"), el.getAttribute("title"), el.value].filter(Boolean).join(" ").trim();
  const center = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 ? [r.left + r.width / 2, r.top + r.height / 2] : null; };
  const turn = (el) => { const t = getComputedStyle(el).transform; if (!t || t === "none") return 0; const m = t.match(/matrix\\(([^)]+)\\)/); if (!m) return 0; const [a, b] = m[1].split(",").map(Number); return Math.round(Math.atan2(b, a) * 180 / Math.PI); };
  const pictures = [...document.querySelectorAll("img, canvas, [style*='background-image']")].filter((el) => { const r = el.getBoundingClientRect(); return r.width >= 60 && r.height >= 60 && r.width <= 500 && r.height <= 500; });
  for (const pic of pictures) {
    for (let up = pic.parentElement, i = 0; up && i < 4; up = up.parentElement, i++) {
      const buttons = [...up.querySelectorAll("button, [role=button], a, div[class*=btn i], span[class*=btn i]")].filter((b) => b !== pic && center(b));
      const left = buttons.find((b) => /rotate[ -]?left|turn[ -]?left|counter-?clockwise|anticlockwise|向左|左旋/i.test(label(b)));
      const right = buttons.find((b) => /rotate[ -]?right|turn[ -]?right|(^|[^-])clockwise|向右|右旋/i.test(label(b)) && b !== left);
      if (!left && !right) continue;
      let form = up;
      for (let j = 0; form && j < 3 && !form.querySelector("button[type=submit], button"); j++) form = form.parentElement;
      const scope = (pic.closest("form") || form || up);
      const check = [...scope.querySelectorAll("button, [role=button], input[type=submit]")].find((b) => b !== left && b !== right && /^\\s*(check|verify|submit|confirm|done|ok|确定|验证)\\b/i.test(label(b)) && center(b));
      const r = pic.getBoundingClientRect();
      if (r.top < 0 || r.bottom > innerHeight) { pic.scrollIntoView({ block: "center", behavior: "instant" }); }
      const q = pic.getBoundingClientRect();
      return { image: { x: q.left, y: q.top, width: q.width, height: q.height }, angle: turn(pic), left: left ? center(left) : null, right: right ? center(right) : null, check: check ? center(check) : null };
    }
  }
  return null;
})()`;

/** The rotate widget on the page, or null when there is none. */
export async function rotateWidget(page: Page): Promise<RotateWidget | null> {
  return (await page.evaluate(ROTATE_WIDGET).catch(() => null)) as RotateWidget | null;
}

/** Turns for the first grid: 0, 30, ... 330 degrees clockwise. */
export function coarseAngles(): number[] {
  return Array.from({ length: 12 }, (_, i) => i * 30);
}

/** Turns for the second grid: the pick, and the widget's steps either side of it within 30 degrees. */
export function fineAngles(best: number, step: number): number[] {
  const s = Math.abs(step);
  if (!s || s >= 30) return [];
  const out: number[] = [];
  for (let d = -30 + s; d < 30; d += s) out.push(normalise(best + d));
  return [...new Set(out)];
}

/** An angle as 0..359. */
export function normalise(angle: number): number {
  return ((Math.round(angle) % 360) + 360) % 360;
}

/**
 * How many clicks of which button turn the picture by `turn` degrees clockwise, the shorter way,
 * given the measured turn of one click of the right button (`step`, negative when it turns
 * anticlockwise) and whether the left button turns the opposite way.
 */
export function clicksFor(turn: number, step: number): { button: "left" | "right"; clicks: number } {
  const t = normalise(turn);
  const s = Math.abs(step);
  if (!s) return { button: "right", clicks: 0 };
  const clockwise = Math.round(t / s);
  const anticlockwise = Math.round((360 - t) / s) % Math.round(360 / s);
  const rightIsClockwise = step > 0;
  if (clockwise <= anticlockwise) return { button: rightIsClockwise ? "right" : "left", clicks: clockwise };
  return { button: rightIsClockwise ? "left" : "right", clicks: anticlockwise };
}

/** The picture drawn at each turn, numbered from 1, in a grid; base64 PNG. Drawn in the page. */
const GRID = (png: string, angles: number[]) => `(async () => {
  const img = new Image();
  await new Promise((ok) => { img.onload = ok; img.onerror = ok; img.src = "data:image/png;base64,${png}"; });
  const angles = ${JSON.stringify(angles)};
  const tile = 220, cols = Math.min(4, angles.length), rows = Math.ceil(angles.length / cols);
  const c = document.createElement("canvas"); c.width = cols * tile; c.height = rows * tile;
  const g = c.getContext("2d"); g.fillStyle = "#fff"; g.fillRect(0, 0, c.width, c.height);
  const size = Math.min(img.width, img.height), draw = tile * 0.8;
  angles.forEach((a, i) => {
    const cx = (i % cols) * tile + tile / 2, cy = Math.floor(i / cols) * tile + tile / 2;
    g.save(); g.beginPath(); g.arc(cx, cy, draw / 2, 0, Math.PI * 2); g.clip();
    g.translate(cx, cy); g.rotate(a * Math.PI / 180);
    g.drawImage(img, (img.width - size) / 2, (img.height - size) / 2, size, size, -draw / 2, -draw / 2, draw, draw);
    g.restore();
    g.fillStyle = "#d00"; g.font = "bold 28px sans-serif"; g.fillText(String(i + 1), (i % cols) * tile + 8, Math.floor(i / cols) * tile + 32);
  });
  return c.toDataURL("image/png").split(",")[1];
})()`;

const PROMPT = (count: number) =>
  `Each of the ${count} numbered pictures shows the same image turned by a different amount. ` +
  `Which ONE shows it the right way up, as it would naturally be seen (people and animals standing ` +
  `on their feet, the ground at the bottom, text upright)? Reply with only its number.`;

/** Ask which numbered turn stands upright; the angle picked, or null. */
async function pickUpright(
  page: Page,
  ask: AskVision,
  png: string,
  angles: number[],
): Promise<number | null> {
  const grid = (await page.evaluate(GRID(png, angles)).catch(() => null)) as string | null;
  if (!grid) return null;
  const reply = await ask(PROMPT(angles.length), grid, { maxTokens: 10 });
  const n = Number((reply.match(/\d+/) || [])[0]);
  if (debug) console.log(`[captcha]   rotate: ${angles.length} turns -> "${reply.trim()}"`);
  return n >= 1 && n <= angles.length ? angles[n - 1]! : null;
}

async function click(page: Page, at: [number, number]) {
  await page.mouse.move(at[0], at[1], { steps: 8 });
  await sleep(80);
  await page.mouse.click(at[0], at[1]);
  await sleep(250);
}

/**
 * Rotate CAPTCHA: per round, picture the widget, let the model pick the upright turn (coarse, then
 * fine), turn the picture there with its buttons, and check. Up to maxRounds.
 */
export async function solveRotate(page: Page, ask: AskVision, maxRounds: number): Promise<PuzzleResult> {
  const result = (status: PuzzleResult["status"], rounds: number, message: string): PuzzleResult => ({
    solved: status === "solved",
    status,
    rounds,
    message,
  });
  let step = 0;
  for (let round = 1; round <= maxRounds; round++) {
    const widget = await rotateWidget(page);
    if (!widget) return result("failed", round - 1, "The rotate CAPTCHA was not found.");
    const button = widget.right ?? widget.left;
    if (!button) return result("failed", round - 1, "The rotate CAPTCHA has no turn buttons.");

    // One click, measured: how far the right (or left) button turns the picture.
    if (!step) {
      await click(page, button);
      const after = await rotateWidget(page);
      const moved = normalise((after?.angle ?? widget.angle) - widget.angle);
      step = moved > 180 ? moved - 360 : moved;
      if (!widget.right) step = -step; // measured on the left button: the right one turns the other way
      if (!step) return result("failed", round - 1, "The turn buttons did not turn the picture.");
      if (debug) console.log(`[captcha] rotate: one click of the right button turns ${step} degrees`);
    }

    const now = (await rotateWidget(page)) ?? widget;
    const png = await capture(page, now.image, Math.min(2, 400 / Math.max(now.image.width, now.image.height)));
    const coarse = await pickUpright(page, ask, png, coarseAngles());
    if (coarse === null) return result("failed", round - 1, "The model did not pick an upright picture.");
    const fine = fineAngles(coarse, step);
    const best = fine.length ? ((await pickUpright(page, ask, png, fine)) ?? coarse) : coarse;
    const plan = clicksFor(best, step);
    const at = plan.button === "right" ? now.right : now.left;
    if (debug)
      console.log(`[captcha] rotate round ${round}: turn ${best} degrees = ${plan.clicks} x ${plan.button}`);
    if (!at && plan.clicks) return result("failed", round - 1, `The rotate CAPTCHA has no ${plan.button} button.`);
    for (let i = 0; i < plan.clicks; i++) await click(page, at!);

    const before = await successMessages(page);
    if (now.check) await click(page, now.check);
    for (let i = 0; i < 8; i++) {
      await sleep(400);
      if (await newSuccess(page, before)) return result("solved", round, `Solved in ${round} round(s).`);
    }
    if (!now.check) return result("filled", round, "The picture was turned upright; the widget has no check button, so the result is not known.");
  }
  return result("failed", maxRounds, `The rotate CAPTCHA was not accepted after ${maxRounds} round(s).`);
}
