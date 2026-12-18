import puppeteer, { type Browser, type HTTPRequest, type Page } from "puppeteer-core";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { audioMode } from "./recaptcha-audio.js";
import { solveCaptcha } from "./solver.js";
import { createSttClient, parseTranscript, sttConfigFromEnv } from "./stt.js";

describe("speech-to-text config and client", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("is off without CAPTCHA_STT_URL, and so is the audio fallback", () => {
    expect(sttConfigFromEnv({})).toBeNull();
    expect(audioMode({ CAPTCHA_AUDIO_FALLBACK: "true" })).toBe("off");
    const env = { CAPTCHA_STT_URL: "http://whisper:8000/v1/" };
    expect(sttConfigFromEnv(env)).toEqual({
      url: "http://whisper:8000/v1",
      model: "Systran/faster-whisper-small",
      apiKey: undefined,
      timeoutMs: 30_000,
    });
    expect(audioMode(env)).toBe("off");
    expect(audioMode({ ...env, CAPTCHA_AUDIO_FALLBACK: "true" })).toBe("fallback");
    expect(audioMode({ ...env, CAPTCHA_AUDIO_FALLBACK: "first" })).toBe("first");
  });

  it("posts the recording as multipart and reads the text", async () => {
    const calls: Array<{ url: string; auth?: string; model: unknown; size: number }> = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const form = init.body as FormData;
      const file = form.get("file") as Blob;
      calls.push({
        url,
        auth: (init.headers as Record<string, string>).Authorization,
        model: form.get("model"),
        size: file.size,
      });
      return new Response(JSON.stringify({ text: " Hello, World! " }), { status: 200 });
    });
    const transcribe = createSttClient({
      url: "http://stt/v1",
      model: "whisper-1",
      apiKey: "k",
      timeoutMs: 1000,
    });
    expect(await transcribe(new Uint8Array([1, 2, 3]))).toBe(" Hello, World! ");
    expect(calls).toEqual([
      { url: "http://stt/v1/audio/transcriptions", auth: "Bearer k", model: "whisper-1", size: 3 },
    ]);
  });

  it("reports a server error", async () => {
    vi.stubGlobal("fetch", async () => new Response("model not loaded", { status: 503 }));
    const transcribe = createSttClient({ url: "http://stt/v1", model: "m", timeoutMs: 1000 });
    await expect(transcribe(new Uint8Array([1]))).rejects.toThrow(/503: model not loaded/);
  });

  it("cleans transcripts", () => {
    expect(parseTranscript(" The Quick, brown fox! ")).toBe("the quick brown fox");
    expect(parseTranscript("...")).toBe("");
  });
});

// A stand-in for reCAPTCHA v2, built from the real frames' markup: the checkbox frame, and the
// challenge frame with a picture grid, the headphones button and the audio view (recording,
// answer box, Verify). Two correct answers in a row tick the checkbox, as Google often asks for.
const ANCHOR = "https://www.google.com/recaptcha/api2/anchor?k=test&size=normal";
const BFRAME = "https://www.google.com/recaptcha/api2/bframe?k=test";
const PAYLOAD = "https://www.google.com/recaptcha/api2/payload/audio.mp3";
const SPOKEN: Record<string, string> = { "1": "Hello, World!", "2": "Purple monkey.", "3": "" };

const anchorHtml = `<!doctype html><body>
<div id="recaptcha-anchor" role="checkbox" aria-checked="false" style="width:28px;height:28px;background:#ccc"></div>
<script>
  new BroadcastChannel("rc").onmessage = (e) => {
    if (e.data === "checked") document.getElementById("recaptcha-anchor").setAttribute("aria-checked", "true");
  };
</script></body>`;

const bframeHtml = (onAudio: "audio" | "blocked") => `<!doctype html><body style="margin:0">
<div id="grid">
  <div class="rc-imageselect-instructions">Select all images with cars</div>
  <div id="rc-imageselect-target"><table>${`<tr>${'<td style="width:90px;height:90px;background:#9a9"></td>'.repeat(
    3,
  )}</tr>`.repeat(3)}</table></div>
</div>
<div id="view"></div>
<button id="recaptcha-reload-button" style="width:30px;height:30px">R</button>
<button id="recaptcha-audio-button" style="width:30px;height:30px">A</button>
<button id="recaptcha-verify-button" style="width:80px;height:30px">Verify</button>
<script>
  const ANSWERS = { 1: "hello world", 2: "purple monkey" };
  let n = 0, correct = 0;
  window.answers = [];
  let audio, error;
  const next = () => { n++; audio.src = ${JSON.stringify(PAYLOAD)} + "?n=" + n; };
  const say = (text) => { error.innerText = text; error.style.display = text ? "block" : "none"; };
  document.getElementById("recaptcha-audio-button").onclick = () => {
    // Like Google's frame, the grid is replaced by the audio view or the "Try again later" page.
    document.getElementById("grid").remove();
    const view = document.getElementById("view");
    if (${JSON.stringify(onAudio)} === "blocked") {
      view.innerHTML = '<div class="rc-doscaptcha-header">Try again later</div>' +
        '<div class="rc-doscaptcha-body">Your computer or network may be sending automated queries.</div>';
      return;
    }
    view.innerHTML = '<div class="rc-audiochallenge-error-message" style="display:none"></div>' +
      '<audio id="audio-source" style="display:none"></audio>' +
      '<input type="text" id="audio-response" style="width:200px;height:24px">' +
      '<a class="rc-audiochallenge-tdownload-link"></a>';
    audio = document.getElementById("audio-source");
    error = document.querySelector(".rc-audiochallenge-error-message");
    next();
  };
  document.getElementById("recaptcha-reload-button").onclick = () => { if (n) next(); };
  document.getElementById("recaptcha-verify-button").onclick = () => {
    if (!n) return; // picture grid: never accepted here
    const value = document.getElementById("audio-response").value;
    window.answers.push(value);
    if (value === ANSWERS[n]) correct++;
    else correct = 0;
    if (correct >= 2) { say(""); new BroadcastChannel("rc").postMessage("checked"); return; }
    say(correct ? "Multiple correct solutions required - please solve more." : "Please try again.");
    next();
  };
</script></body>`;

const site = `<!doctype html><body style="margin:20px">
<form action="https://site.example/submitted"><iframe src="${ANCHOR}" style="width:304px;height:78px;border:0"></iframe>
<textarea name="g-recaptcha-response" style="display:none"></textarea></form>
<iframe src="${BFRAME}" style="position:absolute;left:20px;top:120px;width:400px;height:580px;border:0"></iframe>
</body>`;

const chrome = process.env.CHROME_EXECUTABLE_PATH;

describe.skipIf(!chrome)("reCAPTCHA audio challenge", () => {
  let browser: Browser;
  let heard: string[] = [];

  const open = async (onAudio: "audio" | "blocked"): Promise<Page> => {
    const page = await browser.newPage();
    await page.setViewport({ width: 1000, height: 800 });
    await page.setRequestInterception(true);
    page.on("request", (req: HTTPRequest) => {
      const url = req.url();
      if (url === "https://site.example/")
        return req.respond({ contentType: "text/html", body: site });
      if (url.startsWith(ANCHOR))
        return req.respond({ contentType: "text/html", body: anchorHtml });
      if (url.startsWith(BFRAME))
        return req.respond({ contentType: "text/html", body: bframeHtml(onAudio) });
      if (url.startsWith(PAYLOAD)) {
        const n = new URL(url).searchParams.get("n");
        return req.respond({ contentType: "audio/mpeg", body: Buffer.from(`FAKE-MP3-${n}`) });
      }
      return req.abort();
    });
    await page.goto("https://site.example/", { waitUntil: "load" });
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
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  // The speech-to-text server: maps each stand-in recording to what it "says".
  const stubStt = () => {
    heard = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      expect(url).toBe("http://stt.test/v1/audio/transcriptions");
      const file = (init.body as FormData).get("file") as Blob;
      const n = (await file.text()).replace("FAKE-MP3-", "");
      heard.push(n);
      return new Response(JSON.stringify({ text: SPOKEN[n] ?? "" }), { status: 200 });
    });
  };
  const noVision = async () => "no";
  const answers = (page: Page) =>
    page
      .frames()
      .find((f) => f.url().startsWith(BFRAME))!
      .evaluate("window.answers");

  it("answers the audio challenge first when told to, over two recordings", async () => {
    vi.stubEnv("CAPTCHA_STT_URL", "http://stt.test/v1");
    vi.stubEnv("CAPTCHA_AUDIO_FALLBACK", "first");
    stubStt();
    const page = await open("audio");
    const ask = vi.fn(noVision);
    const result = await solveCaptcha(page, ask, { maxRounds: 3, submit: false });
    expect(result).toMatchObject({
      kind: "recaptcha_v2",
      solved: true,
      status: "solved",
      rounds: 2,
    });
    expect(ask).not.toHaveBeenCalled();
    expect(heard).toEqual(["1", "2"]);
    expect(await answers(page)).toEqual(["hello world", "purple monkey"]);
    expect(page.url()).toBe("https://site.example/");
  }, 60_000);

  it("falls back to audio when the picture grid is not solved", async () => {
    vi.stubEnv("CAPTCHA_STT_URL", "http://stt.test/v1");
    vi.stubEnv("CAPTCHA_AUDIO_FALLBACK", "true");
    stubStt();
    const page = await open("audio");
    const ask = vi.fn(noVision);
    const result = await solveCaptcha(page, ask, { maxRounds: 1, submit: false });
    expect(ask).toHaveBeenCalled();
    // One audio round is not enough here (two correct answers are needed): reported as failed.
    expect(result).toMatchObject({ solved: false, status: "failed" });
    expect(result.message).toMatch(/Multiple correct solutions required/);
    expect(await answers(page)).toEqual(["hello world"]);
  }, 60_000);

  it("leaves the audio challenge alone when the fallback is off", async () => {
    vi.stubEnv("CAPTCHA_STT_URL", "");
    vi.stubEnv("CAPTCHA_AUDIO_FALLBACK", "true");
    stubStt();
    const page = await open("audio");
    const result = await solveCaptcha(page, noVision, { maxRounds: 1, submit: false });
    expect(result).toMatchObject({ solved: false, status: "failed" });
    expect(result.message).toMatch(/Not solved after 1 rounds/);
    expect(heard).toEqual([]);
  }, 60_000);

  it("stops and says so when Google refuses ('automated queries')", async () => {
    vi.stubEnv("CAPTCHA_STT_URL", "http://stt.test/v1");
    vi.stubEnv("CAPTCHA_AUDIO_FALLBACK", "first");
    stubStt();
    const page = await open("blocked");
    const result = await solveCaptcha(page, noVision, { maxRounds: 3, submit: false });
    expect(result).toMatchObject({ solved: false, status: "failed", rounds: 0 });
    expect(result.message).toMatch(/Google refused the audio challenge/);
    expect(result.message).toMatch(/automated queries/);
    expect(heard).toEqual([]);
  }, 60_000);
});
