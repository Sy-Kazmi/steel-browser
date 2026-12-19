import type { ElementHandle, Page } from "puppeteer-core";
import { NOT_ALLOWED, boxOf, debug, hover, result, sleep } from "./look.js";
import { isDomainAllowed, isPressAndHold, type Box, type PuzzleResult } from "./puzzle.js";

/**
 * Press and hold (HUMAN / PerimeterX "Press & Hold"). There is no question to answer: the check
 * judges the browser and how the button is held. This presses the button once with a still
 * pointer, keeps it down until the check closes or the time runs out, and lets go. Nothing hides
 * that the browser is automated and the hold is not made to look like a hand, so HUMAN decides:
 * where it refuses automated browsers the result is "failed", and it must not be retried.
 */

/**
 * The button to hold in one frame: HUMAN's #px-captcha box ("px"), else the smallest element
 * that says "press and hold" ("words"). Frames are skipped: carsales and others put the whole
 * check in a full-window iframe#px-captcha-modal, and the real button is inside it.
 */
const HOLD_TARGET = `(() => {
  const shown = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
    return r.width >= 60 && r.height >= 24 && s.visibility !== "hidden" && s.display !== "none"; };
  const px = [...document.querySelectorAll("#px-captcha, [id^='px-captcha']")]
    .filter((el) => el.tagName !== "IFRAME" && shown(el))
    .sort((a, b) => { const p = a.getBoundingClientRect(), q = b.getBoundingClientRect(); return p.width * p.height - q.width * q.height; })[0];
  if (px) return { el: px, how: "px" };
  const words = /\\b(press|click|tap)\\s*(&|and)\\s*hold\\b/i;
  const el = [...document.querySelectorAll("button, [role=button], div, span, p")]
    .filter((e) => e.tagName !== "IFRAME" && shown(e) && words.test(e.innerText || "") && (e.innerText || "").length < 80)
    .sort((a, b) => { const p = a.getBoundingClientRect(), q = b.getBoundingClientRect(); return p.width * p.height - q.width * q.height; })[0];
  return el ? { el, how: "words" } : null;
})()`;

/** Where to press, in page pixels: a #px-captcha box in any frame first, else press-and-hold words. */
async function holdTarget(page: Page): Promise<Box | null> {
  let fallback: Box | null = null;
  for (const frame of page.frames()) {
    const found = await frame.evaluateHandle(HOLD_TARGET).catch(() => null);
    if (!found) continue;
    const how = await found
      .evaluate((f) => (f ? (f as { how: string }).how : null))
      .catch(() => null);
    const el = how ? (await found.getProperty("el")).asElement() : null;
    await found.dispose().catch(() => undefined);
    if (!el) continue;
    await el
      .evaluate((e) => (e as Element).scrollIntoView({ block: "center" }))
      .catch(() => undefined);
    // An element's box inside a frame is already given in page pixels.
    const box = await boxOf(el as ElementHandle);
    if (!box) continue;
    if (how === "px") return box;
    fallback ??= box;
  }
  return fallback;
}

export async function pressAndHold(
  page: Page,
  options: { domains: string[]; holdMs?: number; settleMs?: number },
): Promise<PuzzleResult> {
  if (!isDomainAllowed(page.url(), options.domains)) return result("not_allowed", 0, NOT_ALLOWED);
  const box = await holdTarget(page);
  if (!box) {
    return result("failed", 0, "The press-and-hold button is not visible on the page.");
  }
  const startUrl = page.url();
  const gone = async () =>
    page.isClosed() || page.url() !== startUrl || !(await isPressAndHold(page).catch(() => false));
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await hover(page, x, y);
  await page.mouse.down();
  const started = Date.now();
  try {
    // HUMAN fills a bar while the button is held and closes the check when it is full.
    for (const end = started + (options.holdMs ?? 12_000); Date.now() < end; await sleep(250)) {
      if (await gone()) break;
    }
  } finally {
    await page.mouse.up().catch(() => undefined);
  }
  if (debug) console.log(`[captcha] press and hold: held ${Date.now() - started}ms`);
  for (const end = Date.now() + (options.settleMs ?? 8_000); Date.now() < end; await sleep(500)) {
    if (await gone()) return result("solved", 1, "The press-and-hold check closed.");
  }
  return result(
    "failed",
    1,
    "HUMAN did not pass this browser after a steady hold. Do not retry: ask the site owner for access or allowlisting.",
  );
}
