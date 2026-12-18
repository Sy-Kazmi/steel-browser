import puppeteer, { type Browser, type HTTPRequest, type Page } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { awsWafLook, solveAwsWaf } from "./awswaf.js";
import { detectCaptcha } from "./solver.js";

// A stand-in for AWS WAF's CAPTCHA, served with request interception so nothing leaves the machine.
// Begin opens a 300x300 picture under the instruction. Confirm checks where the mouse went down
// (or what was typed) and, if right, sets the aws-waf-token cookie and closes the widget.
const SDK = "https://abc123.edge.captcha-sdk.awswaf.com/abc123/jsapi.js";
const site = (mode: "grid" | "count" | "audio") => `<!doctype html><body style="margin:0">
  <script src="${SDK}"></script>
  <div id="captcha-container" style="position:absolute;left:40px;top:40px;width:340px">
    <button id="begin">Begin</button>
  </div>
  <script>
    const c = document.getElementById("captcha-container");
    const downs = [];
    document.getElementById("begin").addEventListener("click", () => {
      c.innerHTML = ${JSON.stringify(mode)} === "audio"
        ? '<p>Listen to the audio and type what you hear</p><audio controls></audio><input type="text">'
        : '<p>' + (${JSON.stringify(
          mode,
        )} === "count" ? "How many cars are there?" : "Choose all the beds") + '</p>' +
          '<canvas width="300" height="300" style="display:block"></canvas>' +
          (${JSON.stringify(mode)} === "count" ? '<input type="text" id="n">' : '') +
          '<button id="confirm">Confirm</button>';
      const cv = c.querySelector("canvas");
      if (cv) {
        const g = cv.getContext("2d");
        for (let x = 0; x < 300; x += 100) for (let y = 0; y < 300; y += 100) {
          g.fillStyle = "rgb(" + (x / 2 + 60) + "," + (y / 2 + 60) + ",140)"; g.fillRect(x, y, 100, 100);
        }
        cv.addEventListener("mousedown", (e) => { const r = cv.getBoundingClientRect(); downs.push([e.clientX - r.left, e.clientY - r.top]); });
      }
      const ok = () => {
        if (${JSON.stringify(mode)} === "count") return document.getElementById("n").value === "3";
        const near = (p, x, y) => Math.abs(p[0] - x) < 6 && Math.abs(p[1] - y) < 6;
        return downs.length === 2 && near(downs[0], 50, 50) && near(downs[1], 250, 150);
      };
      const confirm = document.getElementById("confirm");
      if (confirm) confirm.addEventListener("click", () => {
        if (ok()) { document.cookie = "aws-waf-token=new-token; path=/"; c.remove(); }
      });
    });
  </script></body>`;

const chrome = process.env.CHROME_EXECUTABLE_PATH;

describe.skipIf(!chrome)("AWS WAF CAPTCHA", () => {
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

  const serve = async (mode: "grid" | "count" | "audio"): Promise<Page> => {
    const page = await browser.newPage();
    await page.setViewport({ width: 1000, height: 800 });
    await page.setRequestInterception(true);
    page.on("request", (req: HTTPRequest) => {
      if (req.url().startsWith("https://site.example/"))
        return req.respond({ contentType: "text/html", body: site(mode) });
      if (req.url() === SDK) return req.respond({ contentType: "text/javascript", body: "" });
      return req.abort();
    });
    await page.goto("https://site.example/", { waitUntil: "load" });
    return page;
  };
  const allowed = { maxRounds: 2, domains: ["site.example"] };

  it("is detected from AWS's script and its container", async () => {
    const page = await serve("grid");
    expect(await detectCaptcha(page)).toBe("aws_waf");
    expect((await awsWafLook(page))?.state).toBe("start");
  });

  it("presses Begin, clicks the pictures the model names and confirms", async () => {
    const page = await serve("grid");
    const prompts: string[] = [];
    const result = await solveAwsWaf(
      page,
      async (prompt) => {
        prompts.push(prompt);
        return "167,167; 833,500";
      },
      allowed,
    );
    expect(result).toMatchObject({ solved: true, status: "solved", rounds: 1 });
    expect(prompts[0]).toContain("Choose all the beds");
    expect((await page.cookies()).find((c) => c.name === "aws-waf-token")?.value).toBe("new-token");
  });

  it("types the count for a how-many puzzle", async () => {
    const page = await serve("count");
    const result = await solveAwsWaf(page, async () => "3", allowed);
    expect(result).toMatchObject({ solved: true, rounds: 1 });
  });

  it("does not answer the audio puzzle", async () => {
    const page = await serve("audio");
    const result = await solveAwsWaf(page, async () => "x", allowed);
    expect(result.status).toBe("unsupported");
  });

  it("runs only on approved domains", async () => {
    const page = await serve("grid");
    let asked = false;
    const result = await solveAwsWaf(
      page,
      async () => {
        asked = true;
        return "";
      },
      { maxRounds: 2, domains: [] },
    );
    expect(result.status).toBe("not_allowed");
    expect(asked).toBe(false);
    expect((await awsWafLook(page))?.state).toBe("start");
  });
});
