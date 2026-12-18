import type { ElementHandle, Frame, Page } from "puppeteer-core";
import { clickAt, parsePoint, parsePoints, toPage, type Box, type PuzzleResult } from "./puzzle.js";
import { decodePng } from "./pixels.js";
import { parseText, type AskVision } from "./vlm.js";

/**
 * Steps for widgets whose page structure is known, so less has to be guessed from a picture:
 * the hCaptcha checkbox and picture challenge, the GeeTest v3 slider and MTCaptcha. Page code is kept in strings so bundlers
 * cannot inject helpers that do not exist inside the page.
 */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const debug = process.env.CAPTCHA_DEBUG === "true" || process.env.CAPTCHA_DEBUG === "1";

// ── hCaptcha ─────────────────────────────────────────────────────────────────

const HCAPTCHA_STATE = `(() => {
  const token = [...document.querySelectorAll("[name='h-captcha-response']")].some((el) => el.value);
  if (token) return "token";
  const open = [...document.querySelectorAll("iframe[src*='hcaptcha.com'][src*='frame=challenge']")].some((f) => {
    const r = f.getBoundingClientRect();
    return r.height >= 100 && r.bottom > 0 && r.top < innerHeight && getComputedStyle(f).visibility !== "hidden";
  });
  return open ? "challenge" : "closed";
})()`;

export type HcaptchaStart = "token" | "challenge" | "none";

/**
 * Tick hCaptcha's checkbox (inside its own frame) and wait for the outcome: a token straight
 * away, or the picture challenge opening. "none" when there is no checkbox or nothing happened.
 */
export async function startHcaptcha(page: Page, waitMs = 10_000): Promise<HcaptchaStart> {
  const state = async () => (await page.evaluate(HCAPTCHA_STATE).catch(() => "closed")) as string;
  const now = await state();
  if (now === "token" || now === "challenge") return now;
  const frame = page.frames().find((f) => /hcaptcha\.com\/captcha\/.*frame=checkbox/.test(f.url()));
  const box = frame ? await frame.$("#checkbox").catch(() => null) : null;
  if (!box) return "none";
  await box.scrollIntoView().catch(() => undefined);
  const at = await box.boundingBox().catch(() => null);
  if (at) await hover(page, at.x + at.width / 2, at.y + at.height / 2);
  await box.click();
  for (const end = Date.now() + waitMs; Date.now() < end; ) {
    await sleep(500);
    const s = await state();
    if (s === "token" || s === "challenge") return s;
  }
  return "none";
}

// ── GeeTest v3 slider ────────────────────────────────────────────────────────

const GT3_STATE = `(() => {
  const holder = document.querySelector(".geetest_holder");
  if (!holder) return null;
  const v = document.querySelector("[name='geetest_validate']");
  if ((v && v.value) || /geetest_success/.test(holder.className)) return "done";
  // "Network failure · Retry": the check ended without an answer and must be started again.
  const tip = (document.querySelector(".geetest_radar_tip") || {}).innerText || "";
  if (/retry|network failure|error/i.test(tip) || /geetest_(error|network_fail)/.test(holder.className)) return "error";
  const shown = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  if (shown(document.querySelector(".geetest_canvas_bg")) && shown(document.querySelector(".geetest_slider_button"))) return "slider";
  return "idle";
})()`;

/**
 * Where the piece must go, from the widget's own canvases: the background with the hole and
 * without it. Returns the drag start (the slider button's center) and the distance in page pixels.
 */
const GT3_GAP = `(() => {
  const read = (sel) => { const c = document.querySelector(sel); try { return c && c.getContext("2d").getImageData(0, 0, c.width, c.height); } catch (e) { return null; } };
  const full = read(".geetest_canvas_fullbg"), bg = read(".geetest_canvas_bg"), slice = read(".geetest_canvas_slice");
  if (!full || !bg || !slice || full.width !== bg.width) return null;
  const W = full.width, H = full.height;
  const columns = (hit) => { const out = []; for (let x = 0; x < W; x++) { let n = 0; for (let y = 0; y < H; y++) if (hit((y * W + x) * 4)) n++; if (n > 5) out.push(x); } return out; };
  const hole = columns((i) => Math.abs(full.data[i] - bg.data[i]) + Math.abs(full.data[i + 1] - bg.data[i + 1]) + Math.abs(full.data[i + 2] - bg.data[i + 2]) > 60);
  const piece = columns((i) => slice.data[i + 3] > 50);
  if (!hole.length || !piece.length) return null;
  // The piece is drawn at the left; the hole is the changed area right of it, as wide as the piece.
  const holeLeft = hole.find((x) => x > piece[piece.length - 1]) ?? hole[0];
  const holeWidth = hole.filter((x) => x >= holeLeft).length;
  const pieceWidth = piece[piece.length - 1] - piece[0] + 1;
  if (Math.abs(holeWidth - pieceWidth) > 8) return null;
  const css = document.querySelector(".geetest_canvas_bg").getBoundingClientRect();
  const button = document.querySelector(".geetest_slider_button").getBoundingClientRect();
  return { x: button.left + button.width / 2, y: button.top + button.height / 2, distance: (holeLeft - piece[0]) * (css.width / W) };
})()`;

interface Gap {
  x: number;
  y: number;
  distance: number;
}

export async function geetestV3State(
  page: Page,
): Promise<"idle" | "slider" | "done" | "error" | null> {
  return (await page.evaluate(GT3_STATE).catch(() => null)) as
    | "idle"
    | "slider"
    | "done"
    | "error"
    | null;
}

/**
 * GeeTest v3: click "Click to verify", then drag the slider by the distance its canvases give.
 * GeeTest also judges how the drag moves; this is a plain, even drag, so a site that wants more
 * than that fails here and says so.
 */
export async function solveGeetestV3(page: Page, maxRounds: number): Promise<PuzzleResult> {
  const result = (
    status: PuzzleResult["status"],
    rounds: number,
    message: string,
  ): PuzzleResult => ({
    solved: status === "solved",
    status,
    rounds,
    message,
  });
  const waitFor = async (want: string[], ms: number) => {
    for (const end = Date.now() + ms; Date.now() < end; ) {
      const s = await geetestV3State(page);
      if (s && want.includes(s)) return s;
      await sleep(300);
    }
    return geetestV3State(page);
  };

  // GeeTest's own server failing ("Network failure · Retry") uses up the check: only a new page
  // load gets a new one, which is the caller's decision, not the solver's.
  const networkFailure = (rounds: number) =>
    result(
      "failed",
      rounds,
      'GeeTest showed "Network failure": its server ended this check. Reload the page for a new one, then solve again.',
    );

  let state = await geetestV3State(page);
  if (state === "done") return result("solved", 0, "GeeTest had already accepted this browser.");
  if (state === "error") return networkFailure(0);
  for (let round = 1; round <= maxRounds; round++) {
    if ((await geetestV3State(page)) === "idle") {
      const button = await page.$(".geetest_radar_btn, .geetest_btn");
      if (!button) return result("failed", round - 1, "GeeTest's start button was not found.");
      await button.click();
    }
    state = await waitFor(["slider", "done", "error"], 8_000);
    if (state === "done") return result("solved", round - 1, `Solved in ${round - 1} round(s).`);
    if (state === "error") return networkFailure(round - 1);
    // The pictures load after the panel opens: trust a reading only once it holds still.
    let gap: Gap | null = null;
    for (let last: Gap | null = null, end = Date.now() + 8_000; Date.now() < end; ) {
      await sleep(600);
      const now = (await page.evaluate(GT3_GAP).catch(() => null)) as Gap | null;
      if (now && last && Math.abs(now.distance - last.distance) < 1 && now.distance >= 5) {
        gap = now;
        break;
      }
      last = now;
    }
    if (!gap) return result("failed", round - 1, "GeeTest's pictures could not be read.");
    if (debug)
      console.log(`[captcha] geetest v3 round ${round}: dragging ${gap.distance.toFixed(0)}px`);
    await page.mouse.move(gap.x, gap.y);
    await page.mouse.down();
    await page.mouse.move(gap.x + gap.distance, gap.y, { steps: 25 });
    await sleep(300);
    await page.mouse.up();
    const after = await waitFor(["done", "error"], 4_000);
    if (after === "done") return result("solved", round, `Solved in ${round} round(s).`);
    if (after === "error") return networkFailure(round);
    // A miss shows a new picture after a moment.
    await sleep(2_000);
  }
  return result(
    "failed",
    maxRounds,
    `GeeTest did not accept the slider after ${maxRounds} round(s). The piece was placed by its own pictures, so it most likely judged the drag itself.`,
  );
}

const result = (status: PuzzleResult["status"], rounds: number, message: string): PuzzleResult => ({
  solved: status === "solved",
  status,
  rounds,
  message,
});

/** Visible part of an element (also inside a frame), in page pixels, or null. */
async function boxOf(el: ElementHandle | null): Promise<Box | null> {
  const box = el ? await el.boundingBox().catch(() => null) : null;
  return box && box.width >= 10 && box.height >= 10 ? box : null;
}

// ── hCaptcha picture challenge ───────────────────────────────────────────────

const XY = "Coordinates go from 0 to 1000, measured from the top left of the picture.";

const isHcaptchaChallenge = (f: Frame) => /hcaptcha\.com\/captcha\/.*frame=challenge/.test(f.url());

/** hCaptcha's own token: set once a challenge is passed. */
const HCAPTCHA_TOKEN = `[...document.querySelectorAll("[name='h-captcha-response']")].some((el) => el.value)`;

/** The open challenge: its frame, the instruction it shows, and where its picture is. */
async function hcaptchaChallenge(
  page: Page,
): Promise<{ frame: Frame; prompt: string; picture: Box } | null> {
  for (const frame of page.frames().filter(isHcaptchaChallenge)) {
    const holder = await boxOf(await frame.frameElement().catch(() => null));
    if (!holder || holder.height < 100) continue;
    const prompt = (await frame
      .evaluate(`(document.querySelector("#prompt-question, .prompt-text") || {}).innerText || ""`)
      .catch(() => "")) as string;
    // The picture is drawn on a canvas below the instruction (older versions: a grid of images).
    const header = await boxOf(await frame.$(".challenge-header"));
    const area =
      (await boxOf(await frame.$(".challenge-view canvas"))) ??
      (await boxOf(await frame.$(".challenge-view, .task-grid")));
    if (!prompt.trim() || !area) continue;
    const top = header ? Math.max(area.y, header.y + header.height) : area.y;
    const picture = { x: area.x, y: top, width: area.width, height: area.y + area.height - top };
    if (picture.height < 80) continue;
    return { frame, prompt: prompt.trim().replace(/\s+/g, " "), picture };
  }
  return null;
}

/**
 * Rest the pointer on a spot before pressing there. A press that comes with the pointer's
 * first move into another site's frame can land at the wrong place inside it.
 */
async function hover(page: Page, x: number, y: number): Promise<void> {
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
async function steadyShot(page: Page, box: () => Promise<Box | null>): Promise<string | null> {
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

/**
 * hCaptcha's picture challenge, after the checkbox. The instruction is read from the frame, so
 * the model only has to find things in the picture: for "drag the matching piece into the gap",
 * the gap and the piece that fits it; for anything else, the things to click. Then the frame's
 * own button (Next / Verify / Skip) is pressed, and the next picture is answered the same way.
 * Returns null when no challenge of this shape is open, so the caller can try the generic solver.
 */
export async function solveHcaptchaChallenge(
  page: Page,
  ask: AskVision,
  maxRounds: number,
): Promise<PuzzleResult | null> {
  const token = async () => Boolean(await page.evaluate(HCAPTCHA_TOKEN).catch(() => false));
  if (await token()) return result("solved", 0, "hCaptcha had already accepted this browser.");
  if (!(await hcaptchaChallenge(page))) return null;

  for (let round = 1; round <= maxRounds; round++) {
    const open = await hcaptchaChallenge(page);
    if (!open) {
      return (await token())
        ? result("solved", round - 1, `Solved in ${round - 1} round(s).`)
        : result("failed", round - 1, "The hCaptcha challenge closed without a token.");
    }
    const { frame, prompt, picture } = open;
    // The challenge opens before its picture is drawn, and after an answer the next one fades in.
    const image = await steadyShot(
      page,
      async () => (await hcaptchaChallenge(page))?.picture ?? null,
    );
    if (!image) return result("failed", round - 1, "hCaptcha's picture did not load.");
    const askAbout = async (shot: string, question: string) => {
      const reply = await ask(question, shot, { maxTokens: 120 });
      if (debug)
        console.log(`[captcha]   hcaptcha: ${question.slice(0, 50)}... -> ${reply.slice(0, 100)}`);
      return reply;
    };
    if (debug) console.log(`[captcha] hcaptcha round ${round}: "${prompt}"`);

    if (/\b(drag|gap|piece)\b/i.test(prompt)) {
      // "Drag the matching piece into the gap", "Drag each character to its matching character":
      // the instruction says what goes where, so the model is asked for each end separately,
      // and for "each" or "all" again after every drag until nothing is left to move.
      const several = /\b(each|every|all)\b/i.test(prompt);
      let picture_ = image;
      let moved = 0;
      for (let drag = 0; drag < (several ? 5 : 1); drag++) {
        if (drag > 0) {
          await sleep(800);
          const next = await steadyShot(
            page,
            async () => (await hcaptchaChallenge(page))?.picture ?? null,
          );
          if (!next) break;
          picture_ = next;
        }
        const piece = parsePoint(
          await askAbout(
            picture_,
            `The instruction is: "${prompt}". Point to the center of the one thing that must be dragged ` +
              `(for a missing piece, the loose piece that completes the picture)` +
              (several
                ? `; only one that is still beside the picture, or reply none if none is left`
                : "") +
              `. Reply with only x,y. ${XY}`,
          ),
        );
        if (!piece) break;
        const gap = parsePoint(
          await askAbout(
            picture_,
            `The instruction is: "${prompt}". The thing at ${piece[0]},${piece[1]} is being dragged. ` +
              `Point to the center of the place it must go (for a missing piece, the empty gap in the picture). ` +
              `Reply with only x,y. ${XY}`,
          ),
        );
        if (!gap) break;
        const [fx, fy] = toPage(piece, picture);
        const [tx, ty] = toPage(gap, picture);
        await hover(page, fx, fy);
        await page.mouse.down();
        await page.mouse.move(tx, ty, { steps: 25 });
        await sleep(200);
        await page.mouse.up();
        moved++;
      }
      if (!moved)
        return result("failed", round - 1, "The model could not find what to drag or where to.");
    } else {
      const points = parsePoints(
        await askAbout(
          image,
          `The instruction is: "${prompt}". Find each thing it asks for in this picture. ` +
            `Reply with only the center points to click, in the order asked, as x,y; x,y. ${XY}`,
        ),
      );
      if (!points.length) return result("failed", round - 1, "The model found nothing to click.");
      for (const point of points) {
        const [x, y] = toPage(point, picture);
        await hover(page, x, y);
        await clickAt(page, x, y);
        await sleep(250);
      }
    }

    await sleep(600);
    const button = await frame.$(".button-submit");
    if (button) await button.click().catch(() => undefined);
    for (const end = Date.now() + 5_000; Date.now() < end; ) {
      await sleep(500);
      if (await token()) return result("solved", round, `Solved in ${round} round(s).`);
    }
  }
  return result(
    "failed",
    maxRounds,
    `hCaptcha did not accept the answers after ${maxRounds} round(s).`,
  );
}

// ── MTCaptcha ────────────────────────────────────────────────────────────────

const MTCAPTCHA_TOKEN = `[...document.querySelectorAll(".mtcaptcha-verifiedtoken, [name='mtcaptcha-verifiedtoken']")].some((el) => el.value)`;
const MT_PROMPT =
  "This image is a CAPTCHA. Read the characters exactly as shown, keeping upper and lower case. " +
  "Reply with only the characters, with no spaces, quotes or explanation.";

/** A short fingerprint of the picture MTCaptcha is showing (it is a data URL in the background). */
const MT_IMAGE_SOURCE = `(() => {
  const el = document.querySelector("[id^='mtcap-image']");
  const url = el ? getComputedStyle(el).backgroundImage : "";
  return url.length > 40 ? url.length + ":" + url.slice(-60) : "";
})()`;

/** MTCaptcha's frame, when one with a picture and an answer box is on the page. */
export async function mtcaptchaFrame(page: Page): Promise<Frame | null> {
  for (const frame of page.frames().filter((f) => /mtcaptcha\.com\//.test(f.url()))) {
    if (
      (await boxOf(await frame.$("[id^='mtcap-image']"))) &&
      (await frame.$("[id^='mtcap-inputtext']"))
    )
      return frame;
  }
  return null;
}

/**
 * MTCaptcha: a picture of characters and an answer box in its own frame. It checks the answer by
 * itself once it is typed and fills its token on the page; a wrong answer brings a new picture.
 */
export async function solveMtcaptcha(
  page: Page,
  ask: AskVision,
  maxRounds: number,
): Promise<PuzzleResult> {
  const token = async () => Boolean(await page.evaluate(MTCAPTCHA_TOKEN).catch(() => false));
  if (await token()) return result("solved", 0, "MTCaptcha had already accepted this browser.");
  let last = "";
  for (let round = 1; round <= maxRounds; round++) {
    const frame = await mtcaptchaFrame(page);
    const image = await frame?.$("[id^='mtcap-image']");
    const input = await frame?.$("[id^='mtcap-inputtext']");
    if (!frame || !image || !input) {
      return result("failed", round - 1, "MTCaptcha's picture was not found.");
    }
    // It shows a blank placeholder first, and a new picture a moment after a wrong answer:
    // wait until the picture is new and has stayed the same for a second.
    const source = async () =>
      ((await frame.evaluate(MT_IMAGE_SOURCE).catch(() => "")) as string) || "";
    let current = await source();
    for (let since = Date.now(), end = Date.now() + 10_000; Date.now() < end; ) {
      await sleep(300);
      const now = await source();
      if (now !== current) {
        current = now;
        since = Date.now();
      } else if (now && now !== last && Date.now() - since >= 1_000) break;
    }
    last = current;
    const picture = (await image.screenshot({ encoding: "base64" })) as string;
    const answer = parseText(await ask(MT_PROMPT, picture));
    if (debug) console.log(`[captcha] mtcaptcha round ${round}: model read "${answer}"`);
    if (!answer) continue;
    await input.click({ clickCount: 3 });
    await input.type(answer, { delay: 40 });
    // It checks on its own once enough characters are in; Enter covers versions that wait.
    await sleep(800);
    if (!(await token())) await input.press("Enter").catch(() => undefined);
    for (const end = Date.now() + 4_000; Date.now() < end; ) {
      if (await token()) return result("solved", round, `Solved in ${round} round(s).`);
      await sleep(400);
    }
    if (debug) {
      const said = await frame
        .evaluate(`(document.querySelector("[id^='mtcap-msg-']") || {}).innerText`)
        .catch(() => "");
      console.log(`[captcha]   mtcaptcha says: ${String(said).slice(0, 80)}`);
    }
  }
  return result(
    "failed",
    maxRounds,
    `MTCaptcha did not accept the model's reading after ${maxRounds} round(s).`,
  );
}

// ── Cloudflare Turnstile ─────────────────────────────────────────────────────

const TURNSTILE_TOKEN = `(() => {
  const f = document.querySelector("[name='cf-turnstile-response']");
  return !!(f && f.value);
})()`;

/**
 * Turnstile has no picture to read: it checks the browser. When it asks for a click ("Verify
 * you are human") this presses the box once, like a person would, and waits for Cloudflare's
 * answer. Nothing hides that the browser is automated, so Cloudflare still decides: it passes
 * with test keys and on sites that let the browser in, and fails where Cloudflare says no.
 */
export async function clickTurnstile(page: Page, waitMs = 12_000): Promise<PuzzleResult> {
  const token = async () => Boolean(await page.evaluate(TURNSTILE_TOKEN).catch(() => false));
  const frame = () =>
    page.frames().find((f) => /challenges\.cloudflare\.com\/.*turnstile/.test(f.url()));
  // The widget may pass on its own, or show the box only after "Verifying…".
  for (const end = Date.now() + 5_000; Date.now() < end; await sleep(500)) {
    if (await token()) return result("solved", 0, "Turnstile passed without a click.");
  }
  const el = await frame()
    ?.frameElement()
    .catch(() => null);
  const box = await boxOf(el ?? null);
  if (!box) return result("failed", 0, "The Turnstile widget is not visible on the page.");
  // The box sits at the widget's left edge, vertically centred.
  const x = box.x + Math.min(30, box.width / 2);
  const y = box.y + box.height / 2;
  await hover(page, x, y);
  await page.mouse.click(x, y);
  for (const end = Date.now() + waitMs; Date.now() < end; await sleep(500)) {
    if (await token()) return result("solved", 1, "Turnstile accepted the click.");
  }
  return result("failed", 1, "Cloudflare did not pass this browser after the click. Do not retry.");
}
