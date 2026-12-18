import type { Page } from "puppeteer-core";
import { BasePlugin } from "../cdp/plugins/core/base-plugin.js";
import {
  detectCaptcha,
  solveCaptcha,
  type CaptchaKind,
  type SolveOptions,
  type SolveResult,
} from "./solver.js";
import type { AskVision } from "./vlm.js";

/**
 * Solves CAPTCHAs on its own as pages load, so a client that only navigates still gets past them.
 * On when the session was started with `solveCaptcha: true`, or for every session when
 * CAPTCHA_AUTO_SOLVE=true. Never submits a form, never runs on CAPTCHA_AUTO_SKIP_DOMAINS, and
 * only fills a text box that says it is a CAPTCHA (so a "verification code" box for a sign-in
 * code sent by email or SMS is left alone).
 */

export interface AutoAttempt extends SolveResult {
  url: string;
  at: string;
  seconds: number;
}

export interface AutoSolveDeps {
  ask: AskVision;
  options: () => Omit<SolveOptions, "submit">;
  /** True when the current session asked for automatic solving. */
  sessionWantsIt: () => boolean;
  /** Always on, whatever the session asked (CAPTCHA_AUTO_SOLVE=true). */
  always: boolean;
  skipDomains: string[];
  log?: (msg: string) => void;
  /** Delays after a navigation at which to look for a CAPTCHA. */
  checkAfterMs?: number[];
}

const NOTHING_TO_DO: CaptchaKind[] = ["none", "recaptcha_invisible", "turnstile", "press_and_hold"];

/** The text CAPTCHA the detector marked says "captcha" on the box or its picture. */
const SAYS_CAPTCHA = `(() => {
  const words = (el) => el ? [el.id, el.getAttribute("name"), String(el.className), el.getAttribute("alt"),
    el.getAttribute("src"), el.getAttribute("placeholder"), el.getAttribute("aria-label")].filter(Boolean).join(" ") : "";
  const input = document.querySelector("[data-steel-captcha=input]");
  const image = document.querySelector("[data-steel-captcha=image]");
  return /captcha/i.test(words(input) + " " + words(image));
})()`;

export function hostMatches(url: string, domains: string[]): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  return domains.some((d) => host === d || host.endsWith("." + d));
}

export class CaptchaAutoSolver {
  private busy: Promise<SolveResult> | null = null;
  private timers = new Map<Page, NodeJS.Timeout[]>();
  private lastUrl = new Map<Page, { url: string; at: number }>();
  readonly attempts: AutoAttempt[] = [];

  constructor(private readonly deps: AutoSolveDeps) {}

  enabled(): boolean {
    return this.deps.always || this.deps.sessionWantsIt();
  }

  /** Run `fn` once nothing else is solving, so two solves never drive the page at once. */
  async exclusive(fn: () => Promise<SolveResult>): Promise<SolveResult> {
    while (this.busy) await this.busy.catch(() => undefined);
    const run = fn();
    this.busy = run;
    try {
      return await run;
    } finally {
      if (this.busy === run) this.busy = null;
    }
  }

  /** Schedule checks for a page that just loaded or changed URL. */
  pageChanged(page: Page): void {
    if (!this.enabled() || page.isClosed()) return;
    const url = page.url();
    if (!/^https?:/i.test(url) || hostMatches(url, this.deps.skipDomains)) return;
    // Hash changes and history.pushState fire too; one round of checks per URL is enough.
    const last = this.lastUrl.get(page);
    if (last && last.url === url && Date.now() - last.at < 15_000) return;
    this.lastUrl.set(page, { url, at: Date.now() });
    this.cancel(page);
    const delays = this.deps.checkAfterMs ?? [2_000, 8_000];
    this.timers.set(
      page,
      delays.map((ms) => setTimeout(() => void this.check(page, url), ms)),
    );
  }

  cancel(page: Page): void {
    for (const t of this.timers.get(page) ?? []) clearTimeout(t);
    this.timers.delete(page);
  }

  forget(page: Page): void {
    this.cancel(page);
    this.lastUrl.delete(page);
  }

  /** Look for a CAPTCHA on the page and solve it. Returns the attempt, or null when there was nothing to do. */
  async check(page: Page, expectedUrl?: string): Promise<AutoAttempt | null> {
    if (!this.enabled() || page.isClosed()) return null;
    if (expectedUrl && page.url() !== expectedUrl) return null;
    if (this.busy) return null; // a solve is already running on this browser
    // Already solved on this URL a moment ago: the later check would only find the finished widget.
    const url0 = page.url();
    if (
      this.attempts.some(
        (a) => a.url === url0 && a.solved && Date.now() - Date.parse(a.at) < 60_000,
      )
    ) {
      return null;
    }
    const kind = await detectCaptcha(page).catch(() => "none" as CaptchaKind);
    if (NOTHING_TO_DO.includes(kind)) return null;
    if (kind === "text" && !(await page.evaluate(SAYS_CAPTCHA).catch(() => false))) return null;

    const url = page.url();
    const started = Date.now();
    this.deps.log?.(`[captcha-auto] ${kind} on ${safeHost(url)}: solving`);
    let result: SolveResult;
    try {
      result = await this.exclusive(() =>
        solveCaptcha(page, this.deps.ask, { ...this.deps.options(), submit: false }),
      );
    } catch (err) {
      result = {
        kind,
        solved: false,
        status: "failed",
        rounds: 0,
        message: `Solver error: ${(err as Error).message}`,
      };
    }
    const attempt: AutoAttempt = {
      ...result,
      url,
      at: new Date(started).toISOString(),
      seconds: Math.round((Date.now() - started) / 1000),
    };
    this.attempts.push(attempt);
    if (this.attempts.length > 20) this.attempts.shift();
    this.deps.log?.(
      `[captcha-auto] ${result.kind} on ${safeHost(url)}: ${result.status} in ${attempt.seconds}s`,
    );
    return attempt;
  }

  reset(): void {
    for (const page of [...this.timers.keys()]) this.cancel(page);
    this.lastUrl.clear();
    this.attempts.length = 0;
  }
}

function safeHost(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "page";
  }
}

export class CaptchaAutoPlugin extends BasePlugin {
  constructor(private readonly solver: CaptchaAutoSolver) {
    super({ name: "captcha-auto" });
  }

  async onPageNavigate(page: Page): Promise<void> {
    this.solver.pageChanged(page);
  }

  async onBeforePageClose(page: Page): Promise<void> {
    this.solver.forget(page);
  }

  onSessionStart(): void {
    this.solver.reset();
  }

  async onSessionEnd(): Promise<void> {
    this.solver.reset();
  }
}
