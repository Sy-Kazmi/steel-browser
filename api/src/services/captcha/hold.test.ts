import puppeteer, { type Browser, type HTTPRequest, type Page } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pressAndHold } from "./hold.js";

// A stand-in for HUMAN's "Press & Hold" block page. A hold of HOLD_MS closes the check;
// letting go early resets it. "refuse" never closes. Nothing leaves the machine.
const blockPage = (mode: "pass" | "refuse", markup: "px" | "words") =>
  `<!doctype html><body style="margin:40px">
  <h1>Before we continue...</h1>
  ${
    markup === "px"
      ? `<div id="px-captcha" style="width:310px;height:50px;background:#eee"></div>`
      : `<p>Press &amp; Hold to confirm you are a human (and not a bot).</p><div id="hold" role="button" style="width:310px;height:50px;background:#eee">Press &amp; Hold</div>`
  }
  <script>
    const HOLD_MS = 1500;
    const el = document.querySelector("#px-captcha, #hold");
    window.downs = 0; window.moves = 0; let timer = null;
    el.addEventListener("mousedown", () => {
      window.downs++;
      if (${JSON.stringify("MODE")} === "refuse") return;
      timer = setTimeout(() => { document.body.innerHTML = "<p>Thanks</p>"; }, HOLD_MS);
    });
    document.addEventListener("mouseup", () => clearTimeout(timer));
    el.addEventListener("mousemove", (e) => { if (e.buttons) window.moves++; });
  </script></body>`.replaceAll('"MODE"', JSON.stringify(mode));

const chrome = process.env.CHROME_EXECUTABLE_PATH;

describe.skipIf(!chrome)("press and hold", () => {
  let browser: Browser;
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
  const serve = async (body: string): Promise<Page> => {
    const page = await browser.newPage();
    await page.setViewport({ width: 1000, height: 800 });
    await page.setRequestInterception(true);
    page.on("request", (req: HTTPRequest) =>
      req.url().startsWith("https://mine.test/")
        ? req.respond({ contentType: "text/html", body })
        : req.abort(),
    );
    await page.goto("https://mine.test/", { waitUntil: "load" });
    return page;
  };

  it("holds HUMAN's box steadily until the check closes", async () => {
    const page = await serve(blockPage("pass", "px"));
    const result = await pressAndHold(page, {
      domains: ["mine.test"],
      holdMs: 5000,
      settleMs: 1000,
    });
    expect(result).toMatchObject({ solved: true, status: "solved", rounds: 1 });
  });

  it("finds a button that only says press and hold", async () => {
    const page = await serve(blockPage("pass", "words"));
    const result = await pressAndHold(page, {
      domains: ["mine.test"],
      holdMs: 5000,
      settleMs: 1000,
    });
    expect(result).toMatchObject({ solved: true, status: "solved" });
  });

  it("presses once without moving and says not to retry when refused", async () => {
    const page = await serve(blockPage("refuse", "px"));
    const result = await pressAndHold(page, {
      domains: ["mine.test"],
      holdMs: 1200,
      settleMs: 500,
    });
    expect(result).toMatchObject({ solved: false, status: "failed", rounds: 1 });
    expect(result.message).toMatch(/Do not retry/);
    expect(await page.evaluate("[window.downs, window.moves]")).toEqual([1, 0]);
  });

  it("does nothing on a domain that is not approved", async () => {
    const page = await serve(blockPage("pass", "px"));
    const result = await pressAndHold(page, { domains: ["other.test"] });
    expect(result.status).toBe("not_allowed");
    expect(await page.evaluate("window.downs")).toBe(0);
  });
});
