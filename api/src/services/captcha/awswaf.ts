import type { Page } from "puppeteer-core";
import {
  clickAt,
  isDomainAllowed,
  parsePoints,
  toPage,
  type Box,
  type PuzzleResult,
} from "./puzzle.js";
import { parseText, type AskVision } from "./vlm.js";
import { debug, hover, NOT_ALLOWED, result, sleep, steadyShot, XY } from "./look.js";

/**
 * AWS WAF CAPTCHA (Amazon's `awswaf` captcha). It is drawn on the page itself, either by the
 * interstitial AWS WAF sends ("Let's confirm you are human", a Begin button) or by a site calling
 * AwsWafCaptcha.renderCaptcha. The puzzle shows an instruction, a picture and a Confirm button:
 * "Choose all the beds" over a grid of pictures, or "How many ..." with an answer box.
 *
 * The instruction is read from the page; the model only finds what it names in the picture or
 * counts it. Like the other puzzles it runs only on CAPTCHA_PUZZLE_DOMAINS: the widget is a
 * site's bot wall, so getting past it is for sites the operator owns or may automate.
 * The audio puzzle is not answered. Page code is kept in strings so bundlers cannot inject helpers.
 */

const LOOK = `(() => {
  const all = (root, out = []) => {
    for (const el of root.querySelectorAll("*")) { out.push(el); if (el.shadowRoot) all(el.shadowRoot, out); }
    return out;
  };
  const shown = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none" && r.bottom > 0 && r.top < innerHeight; };
  const fromAws = [...document.scripts].some((s) => /awswaf\\.com/.test(s.src)) || !!window.AwsWafCaptcha;
  if (!fromAws) return null;
  const roots = all(document).filter((el) => (el.id === "captcha-container" || /^awswaf/i.test(el.tagName)
    || /awswaf|aws-waf/i.test(el.id + " " + el.className)) && shown(el));
  const root = roots[0];
  if (!root) return null;
  const inside = [root, ...all(root), ...(root.shadowRoot ? all(root.shadowRoot) : [])].filter(shown);
  const text = (el) => (el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim();
  const center = (el) => { const r = el.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; };
  const box = (el) => { const r = el.getBoundingClientRect(); return { x: r.left, y: r.top, width: r.width, height: r.height }; };
  const buttons = inside.filter((el) => el.tagName === "BUTTON" || el.getAttribute("role") === "button" || el.type === "submit");
  const button = (re) => buttons.find((b) => re.test(text(b) || b.getAttribute("aria-label") || b.value || ""));
  const begin = button(/^(begin|start)$/i);
  const confirm = button(/^(confirm|submit|verify|next)$/i);
  const prompt = inside.filter((el) => el.children.length <= 2 && /\\b(choose|select|pick|click|how many|count)\\b/i.test(text(el)) && text(el).length < 160)
    .map(text).sort((a, b) => a.length - b.length)[0] || "";
  const pictures = inside.filter((el) => (el.tagName === "CANVAS" || el.tagName === "IMG") && el.getBoundingClientRect().width >= 150)
    .sort((a, b) => b.getBoundingClientRect().width * b.getBoundingClientRect().height - a.getBoundingClientRect().width * a.getBoundingClientRect().height);
  // A grid of separate pictures: the box around all of them.
  let picture = null;
  if (pictures[0]) picture = box(pictures[0]);
  else {
    const tiles = inside.filter((el) => (el.tagName === "CANVAS" || el.tagName === "IMG") && el.getBoundingClientRect().width >= 40);
    if (tiles.length >= 4) {
      const rs = tiles.map((t) => t.getBoundingClientRect());
      const l = Math.min(...rs.map((r) => r.left)), t = Math.min(...rs.map((r) => r.top));
      picture = { x: l, y: t, width: Math.max(...rs.map((r) => r.right)) - l, height: Math.max(...rs.map((r) => r.bottom)) - t };
    }
  }
  const input = inside.find((el) => el.tagName === "INPUT" && /^(text|number|tel|)$/.test(el.type));
  const audio = !picture && (inside.some((el) => el.tagName === "AUDIO") || /\\b(audio|listen)\\b/i.test(text(root)));
  if (input) input.setAttribute("data-steel-awswaf", "answer");
  return {
    state: begin && !picture ? "start" : picture ? "puzzle" : audio ? "audio" : "other",
    prompt, picture, input: !!input,
    begin: begin ? center(begin) : null,
    confirm: confirm ? center(confirm) : null,
  };
})()`;

interface Look {
  state: "start" | "puzzle" | "audio" | "other";
  prompt: string;
  picture: Box | null;
  input: boolean;
  begin: [number, number] | null;
  confirm: [number, number] | null;
}

/** The AWS WAF CAPTCHA on the page, or null when there is none. */
export async function awsWafLook(page: Page): Promise<Look | null> {
  return (await page.evaluate(LOOK).catch(() => null)) as Look | null;
}

/** AWS WAF keeps its token in the aws-waf-token cookie; a new value means a puzzle was passed. */
async function wafToken(page: Page): Promise<string> {
  const cookies = await page.cookies().catch(() => []);
  return cookies.find((c) => c.name === "aws-waf-token")?.value ?? "";
}

/** Grid ("choose all the ...") or count ("how many ...") rounds until a new token or the widget goes. */
export async function solveAwsWaf(
  page: Page,
  ask: AskVision,
  options: { maxRounds: number; domains: string[] },
): Promise<PuzzleResult> {
  if (!isDomainAllowed(page.url(), options.domains)) return result("not_allowed", 0, NOT_ALLOWED);
  const before = await wafToken(page);
  const passed = async () => {
    const token = await wafToken(page);
    return (token && token !== before) || !(await awsWafLook(page));
  };

  for (let round = 1; round <= options.maxRounds; round++) {
    let look = await awsWafLook(page);
    if (!look) {
      return round > 1
        ? result("solved", round - 1, `Solved in ${round - 1} round(s).`)
        : result("failed", 0, "The AWS WAF CAPTCHA disappeared.");
    }
    if (look.state === "start" && look.begin) {
      // The interstitial's title screen: Begin opens the puzzle.
      await hover(page, look.begin[0], look.begin[1]);
      await clickAt(page, look.begin[0], look.begin[1]);
      for (const end = Date.now() + 8_000; Date.now() < end && look?.state === "start"; ) {
        await sleep(500);
        look = await awsWafLook(page);
      }
      if (!look) return result("failed", round - 1, "The AWS WAF CAPTCHA closed after Begin.");
    }
    if (look.state === "audio") {
      return result(
        "unsupported",
        round - 1,
        "AWS WAF is showing its audio puzzle, which is not answered. Switch it to the picture puzzle and solve again.",
      );
    }
    if (look.state !== "puzzle" || !look.picture || !look.prompt) {
      return result(
        "failed",
        round - 1,
        "The AWS WAF puzzle's instruction or picture was not found.",
      );
    }
    const image = await steadyShot(page, async () => (await awsWafLook(page))?.picture ?? null);
    if (!image) return result("failed", round - 1, "The AWS WAF picture did not load.");
    const { prompt, picture } = look;
    if (debug) console.log(`[captcha] aws waf round ${round}: "${prompt}"`);

    if (/\b(how many|count)\b/i.test(prompt) && look.input) {
      const answer = parseText(
        await ask(
          `The instruction is: "${prompt}". Count them in this picture. Reply with only the number.`,
          image,
        ),
      ).replace(/\D/g, "");
      if (!answer) return result("failed", round - 1, "The model could not count the objects.");
      const box = await page.$('[data-steel-awswaf="answer"]');
      if (!box) return result("failed", round - 1, "The answer box disappeared.");
      await box.click({ clickCount: 3 });
      await box.type(answer, { delay: 40 });
    } else {
      const points = parsePoints(
        await ask(
          `The instruction is: "${prompt}". The picture is a grid of smaller pictures. ` +
            `Point to the center of every small picture that matches. Reply with only x,y; x,y, or none. ${XY}`,
          image,
          { maxTokens: 160 },
        ),
      );
      for (const point of points) {
        const [x, y] = toPage(point, picture);
        await hover(page, x, y);
        await clickAt(page, x, y);
        await sleep(250);
      }
    }

    const confirm = (await awsWafLook(page))?.confirm;
    if (confirm) {
      await hover(page, confirm[0], confirm[1]);
      await clickAt(page, confirm[0], confirm[1]);
    }
    for (const end = Date.now() + 5_000; Date.now() < end; ) {
      await sleep(500);
      if (await passed()) return result("solved", round, `Solved in ${round} round(s).`);
    }
  }
  return result(
    "failed",
    options.maxRounds,
    `AWS WAF did not accept the answers after ${options.maxRounds} round(s).`,
  );
}
