import type { ElementHandle, Frame, Page } from "puppeteer-core";
import { highlightRandomText, humanMouseEnabled, irregularClick } from "./mouse.js";
import {
  capture,
  findPuzzle,
  isDomainAllowed,
  isPressAndHold,
  newSuccess,
  solvePuzzle,
  successMessages,
} from "./puzzle.js";
import { audioMode, recaptchaAudio } from "./recaptcha-audio.js";
import { geetestV4State, solveGeetestV4 } from "./geetest4.js";
import { pressAndHold } from "./hold.js";
import { leminWidget, solveLemin } from "./lemin.js";
import { rotateWidget, solveRotate } from "./rotate.js";
import { solveTencent, tencentChallenge } from "./tencent.js";
import { parseText, type AskVision } from "./vlm.js";
import {
  clickTurnstile,
  geetestV3State,
  mtcaptchaFrame,
  solveGeetestV3,
  solveHcaptchaChallenge,
  solveMtcaptcha,
  startHcaptcha,
} from "./widgets.js";
import { awsWafLook, solveAwsWaf } from "./awswaf.js";
import { solveYandex, yandexPresent } from "./yandex.js";

export type CaptchaKind =
  | "recaptcha_v2"
  | "recaptcha_invisible"
  | "hcaptcha"
  | "turnstile"
  | "press_and_hold"
  | "proof_of_work"
  | "text"
  | "mtcaptcha"
  | "aws_waf"
  | "yandex"
  | "puzzle"
  | "none";

export interface SolveOptions {
  /** Longest side, in pixels, of the images sent to the model (smaller is faster). */
  maxImagePx?: number;
  /** Most image rounds to attempt on a grid challenge. */
  maxRounds: number;
  /** Press Enter in the answer box after filling a text CAPTCHA. */
  submit: boolean;
  /** Domains where the generic puzzle solver may run; empty turns it off. */
  puzzleDomains?: string[];
}

export interface SolveResult {
  kind: CaptchaKind;
  solved: boolean;
  /** "filled" means the answer was typed in but the site has not confirmed it yet. */
  status: "solved" | "filled" | "failed" | "unsupported" | "not_allowed" | "not_found";
  rounds: number;
  message: string;
}

const TEXT_PROMPT =
  "This image is a CAPTCHA. Read the characters exactly as shown, keeping upper and lower case. " +
  "Reply with only the characters, with no spaces, quotes or explanation.";

const debug = process.env.CAPTCHA_DEBUG === "true" || process.env.CAPTCHA_DEBUG === "1";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const jitter = (min: number, max: number) => sleep(min + Math.random() * (max - min));

/**
 * Click an element. Unless IRREGULAR_MOUSE is off, the mouse travels a curved, uneven path to a
 * random spot in the element; otherwise Puppeteer jumps straight to its centre.
 */
const clickEl = (page: Page, el: ElementHandle<Element>, options?: { clickCount?: number }) =>
  humanMouseEnabled() ? irregularClick(page, el, options) : el.click(options);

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
  return capture(page, box, scale);
}

/** The reCAPTCHA picture challenge, if it is showing. */
async function openChallenge(page: Page): Promise<Frame | null> {
  for (const frame of page.frames().filter(isRecaptchaChallenge)) {
    const box = await (await frame.frameElement().catch(() => null))?.boundingBox();
    if (box && box.width > 200 && box.height > 200 && box.y >= 0) return frame;
  }
  return null;
}

/**
 * Widgets that make the browser do a calculation (Friendly Captcha, ALTCHA). Most only start
 * once the visitor clicks them, and ALTCHA can then ask for a code from an image.
 * Returns null when there is no such widget, otherwise its state:
 * idle (needs a click), working, code (ALTCHA code challenge open), done or error.
 */
const PROOF_OF_WORK = `(() => {
  const big = (el) => { const r = el.getBoundingClientRect(); return r.width >= 100 && r.height >= 30; };
  // ALTCHA keeps its own state; its hidden field is filled before a code challenge is passed.
  const altcha = [...document.querySelectorAll("altcha-widget")].filter(big);
  if (altcha.length) {
    const states = altcha.map((w) => (w.querySelector("[data-state]") || w).getAttribute("data-state") || "");
    if (states.includes("code")) return "code";
    if (states.includes("verified")) return "done";
    if (states.includes("verifying")) return "working";
    if (states.some((s) => s === "error" || s === "expired")) return "error";
    const value = (document.querySelector("[name='altcha']") || {}).value || "";
    return value.length > 40 && !states.some(Boolean) ? "done" : "idle";
  }
  const frc = [...document.querySelectorAll(".frc-captcha")].filter(big);
  if (!frc.length) return null;
  const values = [...document.querySelectorAll("[name='frc-captcha-response'], [name='frc-captcha-solution']")].map((el) => el.value || "");
  if (values.some((v) => v.length > 40 && !v.startsWith("."))) return "done";
  // Friendly Captcha marks unfinished values with a leading dot: ".UNACTIVATED" (version 2) or
  // ".UNSTARTED" (version 1) before a click, ".FETCHING" and the like while it works.
  if (values.some((v) => /^\\.(UN[A-Z]*)?$/i.test(v)) || values.every((v) => !v)) return "idle";
  if (values.some((v) => /^\\.(ERROR|EXPIRED)/i.test(v))) return "error";
  return "working";
})()`;

type ProofOfWorkState = "idle" | "working" | "code" | "done" | "error";

async function proofOfWork(page: Page): Promise<ProofOfWorkState | null> {
  const state = await page.evaluate(PROOF_OF_WORK).catch(() => null);
  return ["idle", "working", "code", "done", "error"].includes(state as string)
    ? (state as ProofOfWorkState)
    : null;
}

/** Where to click to start the widget: ALTCHA's checkbox or switch, Friendly Captcha's box. */
const START_POINT = `(() => {
  const center = (r) => [r.left + r.width / 2, r.top + r.height / 2];
  for (const w of document.querySelectorAll("altcha-widget")) {
    const box = w.querySelector("input[type=checkbox]");
    if (box && !box.checked) { box.scrollIntoView({ block: "center" }); return center(box.getBoundingClientRect()); }
  }
  for (const w of document.querySelectorAll(".frc-captcha")) {
    w.scrollIntoView({ block: "center" });
    const button = w.querySelector("button.frc-button, button");
    if (button) return center(button.getBoundingClientRect());
    // Version 2 draws the widget in an iframe: its checkbox sits at the left edge.
    const r = w.getBoundingClientRect();
    return [r.left + Math.min(30, r.width / 4), r.top + r.height / 2];
  }
  return null;
})()`;

async function startProofOfWork(page: Page): Promise<boolean> {
  const point = (await page.evaluate(START_POINT).catch(() => null)) as [number, number] | null;
  if (!point) return false;
  await sleep(300);
  await page.mouse.click(point[0], point[1]);
  return true;
}

const ALTCHA_CODE = "altcha-widget .altcha-code-challenge";

/** ALTCHA's code challenge: read the code in the image, type it, press Verify. */
async function answerAltchaCode(
  page: Page,
  ask: AskVision,
  options: SolveOptions,
): Promise<boolean> {
  const img = await page.$(`${ALTCHA_CODE} img`);
  const input = await page.$(`${ALTCHA_CODE} input:not([type=hidden])`);
  if (!img || !input) return false;
  const answer = parseText(await ask(TEXT_PROMPT, await shrunkShot(page, img, options.maxImagePx)));
  if (debug) console.log(`[captcha] altcha code -> model answered "${answer}"`);
  if (!answer) {
    // Unreadable: ask for another picture instead of guessing.
    const fresh = await page.$(
      `${ALTCHA_CODE} button[aria-label*="new" i], ${ALTCHA_CODE} button[title*="new" i]`,
    );
    if (fresh) await fresh.click().catch(() => {});
    return false;
  }
  await input.click({ clickCount: 3 });
  await input.type(answer, { delay: 60 + Math.random() * 60 });
  const verify = await page.$(`${ALTCHA_CODE} button[type=submit]`);
  if (verify) await verify.click();
  else await input.press("Enter");
  return true;
}

/**
 * Friendly Captcha and ALTCHA: click to start if needed, answer ALTCHA's code challenge with the
 * vision model when one appears, and wait up to two minutes for the widget to finish.
 */
async function solveProofOfWork(
  page: Page,
  ask: AskVision,
  options: SolveOptions,
): Promise<SolveResult> {
  const result = (solved: boolean, rounds: number, message: string): SolveResult => ({
    kind: "proof_of_work",
    solved,
    status: solved ? "solved" : "failed",
    rounds,
    message,
  });
  let rounds = 0;
  let clicks = 0;
  let lastClick = 0;
  const started = Date.now();
  while (Date.now() - started < 120_000) {
    const state = await proofOfWork(page);
    if (debug) console.log(`[captcha] proof of work: ${state}`);
    if (state === "done") {
      return result(
        true,
        rounds,
        rounds
          ? `Answered the code challenge in ${rounds} round(s).`
          : "The widget finished its calculation.",
      );
    }
    if (state === null) return result(false, rounds, "The widget disappeared before it finished.");
    if (state === "code") {
      if (rounds >= options.maxRounds) {
        return result(false, rounds, `The code challenge was not passed in ${rounds} round(s).`);
      }
      rounds++;
      await answerAltchaCode(page, ask, options);
      await sleep(2_000);
      continue;
    }
    // Idle widgets wait for a click; one that errored or never starts gets a few more tries.
    // A widget still "working" after five seconds without a click may be waiting for one too.
    const stuck =
      state === "idle" || state === "error" || (clicks === 0 && Date.now() - started > 5_000);
    // After a wrong code ALTCHA shows an error until it is started again.
    const wait = state === "error" ? 3_000 : 10_000;
    if (stuck && clicks < 3 && (clicks === 0 || Date.now() - lastClick > wait)) {
      if (await startProofOfWork(page)) {
        clicks++;
        lastClick = Date.now();
      }
    }
    await sleep(1_000);
  }
  return result(false, rounds, "The widget did not finish within two minutes.");
}

/** Some pages remove reCAPTCHA the moment it passes, which breaks off the last check. */
async function solveUntilItCloses(
  page: Page,
  ask: AskVision,
  options: SolveOptions,
): Promise<SolveResult> {
  const before = await successMessages(page);
  const url = page.url();
  try {
    return await solveRecaptchaV2(page, ask, options);
  } catch (error) {
    if (!/detached|context was destroyed/i.test((error as Error).message)) throw error;
    await sleep(1_000);
    const solved = page.url() === url && (await newSuccess(page, before));
    return {
      kind: "recaptcha_v2",
      solved,
      status: solved ? "solved" : "filled",
      rounds: options.maxRounds,
      message: solved
        ? "The page confirmed the answer."
        : "The reCAPTCHA closed. Check whether the page accepted it.",
    };
  }
}

export async function detectCaptcha(page: Page): Promise<CaptchaKind> {
  const frames = page.frames();
  const anchors = frames.filter(isRecaptchaAnchor);
  if (anchors.some((f) => !/[?&]size=invisible/.test(f.url()))) return "recaptcha_v2";
  // Invisible v2 and v3 look alike until a picture challenge opens.
  if (anchors.length) return (await openChallenge(page)) ? "recaptcha_v2" : "recaptcha_invisible";
  if (frames.some((f) => /hcaptcha\.com\/captcha/.test(f.url()))) return "hcaptcha";
  if (await yandexPresent(page)) return "yandex";
  if (frames.some((f) => /challenges\.cloudflare\.com/.test(f.url()))) return "turnstile";
  if (await awsWafLook(page)) return "aws_waf";
  if (await proofOfWork(page)) return "proof_of_work";
  if (await isPressAndHold(page)) return "press_and_hold";
  if (await mtcaptchaFrame(page)) return "mtcaptcha";
  if (await markTextCaptcha(page)) return "text";
  if (await findPuzzle(page)) return "puzzle";
  // A rotate widget may carry no CAPTCHA wording at all; its turn buttons give it away.
  if (await rotateWidget(page)) return "puzzle";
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
      return solveUntilItCloses(page, ask, options);
    case "text":
      return solveTextCaptcha(page, ask, options);
    case "mtcaptcha":
      return { kind, ...(await solveMtcaptcha(page, ask, options.maxRounds)) };
    case "aws_waf":
    case "yandex": {
      const puzzle = { maxRounds: options.maxRounds, domains: options.puzzleDomains ?? [] };
      const solve = kind === "aws_waf" ? solveAwsWaf : solveYandex;
      return { kind, ...(await solve(page, ask, puzzle)) };
    }
    case "hcaptcha":
    case "puzzle": {
      const domains = options.puzzleDomains ?? [];
      const puzzle = { maxRounds: options.maxRounds, domains };
      if (!isDomainAllowed(page.url(), domains))
        return { kind, ...(await solvePuzzle(page, ask, puzzle)) };
      // Widgets with a known structure are worked from the page, not from pictures.
      // GeeTest v4 first: it also has a .geetest_holder, which the v3 check looks for.
      if (kind === "puzzle" && (await geetestV4State(page)) !== null) {
        return { kind, ...(await solveGeetestV4(page, ask, options.maxRounds)) };
      }
      if (kind === "puzzle" && (await tencentChallenge(page))) {
        const answered = await solveTencent(page, ask, options.maxRounds);
        if (answered) return { kind, ...answered };
      }
      if (kind === "puzzle" && (await rotateWidget(page))) {
        return { kind, ...(await solveRotate(page, ask, options.maxRounds)) };
      }
      if (kind === "puzzle" && (await leminWidget(page))) {
        return { kind, ...(await solveLemin(page, ask, options.maxRounds)) };
      }
      if (kind === "puzzle" && (await geetestV3State(page)) !== null) {
        return { kind, ...(await solveGeetestV3(page, options.maxRounds)) };
      }
      if (kind === "hcaptcha") {
        const start = await startHcaptcha(page);
        if (start === "token") {
          return {
            kind,
            solved: true,
            status: "solved",
            rounds: 0,
            message: "hCaptcha accepted the checkbox.",
          };
        }
        const answered = await solveHcaptchaChallenge(page, ask, options.maxRounds);
        if (answered) return { kind, ...answered };
      }
      return { kind, ...(await solvePuzzle(page, ask, puzzle)) };
    }
    case "proof_of_work":
      return solveProofOfWork(page, ask, options);
    case "recaptcha_invisible":
      return {
        kind,
        solved: false,
        status: "unsupported",
        rounds: 0,
        message:
          "This reCAPTCHA scores the visitor and shows no picture. If the page's own button opens a picture challenge, call solve again.",
      };
    case "turnstile":
      return { kind, ...(await clickTurnstile(page)) };
    case "press_and_hold":
      return { kind, ...(await pressAndHold(page, { domains: options.puzzleDomains ?? [] })) };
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
  // A label that asks something is the challenge itself, whatever pictures are nearby.
  const asks = input.labels && input.labels[0];
  if (asks && /\\?\\s*$/.test(asks.textContent.trim())) { asks.setAttribute("data-steel-captcha", "question"); return "question"; }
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
  const before = await successMessages(page);
  const shot = await shrunkShot(page, (img ?? question)!, options.maxImagePx);
  const answer = parseText(
    await ask(
      img
        ? TEXT_PROMPT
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
  if (options.submit) {
    const url = page.url();
    await input.press("Enter");
    await sleep(2_000);
    if (page.url() === url && (await newSuccess(page, before))) {
      return {
        kind: "text",
        solved: true,
        status: "solved",
        rounds: 1,
        message: "The page confirmed the answer.",
      };
    }
  }
  return {
    kind: "text",
    solved: false,
    status: "filled",
    rounds: 1,
    message: `Typed the model's reading (${answer.length} characters). The site decides whether it is right when the form is sent.`,
  };
}

/** Numbers (from 1) of the squares that the boxes in a reply cover; slight overlaps do not count. */
export function squaresCovered(reply: string, rows: number, cols: number): number[] {
  const boxes = reply
    .split(/;|\n|\]\s*,\s*\[/)
    .map((part) => (part.match(/\d+(?:\.\d+)?/g) ?? []).map(Number))
    .filter((n) => n.length === 4 && n.every((v) => v <= 1000) && n[2]! > n[0]! && n[3]! > n[1]!);
  const [w, h] = [1000 / cols, 1000 / rows];
  const picks: number[] = [];
  for (let i = 0; i < rows * cols; i++) {
    const [x, y] = [(i % cols) * w, Math.floor(i / cols) * h];
    const covered = boxes.some(([l, t, r, b]) => {
      const across = Math.min(r!, x + w) - Math.max(l!, x);
      const down = Math.min(b!, y + h) - Math.max(t!, y);
      return across > w * 0.12 && down > h * 0.12;
    });
    if (covered) picks.push(i + 1);
  }
  return picks;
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

  if (!(await openChallenge(page)) && !(await anchorChecked(anchor))) {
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
  // CAPTCHA_AUDIO_FALLBACK=first: answer the audio challenge instead of the picture grid.
  const audioFirst =
    audioMode() === "first" ? await recaptchaAudio(page, anchor, options.maxRounds) : null;
  if (audioFirst) return result(audioFirst.status, audioFirst.rounds, audioFirst.message);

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
      if (!grid) {
        const audio = await recaptchaAudio(page, anchor, options.maxRounds);
        if (audio) return result(audio.status, round - 1 + audio.rounds, audio.message);
        return result(
          "failed",
          round - 1,
          "This challenge type (for example audio) is not supported.",
        );
      }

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
        // A 4x4 challenge is one photo cut into squares. A single square rarely shows enough to
        // recognise, so find the object in the whole photo and take the squares it covers.
        const whole = cols === 4 ? await challenge.$("#rc-imageselect-target") : null;
        if (whole) {
          const reply = await ask(
            `Find every one of these in the photo: ${target}. Reply with only their boxes as left,top,right,bottom; one box per object, separated by semicolons, or none. Coordinates go from 0 to 1000, measured from the top left.`,
            await shrunkShot(page, whole, 800),
            { maxTokens: 200 },
          );
          picks.push(...squaresCovered(reply, rows, cols));
        }
        for (const n of whole ? [] : toCheck) {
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
  // CAPTCHA_AUDIO_FALLBACK=true: the picture grid was not solved, try the audio challenge.
  const audio = await recaptchaAudio(page, anchor, options.maxRounds);
  if (audio) return result(audio.status, options.maxRounds + audio.rounds, audio.message);
  return result(
    "failed",
    options.maxRounds,
    `Not solved after ${options.maxRounds} rounds.${lastError ? ` Last error: ${lastError}` : ""}`,
  );
}
