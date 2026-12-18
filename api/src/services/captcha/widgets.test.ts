import puppeteer, { type Browser, type HTTPRequest, type Page } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clickAt, findPuzzle } from "./puzzle.js";
import { geetestV3State, solveGeetestV3, startHcaptcha } from "./widgets.js";

// A stand-in for GeeTest v3, built from the real widget's markup: "Click to verify" opens a panel
// with three canvases (background with the hole, without it, and the piece) and a slider button.
// Dropping the piece within 4px of the hole fills geetest_validate.
const GEETEST_V3 = (afterDrop: "check" | "network") => `
<div class="geetest_holder geetest_wind geetest_ready" style="width:300px">
  <div class="geetest_radar_btn" style="width:300px;height:44px">Click to verify</div>
  <div class="geetest_radar_tip">Click to verify</div>
  <input type="hidden" name="geetest_validate" value="">
</div>
<div class="geetest_widget" style="display:none;position:relative;width:260px">
  <canvas class="geetest_canvas_bg" width="260" height="160" style="display:block"></canvas>
  <canvas class="geetest_canvas_fullbg" width="260" height="160" style="display:none"></canvas>
  <canvas class="geetest_canvas_slice" width="260" height="160" style="position:absolute;left:0;top:0"></canvas>
  <div class="geetest_slider_button" style="width:40px;height:40px;background:#888;position:relative;left:0"></div>
</div>
<script>
  const HOLE = 150, W = 260, H = 160;
  const paint = (c, hole) => {
    const g = c.getContext("2d");
    for (let x = 0; x < W; x += 10) for (let y = 0; y < H; y += 10) {
      g.fillStyle = "rgb(" + ((x * 7 + y * 3) % 200 + 40) + "," + ((x * 2 + y * 5) % 200 + 40) + ",120)";
      g.fillRect(x, y, 10, 10);
    }
    if (hole) { g.fillStyle = "rgba(0,0,0,0.8)"; g.fillRect(HOLE, 60, 40, 40); }
  };
  const holder = document.querySelector(".geetest_holder");
  const widget = document.querySelector(".geetest_widget");
  const button = document.querySelector(".geetest_slider_button");
  document.querySelector(".geetest_radar_btn").addEventListener("click", () => {
    widget.style.display = "block";
    paint(document.querySelector(".geetest_canvas_fullbg"), false);
    paint(document.querySelector(".geetest_canvas_bg"), true);
    const s = document.querySelector(".geetest_canvas_slice").getContext("2d");
    s.fillStyle = "#c33"; s.fillRect(0, 60, 40, 40);
  });
  let startX = null;
  button.addEventListener("mousedown", (e) => { startX = e.clientX; });
  document.addEventListener("mouseup", (e) => {
    if (startX === null) return;
    const moved = e.clientX - startX; startX = null;
    if (${JSON.stringify(afterDrop)} === "network") {
      document.querySelector(".geetest_radar_tip").innerText = "Network failure Retry";
      widget.style.display = "none";
      return;
    }
    if (Math.abs(moved - HOLE) <= 4) {
      document.querySelector("[name=geetest_validate]").value = "ok-" + moved;
      holder.className += " geetest_success";
      widget.style.display = "none";
    }
    window.moved = moved;
  });
</script>`;

const chrome = process.env.CHROME_EXECUTABLE_PATH;

describe.skipIf(!chrome)("known widgets", () => {
  let browser: Browser;
  const open = async (html: string): Promise<Page> => {
    const page = await browser.newPage();
    await page.setViewport({ width: 1000, height: 800 });
    await page.setContent(`<!doctype html><body style="margin:20px">${html}</body>`);
    return page;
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

  it("solves a GeeTest v3 slider from its own canvases", async () => {
    const page = await open(GEETEST_V3("check"));
    expect(await geetestV3State(page)).toBe("idle");
    const result = await solveGeetestV3(page, 2);
    expect(result).toMatchObject({ solved: true, status: "solved", rounds: 1 });
    expect(await page.evaluate("document.querySelector('[name=geetest_validate]').value")).toMatch(
      /^ok-/,
    );
  });

  it("stops on GeeTest's network failure and says to reload", async () => {
    const page = await open(GEETEST_V3("network"));
    const result = await solveGeetestV3(page, 3);
    expect(result).toMatchObject({ solved: false, status: "failed", rounds: 1 });
    expect(result.message).toMatch(/Reload the page/);
  });

  it("never clicks a link the model points at", async () => {
    const page = await open(
      `<a href="https://chrome.example/add" style="display:block;width:200px;height:40px">Add to Chrome</a>
       <button style="width:200px;height:40px" onclick="window.pressed=true">Verify</button>`,
    );
    const before = page.url();
    expect(await clickAt(page, 120, 40)).toBe(false);
    expect(page.url()).toBe(before);
    expect(await clickAt(page, 120, 80)).toBe(true);
    expect(await page.evaluate("window.pressed")).toBe(true);
  });

  it("does not take a section about CAPTCHAs that links elsewhere for a puzzle", async () => {
    const promo = (link: string) => `
      <div class="captcha-extension" style="width:400px;height:200px">
        <img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" style="width:300px;height:120px">
        <button style="width:120px;height:30px">Add</button>${link}
      </div>`;
    expect(
      await findPuzzle(await open(promo(`<a href="https://store.example/x">Store</a>`))),
    ).toBeNull();
    expect(await findPuzzle(await open(promo("")))).not.toBeNull();
  });

  describe("hCaptcha checkbox", () => {
    // hCaptcha's frames come from its own domain; requests are answered here, nothing leaves the machine.
    const FRAME = "https://newassets.hcaptcha.com/captcha/v1/test/static/hcaptcha.html";
    const site = (onTick: "challenge" | "token") => `<!doctype html><body>
      <div class="h-captcha"><iframe src="${FRAME}#frame=checkbox" style="width:300px;height:80px;border:0"></iframe></div>
      <iframe id="challenge" src="${FRAME}#frame=challenge" style="position:absolute;left:0;top:120px;width:400px;height:500px;visibility:hidden"></iframe>
      <textarea name="h-captcha-response" style="display:none"></textarea>
      <script>
        addEventListener("message", () => {
          if (${JSON.stringify(
            onTick,
          )} === "token") document.querySelector("[name=h-captcha-response]").value = "P1_token";
          else document.getElementById("challenge").style.visibility = "visible";
        });
      </script></body>`;
    const checkbox = `<!doctype html><body><div id="checkbox" style="width:28px;height:28px;border:1px solid"
      onclick="parent.postMessage('ticked', '*')"></div></body>`;

    const openSite = async (onTick: "challenge" | "token") => {
      const page = await browser.newPage();
      await page.setRequestInterception(true);
      page.on("request", (req: HTTPRequest) => {
        const url = req.url();
        if (url.startsWith("https://site.example/")) {
          return req.respond({ contentType: "text/html", body: site(onTick) });
        }
        if (url.startsWith(FRAME)) {
          return req.respond({ contentType: "text/html", body: checkbox });
        }
        return req.abort();
      });
      await page.goto("https://site.example/", { waitUntil: "load" });
      return page;
    };

    it("ticks the box inside hCaptcha's frame and waits for the challenge", async () => {
      expect(await startHcaptcha(await openSite("challenge"), 3_000)).toBe("challenge");
    });

    it("reports a token when the tick alone is enough", async () => {
      expect(await startHcaptcha(await openSite("token"), 3_000)).toBe("token");
    });

    it("answers none when there is no hCaptcha", async () => {
      expect(await startHcaptcha(await open("<p>nothing</p>"), 500)).toBe("none");
    });
  });
});
