import type { Frame, Page } from "puppeteer-core";
import { parseText, parseTiles, type AskVision } from "./vlm.js";

export type CaptchaKind = "recaptcha_v2" | "hcaptcha" | "turnstile" | "text" | "none";

export interface SolveOptions {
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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const jitter = (min: number, max: number) => sleep(min + Math.random() * (max - min));

const isRecaptchaAnchor = (f: Frame) => /\/recaptcha\/(api2|enterprise)\/anchor/.test(f.url());
const isRecaptchaChallenge = (f: Frame) => /\/recaptcha\/(api2|enterprise)\/bframe/.test(f.url());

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
  const words = (el) => [el.id, el.getAttribute("name"), String(el.className), el.getAttribute("alt"),
    el.getAttribute("src"), el.getAttribute("placeholder"), el.getAttribute("aria-label")].filter(Boolean).join(" ");
  const looksLikeCaptcha = (el) => /captcha|security.?code|verification.?code|verify.?code/i.test(words(el));
  const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 20 && r.height > 10; };
  const img = Array.from(document.querySelectorAll("img, canvas")).find((el) => looksLikeCaptcha(el) && visible(el));
  const input = Array.from(document.querySelectorAll("input")).find((el) =>
    (el.type === "text" || el.type === "" || el.type === "tel") && looksLikeCaptcha(el) && visible(el));
  if (!img || !input) return false;
  img.setAttribute("data-steel-captcha", "image");
  input.setAttribute("data-steel-captcha", "input");
  return true;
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
  const img = await page.$('[data-steel-captcha="image"]');
  const input = await page.$('[data-steel-captcha="input"]');
  if (!img || !input) {
    return {
      kind: "text",
      solved: false,
      status: "not_found",
      rounds: 0,
      message: "CAPTCHA image or answer box disappeared.",
    };
  }
  const shot = (await img.screenshot({ encoding: "base64" })) as string;
  const answer = parseText(
    await ask(
      "This image is a CAPTCHA. Read the characters exactly as shown, keeping upper and lower case. " +
        "Reply with only the characters, with no spaces, quotes or explanation.",
      shot,
    ),
  );
  if (!answer) {
    return {
      kind: "text",
      solved: false,
      status: "failed",
      rounds: 1,
      message: "The vision model could not read the image.",
    };
  }
  await input.click({ clickCount: 3 });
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
    await jitter(300, 900);
    await box.click();
    await sleep(2_500);
  }
  if (await anchorChecked(anchor)) return result("solved", 0, "Passed on the checkbox alone.");

  for (let round = 1; round <= options.maxRounds; round++) {
    const challenge = page.frames().find(isRecaptchaChallenge);
    if (!challenge) return result("failed", round - 1, "No image challenge appeared.");

    if (await challenge.$(".rc-doscaptcha-header")) {
      return result(
        "failed",
        round - 1,
        'Google is refusing challenges from this browser or IP for now ("Try again later").',
      );
    }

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

    // Up to 5 passes on the same grid: a "none left" challenge replaces the tiles you click.
    for (let pass = 0; pass < (dynamic ? 5 : 1); pass++) {
      const tiles = await challenge.$$("#rc-imageselect-target td");
      const cols = await challenge.$$eval(
        "#rc-imageselect-target tr:first-child td",
        (tds) => tds.length,
      );
      const rows = Math.max(1, Math.round(tiles.length / Math.max(1, cols)));
      if (pass > 0) await sleep(4_500); // new tiles fade in
      const shot = (await grid.screenshot({ encoding: "base64" })) as string;
      const picks = parseTiles(
        await ask(
          `This image is a ${rows} by ${cols} grid of picture tiles from a CAPTCHA, numbered 1 to ${tiles.length} ` +
            `left to right, top to bottom. The task is: "${instruction}". ` +
            `Which tiles contain it, even partly? Reply only with JSON like {"tiles":[1,5,9]}, or {"tiles":[]} if none.`,
          shot,
        ),
        tiles.length,
      );
      if (picks.length === 0) break;
      for (const n of picks) {
        await tiles[n - 1]?.click().catch(() => {});
        await jitter(250, 700);
      }
      if (!dynamic) break;
    }

    await jitter(400, 900);
    await challenge.click("#recaptcha-verify-button").catch(() => {});
    await sleep(2_500);

    if (await anchorChecked(anchor)) return result("solved", round, `Solved in ${round} round(s).`);
  }
  return result("failed", options.maxRounds, `Not solved after ${options.maxRounds} rounds.`);
}
