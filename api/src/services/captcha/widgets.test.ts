import puppeteer, { type Browser, type HTTPRequest, type Page } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clickAt, findPuzzle } from "./puzzle.js";
import {
  geetestV3State,
  mtcaptchaFrame,
  solveGeetestV3,
  solveHcaptchaChallenge,
  solveMtcaptcha,
  startHcaptcha,
  clickTurnstile,
} from "./widgets.js";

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
  // Stand-ins served from the widgets' own domains; requests are answered here, nothing leaves the machine.
  const serve = async (routes: Record<string, string>) => {
    const page = await browser.newPage();
    await page.setViewport({ width: 1000, height: 800 });
    await page.setRequestInterception(true);
    page.on("request", (req: HTTPRequest) => {
      const hit = Object.keys(routes).find((prefix) => req.url().startsWith(prefix));
      return hit ? req.respond({ contentType: "text/html", body: routes[hit]! }) : req.abort();
    });
    await page.goto("https://site.example/", { waitUntil: "load" });
    return page;
  };

  describe("MTCaptcha", () => {
    const MT = "https://service.mtcaptcha.com/mtcv1/client/iframe.html";
    const site = `<!doctype html><body>
      <iframe src="${MT}" style="width:300px;height:180px;border:0"></iframe>
      <input class="mtcaptcha-verifiedtoken" name="mtcaptcha-verifiedtoken" type="hidden" value="">
      <script>addEventListener("message", (e) => { document.querySelector(".mtcaptcha-verifiedtoken").value = e.data; });</script></body>`;
    // Each picture is a different drawing of characters; only "K7pQ" is right.
    const frame = `<!doctype html><body style="margin:0">
      <div id="mtcap-image-1" style="width:286px;height:75px"></div>
      <input id="mtcap-inputtext-1" style="width:240px;height:30px">
      <div id="mtcap-msg-1"></div>
      <script>
        let n = 0;
        const draw = () => { n++; document.getElementById("mtcap-image-1").style.backgroundImage =
          "url(\\"data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='286' height='75'><text x='20' y='50' font-size='40'>pic" + n + "</text></svg>\\")"; };
        draw();
        const box = document.getElementById("mtcap-inputtext-1");
        box.addEventListener("input", () => {
          if (box.value.length < 4) return;
          if (box.value === "K7pQ") parent.postMessage("v1(token)", "*");
          else { document.getElementById("mtcap-msg-1").innerText = "Incorrect"; box.value = ""; draw(); }
        });
      </script></body>`;

    it("finds the widget and types the model's reading into its frame", async () => {
      const page = await serve({ "https://site.example/": site, [MT]: frame });
      expect(await mtcaptchaFrame(page)).not.toBeNull();
      const result = await solveMtcaptcha(page, async () => "K7pQ", 2);
      expect(result).toMatchObject({ solved: true, status: "solved", rounds: 1 });
      expect(await page.evaluate("document.querySelector('.mtcaptcha-verifiedtoken').value")).toBe(
        "v1(token)",
      );
    });

    it("reads each new picture after a wrong answer", async () => {
      const page = await serve({ "https://site.example/": site, [MT]: frame });
      const shots = new Set<string>();
      const replies = ["abcd", "K7pQ"];
      const result = await solveMtcaptcha(
        page,
        async (_prompt, image) => {
          shots.add(image);
          return replies.shift() ?? "";
        },
        3,
      );
      expect(result).toMatchObject({ solved: true, rounds: 2 });
      expect(shots.size).toBe(2);
    });
  });

  describe("hCaptcha picture challenge", () => {
    const FRAME = "https://newassets.hcaptcha.com/captcha/v1/test/static/hcaptcha.html";
    const site = `<!doctype html><body style="margin:0">
      <iframe src="${FRAME}#frame=challenge" style="position:absolute;left:20px;top:20px;width:520px;height:600px;border:0"></iframe>
      <textarea name="h-captcha-response" style="display:none"></textarea>
      <script>addEventListener("message", (e) => { document.querySelector("[name=h-captcha-response]").value = e.data; });</script></body>`;
    // A 500x400 picture under the instruction. The target sits at 300,200 in the picture;
    // the frame records where the mouse went down and came up, and the button checks them.
    const challenge = (prompt: string) => `<!doctype html><body style="margin:0">
      <div class="challenge-view">
        <div class="challenge-header" style="height:100px"><h2 id="prompt-question">${prompt}</h2></div>
        <canvas width="500" height="400" style="display:block"></canvas>
      </div>
      <div class="button-submit" style="width:80px;height:36px;background:#888">Verify</div>
      <script>
        const g = document.querySelector("canvas").getContext("2d");
        for (let x = 0; x < 500; x += 20) for (let y = 0; y < 400; y += 20) {
          g.fillStyle = "rgb(" + (x % 200 + 40) + "," + (y % 200 + 40) + ",150)"; g.fillRect(x, y, 20, 20);
        }
        g.fillStyle = "red"; g.fillRect(280, 180, 40, 40);
        const at = (e) => { const r = document.querySelector("canvas").getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
        const downs = [], ups = [];
        addEventListener("mousedown", (e) => downs.push(at(e)));
        addEventListener("mouseup", (e) => ups.push(at(e)));
        const near = (p, x, y) => p && Math.abs(p[0] - x) < 6 && Math.abs(p[1] - y) < 6;
        document.querySelector(".button-submit").addEventListener("click", () => {
          const drag = /drag/i.test(${JSON.stringify(prompt)});
          const ok = drag ? near(downs[0], 50, 50) && near(ups[0], 300, 200) : near(ups[0], 300, 200);
          if (ok) parent.postMessage("P1_token", "*");
        });
      </script></body>`;

    it("clicks what the instruction asks for, then presses the frame's button", async () => {
      const page = await serve({
        "https://site.example/": site,
        [FRAME]: challenge("Please click on the red square"),
      });
      const prompts: string[] = [];
      const result = await solveHcaptchaChallenge(
        page,
        async (prompt) => {
          prompts.push(prompt);
          return "600,500";
        },
        2,
      );
      expect(result).toMatchObject({ solved: true, status: "solved", rounds: 1 });
      // The instruction is read from the frame and handed to the model.
      expect(prompts[0]).toContain("Please click on the red square");
    });

    it("drags from the piece to where it belongs", async () => {
      const page = await serve({
        "https://site.example/": site,
        [FRAME]: challenge("Drag the matching puzzle piece into the gap"),
      });
      const replies = ["100,125", "600,500"];
      const result = await solveHcaptchaChallenge(page, async () => replies.shift() ?? "none", 1);
      expect(result).toMatchObject({ solved: true, rounds: 1 });
    });

    it("drags one piece after another for each piece, until the model says none is left", async () => {
      const page = await serve({
        "https://site.example/": site,
        [FRAME]: challenge("Drag each character to its matching character"),
      });
      const replies = ["100,125", "600,500", "none"];
      const asked: string[] = [];
      const result = await solveHcaptchaChallenge(
        page,
        async (prompt) => {
          asked.push(prompt);
          return replies.shift() ?? "none";
        },
        1,
      );
      expect(result).toMatchObject({ solved: true, rounds: 1 });
      expect(asked).toHaveLength(3);
    });

    it("leaves pages without an open challenge to the generic solver", async () => {
      expect(
        await solveHcaptchaChallenge(await open("<p>nothing</p>"), async () => "", 1),
      ).toBeNull();
    });
  });

  describe("Cloudflare Turnstile", () => {
    const CF = "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/g/turnstile/f/";
    // The page keeps Cloudflare's token in cf-turnstile-response; the frame sends it once passed.
    const site = `<!doctype html><body style="margin:40px">
      <div class="cf-turnstile"><iframe src="${CF}x" style="width:300px;height:65px;border:0"></iframe>
      <input type="hidden" name="cf-turnstile-response" value=""></div>
      <script>addEventListener("message", (e) => {
        if (e.data === "pass") document.querySelector("[name=cf-turnstile-response]").value = "token";
      });</script></body>`;
    // mode: "click" passes on a press on the box, "auto" passes alone, "refuse" never passes.
    const widget = (mode: string) =>
      `<!doctype html><body style="margin:0">
      <label id="box" style="position:absolute;left:12px;top:20px;width:24px;height:24px;background:#ccc"></label>
      <script>
        window.clicks = 0;
        const pass = () => parent.postMessage("pass", "*");
        if (${JSON.stringify("MODE")} === "auto") setTimeout(pass, 300);
        document.getElementById("box").addEventListener("click", () => {
          window.clicks++;
          if (${JSON.stringify("MODE")} === "click") pass();
        });
      </script></body>`.replaceAll('"MODE"', JSON.stringify(mode));
    const page = (mode: string) => serve({ "https://site.example/": site, [CF]: widget(mode) });
    const clicks = async (p: Page) =>
      p
        .frames()
        .find((f) => f.url().startsWith(CF))!
        .evaluate("window.clicks");

    it("presses the box once and reads Cloudflare's token", async () => {
      const p = await page("click");
      expect(await clickTurnstile(p, 3000)).toMatchObject({
        solved: true,
        status: "solved",
        rounds: 1,
      });
      expect(await clicks(p)).toBe(1);
    });

    it("does not click when the widget passes by itself", async () => {
      const p = await page("auto");
      expect(await clickTurnstile(p, 3000)).toMatchObject({ solved: true, rounds: 0 });
      expect(await clicks(p)).toBe(0);
    });

    it("reports a refusal after one click and says not to retry", async () => {
      const p = await page("refuse");
      const result = await clickTurnstile(p, 1500);
      expect(result).toMatchObject({ solved: false, status: "failed", rounds: 1 });
      expect(result.message).toMatch(/Do not retry/);
      expect(await clicks(p)).toBe(1);
    });
  });
});
