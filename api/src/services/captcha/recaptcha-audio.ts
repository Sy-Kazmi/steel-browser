import type { ElementHandle, Frame, Page } from "puppeteer-core";
import { createSttClient, parseTranscript, sttConfigFromEnv, type Transcribe } from "./stt.js";

/**
 * reCAPTCHA v2's audio challenge, the accessibility alternative to the picture grid: the
 * headphones button swaps the grid for a short recording of spoken words, an answer box and
 * Verify. The recording is sent to a speech-to-text server and the transcript typed in.
 *
 * Off unless CAPTCHA_AUDIO_FALLBACK is set and CAPTCHA_STT_URL points at a server:
 * - "true" / "1": used when the picture grid could not be solved;
 * - "first": used instead of the picture grid.
 */

export type AudioMode = "off" | "fallback" | "first";

export function audioMode(env: NodeJS.ProcessEnv = process.env): AudioMode {
  if (!sttConfigFromEnv(env)) return "off";
  const value = (env.CAPTCHA_AUDIO_FALLBACK || "").trim().toLowerCase();
  if (value === "first" || value === "prefer") return "first";
  return value === "true" || value === "1" ? "fallback" : "off";
}

export interface AudioResult {
  status: "solved" | "failed";
  rounds: number;
  message: string;
}

export const BLOCKED_MESSAGE =
  "Google refused the audio challenge and stopped giving challenges to this browser or IP for now. " +
  "Stopped without retrying. Google said:";

const debug = process.env.CAPTCHA_DEBUG === "true" || process.env.CAPTCHA_DEBUG === "1";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const isChallengeFrame = (f: Frame) => /\/recaptcha\/(api2|enterprise)\/bframe/.test(f.url());

/** Google's "automated queries" / "Try again later" page inside the challenge frame: its text, or "". */
const BLOCKED = `(() => {
  const shown = (el) => el && el.offsetParent !== null;
  const dos = [...document.querySelectorAll(".rc-doscaptcha-header, .rc-doscaptcha-body")].filter(shown);
  if (dos.length) return dos.map((el) => el.innerText.trim()).join(" ") || "Try again later";
  const text = (document.querySelector(".rc-audiochallenge-error-message") || {}).innerText || "";
  return /automated queries|try again later/i.test(text) ? text.trim() : "";
})()`;

/** The audio recording's address: the <audio> source or the "download MP3" link. */
const AUDIO_URL = `(() => {
  const a = document.querySelector("#audio-source");
  const link = document.querySelector(".rc-audiochallenge-tdownload-link");
  return (a && a.src) || (link && link.href) || null;
})()`;

/** Fetched from inside the challenge frame, so it goes out with that frame's own origin. */
const FETCH_AUDIO = (url: string) => `(async () => {
  const res = await fetch(${JSON.stringify(url)}, { credentials: "include" });
  if (!res.ok) return null;
  const bytes = new Uint8Array(await res.arrayBuffer());
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
})()`;

const ERROR_TEXT = `(() => {
  const el = document.querySelector(".rc-audiochallenge-error-message");
  return el && el.offsetParent !== null ? el.innerText.trim() : "";
})()`;

/**
 * Press an element in Google's challenge frame. The pointer first rests on the spot: a press
 * that comes with the pointer's first move into another site's frame can land in the wrong place.
 */
async function press(page: Page, el: ElementHandle<Element>): Promise<void> {
  const box = await el.boundingBox();
  if (box) {
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await page.mouse.move(x - 4, y);
    await page.mouse.move(x, y, { steps: 2 });
    await sleep(100);
  }
  await el.click();
}

async function anchorChecked(anchor: Frame): Promise<boolean> {
  return anchor
    .$eval("#recaptcha-anchor", (el) => el.getAttribute("aria-checked") === "true")
    .catch(() => false);
}

/** Null when Google is answering normally, otherwise the failure to report. */
async function blocked(frame: Frame): Promise<string | null> {
  const said = String((await frame.evaluate(BLOCKED).catch(() => "")) || "");
  return said ? `${BLOCKED_MESSAGE} "${said.replace(/\s+/g, " ").slice(0, 200)}"` : null;
}

async function downloadAudio(frame: Frame, url: string): Promise<Uint8Array | null> {
  const inPage = (await frame.evaluate(FETCH_AUDIO(url)).catch(() => null)) as string | null;
  if (inPage) return new Uint8Array(Buffer.from(inPage, "base64"));
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000) }).catch(() => null);
  if (!res?.ok) return null;
  return new Uint8Array(await res.arrayBuffer());
}

/**
 * Answer the audio challenge for the reCAPTCHA whose checkbox frame is `anchor`. Expects the
 * checkbox to have been clicked already, so the challenge frame is open (picture or audio).
 */
export async function solveRecaptchaAudio(
  page: Page,
  anchor: Frame,
  transcribe: Transcribe,
  maxRounds: number,
): Promise<AudioResult> {
  const done = (status: AudioResult["status"], rounds: number, message: string): AudioResult => ({
    status,
    rounds,
    message,
  });

  const challenge = page.frames().find(isChallengeFrame);
  if (!challenge)
    return done("failed", 0, "No reCAPTCHA challenge is open for the audio fallback.");
  let refused = await blocked(challenge);
  if (refused) return done("failed", 0, refused);

  // Switch from the picture grid to audio, unless audio is already showing.
  const audioShowing = await challenge
    .$eval("#audio-response", (el) => (el as HTMLElement).offsetParent !== null)
    .catch(() => false);
  if (!audioShowing) {
    const button = await challenge.$("#recaptcha-audio-button").catch(() => null);
    if (!button) return done("failed", 0, "The challenge has no audio button.");
    await press(page, button);
    const opened = await challenge
      .waitForSelector("#audio-response, .rc-doscaptcha-header", { timeout: 10_000 })
      .catch(() => null);
    refused = await blocked(challenge);
    if (refused) return done("failed", 0, refused);
    if (!opened) return done("failed", 0, "The audio challenge did not open.");
  }

  let lastError = "";
  for (let round = 1; round <= maxRounds; round++) {
    refused = await blocked(challenge);
    if (refused) return done("failed", round - 1, refused);

    const url = (await challenge.evaluate(AUDIO_URL).catch(() => null)) as string | null;
    if (!url) return done("failed", round - 1, "The audio challenge has no recording.");
    const audio = await downloadAudio(challenge, url);
    if (!audio?.length) return done("failed", round - 1, "Could not download the audio recording.");

    let answer = "";
    try {
      answer = parseTranscript(await transcribe(audio, "audio.mp3"));
    } catch (err) {
      return done("failed", round - 1, `Speech-to-text failed: ${(err as Error).message}`);
    }
    if (debug) console.log(`[captcha] audio round ${round}: heard "${answer}"`);

    if (!answer) {
      // Nothing understood: ask for another recording rather than sending an empty answer.
      lastError = "the speech-to-text server heard nothing";
      const reload = await challenge.$("#recaptcha-reload-button").catch(() => null);
      if (!reload) break;
      await press(page, reload).catch(() => {});
      await sleep(2_500);
      continue;
    }

    const input = await challenge.$("#audio-response").catch(() => null);
    if (!input) return done("failed", round - 1, "The audio answer box disappeared.");
    await press(page, input);
    await input.evaluate((el) => {
      (el as HTMLInputElement).value = "";
    });
    await input.type(answer, { delay: 40 });

    const verify = await challenge.$("#recaptcha-verify-button").catch(() => null);
    if (!verify) return done("failed", round, "The audio challenge has no Verify button.");
    await press(page, verify);
    await sleep(2_500);

    if (await anchorChecked(anchor)) {
      return done("solved", round, `Solved the audio challenge in ${round} round(s).`);
    }
    refused = await blocked(challenge);
    if (refused) return done("failed", round, refused);
    // A wrong answer, or "Multiple correct solutions required": Google plays a new recording.
    lastError = String((await challenge.evaluate(ERROR_TEXT).catch(() => "")) || "");
    if (debug) console.log(`[captcha]   after Verify: ${lastError || "no message shown"}`);
    await challenge
      .waitForFunction(
        (old: string) =>
          ((document.querySelector("#audio-source") as HTMLAudioElement | null)?.src || "") !== old,
        { timeout: 5_000 },
        url,
      )
      .catch(() => {});
  }
  return done(
    "failed",
    maxRounds,
    `Audio challenge not solved after ${maxRounds} round(s).${
      lastError ? ` Last message: ${lastError}` : ""
    }`,
  );
}

/**
 * The audio challenge with the speech-to-text server from the environment, or null when the
 * audio fallback is off.
 */
export async function recaptchaAudio(
  page: Page,
  anchor: Frame,
  maxRounds: number,
): Promise<AudioResult | null> {
  const config = sttConfigFromEnv();
  if (audioMode() === "off" || !config) return null;
  return solveRecaptchaAudio(page, anchor, createSttClient(config), maxRounds);
}
