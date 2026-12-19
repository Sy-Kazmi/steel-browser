import puppeteer, { type Browser, type HTTPRequest, type Page } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { geetestV4State, solveGeetestV4 } from "./geetest4.js";
import { detectCaptcha, solveCaptcha } from "./solver.js";
import type { AskVision } from "./vlm.js";

// A stand-in for GeeTest v4, built from the real widget's markup (class names with a hash next to
// the plain ones). "Click to verify" opens a box; the challenge type is the subitem's class.
// Slide: a background with the real hole and a round decoy level with it, and a piece (an image
// with see-through corners) moved by the slider button. Its pictures are drawn here as data URLs.
const HOLE = 170;
const TOP = 40;
const page4 = (type: "slide" | "icon" | "tangram") => `<!doctype html><body style="margin:20px">
<div class="geetest_captcha_ab12cd34 geetest_captcha">
  <div class="geetest_holder_ab12cd34 geetest_holder" style="width:260px;height:50px">
    <div class="geetest_btn_click_ab12cd34 geetest_btn_click" style="width:260px;height:50px;background:#333;color:#fff">Click to verify</div>
  </div>
</div>
<div class="geetest_box_wrap_ab12cd34 geetest_box_wrap">
  <div class="geetest_box_ab12cd34 geetest_box" style="display:none;width:300px;margin-top:20px">
    <div class="geetest_header_ab12cd34 geetest_header" style="height:40px">
      <span class="geetest_text_tips_ab12cd34 geetest_text_tips">${
        type === "icon" ? "Please click in order:" : "Slide to complete the puzzle"
      }</span><span class="geetest_ques_tips" style="display:inline-block;width:60px;height:20px;background:#999"></span>
    </div>
    <div class="geetest_container_ab12cd34 geetest_container">
      <div class="geetest_subitem_ab12cd34 geetest_subitem geetest_${type}">
        <div class="geetest_window_ab12cd34 geetest_window" style="position:relative;width:300px;height:200px">
          <div class="geetest_bg_ab12cd34 geetest_bg" style="width:300px;height:200px;background-size:100% auto"></div>
          ${
            type === "slide"
              ? `<div class="geetest_slice_ab12cd34 geetest_slice" style="position:absolute;left:0;top:${TOP}px;width:80px;height:80px">
                   <div class="geetest_slice_bg_ab12cd34 geetest_slice_bg" style="width:80px;height:80px;background-size:100% auto"></div></div>`
              : ""
          }
        </div>
        ${
          type === "slide"
            ? `<div class="geetest_track_ab12cd34 geetest_track" style="position:relative;width:300px;height:40px;background:#ddd">
                 <div class="geetest_btn_ab12cd34 geetest_btn" style="position:absolute;left:0;width:40px;height:40px;background:#36f"></div></div>`
            : `<div class="geetest_submit_ab12cd34 geetest_submit" style="width:300px;height:36px;background:#36f">OK</div>`
        }
      </div>
    </div>
  </div>
</div>
<script>
  const $ = (c) => document.querySelector("." + c);
  const texture = (g) => {
    for (let x = 0; x < 300; x += 6) for (let y = 0; y < 200; y += 6) {
      g.fillStyle = "rgb(" + ((x * 7 + y * 3) % 160 + 60) + "," + ((x * 3 + y * 5) % 160 + 60) + ",140)";
      g.fillRect(x, y, 6, 6);
    }
  };
  // The piece: a square with a round bump on its right, 10px inside an 80x80 image.
  const piecePath = (g, x, y) => { g.beginPath(); g.rect(x + 10, y + 10, 50, 50); g.moveTo(x + 70, y + 35); g.arc(x + 62, y + 35, 9, 0, Math.PI * 2); };
  const bg = document.createElement("canvas"); bg.width = 300; bg.height = 200;
  const g = bg.getContext("2d"); texture(g);
  g.fillStyle = "rgba(0,0,0,0.55)"; piecePath(g, ${HOLE}, ${TOP}); g.fill();
  g.beginPath(); g.arc(90 + 40, ${TOP} + 40, 28, 0, Math.PI * 2); g.fill(); // a decoy of another shape
  const slice = document.createElement("canvas"); slice.width = 80; slice.height = 80;
  const s = slice.getContext("2d"); piecePath(s, 0, 0); s.save(); s.clip(); s.drawImage(bg, -${HOLE}, -${TOP});
  s.fillStyle = "rgba(255,255,255,0.4)"; s.fillRect(0, 0, 80, 80); s.restore();
  window.clicks = []; window.submitted = false;
  $("geetest_btn_click").addEventListener("click", () => {
    $("geetest_box").style.display = "block";
    $("geetest_bg").style.backgroundImage = "url(" + bg.toDataURL() + ")";
    if ($("geetest_slice_bg")) $("geetest_slice_bg").style.backgroundImage = "url(" + slice.toDataURL() + ")";
  });
  const done = () => { $("geetest_captcha").className += " geetest_success"; $("geetest_box").style.display = "none"; };
  if ($("geetest_btn")) {
    let from = null;
    $("geetest_btn").addEventListener("mousedown", (e) => { from = e.clientX; });
    document.addEventListener("mousemove", (e) => {
      if (from === null) return;
      const dx = Math.max(0, Math.min(220, e.clientX - from));
      $("geetest_slice").style.transform = $("geetest_btn").style.transform = "translate(" + dx + "px, 0)";
    });
    document.addEventListener("mouseup", (e) => {
      if (from === null) return;
      const dx = e.clientX - from; from = null; window.dropped = dx;
      if (Math.abs(dx - ${HOLE}) <= 3) done();
    });
  }
  // Icons: three places in the picture, to be clicked in order, then OK.
  window.targets = [[60, 50], [230, 150], [150, 100]];
  $("geetest_window").addEventListener("click", (e) => { const r = $("geetest_window").getBoundingClientRect(); clicks.push([e.clientX - r.left, e.clientY - r.top]); });
  if ($("geetest_submit")) $("geetest_submit").addEventListener("click", () => {
    submitted = true;
    if (clicks.length === 3 && clicks.every(([x, y], i) => Math.hypot(x - targets[i][0], y - targets[i][1]) < 10)) done();
  });
</script></body>`;

const chrome = process.env.CHROME_EXECUTABLE_PATH;

describe.skipIf(!chrome)("GeeTest v4", () => {
  let browser: Browser;
  // Served as https://site.example/; requests are answered here, nothing leaves the machine.
  const open = async (html: string): Promise<Page> => {
    const page = await browser.newPage();
    await page.setViewport({ width: 1000, height: 800 });
    await page.setRequestInterception(true);
    page.on("request", (req: HTTPRequest) =>
      req.url().startsWith("https://site.example/")
        ? req.respond({ contentType: "text/html", body: html })
        : req.abort(),
    );
    await page.goto("https://site.example/", { waitUntil: "load" });
    return page;
  };
  const noModel: AskVision = async () => {
    throw new Error("the model should not be asked");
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

  it("is told apart from GeeTest v3 and found as a puzzle", async () => {
    const page = await open(page4("slide"));
    expect(await geetestV4State(page)).toBe("idle");
    expect(await detectCaptcha(page)).toBe("puzzle");
  });

  it("drags the slide piece to the hole of its shape, not the decoy, without the model", async () => {
    const page = await open(page4("slide"));
    const result = await solveGeetestV4(page, noModel, 2);
    expect(result).toMatchObject({ solved: true, status: "solved", rounds: 1 });
    expect(Math.abs((await page.evaluate("window.dropped")) as number) - HOLE).toBeLessThanOrEqual(
      3,
    );
  });

  it("clicks the icons in the order the model gives, then OK", async () => {
    const page = await open(page4("icon"));
    // The model answers in thousandths of the shot: the header and the picture under it.
    const ask: AskVision = async () => {
      const [top, win, targets] = (await page.evaluate(`[
        document.querySelector(".geetest_header").getBoundingClientRect().top,
        document.querySelector(".geetest_window").getBoundingClientRect().toJSON(),
        window.targets]`)) as [number, DOMRect, number[][]];
      const height = win.bottom - top;
      return targets
        .map(
          ([x, y]) =>
            `${Math.round((x! / win.width) * 1000)},${Math.round(
              ((win.top - top + y!) / height) * 1000,
            )}`,
        )
        .join("; ");
    };
    const result = await solveGeetestV4(page, ask, 2);
    expect(result).toMatchObject({ solved: true, status: "solved", rounds: 1 });
  });

  it("says which challenge types it does not handle", async () => {
    const result = await solveGeetestV4(await open(page4("tangram")), noModel, 2);
    expect(result).toMatchObject({ solved: false, status: "unsupported" });
    expect(result.message).toMatch(/tangram/);
  });

  it("is reached through solveCaptcha only on an approved domain", async () => {
    const options = { maxRounds: 2, submit: false };
    const blocked = await solveCaptcha(await open(page4("slide")), noModel, {
      ...options,
      puzzleDomains: ["other.example"],
    });
    expect(blocked).toMatchObject({ kind: "puzzle", solved: false, status: "not_allowed" });
    const allowed = await solveCaptcha(await open(page4("slide")), noModel, {
      ...options,
      puzzleDomains: ["site.example"],
    });
    expect(allowed).toMatchObject({ kind: "puzzle", solved: true, status: "solved" });
  });
});
