import puppeteer from "puppeteer-core";
import { writeFileSync, appendFileSync, mkdirSync } from "node:fs";
import { detectCaptcha, solveCaptcha } from "./services/captcha/solver.js";
import { createVlmClient, vlmConfigFromEnv } from "./services/captcha/vlm.js";
const OUT = "/private/tmp/claude-501/s/209952016804/scratchpad/demos";
mkdirSync(OUT, { recursive: true });
const two = "clickcaptcha cloudflare-turnstile geetest geetest-v4 keycaptcha lemin mtcaptcha normal recaptcha-v2 recaptcha-v2-callback recaptcha-v2-enterprise recaptcha-v2-invisible recaptcha-v3 recaptcha-v3-enterprise rotatecaptcha solvemedia text".split(" ").map(s => `https://2captcha.com/demo/${s}`);
const sonic = "akamai altcha atb-captcha audio-captcha aws-waf binance bounding-box chinese-captcha cloudflare-turnstile cutcaptcha datadome geetest hcaptcha image-to-text imperva kasada number-captcha perimeterx prosopo recaptcha-v2 russian-captcha temu-captcha tiktok vk-captcha".split(" ").map(s => `https://captchasonic.com/demo/${s}`);
const urls = process.argv[2] ? process.argv.slice(2) : [...two, ...sonic, "https://friendlycaptcha.com/captcha-test/"];
const base = createVlmClient(vlmConfigFromEnv());
let calls = 0;
const ask: typeof base = async (p, img, o) => { calls++; const t = Date.now(); const r = await base(p, img, o); console.log(`   model ${Date.now() - t}ms: ${JSON.stringify(r).slice(0, 80)}`); return r; };
const opts = { maxRounds: 5, submit: false, puzzleDomains: ["2captcha.com", "captchasonic.com", "friendlycaptcha.com"] };
const RES = `${OUT}/results.tsv`;
writeFileSync(RES, "url\tkind\tstatus\trounds\tmodel_calls\tsecs\tmessage\n");
const browser = await puppeteer.launch({ executablePath: process.env.CHROME_EXECUTABLE_PATH, headless: true, args: ["--window-size=1280,900"], defaultViewport: { width: 1280, height: 900 } });
for (const url of urls) {
  const ctx = await browser.createBrowserContext(); const page = await ctx.newPage();
  const name = url.replace(/^https:\/\/(www\.)?/, "").replace(/[^a-z0-9]+/gi, "_");
  let row: string[] = [url];
  const t = Date.now(); calls = 0;
  try {
    await page.goto(url, { waitUntil: "networkidle2", timeout: 45000 }).catch(e => console.log("  goto:", e.message));
    await new Promise(r => setTimeout(r, 4000));
    console.log(`== ${url} detect=${await detectCaptcha(page)}`);
    const res = await Promise.race([solveCaptcha(page, ask, opts), new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timeout 240s")), 240000))]);
    row.push(res.kind, res.status, String(res.rounds), String(calls), ((Date.now() - t) / 1000).toFixed(0), res.message.replace(/\s+/g, " "));
  } catch (e: any) { row.push("?", "error", "0", String(calls), ((Date.now() - t) / 1000).toFixed(0), String(e.message).slice(0, 200)); }
  console.log("  ->", row.slice(1).join(" | "));
  appendFileSync(RES, row.join("\t") + "\n");
  await page.screenshot({ path: `${OUT}/${name}.png` }).catch(() => {});
  await ctx.close().catch(() => {});
}
await browser.close();
console.log("DONE");
