import puppeteer, { type Browser, type HTTPRequest, type Page } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { leminWidget, solveLemin } from "./lemin.js";
import { detectCaptcha, solveCaptcha } from "./solver.js";
import type { AskVision } from "./vlm.js";

// A stand-in for Lemin's cropped CAPTCHA: its container and answer fields, a picture with a gap,
// and a loose piece that is dragged into it. Dropping it on the gap fills lemin_answer.
const GAP = [200, 70]; // the gap's center, in the picture
const PIECE = [40, 160]; // the loose piece's center
const site = `<!doctype html><body style="margin:20px">
<form action="/login" method="post">
  <input name="user">
  <div id="lemin-cropped-captcha" style="position:relative;width:300px;height:200px">
    <canvas width="300" height="200" style="position:absolute;left:0;top:0"></canvas>
    <div id="piece" style="position:absolute;left:${PIECE[0]! - 20}px;top:${
      PIECE[1]! - 20
    }px;width:40px;height:40px;background:#c33"></div>
  </div>
  <input type="hidden" name="lemin_challenge_id" value="c1">
  <input type="hidden" name="lemin_answer" value="">
  <button type="submit">Log in</button>
</form>
<script>
  document.querySelector("form").addEventListener("submit", (e) => { e.preventDefault(); window.sent = true; });
  const g = document.querySelector("canvas").getContext("2d");
  for (let x = 0; x < 300; x += 10) for (let y = 0; y < 200; y += 10) {
    g.fillStyle = "rgb(" + ((x * 7 + y * 3) % 200 + 40) + "," + ((x * 2 + y * 5) % 200 + 40) + ",120)";
    g.fillRect(x, y, 10, 10);
  }
  g.fillStyle = "#111"; g.fillRect(${GAP[0]! - 20}, ${GAP[1]! - 20}, 40, 40);
  const piece = document.getElementById("piece");
  let from = null;
  piece.addEventListener("mousedown", (e) => { from = [e.clientX, e.clientY, piece.offsetLeft, piece.offsetTop]; });
  document.addEventListener("mousemove", (e) => {
    if (!from) return;
    piece.style.left = from[2] + e.clientX - from[0] + "px"; piece.style.top = from[3] + e.clientY - from[1] + "px";
  });
  document.addEventListener("mouseup", () => {
    if (!from) return; from = null;
    const [x, y] = [piece.offsetLeft + 20, piece.offsetTop + 20];
    if (Math.hypot(x - ${GAP[0]}, y - ${
      GAP[1]
    }) <= 6) document.querySelector("[name=lemin_answer]").value = "answer-" + x + "-" + y;
  });
</script></body>`;

const chrome = process.env.CHROME_EXECUTABLE_PATH;

describe.skipIf(!chrome)("Lemin cropped CAPTCHA", () => {
  let browser: Browser;
  // Served as https://site.example/; requests are answered here, nothing leaves the machine.
  const open = async (): Promise<Page> => {
    const page = await browser.newPage();
    await page.setViewport({ width: 1000, height: 800 });
    await page.setRequestInterception(true);
    page.on("request", (req: HTTPRequest) =>
      req.url().startsWith("https://site.example/")
        ? req.respond({ contentType: "text/html", body: site })
        : req.abort(),
    );
    await page.goto("https://site.example/", { waitUntil: "load" });
    return page;
  };
  /** The model: the piece first, then the gap, in thousandths of the 300x200 widget. */
  const model = (gap = GAP): AskVision => {
    let n = 0;
    return async () => {
      const [x, y] = n++ % 2 === 0 ? PIECE : gap;
      return `${Math.round((x! / 300) * 1000)},${Math.round((y! / 200) * 1000)}`;
    };
  };

  beforeAll(async () => {
    browser = await puppeteer.launch({
      executablePath: chrome,
      headless: true,
      args: ["--no-sandbox"],
    });
  });
  afterAll(async () => {
    await browser?.close();
  });

  it("finds the widget and is detected as a puzzle", async () => {
    const page = await open();
    expect(await leminWidget(page)).toMatchObject({ width: 300, height: 200 });
    expect(await detectCaptcha(page)).toBe("puzzle");
  });

  it("drags the piece to the gap the model shows, and does not send the form", async () => {
    const page = await open();
    const result = await solveLemin(page, model(), 2);
    expect(result).toMatchObject({ solved: true, status: "solved", rounds: 1 });
    expect(await page.evaluate("document.querySelector('[name=lemin_answer]').value")).toMatch(
      /^answer-/,
    );
    expect(await page.evaluate("window.sent")).toBeUndefined();
  });

  it("fails with a message when the model misplaces the piece", async () => {
    const result = await solveLemin(await open(), model([100, 150]), 1);
    expect(result).toMatchObject({ solved: false, status: "failed", rounds: 1 });
    expect(result.message).toMatch(/did not accept/);
  });

  it("is reached through solveCaptcha on an approved domain", async () => {
    const result = await solveCaptcha(await open(), model(), {
      maxRounds: 2,
      submit: false,
      puzzleDomains: ["site.example"],
    });
    expect(result).toMatchObject({ kind: "puzzle", solved: true });
  });
});
