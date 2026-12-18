import type { Page } from "puppeteer-core";
import { NOT_ALLOWED, debug, hover, result, sleep } from "./look.js";
import { isDomainAllowed, isPressAndHold, type PuzzleResult } from "./puzzle.js";

/**
 * Press and hold (HUMAN / PerimeterX "Press & Hold"). There is no question to answer: the check
 * judges the browser and how the button is held. This presses the button once with a still
 * pointer, keeps it down until the check closes or the time runs out, and lets go. Nothing hides
 * that the browser is automated and the hold is not made to look like a hand, so HUMAN decides:
 * where it refuses automated browsers the result is "failed", and it must not be retried.
 */

/** The button to hold: HUMAN's #px-captcha box, else the smallest element that says "press and hold". */
const HOLD_TARGET = `(() => {
  const shown = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
    return r.width >= 60 && r.height >= 24 && s.visibility !== "hidden" && s.display !== "none"; };
  const px = [...document.querySelectorAll("#px-captcha, [id^='px-captcha']")].filter(shown)[0];
  const words = /\\b(press|click|tap)\\s*(&|and)\\s*hold\\b/i;
  const el = px || [...document.querySelectorAll("button, [role=button], div, span, p")]
    .filter((e) => shown(e) && words.test(e.innerText || "") && (e.innerText || "").length < 80)
    .sort((a, b) => { const p = a.getBoundingClientRect(), q = b.getBoundingClientRect(); return p.width * p.height - q.width * q.height; })[0];
  if (!el) return null;
  el.scrollIntoView({ block: "center" });
  const r = el.getBoundingClientRect();
  return { x: r.left, y: r.top, width: r.width, height: r.height };
})()`;

export async function pressAndHold(
  page: Page,
  options: { domains: string[]; holdMs?: number; settleMs?: number },
): Promise<PuzzleResult> {
  if (!isDomainAllowed(page.url(), options.domains)) return result("not_allowed", 0, NOT_ALLOWED);
  const box = (await page.evaluate(HOLD_TARGET).catch(() => null)) as {
    x: number;
    y: number;
    width: number;
    height: number;
  } | null;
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
