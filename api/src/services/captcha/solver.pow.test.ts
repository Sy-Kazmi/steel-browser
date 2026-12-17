import puppeteer, { type Browser, type Page } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { detectCaptcha, solveCaptcha } from "./solver.js";

// Small stand-ins for Friendly Captcha and ALTCHA, built from the real widgets' markup:
// both wait for a click, and ALTCHA can then ask for a code shown in an image.
const ALTCHA = (withCode: boolean) => `
<altcha-widget style="display:block;width:300px;height:70px">
  <div class="altcha" data-state="unverified">
    <input type="checkbox" id="cb" style="width:20px;height:20px">
    <input type="hidden" name="altcha" value="">
    <div id="slot"></div>
  </div>
</altcha-widget>
<script>
  const root = document.querySelector("[data-state]");
  const field = document.querySelector("[name=altcha]");
  const cb = document.getElementById("cb");
  const slot = document.getElementById("slot");
  const set = (s) => root.setAttribute("data-state", s);
  window.starts = 0;
  cb.addEventListener("click", () => {
    window.starts++;
    set("verifying");
    setTimeout(() => {
      // The proof-of-work payload lands in the field before any code is checked.
      field.value = "x".repeat(80);
      if (!${withCode}) { set("verified"); return; }
      set("code");
      cb.checked = false;
      slot.innerHTML = '<div class="altcha-code-challenge"><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" style="width:200px;height:50px">' +
        '<input type="text" class="altcha-input" placeholder="Enter code"><button type="submit">Verify</button></div>';
      slot.querySelector("button").addEventListener("click", () => {
        const ok = slot.querySelector("input").value === "74539";
        slot.innerHTML = "";
        set(ok ? "verified" : "error");
      });
    }, 200);
  });
</script>`;

const FRIENDLY = `
<div class="frc-captcha" style="width:300px;height:70px"><input type="hidden" name="frc-captcha-response" value=".UNACTIVATED"></div>
<script>
  const w = document.querySelector(".frc-captcha");
  const f = w.querySelector("input");
  w.addEventListener("click", () => {
    f.value = ".FETCHING";
    setTimeout(() => { f.value = "AQQA." + "y".repeat(80); }, 200);
  });
</script>`;

const chrome = process.env.CHROME_EXECUTABLE_PATH;

describe.skipIf(!chrome)("proof-of-work widgets", () => {
  let browser: Browser;
  const open = async (html: string): Promise<Page> => {
    const page = await browser.newPage();
    await page.setContent(`<!doctype html><body>${html}</body>`);
    return page;
  };
  const options = { maxRounds: 2, submit: false };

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

  it("detects both widgets and nothing on a plain page", async () => {
    expect(await detectCaptcha(await open(FRIENDLY))).toBe("proof_of_work");
    expect(await detectCaptcha(await open(ALTCHA(false)))).toBe("proof_of_work");
    expect(await detectCaptcha(await open("<p>hello</p>"))).toBe("none");
  });

  it("clicks Friendly Captcha to start it and waits for its answer", async () => {
    const ask = vi.fn();
    const result = await solveCaptcha(await open(FRIENDLY), ask, options);
    expect(result).toMatchObject({ kind: "proof_of_work", status: "solved", rounds: 0 });
    expect(ask).not.toHaveBeenCalled();
  });

  it("ticks ALTCHA's checkbox when there is no code challenge", async () => {
    const page = await open(ALTCHA(false));
    const ask = vi.fn();
    const result = await solveCaptcha(page, ask, options);
    expect(result.status).toBe("solved");
    expect(await page.evaluate("window.starts")).toBe(1);
    expect(ask).not.toHaveBeenCalled();
  });

  it("does not call ALTCHA done while its code challenge is open, then types the model's reading", async () => {
    const page = await open(ALTCHA(true));
    const ask = vi.fn(async () => "74539");
    const result = await solveCaptcha(page, ask, options);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ status: "solved", rounds: 1 });
  });

  it("starts ALTCHA again after a wrong code and gives up after maxRounds", async () => {
    const page = await open(ALTCHA(true));
    const ask = vi.fn(async () => "11111");
    const result = await solveCaptcha(page, ask, options);
    expect(ask).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ solved: false, status: "failed", rounds: 2 });
  }, 30_000);
});
