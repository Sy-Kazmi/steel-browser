import type { ElementHandle, Frame, Page } from "puppeteer-core";
import { highlightRandomText, irregularClick } from "./mouse.js";
import { parseText, type AskVision } from "./vlm.js";

export type CaptchaKind = "recaptcha_v2" | "hcaptcha" | "turnstile" | "text" | "none";

export interface SolveOptions {
  /** Longest side, in pixels, of the images sent to the model (smaller is faster). */
  maxImagePx?: number;
  /** Most image rounds to attempt on a grid challenge. */
  maxRounds: number;
  /** Press Enter in the answer box after filling a text CAPTCHA. */
  submit: boolean;
}

export interface SolveResult {
  kind: CaptchaKind;
  solved: boolean;
  /** "filled" means the answer was typed in but the site has not confirmed it yet. */
  status: "solved" | "filled" | "failed" | "unsupported" | "not_found";
  rounds: number;
  message: string;
}

const debug = process.env.CAPTCHA_DEBUG === "true" || process.env.CAPTCHA_DEBUG === "1";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const jitter = (min: number, max: number) => sleep(min + Math.random() * (max - min));

const irregularMouse =
  process.env.CAPTCHA_IRREGULAR_MOUSE === "true" || process.env.CAPTCHA_IRREGULAR_MOUSE === "1";

/**
 * Click an element. With CAPTCHA_IRREGULAR_MOUSE on, the mouse travels a curved, uneven path to a
 * random spot in the element; otherwise Puppeteer jumps straight to its centre.
 */
const clickEl = (page: Page, el: ElementHandle<Element>, options?: { clickCount?: number }) =>
  irregularMouse ? irregularClick(page, el, options) : el.click(options);

const randomTextHighlight =
  process.env.RANDOM_TEXT_HIGHLIGHT === "true" || process.env.RANDOM_TEXT_HIGHLIGHT === "1";

/**
 * With RANDOM_TEXT_HIGHLIGHT on, select a few random words of page text before the first click.
 * Only called while no challenge is open, because clicking outside one closes it.
 */
const maybeHighlightText = async (page: Page) => {
  if (randomTextHighlight) await highlightRandomText(page).catch(() => false);
};

const isRecaptchaAnchor = (f: Frame) => /\/recaptcha\/(api2|enterprise)\/anchor/.test(f.url());
const isRecaptchaChallenge = (f: Frame) => /\/recaptcha\/(api2|enterprise)\/bframe/.test(f.url());

/**
 * Screenshot an element (also inside an iframe) scaled down so its longest side is at
 * most maxPx. Fewer pixels means fewer image tokens, which is most of a CPU model's time.
 */
async function shrunkShot(page: Page, el: ElementHandle, maxPx = 336): Promise<string> {
  const box = await el.boundingBox();
  if (!box || box.width < 1 || box.height < 1) {
    return (await el.screenshot({ encoding: "base64" })) as string;
  }
  const scale = Math.min(1, maxPx / Math.max(box.width, box.height));
  return (await page.screenshot({
    encoding: "base64",
    clip: { x: box.x, y: box.y, width: box.width, height: box.height, scale },
  })) as string;
}

export async function detectCaptcha(page: Page): Promise<CaptchaKind> {
  const frames = page.frames();
  if (frames.some(isRecaptchaAnchor)) return "recaptcha_v2";
  if (frames.some((f) => /hcaptcha\.com\/captcha/.test(f.url()))) return "hcaptcha";
  if (frames.some((f) => /challenges\.cloudflare\.com/.test(f.url()))) return "turnstile";
  if (await markTextCaptcha(page)) return "text";
  return "none";
}

export async function solveCaptcha(
  page: Page,
  ask: AskVision,
  options: SolveOptions,
): Promise<SolveResult> {
  const kind = await detectCaptcha(page);
  switch (kind) {
    case "recaptcha_v2":
      return solveRecaptchaV2(page, ask, options);
    case "text":
      return solveTextCaptcha(page, ask, options);
    case "hcaptcha":
    case "turnstile":
      return {
        kind,
        solved: false,
        status: "unsupported",
        rounds: 0,
        message:
          kind === "turnstile"
            ? "Cloudflare Turnstile checks the browser, not a picture, so a vision model cannot answer it."
            : "hCaptcha is not supported by the vision solver yet.",
      };
    default:
      return {
        kind,
        solved: false,
        status: "not_found",
        rounds: 0,
        message: "No CAPTCHA found on the page.",
      };
  }
}

// ── Text CAPTCHA: an image of characters next to an answer box ─────────────────

// Kept as a string so bundlers (tsx/esbuild in dev) cannot inject helpers that
// do not exist inside the page.
const MARK_TEXT_CAPTCHA = `(() => {
  document.querySelectorAll("[data-steel-captcha]").forEach((el) => el.removeAttribute("data-steel-captcha"));
  const words = (el) => [el.id, el.getAttribute("name"), String(el.className), el.getAttribute("alt"),
    el.getAttribute("src"), el.getAttribute("placeholder"), el.getAttribute("aria-label")].filter(Boolean).join(" ");
  const looksLikeCaptcha = (el) => /captcha|security.?code|verification.?code|verify.?code/i.test(words(el));
  const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 20 && r.height > 10; };
  const center = (el) => { const r = el.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; };
  const input = Array.from(document.querySelectorAll("input")).find((el) =>
    (el.type === "text" || el.type === "" || el.type === "tel") && looksLikeCaptcha(el) && visible(el));
  if (!input) return false;
  const [ix, iy] = center(input);
  const dist = (el) => { const [x, y] = center(el); return Math.hypot(x - ix, y - iy); };
  // The CAPTCHA image is the picture nearest the answer box; logos and icons don't count.
  const img = Array.from(document.querySelectorAll("img, canvas"))
    .filter((el) => {
      if (!visible(el) || /logo|icon|avatar|sprite/i.test(words(el)) || dist(el) >= 400) return false;
      // Text CAPTCHAs are wide, short strips; square pictures nearby are decoration.
      const r = el.getBoundingClientRect();
      return looksLikeCaptcha(el) || (r.width / r.height >= 1.8 && r.height <= 150);
    })
    .sort((a, b) => dist(a) - dist(b))[0];
  input.setAttribute("data-steel-captcha", "input");
  if (img) { img.setAttribute("data-steel-captcha", "image"); return "image"; }
  // No picture: a question CAPTCHA ("If tomorrow is Saturday, what day is today?").
  const question = (input.labels && input.labels[0]) || Array.from(document.querySelectorAll("label, p, span, div, h3, h4"))
    .filter((el) => visible(el) && el.children.length === 0 && /\\?\\s*$/.test(el.textContent.trim()) && dist(el) < 250)
    .sort((a, b) => dist(a) - dist(b))[0];
  if (question) { question.setAttribute("data-steel-captcha", "question"); return "question"; }
  input.removeAttribute("data-steel-captcha");
  return false;
})()`;

/** Tags the CAPTCHA image and its answer box with data attributes; true if both were found. */
async function markTextCaptcha(page: Page): Promise<boolean> {
  return Boolean(await page.evaluate(MARK_TEXT_CAPTCHA));
}

async function solveTextCaptcha(
  page: Page,
  ask: AskVision,
  options: SolveOptions,
): Promise<SolveResult> {
  const input = await page.$('[data-steel-captcha="input"]');
  const img = await page.$('[data-steel-captcha="image"]');
  const question = img ? null : await page.$('[data-steel-captcha="question"]');
  if (!input || (!img && !question)) {
    return {
      kind: "text",
      solved: false,
      status: "not_found",
      rounds: 0,
      message: "CAPTCHA image or answer box disappeared.",
    };
  }
  const shot = await shrunkShot(page, (img ?? question)!, options.maxImagePx);
  const answer = parseText(
    await ask(
      img
        ? "This image is a CAPTCHA. Read the characters exactly as shown, keeping upper and lower case. " +
            "Reply with only the characters, with no spaces, quotes or explanation."
        : "This image shows a short question used as a CAPTCHA. Answer it with a single word or number only, no explanation.",
      shot,
    ),
  );
  if (debug)
    console.log(`[captcha] text (${img ? "image" : "question"}) -> model answered "${answer}"`);
  if (!answer) {
    return {
      kind: "text",
      solved: false,
      status: "failed",
      rounds: 1,
      message: "The vision model could not read the image.",
    };
  }
  await maybeHighlightText(page);
  await clickEl(page, input, { clickCount: 3 });
  await input.type(answer, { delay: 60 + Math.random() * 60 });
  if (options.submit) await input.press("Enter");
  return {
    kind: "text",
    solved: false,
    status: "filled",
    rounds: 1,
    message: `Typed the model's reading (${answer.length} characters). The site decides whether it is right when the form is sent.`,
  };
}

// ── reCAPTCHA v2: checkbox, then image-grid rounds ───────────────────────────

async function anchorChecked(anchor: Frame): Promise<boolean> {
  return anchor
    .$eval("#recaptcha-anchor", (el) => el.getAttribute("aria-checked") === "true")
    .catch(() => false);
}

async function solveRecaptchaV2(
  page: Page,
  ask: AskVision,
  options: SolveOptions,
): Promise<SolveResult> {
  const result = (status: SolveResult["status"], rounds: number, message: string): SolveResult => ({
    kind: "recaptcha_v2",
    solved: status === "solved",
    status,
    rounds,
    message,
  });

  const anchor = page.frames().find(isRecaptchaAnchor);
  if (!anchor) return result("not_found", 0, "reCAPTCHA checkbox not found.");

  if (!(await anchorChecked(anchor))) {
    const box = await anchor
      .waitForSelector("#recaptcha-anchor", { timeout: 10_000 })
      .catch(() => null);
    if (!box) return result("failed", 0, "Could not reach the reCAPTCHA checkbox.");
    await maybeHighlightText(page);
    await jitter(300, 900);
    await clickEl(page, box);
    await sleep(2_500);
  }
  if (await anchorChecked(anchor)) return result("solved", 0, "Passed on the checkbox alone.");

  let lastError = "";
  for (let round = 1; round <= options.maxRounds; round++) {
    // A slow model can outlive a challenge: Google then expires it or swaps in a new
    // one. Re-find the challenge every round and carry on after a failed step.
    if (await anchor.$(".recaptcha-checkbox-expired").catch(() => null)) {
      const checkbox = await anchor.$("#recaptcha-anchor").catch(() => null);
      if (checkbox) await clickEl(page, checkbox).catch(() => {});
      await sleep(2_500);
      if (await anchorChecked(anchor))
        return result("solved", round - 1, "Passed on the checkbox after the challenge expired.");
    }

    const challenge = page.frames().find(isRecaptchaChallenge);
    if (!challenge) return result("failed", round - 1, "No image challenge appeared.");

    if (await challenge.$(".rc-doscaptcha-header").catch(() => null)) {
      return result(
        "failed",
        round - 1,
        'Google is refusing challenges from this browser or IP for now ("Try again later").',
      );
    }

    try {
      const grid = await challenge
        .waitForSelector("#rc-imageselect-target table", { timeout: 10_000 })
        .catch(() => null);
      if (!grid)
        return result(
          "failed",
          round - 1,
          "This challenge type (for example audio) is not supported.",
        );

      const instruction = await challenge
        .$eval(".rc-imageselect-instructions", (el) =>
          (el as HTMLElement).innerText.replace(/\s+/g, " ").trim(),
        )
        .catch(() => "");
      const dynamic = /once there are none left/i.test(instruction);
      const target =
        instruction.match(/with\s+(?:a\s+|an\s+)?(.+?)(?:\s+(?:click|if)\b|[.]|$)/i)?.[1]?.trim() ||
        "the object named in the task";
      let lastClicked: number[] = [];

      // Up to 5 passes on the same grid: a "none left" challenge replaces the tiles you click.
      for (let pass = 0; pass < (dynamic ? 5 : 1); pass++) {
        if (pass > 0) await sleep(4_500); // new tiles fade in
        const tiles = await challenge.$$("#rc-imageselect-target td");
        const cols = await challenge.$$eval(
          "#rc-imageselect-target tr:first-child td",
          (tds) => tds.length,
        );
        const rows = Math.max(1, Math.round(tiles.length / Math.max(1, cols)));
        // Ask about one tile at a time: small vision models are far better at "is there a
        // bicycle in this picture?" than at naming positions in a whole grid. On a "none
        // left" round, only the tiles clicked last pass have new pictures to check.
        const toCheck = pass === 0 ? tiles.map((_, i) => i + 1) : lastClicked;
        const picks: number[] = [];
        for (const n of toCheck) {
          const tile = tiles[n - 1];
          if (!tile) continue;
          const shot = await shrunkShot(page, tile, options.maxImagePx);
          const reply = await ask(
            `This picture is one tile of an image CAPTCHA. The task is: "${instruction}". ` +
              `Does this picture show ${target}, even partly? Answer only yes or no.`,
            shot,
          );
          if (/^\s*yes\b/i.test(reply)) picks.push(n);
        }
        lastClicked = picks;
        if (debug)
          console.log(
            `[captcha] round ${round} pass ${pass}: ${rows}x${cols} "${instruction}" -> model picked ${JSON.stringify(
              picks,
            )}`,
          );
        if (picks.length === 0) break;
        for (const n of picks) {
          const tile = tiles[n - 1];
          if (tile) await clickEl(page, tile).catch(() => {});
          await jitter(250, 700);
        }
        if (debug) {
          const selected = await challenge
            .$$eval("#rc-imageselect-target td", (tds) =>
              tds
                .map((td, i) => (td.classList.contains("rc-imageselect-tileselected") ? i + 1 : 0))
                .filter(Boolean),
            )
            .catch(() => []);
          console.log(`[captcha]   tiles now selected on the page: ${JSON.stringify(selected)}`);
        }
        if (!dynamic) break;
      }

      await jitter(400, 900);
      const verify = await challenge.$("#recaptcha-verify-button").catch(() => null);
      if (verify) await clickEl(page, verify).catch(() => {});
      await sleep(2_500);
      if (debug) {
        const msg = await challenge
          .$$eval(
            ".rc-imageselect-error-select-more, .rc-imageselect-incorrect-response, .rc-imageselect-error-dynamic-more, .rc-imageselect-error-select-something",
            (els) =>
              els
                .filter((e) => (e as HTMLElement).offsetParent !== null)
                .map((e) => (e as HTMLElement).innerText.trim()),
          )
          .catch(() => []);
        console.log(`[captcha]   after Verify: ${msg.length ? msg.join(" | ") : "no error shown"}`);
      }
    } catch (err) {
      lastError = (err as Error).message;
      await sleep(1_000);
    }

    if (await anchorChecked(anchor)) return result("solved", round, `Solved in ${round} round(s).`);
  }
  return result(
    "failed",
    options.maxRounds,
    `Not solved after ${options.maxRounds} rounds.${lastError ? ` Last error: ${lastError}` : ""}`,
  );
}
