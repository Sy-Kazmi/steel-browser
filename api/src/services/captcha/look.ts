import type { ElementHandle, Page } from "puppeteer-core";
import { decodePng } from "./pixels.js";
import type { Box, PuzzleResult } from "./puzzle.js";

/** Small helpers shared by the AWS WAF and Yandex SmartCaptcha steps. */

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const debug = process.env.CAPTCHA_DEBUG === "true" || process.env.CAPTCHA_DEBUG === "1";
export const XY = "Coordinates go from 0 to 1000, measured from the top left of the picture.";

export const result = (
  status: PuzzleResult["status"],
  rounds: number,
  message: string,
): PuzzleResult => ({ solved: status === "solved", status, rounds, message });

export const NOT_ALLOWED =
  "This domain is not in CAPTCHA_PUZZLE_DOMAINS. Add it only if you own the site or may automate it.";

/** Visible part of an element (also inside a frame), in page pixels, or null. */
export async function boxOf(el: ElementHandle | null | undefined): Promise<Box | null> {
  const box = el ? await el.boundingBox().catch(() => null) : null;
  return box && box.width >= 10 && box.height >= 10 ? box : null;
}

/**
 * Rest the pointer on a spot before pressing there. A press that comes with the pointer's first
 * move into another site's frame can land at the wrong place inside it. The move is straight.
 */
export async function hover(page: Page, x: number, y: number): Promise<void> {
  await page.mouse.move(x - 4, y);
  await page.mouse.move(x, y, { steps: 2 });
  await sleep(100);
}

async function shot(page: Page, box: Box): Promise<string> {
  const [left, top] = ((await page.evaluate("[window.scrollX, window.scrollY]")) as
    | [number, number]
    | null) ?? [0, 0];
  const scale = Math.min(2, 1024 / Math.max(box.width, box.height));
  return (await page.screenshot({
    encoding: "base64",
    captureBeyondViewport: false,
    clip: { ...box, x: box.x + left, y: box.y + top, scale },
  })) as string;
}

/** True when a screenshot is mostly one flat color, as a picture that has not been drawn yet is. */
function looksBlank(png: string): boolean {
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

/** A screenshot of the box once the picture in it is drawn and has held still (up to 10 s). */
export async function steadyShot(
  page: Page,
  box: () => Promise<Box | null>,
): Promise<string | null> {
  let last = "";
  for (const end = Date.now() + 10_000; Date.now() < end; ) {
    const area = await box();
    const now = area ? await shot(page, area) : "";
    if (now && now === last && !looksBlank(now)) return now;
    last = now;
    await sleep(600);
  }
  return null;
}
