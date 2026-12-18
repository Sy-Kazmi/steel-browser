import type { Frame, Page } from "puppeteer-core";
import {
  clickAt,
  isDomainAllowed,
  parsePoints,
  toPage,
  type Box,
  type PuzzleResult,
} from "./puzzle.js";
import type { AskVision } from "./vlm.js";
import { boxOf, debug, hover, NOT_ALLOWED, result, sleep, steadyShot, XY } from "./look.js";

/**
 * Yandex SmartCaptcha: an "I'm not a robot" checkbox in Yandex's frame, then (when Yandex wants
 * more) a picture challenge in a second frame, such as "click the pictures in this order".
 *
 * The checkbox tick runs anywhere: it is the single click any visitor makes, with no answer
 * worked out. A picture challenge is a puzzle and is answered only on CAPTCHA_PUZZLE_DOMAINS;
 * elsewhere the result is not_allowed. Sliders ("move the slider to assemble the picture") are
 * reported as unsupported. Success is Yandex's own token in the page's smart-token field.
 */

const isYandex = (f: Frame) =>
  /smartcaptcha\.(yandexcloud\.net|cloud\.yandex\.\w+)|captcha-api\.yandex\.\w+/.test(f.url());
const isChallenge = (f: Frame) => isYandex(f) && /\/(advanced|challenge)\b/.test(f.url());

const TOKEN = `[...document.querySelectorAll("[name='smart-token']")].some((el) => el.value)`;
const CHECKBOX =
  ".CheckboxCaptcha-Button, .CheckboxCaptcha-Anchor, [role=checkbox], input[type=checkbox]";

/** True when a SmartCaptcha frame is on the page. */
export async function yandexPresent(page: Page): Promise<boolean> {
  for (const frame of page.frames().filter(isYandex)) {
    if (await boxOf(await frame.frameElement().catch(() => null))) return true;
  }
  return false;
}

/** Page code for "is this element and every parent shown"; built from a string so bundlers add no helpers. */
const SHOWN = new Function(
  "el",
  `for (; el; el = el.parentElement) {
    const s = getComputedStyle(el);
    if (s.visibility === "hidden" || s.display === "none" || s.opacity === "0") return false;
  }
  return true;`,
) as (el: Element) => boolean;

interface Challenge {
  frame: Frame;
  /** The whole challenge (task strip and picture), what the model is shown. */
  view: Box;
  /** The part that is clicked. */
  picture: Box;
  slider: boolean;
}

async function openChallenge(page: Page): Promise<Challenge | null> {
  for (const frame of page.frames().filter(isChallenge)) {
    const element = await frame.frameElement().catch(() => null);
    const holder = await boxOf(element);
    if (!element || !holder || holder.height < 100) continue;
    // The challenge frame is often on the page from the start, hidden until it is needed.
    const shown = await page.evaluate(SHOWN, element).catch(() => false);
    if (!shown) continue;
    const picture =
      (await boxOf(await frame.$(".AdvancedCaptcha-ImageWrapper img, .AdvancedCaptcha-Image"))) ??
      (await boxOf(await frame.$("canvas, img")));
    if (!picture) continue;
    const view = (await boxOf(await frame.$(".AdvancedCaptcha-View, .AdvancedCaptcha"))) ?? holder;
    const slider = Boolean(await frame.$(".CaptchaSlider, [role=slider]").catch(() => null));
    return { frame, view, picture, slider };
  }
  return null;
}

export async function solveYandex(
  page: Page,
  ask: AskVision,
  options: { maxRounds: number; domains: string[] },
): Promise<PuzzleResult> {
  const token = async () => Boolean(await page.evaluate(TOKEN).catch(() => false));
  if (await token()) return result("solved", 0, "SmartCaptcha had already accepted this browser.");

  if (!(await openChallenge(page))) {
    const frame = page.frames().find((f) => isYandex(f) && !isChallenge(f));
    const box = frame ? await frame.$(CHECKBOX).catch(() => null) : null;
    if (!box) return result("failed", 0, "SmartCaptcha's checkbox was not found.");
    await box.scrollIntoView().catch(() => undefined);
    const at = await boxOf(box);
    if (at) await hover(page, at.x + at.width / 2, at.y + at.height / 2);
    await box.click();
    for (const end = Date.now() + 10_000; Date.now() < end; ) {
      await sleep(500);
      if (await token()) return result("solved", 0, "SmartCaptcha accepted the checkbox.");
      if (await openChallenge(page)) break;
    }
  }
  if (!(await openChallenge(page))) {
    return result("failed", 0, "Nothing happened after the checkbox: no token and no challenge.");
  }
  if (!isDomainAllowed(page.url(), options.domains)) {
    return result("not_allowed", 0, `SmartCaptcha opened a picture challenge. ${NOT_ALLOWED}`);
  }

  for (let round = 1; round <= options.maxRounds; round++) {
    const open = await openChallenge(page);
    if (!open) {
      return (await token())
        ? result("solved", round - 1, `Solved in ${round - 1} round(s).`)
        : result("failed", round - 1, "The SmartCaptcha challenge closed without a token.");
    }
    if (open.slider) {
      return result("unsupported", round - 1, "SmartCaptcha's slider challenge is not answered.");
    }
    const image = await steadyShot(page, async () => (await openChallenge(page))?.view ?? null);
    if (!image) return result("failed", round - 1, "SmartCaptcha's picture did not load.");
    // The order is given as small outlines in a strip, not as words, so the model sees both.
    const reply = await ask(
      "This CAPTCHA shows a large picture and a strip of small outlines. Find, in the large picture, " +
        "the object that matches each outline, in the order the outlines are shown. " +
        `Reply with only their center points as x,y; x,y. ${XY}`,
      image,
      { maxTokens: 160 },
    );
    if (debug) console.log(`[captcha] yandex round ${round}: ${reply.slice(0, 100)}`);
    const points = parsePoints(reply)
      .map((p) => toPage(p, open.view))
      .filter(
        ([x, y]) =>
          x >= open.picture.x &&
          x <= open.picture.x + open.picture.width &&
          y >= open.picture.y &&
          y <= open.picture.y + open.picture.height,
      );
    if (!points.length) return result("failed", round - 1, "The model found nothing to click.");
    for (const [x, y] of points) {
      await hover(page, x, y);
      await clickAt(page, x, y);
      await sleep(300);
    }
    await sleep(400);
    const submit = await open.frame.$(
      "[data-testid=submit], .CaptchaButton_view_action, button[type=submit]",
    );
    if (submit) await submit.click().catch(() => undefined);
    for (const end = Date.now() + 5_000; Date.now() < end; ) {
      await sleep(500);
      if (await token()) return result("solved", round, `Solved in ${round} round(s).`);
    }
  }
  return result(
    "failed",
    options.maxRounds,
    `SmartCaptcha did not accept the answers after ${options.maxRounds} round(s).`,
  );
}
