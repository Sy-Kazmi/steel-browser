import puppeteer, { type Browser, type HTTPRequest, type Page } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { detectCaptcha, solveCaptcha } from "./solver.js";
import { solveTencent, tencentChallenge } from "./tencent.js";
import type { AskVision } from "./vlm.js";

// A stand-in for Tencent's popup, built from the real frame's markup (#tcWrap, #slideBg,
// .tc-fg-item, .tc-slider-normal, .verify-btn, .tc-cover.tc-success) and served from its domain.
const FRAME = "https://turing.captcha.qcloud.com/template/drag_ele.html";
const HOLE = 210; // the hole's left edge, in the picture
const site = `<!doctype html><body style="margin:0">
  <div id="tcaptcha_transform_dy" style="position:absolute;left:200px;top:100px">
    <iframe id="tcaptcha_iframe_dy" src="${FRAME}" style="width:360px;height:360px;border:0"></iframe>
  </div>
  <script>
    window.res = null;
    addEventListener("message", (e) => {
      window.res = e.data;
      document.getElementById("tcaptcha_transform_dy").style.left = "-9999px";
    });
  </script></body>`;

const frame = (
  type: "slide" | "click",
) => `<!doctype html><meta charset="utf-8"><body style="margin:0">
<div id="tcWrap" class="tc-captcha tc-drag" style="position:relative;width:360px;height:360px">
  <div id="instructionWrap" class="tc-title-wrap" style="height:36px;padding:0 10px">
    <span id="instructionText" class="tc-instruction-text">${
      type === "slide" ? "拖动下方滑块完成拼图" : "请依次点击："
    }</span>${
      type === "click"
        ? `<div class="tc-instruction-icon" style="display:inline-block;width:80px;height:24px;background:#bbb"></div>`
        : ""
    }
  </div>
  <div id="tcOperation" class="tc-opera" style="position:absolute;left:10px;top:36px;width:340px;height:300px">
    <div id="slideBg" class="tc-bg-img" style="position:absolute;left:0;top:0;width:340px;height:243px"></div>
    ${
      type === "slide"
        ? `<div class="tc-fg-item piece" style="position:absolute;left:20px;top:120px;width:60px;height:60px"></div>
           <div class="tc-fg-item" style="position:absolute;left:0;top:255px;width:340px;height:16px;background:#ddd"></div>
           <div class="tc-fg-item tc-slider-normal" style="position:absolute;left:15px;top:245px;width:66px;height:35px;background:#06f"></div>`
        : ""
    }
    <div class="tc-cover tc-success" style="position:absolute;inset:0;visibility:hidden;background:#fff">OK</div>
  </div>
  <div class="tcaptcha-embed"><div class="tc-action verify-btn" style="display:none">确定</div></div>
  <div class="tc-status" style="position:absolute;left:286px;top:320px">
    ${
      type === "click"
        ? `<div class="tc-action verify-btn show" style="width:64px;height:32px;background:#07f">确定</div>`
        : ""
    }
  </div>
</div>
<script>
  const W = 340, H = 243;
  const bg = document.createElement("canvas"); bg.width = W; bg.height = H;
  const g = bg.getContext("2d");
  for (let x = 0; x < W; x += 6) for (let y = 0; y < H; y += 6) {
    g.fillStyle = "rgb(" + ((x * 7 + y * 3) % 160 + 60) + "," + ((x * 3 + y * 5) % 160 + 60) + ",140)";
    g.fillRect(x, y, 6, 6);
  }
  const plain = document.createElement("canvas"); plain.width = W; plain.height = H; plain.getContext("2d").drawImage(bg, 0, 0);
  // The hole: the piece's shape, darkened, level with the piece.
  g.fillStyle = "rgba(0,0,0,0.55)"; g.beginPath(); g.rect(${HOLE}, 120, 50, 60); g.arc(${HOLE} + 50, 150, 9, 0, Math.PI * 2); g.fill();
  document.getElementById("slideBg").style.background = "url(" + bg.toDataURL() + ")";
  const done = () => { document.querySelector(".tc-success").style.visibility = "visible"; setTimeout(() => parent.postMessage({ ret: 0, ticket: "t-ok" }, "*"), 300); };
  const piece = document.querySelector(".piece");
  if (piece) {
    const p = document.createElement("canvas"); p.width = 60; p.height = 60;
    const q = p.getContext("2d"); q.beginPath(); q.rect(0, 0, 50, 60); q.arc(50, 30, 9, 0, Math.PI * 2); q.clip();
    q.drawImage(plain, -${HOLE}, -120); q.strokeStyle = "#fff"; q.lineWidth = 3; q.stroke();
    piece.style.background = "url(" + p.toDataURL() + ")";
    const handle = document.querySelector(".tc-slider-normal");
    let from = null;
    handle.addEventListener("mousedown", (e) => { from = e.clientX; });
    document.addEventListener("mousemove", (e) => {
      if (from === null) return;
      const dx = Math.max(0, Math.min(260, e.clientX - from));
      piece.style.left = 20 + dx + "px"; handle.style.left = 15 + dx + "px";
    });
    document.addEventListener("mouseup", () => {
      if (from === null) return; from = null;
      window.dropped = parseFloat(piece.style.left);
      if (Math.abs(window.dropped - ${HOLE}) <= 3) done();
    });
  }
  // Click: three places to press in order, then the shown confirm button.
  window.targets = [[50, 40], [280, 200], [170, 120]];
  window.clicks = [];
  document.getElementById("slideBg").addEventListener("click", (e) => { const r = e.currentTarget.getBoundingClientRect(); clicks.push([e.clientX - r.left, e.clientY - r.top]); });
  for (const b of document.querySelectorAll(".verify-btn")) b.addEventListener("click", () => {
    if (clicks.length === 3 && clicks.every(([x, y], i) => Math.hypot(x - targets[i][0], y - targets[i][1]) < 10)) done();
  });
</script></body>`;

const chrome = process.env.CHROME_EXECUTABLE_PATH;

describe.skipIf(!chrome)("Tencent CAPTCHA", () => {
  let browser: Browser;
  // Requests are answered here, nothing leaves the machine.
  const open = async (type: "slide" | "click"): Promise<Page> => {
    const page = await browser.newPage();
    await page.setViewport({ width: 1000, height: 800 });
    await page.setRequestInterception(true);
    page.on("request", (req: HTTPRequest) => {
      if (req.url().startsWith("https://site.example/"))
        return req.respond({ contentType: "text/html", body: site });
      if (req.url().startsWith(FRAME))
        return req.respond({ contentType: "text/html", body: frame(type) });
      return req.abort();
    });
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

  it("finds the open popup and is detected as a puzzle", async () => {
    const page = await open("slide");
    expect(await tencentChallenge(page)).toMatchObject({
      kind: "slide",
      instruction: "拖动下方滑块完成拼图",
    });
    expect(await detectCaptcha(page)).toBe("puzzle");
  });

  it("slides the piece into the hole from the picture's own pixels", async () => {
    const page = await open("slide");
    const result = await solveTencent(page, noModel, 2);
    expect(result).toMatchObject({ solved: true, status: "solved", rounds: 1 });
    expect(
      Math.abs(
        ((await page
          .frames()[1]!
          .evaluate("window.dropped")
          .catch(() => HOLE)) as number) - HOLE,
      ),
    ).toBeLessThanOrEqual(3);
    expect(await page.evaluate("window.res")).toMatchObject({ ret: 0 });
  });

  it("clicks what the model points at, in order, then the shown confirm button", async () => {
    const page = await open("click");
    const tc = page.frames().find((f) => f.url().startsWith(FRAME))!;
    const ask: AskVision = async () => {
      // The shot runs from the instruction to the bottom of the picture.
      const [top, bg, targets] = (await tc.evaluate(`[
        document.getElementById("instructionWrap").getBoundingClientRect().top,
        document.getElementById("slideBg").getBoundingClientRect().toJSON(), window.targets]`)) as [
        number,
        DOMRect,
        number[][],
      ];
      const height = bg.bottom - top;
      return targets
        .map(
          ([x, y]) =>
            `${Math.round((x! / bg.width) * 1000)},${Math.round(
              ((bg.top - top + y!) / height) * 1000,
            )}`,
        )
        .join("; ");
    };
    const result = await solveTencent(page, ask, 2);
    expect(result).toMatchObject({ solved: true, status: "solved", rounds: 1 });
  });

  it("answers null when no popup is open, and solveCaptcha keeps to approved domains", async () => {
    const page = await open("slide");
    const blocked = await solveCaptcha(page, noModel, {
      maxRounds: 2,
      submit: false,
      puzzleDomains: [],
    });
    expect(blocked).toMatchObject({ kind: "puzzle", status: "not_allowed" });
    const solved = await solveCaptcha(page, noModel, {
      maxRounds: 2,
      submit: false,
      puzzleDomains: ["site.example"],
    });
    expect(solved).toMatchObject({ kind: "puzzle", solved: true });
    expect(await solveTencent(page, noModel, 2)).toBeNull();
  });
});
