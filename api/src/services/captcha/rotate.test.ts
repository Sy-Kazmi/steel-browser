import puppeteer, { type Browser, type HTTPRequest, type Page } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clicksFor, coarseAngles, fineAngles, normalise, rotateWidget, solveRotate } from "./rotate.js";
import { solveCaptcha } from "./solver.js";
import type { AskVision } from "./vlm.js";

describe("rotate CAPTCHA arithmetic", () => {
  it("normalises angles to 0..359", () => {
    expect(normalise(-90)).toBe(270);
    expect(normalise(720)).toBe(0);
    expect(normalise(361)).toBe(1);
  });

  it("offers 12 turns 30 degrees apart, then the widget's steps around the pick", () => {
    expect(coarseAngles()).toEqual([0, 30, 60, 90, 120, 150, 180, 210, 240, 270, 300, 330]);
    expect(fineAngles(0, 15)).toEqual([345, 0, 15]);
    expect(fineAngles(120, 10)).toEqual([100, 110, 120, 130, 140]);
    expect(fineAngles(90, 30)).toEqual([]); // no finer step than the first grid
  });

  it("turns the shorter way with the right button", () => {
    expect(clicksFor(90, 15)).toEqual({ button: "right", clicks: 6 });
    expect(clicksFor(300, 15)).toEqual({ button: "left", clicks: 4 });
    expect(clicksFor(0, 15)).toEqual({ button: "right", clicks: 0 });
  });

  it("swaps buttons when the right one turns anticlockwise", () => {
    expect(clicksFor(90, -15)).toEqual({ button: "left", clicks: 6 });
    expect(clicksFor(300, -15)).toEqual({ button: "right", clicks: 4 });
  });
});

// A stand-in for 2captcha's rotate demo: a picture turned the wrong way, "Rotate right/left"
// buttons (visually hidden labels) that turn it 15 degrees, and Check, which passes when the
// picture stands upright.
const START = 135; // the picture starts turned 135 degrees clockwise from upright
const site = `<!doctype html><body style="margin:20px">
<form>
  <div style="display:flex;align-items:center">
    <button type="button" id="r" style="width:40px;height:40px"><span style="position:absolute;width:1px;height:1px;overflow:hidden">Rotate right</span></button>
    <div style="width:118px;height:118px;overflow:hidden;margin:0 16px"><canvas id="pic" width="118" height="118" style="transform:rotate(0deg)"></canvas></div>
    <button type="button" id="l" style="width:40px;height:40px"><span style="position:absolute;width:1px;height:1px;overflow:hidden">Rotate left</span></button>
  </div>
  <button type="submit" id="check">Check</button> <button type="button">Reset</button>
  <p id="msg"></p>
</form>
<script>
  // An upward arrow, drawn already turned START degrees.
  const g = document.getElementById("pic").getContext("2d");
  g.fillStyle = "#fff"; g.fillRect(0, 0, 118, 118);
  g.translate(59, 59); g.rotate(${START} * Math.PI / 180);
  g.fillStyle = "#222"; g.beginPath(); g.moveTo(0, -45); g.lineTo(30, 0); g.lineTo(10, 0); g.lineTo(10, 45); g.lineTo(-10, 45); g.lineTo(-10, 0); g.lineTo(-30, 0); g.closePath(); g.fill();
  let turn = 0;
  const pic = document.getElementById("pic");
  const set = () => { pic.style.transform = "rotate(" + turn + "deg)"; };
  document.getElementById("r").onclick = () => { turn += 15; set(); };
  document.getElementById("l").onclick = () => { turn -= 15; set(); };
  document.querySelector("form").onsubmit = (e) => {
    e.preventDefault();
    const off = (((${START} + turn) % 360) + 360) % 360;
    document.getElementById("msg").textContent = off === 0 ? "Captcha is passed successfully!" : "Captcha is wrong, try again";
  };
</script>`;

const chrome = process.env.CHROME_EXECUTABLE_PATH;

describe.skipIf(!chrome)("rotate CAPTCHA", () => {
  let browser: Browser;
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
  /**
   * The model, answering from the angles it is shown: after the measuring click the picture sits
   * at START + 15, so the upright turn is 360 - (START + 15) = 210. It picks that turn in either
   * grid (the prompt's order is coarseAngles, then fineAngles around the pick with a 15 step).
   */
  const model = (want = 210): AskVision => {
    let n = 0;
    return async () => {
      const angles = n++ === 0 ? coarseAngles() : fineAngles(Math.round(want / 30) * 30, 15);
      return String(angles.indexOf(want) + 1);
    };
  };

  beforeAll(async () => {
    browser = await puppeteer.launch({ executablePath: chrome, headless: true, args: ["--no-sandbox"] });
  });
  afterAll(async () => {
    await browser?.close();
  });

  it("finds the picture, its turn buttons and the check button", async () => {
    const widget = await rotateWidget(await open());
    expect(widget).not.toBeNull();
    expect(widget!.left && widget!.right && widget!.check).toBeTruthy();
    expect(widget!.angle).toBe(0);
  });

  it("turns the picture upright and passes the check", async () => {
    const page = await open();
    const result = await solveRotate(page, model(), 2);
    expect(result).toMatchObject({ solved: true, status: "solved", rounds: 1 });
    expect(await page.$eval("#msg", (el) => el.textContent)).toBe("Captcha is passed successfully!");
  });

  it("is reached through solveCaptcha on an approved domain", async () => {
    const page = await open();
    const result = await solveCaptcha(page, model(), { maxRounds: 2, submit: false, puzzleDomains: ["site.example"] });
    expect(result).toMatchObject({ kind: "puzzle", solved: true });
  });

  it("fails after maxRounds when the model keeps picking a wrong turn", async () => {
    const page = await open();
    const result = await solveRotate(page, async () => "1", 2);
    expect(result).toMatchObject({ solved: false, status: "failed" });
  });
});
