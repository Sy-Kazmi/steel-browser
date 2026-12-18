import puppeteer, { type Browser, type HTTPRequest, type Page } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { detectCaptcha } from "./solver.js";
import { solveYandex } from "./yandex.js";

// Stand-ins for SmartCaptcha's two frames, served from Yandex's domain by request interception;
// nothing leaves the machine. Ticking the checkbox either fills smart-token or opens the challenge.
// The challenge shows a 60px strip of outlines above a 300x300 picture; the two objects sit at
// 100,100 and 200,200 in the picture and must be clicked in that order.
const Y = "https://smartcaptcha.yandexcloud.net";
const site = (onTick: "token" | "challenge") => `<!doctype html><body style="margin:0">
  <iframe src="${Y}/checkbox?sitekey=x" style="position:absolute;left:20px;top:20px;width:300px;height:100px;border:0"></iframe>
  <iframe id="adv" src="${Y}/advanced?sitekey=x" style="position:absolute;left:20px;top:140px;width:320px;height:420px;border:0;visibility:hidden"></iframe>
  <input type="hidden" name="smart-token" value="">
  <script>
    addEventListener("message", (e) => {
      if (e.data === "ticked" && ${JSON.stringify(
        onTick,
      )} === "challenge") document.getElementById("adv").style.visibility = "visible";
      else document.querySelector("[name=smart-token]").value = "dD0x";
    });
  </script></body>`;
const checkbox = `<!doctype html><body style="margin:0">
  <input type="button" class="CheckboxCaptcha-Button" style="width:40px;height:40px" onclick="parent.postMessage('ticked', '*')"></body>`;
const challenge = (slider: boolean) => `<!doctype html><body style="margin:0">
  <div class="AdvancedCaptcha-View" style="width:300px">
    <div style="height:60px;background:#eee">outlines</div>
    <div class="AdvancedCaptcha-ImageWrapper"><canvas width="300" height="300" style="display:block"></canvas></div>
  </div>
  ${slider ? '<div class="CaptchaSlider" style="width:300px;height:30px"></div>' : ""}
  <button data-testid="submit" style="width:80px;height:30px">Submit</button>
  <script>
    const cv = document.querySelector("canvas"), g = cv.getContext("2d");
    for (let x = 0; x < 300; x += 20) for (let y = 0; y < 300; y += 20) {
      g.fillStyle = "rgb(" + (x % 200 + 40) + "," + (y % 200 + 40) + ",150)"; g.fillRect(x, y, 20, 20);
    }
    const downs = [];
    cv.addEventListener("mousedown", (e) => { const r = cv.getBoundingClientRect(); downs.push([e.clientX - r.left, e.clientY - r.top]); });
    const near = (p, x, y) => p && Math.abs(p[0] - x) < 6 && Math.abs(p[1] - y) < 6;
    document.querySelector("[data-testid=submit]").addEventListener("click", () => {
      if (downs.length === 2 && near(downs[0], 100, 100) && near(downs[1], 200, 200)) parent.postMessage("solved", "*");
    });
  </script></body>`;

const chrome = process.env.CHROME_EXECUTABLE_PATH;

describe.skipIf(!chrome)("Yandex SmartCaptcha", () => {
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

  const serve = async (onTick: "token" | "challenge", slider = false): Promise<Page> => {
    const page = await browser.newPage();
    await page.setViewport({ width: 1000, height: 800 });
    await page.setRequestInterception(true);
    page.on("request", (req: HTTPRequest) => {
      const url = req.url();
      if (url.startsWith("https://site.example/"))
        return req.respond({ contentType: "text/html", body: site(onTick) });
      if (url.startsWith(`${Y}/checkbox`))
        return req.respond({ contentType: "text/html", body: checkbox });
      if (url.startsWith(`${Y}/advanced`))
        return req.respond({ contentType: "text/html", body: challenge(slider) });
      return req.abort();
    });
    await page.goto("https://site.example/", { waitUntil: "load" });
    return page;
  };
  const token = (page: Page) => page.evaluate("document.querySelector('[name=smart-token]').value");

  it("is detected from Yandex's frame", async () => {
    expect(await detectCaptcha(await serve("token"))).toBe("yandex");
  });

  it("ticks the checkbox on any domain when the tick alone is enough", async () => {
    const page = await serve("token");
    const result = await solveYandex(page, async () => "", { maxRounds: 2, domains: [] });
    expect(result).toMatchObject({ solved: true, status: "solved", rounds: 0 });
    expect(await token(page)).toBe("dD0x");
  });

  it("stops at the picture challenge on a domain that is not approved", async () => {
    const page = await serve("challenge");
    let asked = false;
    const result = await solveYandex(
      page,
      async () => {
        asked = true;
        return "";
      },
      { maxRounds: 2, domains: [] },
    );
    expect(result.status).toBe("not_allowed");
    expect(asked).toBe(false);
  });

  it("clicks the objects in the order the model gives, then submits", async () => {
    const page = await serve("challenge");
    // In the whole view (strip + picture, 300x360): 100,160 and 200,260.
    const result = await solveYandex(page, async () => "333,444; 667,722", {
      maxRounds: 2,
      domains: ["site.example"],
    });
    expect(result).toMatchObject({ solved: true, status: "solved", rounds: 1 });
    expect(await token(page)).toBe("dD0x");
  });

  it("ignores points the model puts on the outline strip", async () => {
    const page = await serve("challenge");
    const result = await solveYandex(page, async () => "500,50", {
      maxRounds: 1,
      domains: ["site.example"],
    });
    expect(result).toMatchObject({ solved: false, status: "failed" });
  });

  it("reports the slider challenge as unsupported", async () => {
    const page = await serve("challenge", true);
    const result = await solveYandex(page, async () => "", {
      maxRounds: 2,
      domains: ["site.example"],
    });
    expect(result.status).toBe("unsupported");
  });
});
