import http from "node:http";
import type { AddressInfo } from "node:net";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { CaptchaAutoSolver, hostMatches, type AutoSolveDeps } from "./auto.js";
import type { SolveResult } from "./solver.js";

describe("hostMatches", () => {
  it("matches a domain and its subdomains only", () => {
    expect(hostMatches("https://firstpage.nz/wp-login.php", ["firstpage.nz"])).toBe(true);
    expect(hostMatches("https://www.firstpage.nz/", ["firstpage.nz"])).toBe(true);
    expect(hostMatches("https://notfirstpage.nz/", ["firstpage.nz"])).toBe(false);
    expect(hostMatches("about:blank", ["firstpage.nz"])).toBe(false);
  });
});

describe("CaptchaAutoSolver.exclusive", () => {
  it("runs one solve at a time", async () => {
    const solver = new CaptchaAutoSolver(deps());
    const order: string[] = [];
    const job = (name: string, ms: number) => async (): Promise<SolveResult> => {
      order.push(`${name} start`);
      await new Promise((r) => setTimeout(r, ms));
      order.push(`${name} end`);
      return { kind: "none", solved: false, status: "not_found", rounds: 0, message: "" };
    };
    await Promise.all([solver.exclusive(job("a", 50)), solver.exclusive(job("b", 10))]);
    expect(order).toEqual(["a start", "a end", "b start", "b end"]);
  });
});

function deps(over: Partial<AutoSolveDeps> = {}): AutoSolveDeps {
  return {
    ask: vi.fn(async () => "74539"),
    options: () => ({ maxRounds: 2 }),
    sessionWantsIt: () => true,
    always: false,
    skipDomains: [],
    checkAfterMs: [300],
    ...over,
  };
}

const PAGES: Record<string, string> = {
  "/plain": "<p>Nothing to see</p>",
  "/altcha": `
<altcha-widget style="display:block;width:300px;height:70px">
  <div data-state="unverified"><input type="checkbox" id="cb" style="width:20px;height:20px">
  <input type="hidden" name="altcha" value=""></div>
</altcha-widget>
<script>
  document.getElementById("cb").addEventListener("click", () => {
    const root = document.querySelector("[data-state]");
    root.setAttribute("data-state", "verifying");
    setTimeout(() => { document.querySelector("[name=altcha]").value = "x".repeat(80); root.setAttribute("data-state", "verified"); }, 200);
  });
</script>`,
  // A sign-in code box: matches "verification code", has a wide picture nearby, never says CAPTCHA.
  "/signin-code": `
<img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" style="width:300px;height:60px">
<label>Verification code <input type="text" name="verification_code" style="width:200px;height:30px"></label>`,
  "/text-captcha": `
<img id="captcha-image" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" style="width:200px;height:60px">
<input type="text" name="captcha" style="width:200px;height:30px">`,
};

const chrome = process.env.CHROME_EXECUTABLE_PATH;

describe.skipIf(!chrome)("automatic solving as pages load", () => {
  let browser: Browser;
  let server: http.Server;
  let base = "";

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      res.setHeader("content-type", "text/html");
      res.end(`<!doctype html><body>${PAGES[req.url ?? ""] ?? ""}</body>`);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    browser = await puppeteer.launch({
      executablePath: chrome,
      headless: true,
      args: ["--no-sandbox"],
    });
  });
  afterAll(async () => {
    await browser?.close();
    server?.close();
  });

  const visit = async (solver: CaptchaAutoSolver, path: string): Promise<Page> => {
    const page = await browser.newPage();
    await page.goto(base + path);
    solver.pageChanged(page);
    await new Promise((r) => setTimeout(r, 2_500));
    return page;
  };

  it("solves a widget on its own after the page loads", async () => {
    const d = deps();
    const solver = new CaptchaAutoSolver(d);
    const page = await visit(solver, "/altcha");
    expect(solver.attempts).toHaveLength(1);
    expect(solver.attempts[0]).toMatchObject({ kind: "proof_of_work", status: "solved" });
    expect(d.ask).not.toHaveBeenCalled();
    // A later check on the same URL does not count the finished widget again.
    await solver.check(page);
    expect(solver.attempts).toHaveLength(1);
  });

  it("does nothing on a page without a CAPTCHA", async () => {
    const solver = new CaptchaAutoSolver(deps());
    await visit(solver, "/plain");
    expect(solver.attempts).toHaveLength(0);
  });

  it("fills a text CAPTCHA but leaves a sign-in code box alone", async () => {
    const d = deps();
    const solver = new CaptchaAutoSolver(d);
    const signin = await visit(solver, "/signin-code");
    expect(solver.attempts).toHaveLength(0);
    expect(await signin.$eval("input", (el) => (el as HTMLInputElement).value)).toBe("");

    const page = await visit(solver, "/text-captcha");
    expect(solver.attempts).toHaveLength(1);
    expect(solver.attempts[0]).toMatchObject({ kind: "text", status: "filled" });
    expect(await page.$eval("input", (el) => (el as HTMLInputElement).value)).toBe("74539");
  });

  it("stays off when the session did not ask, and on skipped domains", async () => {
    const off = new CaptchaAutoSolver(deps({ sessionWantsIt: () => false }));
    await visit(off, "/altcha");
    expect(off.attempts).toHaveLength(0);

    const skipped = new CaptchaAutoSolver(deps({ skipDomains: ["127.0.0.1"] }));
    await visit(skipped, "/altcha");
    expect(skipped.attempts).toHaveLength(0);

    const always = new CaptchaAutoSolver(deps({ sessionWantsIt: () => false, always: true }));
    await visit(always, "/altcha");
    expect(always.attempts).toHaveLength(1);
  });
});
