import type { ElementHandle, Page } from "puppeteer-core";

export interface Point {
  x: number;
  y: number;
}

/** Returns a number in [0, 1). Injectable so tests can use a seeded generator. */
export type Rand = () => number;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));

/** One curved stroke: a cubic Bézier pushed off the straight line, with eased speed and hand shake. */
function stroke(from: Point, to: Point, rand: Rand): Point[] {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dist = Math.hypot(dx, dy);
  if (dist < 2) return [to];

  // Unit vector sideways to the straight line, and how far each control point is pushed along it.
  const nx = -dy / dist;
  const ny = dx / dist;
  const push = () => (rand() - 0.5) * 2 * Math.min(120, dist * 0.35);
  const p1 = { x: from.x + dx * 0.3 + nx * push(), y: from.y + dy * 0.3 + ny * push() };
  const p2 = { x: from.x + dx * 0.7 + nx * push(), y: from.y + dy * 0.7 + ny * push() };

  const steps = clamp(Math.round(6 + dist / 18), 6, 60);
  const points: Point[] = [];
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const e = t * t * (3 - 2 * t); // ease in and out: slow start, fast middle, slow finish
    const u = 1 - e;
    const x = u ** 3 * from.x + 3 * u * u * e * p1.x + 3 * u * e * e * p2.x + e ** 3 * to.x;
    const y = u ** 3 * from.y + 3 * u * u * e * p1.y + 3 * u * e * e * p2.y + e ** 3 * to.y;
    // About a pixel of shake everywhere except the last point, which lands exactly on target.
    const shake = i < steps ? 1 : 0;
    points.push({ x: x + (rand() - 0.5) * 2 * shake, y: y + (rand() - 0.5) * 2 * shake });
  }
  return points;
}

/**
 * Points for moving a mouse from `from` to `to` the way a hand does: along a curve rather than a
 * straight line, speeding up and slowing down, with a little shake. Long moves sometimes overshoot
 * the target by a few pixels and come back. The last point is always exactly `to`.
 */
export function irregularPath(from: Point, to: Point, rand: Rand = Math.random): Point[] {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dist = Math.hypot(dx, dy);
  if (dist > 150 && rand() < 0.3) {
    const over = 4 + rand() * 8;
    const overshoot = { x: to.x + (dx / dist) * over, y: to.y + (dy / dist) * over };
    return [...stroke(from, overshoot, rand), ...stroke(overshoot, to, rand)];
  }
  return stroke(from, to, rand);
}

// Puppeteer does not expose where the mouse is, so remember where we left it on each page.
const lastPosition = new WeakMap<Page, Point>();

/** A starting point a few hundred pixels from the target, for the first move on a page. */
function startNear(target: Point, rand: Rand): Point {
  const angle = rand() * Math.PI * 2;
  const radius = 150 + rand() * 250;
  return {
    x: Math.max(1, target.x + Math.cos(angle) * radius),
    y: Math.max(1, target.y + Math.sin(angle) * radius),
  };
}

/** Move the mouse through each point in turn, pausing a few milliseconds between them. */
async function walk(page: Page, path: Point[], rand: Rand): Promise<void> {
  for (const p of path) {
    await page.mouse.move(p.x, p.y);
    await sleep(4 + rand() * 10);
  }
}

/**
 * Click an element by moving the mouse to it along an irregular path, landing at a random spot
 * in its middle and pausing like a person before pressing. Falls back to a plain click when the
 * element has no visible box.
 */
export async function irregularClick(
  page: Page,
  el: ElementHandle<Element>,
  options: { clickCount?: number } = {},
  rand: Rand = Math.random,
): Promise<void> {
  await el.scrollIntoView();
  const box = await el.boundingBox();
  if (!box || box.width < 1 || box.height < 1) return el.click(options);

  const target = {
    x: box.x + box.width * (0.25 + 0.5 * rand()),
    y: box.y + box.height * (0.25 + 0.5 * rand()),
  };
  const from = lastPosition.get(page) ?? startNear(target, rand);
  await walk(page, irregularPath(from, target, rand), rand);
  lastPosition.set(page, target);

  await sleep(40 + rand() * 100);
  const clicks = options.clickCount ?? 1;
  for (let i = 1; i <= clicks; i++) {
    await page.mouse.down({ clickCount: i });
    await sleep(30 + rand() * 70);
    await page.mouse.up({ clickCount: i });
    if (i < clicks) await sleep(40 + rand() * 60);
  }
}

// ── Random text highlight ──────────────────────────────────────────────────────

// Kept as a string so bundlers (tsx/esbuild in dev) cannot inject helpers that
// do not exist inside the page. Picks one to four neighbouring words that sit on a single line
// of ordinary body text, fully on screen and not under an overlay, and returns where they are.
const PICK_RANDOM_WORDS = `(() => {
  const selection = window.getSelection();
  if (selection) selection.removeAllRanges();
  const SKIP = "a, button, input, select, textarea, label, summary, iframe, script, style, [onclick], [role=button], [role=link], [contenteditable], [data-steel-captcha]";
  const blocks = Array.from(document.querySelectorAll("p, h1, h2, h3, h4, h5, h6, li, blockquote, figcaption, dd, dt")).filter((el) => {
    if (el.closest(SKIP) || el.querySelector(SKIP)) return false;
    if (el.closest('[id*="captcha" i], [class*="captcha" i], [id*="cookie" i], [class*="cookie" i], [id*="consent" i], [class*="consent" i], [role=dialog], [aria-modal=true]')) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 60 || r.height < 12 || r.bottom <= 0 || r.top >= innerHeight || r.right <= 0 || r.left >= innerWidth) return false;
    const style = getComputedStyle(el);
    if (style.visibility === "hidden" || style.display === "none" || style.userSelect === "none") return false;
    return (el.innerText || "").trim().length >= 20;
  });
  for (let attempt = 0; blocks.length && attempt < 8; attempt++) {
    const el = blocks[Math.floor(Math.random() * blocks.length)];
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const nodes = [];
    for (let n = walker.nextNode(); n; n = walker.nextNode()) if (n.textContent.trim().length >= 8) nodes.push(n);
    if (!nodes.length) continue;
    const node = nodes[Math.floor(Math.random() * nodes.length)];
    const words = [];
    const re = /\\S+/g;
    let m;
    while ((m = re.exec(node.textContent))) words.push([m.index, m.index + m[0].length]);
    if (!words.length) continue;
    const first = Math.floor(Math.random() * words.length);
    // Ask for one to four words; settle for fewer if they would wrap onto a second line.
    for (let count = Math.min(1 + Math.floor(Math.random() * 4), words.length - first); count >= 1; count--) {
      const range = document.createRange();
      range.setStart(node, words[first][0]);
      range.setEnd(node, words[first + count - 1][1]);
      const rects = range.getClientRects();
      if (rects.length !== 1) continue;
      const r = rects[0];
      if (r.width < 8 || r.height < 6 || r.left < 0 || r.right > innerWidth || r.top < 0 || r.bottom > innerHeight) continue;
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      if (!hit || !el.contains(hit)) continue;
      return { left: r.left, right: r.right, y: r.top + r.height / 2 };
    }
  }
  return null;
})()`;

/** A short, fairly straight drag along a line of text: eased speed with a pixel or two of wobble. */
function dragPath(from: Point, to: Point, rand: Rand): Point[] {
  const steps = clamp(Math.round(4 + Math.hypot(to.x - from.x, to.y - from.y) / 12), 4, 30);
  const points: Point[] = [];
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const e = t * t * (3 - 2 * t);
    const last = i === steps;
    points.push({
      x: from.x + (to.x - from.x) * e,
      y: last ? to.y : from.y + (to.y - from.y) * e + (rand() - 0.5) * 3,
    });
  }
  return points;
}

/**
 * Select a few random words of body text on the page by dragging the mouse across them, then
 * pause as if reading them. Only touches plain text: never links, buttons, form fields, the CAPTCHA
 * itself or anything covered by an overlay. Returns false when the page has no suitable text.
 *
 * Call it before a CAPTCHA challenge is open: clicking page text outside an open reCAPTCHA
 * image challenge dismisses it.
 */
export async function highlightRandomText(page: Page, rand: Rand = Math.random): Promise<boolean> {
  const spot = (await page.evaluate(PICK_RANDOM_WORDS).catch(() => null)) as {
    left: number;
    right: number;
    y: number;
  } | null;
  if (!spot) return false;

  const start = { x: spot.left + 1, y: spot.y + (rand() - 0.5) * 2 };
  const end = { x: spot.right - 1, y: spot.y + (rand() - 0.5) * 2 };
  const from = lastPosition.get(page) ?? startNear(start, rand);
  await walk(page, irregularPath(from, start, rand), rand);
  await sleep(60 + rand() * 120);
  await page.mouse.down();
  await sleep(40 + rand() * 80);
  await walk(page, dragPath(start, end, rand), rand);
  await sleep(30 + rand() * 60);
  await page.mouse.up();
  lastPosition.set(page, end);
  await sleep(300 + rand() * 600); // "reading" what was just highlighted
  return true;
}
