import type { Page } from "puppeteer-core";
import type { PuzzleResult } from "./puzzle.js";

/**
 * Steps for widgets whose page structure is known, so nothing has to be guessed from a picture:
 * the hCaptcha checkbox and the GeeTest v3 slider. Page code is kept in strings so bundlers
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
