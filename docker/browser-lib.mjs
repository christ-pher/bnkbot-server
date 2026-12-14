// Shared helpers for bnk-browse (daemon, CLI, and agents' own Playwright scripts).
//
//   import { launchStealthContext } from "/usr/local/lib/bnk-browser/stealth.mjs";
//   import { aiSnapshot, humanClick, humanType, extractMarkdown } from "/usr/local/lib/bnk-browser/browser-lib.mjs";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (a, b) => a + Math.random() * (b - a);

// Human pacing and OS-level X11 input are ON by default in headed mode.
// Disable pacing with BNK_BROWSER_HUMAN_PACE=0, or force CDP input with BNK_BROWSER_X11=0.
const HUMAN_PACE = process.env.BNK_BROWSER_HUMAN_PACE !== "0";
const X11_ENABLED = HUMAN_PACE && process.env.BNK_BROWSER_X11 !== "0";
export async function humanPause(min = 100, max = 350) {
  if (!HUMAN_PACE) return;
  await sleep(rand(min, max));
}

function x11Display() {
  if (!X11_ENABLED) return null;
  const display = process.env.DISPLAY;
  if (!display) return null;
  const m = /^:(\d+)/.exec(display.trim());
  if (!m) return null;
  if (!fs.existsSync(`/tmp/.X11-unix/X${m[1]}`) || !fs.existsSync("/usr/bin/xdotool")) return null;
  return display.trim();
}

function x11Button(button) {
  if (button === "right") return 3;
  if (button === "middle") return 2;
  return 1;
}

function x11Run(display, script) {
  return new Promise((resolve, reject) => {
    const child = spawn("xdotool", ["-"], {
      env: { ...process.env, DISPLAY: display },
      stdio: ["pipe", "ignore", "pipe"],
    });
    let stderr = "";
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
      reject(new Error("xdotool timed out"));
    }, 15_000);
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", (err) => { clearTimeout(timer); reject(err); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(stderr.trim() || `xdotool exited ${code}`));
    });
    child.stdin.end(script);
  });
}

let x11Cursor = null;

async function getX11Cursor(display) {
  if (x11Cursor) return x11Cursor;
  try {
    const { stdout } = await execFileAsync("xdotool", ["getmouselocation", "--shell"], {
      env: { ...process.env, DISPLAY: display },
      timeout: 3000,
    });
    let x = 960, y = 540;
    for (const line of stdout.split("\n")) {
      if (line.startsWith("X=")) x = Number(line.slice(2)) || x;
      if (line.startsWith("Y=")) y = Number(line.slice(2)) || y;
    }
    x11Cursor = { x, y };
    return x11Cursor;
  } catch {
    return { x: Math.round(rand(200, 600)), y: Math.round(rand(200, 450)) };
  }
}

async function pageScreenOffset(page) {
  const display = x11Display();
  if (!display) return null;
  await page.bringToFront().catch(() => {});
  const meta = await page
    .evaluate(() => ({
      sx: window.screenX,
      sy: window.screenY,
      ow: window.outerWidth,
      iw: window.innerWidth,
      oh: window.outerHeight,
      ih: window.innerHeight,
    }))
    .catch(() => null);
  if (!meta || meta.iw < 1 || meta.ih < 1 || meta.oh < meta.ih) return null;
  return {
    display,
    ox: Math.round(meta.sx + (meta.ow - meta.iw)),
    oy: Math.round(meta.sy + (meta.oh - meta.ih)),
    iw: meta.iw,
    ih: meta.ih,
  };
}

function buildCurvedGlide(fromX, fromY, toX, toY) {
  const dx = toX - fromX;
  const dy = toY - fromY;
  const len = Math.hypot(dx, dy);
  const steps = len < 10 ? 4 : len < 160 ? 14 : 26;
  const sign = Math.random() < 0.5 ? -1 : 1;
  const bulge = Math.min(len / 8 + 12, 90) * sign;
  const lines = [];
  let lastX = -1, lastY = -1;
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const e = t * t * (3 - 2 * t);
    let px = fromX + dx * e;
    let py = fromY + dy * e;
    if (len > 0) {
      const arc = Math.sin(Math.PI * t) * bulge;
      px += arc * (-dy / len);
      py += arc * (dx / len);
    }
    const ix = Math.max(0, Math.round(px));
    const iy = Math.max(0, Math.round(py));
    if (ix !== lastX || iy !== lastY) {
      lines.push(`mousemove ${ix} ${iy}`);
      lastX = ix;
      lastY = iy;
    }
    lines.push(`sleep ${((10 + Math.random() * 14) / 1000).toFixed(3)}`);
  }
  lines.push(`mousemove ${toX} ${toY}`);
  return lines;
}

// ---------------------------------------------------------------- targets

const REF_RE = /^(?:f\d+)?e\d+$/;
export const isRef = (s) => typeof s === "string" && REF_RE.test(s);

/** A snapshot ref ("e12", "f1e3") or any Playwright selector ("text=Sign in", "#email"). */
export function resolveTarget(page, target) {
  if (!target) throw new Error("missing target (use a ref like e12 from `snapshot`, or a selector)");
  return isRef(target) ? page.locator(`aria-ref=${target}`) : page.locator(target).first();
}

// ---------------------------------------------------------------- waiting

/** Wait for the page to settle after navigation or an action (never throws). */
export async function settle(page, { timeout = 3000 } = {}) {
  await page.waitForLoadState("domcontentloaded", { timeout }).catch(() => {});
  await page.waitForLoadState("networkidle", { timeout }).catch(() => {});
}

// ---------------------------------------------------------------- human-paced input

const mousePos = new WeakMap();

/** Move the mouse along a curved, eased path (OS-level X11 cursor in headed mode, CDP fallback). */
export async function humanMoveTo(page, x, y) {
  const off = await pageScreenOffset(page);
  if (off && x >= 0 && y >= 0 && x <= off.iw && y <= off.ih) {
    const tx = Math.max(0, Math.round(x + off.ox));
    const ty = Math.max(0, Math.round(y + off.oy));
    const from = await getX11Cursor(off.display);
    try {
      await x11Run(off.display, buildCurvedGlide(from.x, from.y, tx, ty).join("\n") + "\n");
      x11Cursor = { x: tx, y: ty };
      mousePos.set(page, { x, y });
      return;
    } catch {
      // Fall back to CDP movement if X11 display disappeared mid-command.
    }
  }
  const from = mousePos.get(page) || { x: rand(200, 600), y: rand(150, 400) };
  const dist = Math.hypot(x - from.x, y - from.y);
  const steps = Math.max(6, Math.min(30, Math.round(dist / 40)));
  const cx = (from.x + x) / 2 + rand(-0.2, 0.2) * dist;
  const cy = (from.y + y) / 2 + rand(-0.2, 0.2) * dist;
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const e = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
    const px = (1 - e) ** 2 * from.x + 2 * (1 - e) * e * cx + e ** 2 * x;
    const py = (1 - e) ** 2 * from.y + 2 * (1 - e) * e * cy + e ** 2 * y;
    await page.mouse.move(px, py);
    await sleep(rand(4, 14));
  }
  mousePos.set(page, { x, y });
}

/** Scroll into view, glide the mouse to a random point inside the element, then click. */
export async function humanClick(page, locator, { button = "left", clickCount = 1, timeout } = {}) {
  await locator.scrollIntoViewIfNeeded({ timeout });
  const box = await locator.boundingBox({ timeout }).catch(() => null);
  if (!box || box.width < 1 || box.height < 1) {
    await locator.click({ button, clickCount, timeout });
    return;
  }
  const ox = box.width * rand(0.3, 0.7);
  const oy = box.height * rand(0.3, 0.7);
  const vx = box.x + ox;
  const vy = box.y + oy;
  const off = await pageScreenOffset(page);
  if (off && vx >= 0 && vy >= 0 && vx <= off.iw && vy <= off.ih) {
    // Run Playwright's full actionability & intercept checks before sending a real X11 click.
    await locator.click({ position: { x: ox, y: oy }, button, clickCount, trial: true, timeout });
    const tx = Math.max(0, Math.round(vx + off.ox));
    const ty = Math.max(0, Math.round(vy + off.oy));
    const from = await getX11Cursor(off.display);
    const btn = x11Button(button);
    const lines = buildCurvedGlide(from.x, from.y, tx, ty);
    lines.push(`sleep ${(rand(60, 180) / 1000).toFixed(3)}`);
    for (let c = 0; c < clickCount; c++) {
      lines.push(`mousedown ${btn}`);
      lines.push(`sleep ${(rand(35, 95) / 1000).toFixed(3)}`);
      lines.push(`mouseup ${btn}`);
      if (c + 1 < clickCount) lines.push(`sleep ${(rand(60, 130) / 1000).toFixed(3)}`);
    }
    try {
      await x11Run(off.display, lines.join("\n") + "\n");
      x11Cursor = { x: tx, y: ty };
      mousePos.set(page, { x: vx, y: vy });
      return;
    } catch {
      // Fall through to CDP click on transient X11 error.
    }
  }
  await humanMoveTo(page, vx, vy);
  await humanPause(60, 220);
  // locator.click still performs Playwright's actionability checks (visible, enabled, not covered).
  await locator.click({ position: { x: ox, y: oy }, button, clickCount, delay: rand(40, 110), timeout });
}

/** Click at viewport coordinates (CSS pixels, as shown on an annotated screenshot). */
export async function clickAt(page, x, y, { button = "left", clickCount = 1 } = {}) {
  const off = await pageScreenOffset(page);
  if (off && x >= 0 && y >= 0 && x <= off.iw && y <= off.ih) {
    const tx = Math.max(0, Math.round(x + off.ox));
    const ty = Math.max(0, Math.round(y + off.oy));
    const from = await getX11Cursor(off.display);
    const btn = x11Button(button);
    const lines = buildCurvedGlide(from.x, from.y, tx, ty);
    lines.push(`sleep ${(rand(60, 180) / 1000).toFixed(3)}`);
    for (let c = 0; c < clickCount; c++) {
      lines.push(`mousedown ${btn}`);
      lines.push(`sleep ${(rand(35, 95) / 1000).toFixed(3)}`);
      lines.push(`mouseup ${btn}`);
      if (c + 1 < clickCount) lines.push(`sleep ${(rand(60, 130) / 1000).toFixed(3)}`);
    }
    try {
      await x11Run(off.display, lines.join("\n") + "\n");
      x11Cursor = { x: tx, y: ty };
      mousePos.set(page, { x, y });
      return;
    } catch {}
  }
  await humanMoveTo(page, x, y);
  await humanPause(60, 220);
  await page.mouse.click(x, y, { button, clickCount, delay: rand(40, 110) });
}

function parseCoords(raw, label) {
  const parts = String(raw ?? "").split(",").map((s) => Number(s.trim()));
  if (parts.length !== 2 || !Number.isFinite(parts[0]) || !Number.isFinite(parts[1])) {
    throw new Error(`${label} requires 'x,y' coordinates`);
  }
  return { x: parts[0], y: parts[1] };
}

async function resolvePoint(page, { target, at, timeout, label }) {
  if (at !== undefined && at !== null && at !== "") {
    return parseCoords(at, label);
  }
  if (!target) {
    throw new Error(`${label} requires a target ref/selector or 'x,y' coordinates`);
  }
  const loc = resolveTarget(page, target);
  await loc.scrollIntoViewIfNeeded({ timeout });
  const box = await loc.boundingBox({ timeout }).catch(() => null);
  if (!box || box.width < 1 || box.height < 1) {
    throw new Error(`could not determine visible bounding box for ${target}`);
  }
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

/**
 * Click-and-drag from a source ref/selector or coordinates to a destination ref/selector,
 * destination coordinates, or relative pixel offset (dx, dy).
 * Works for HTML5 drag-and-drop, sliders, sortable lists, canvases, maps, and split panes.
 */
export async function humanDrag(
  page,
  { fromTarget, fromAt, toTarget, toAt, dx, dy, steps, holdMs = 0, button = "left", timeout } = {}
) {
  const start = await resolvePoint(page, { target: fromTarget, at: fromAt, timeout, label: "drag source" });
  let end;
  if ((toTarget !== undefined && toTarget !== "") || (toAt !== undefined && toAt !== "")) {
    end = await resolvePoint(page, { target: toTarget, at: toAt, timeout, label: "drag destination" });
  } else if (dx !== undefined || dy !== undefined) {
    const offX = dx === undefined ? 0 : Number(dx);
    const offY = dy === undefined ? 0 : Number(dy);
    if (!Number.isFinite(offX) || !Number.isFinite(offY)) {
      throw new Error("drag offset requires finite numeric dx/dy values");
    }
    end = { x: start.x + offX, y: start.y + offY };
  } else {
    throw new Error("drag requires a destination (to ref/selector, toAt 'x,y', or dx/dy offset)");
  }

  const dist = Math.hypot(end.x - start.x, end.y - start.y);
  const moveSteps =
    Number.isFinite(Number(steps)) && Number(steps) > 0
      ? Math.max(1, Math.min(100, Math.round(Number(steps))))
      : Math.max(14, Math.min(48, Math.round(dist / 14)));
  const clampedHold = Math.max(0, Math.min(5000, Number(holdMs) || 0));

  // Build a gentle cubic Bezier arc perpendicular to the drag vector (capped so narrow
  // sliders/tracks stay on target) and pace motion with a minimum-jerk profile.
  const nx = dist > 1 ? -(end.y - start.y) / dist : 0;
  const ny = dist > 1 ? (end.x - start.x) / dist : 0;
  const maxBow = Math.min(dist * 0.06, 14);
  const sign = Math.random() < 0.5 ? -1 : 1;
  const bow1 = sign * rand(0.35, 1.0) * maxBow;
  const bow2 = sign * rand(0.2, 0.85) * maxBow;
  const c1x = start.x + (end.x - start.x) * rand(0.25, 0.38) + nx * bow1;
  const c1y = start.y + (end.y - start.y) * rand(0.25, 0.38) + ny * bow1;
  const c2x = start.x + (end.x - start.x) * rand(0.62, 0.78) + nx * bow2;
  const c2y = start.y + (end.y - start.y) * rand(0.62, 0.78) + ny * bow2;
  const jitterAmp = moveSteps >= 4 ? Math.min(1.4, dist * 0.01) : 0;

  const off = await pageScreenOffset(page);
  if (
    off &&
    start.x >= 0 && start.y >= 0 && start.x <= off.iw && start.y <= off.ih &&
    end.x >= 0 && end.y >= 0 && end.x <= off.iw && end.y <= off.ih
  ) {
    const sx = Math.max(0, Math.round(start.x + off.ox));
    const sy = Math.max(0, Math.round(start.y + off.oy));
    const ex = Math.max(0, Math.round(end.x + off.ox));
    const ey = Math.max(0, Math.round(end.y + off.oy));
    const from = await getX11Cursor(off.display);
    const btn = x11Button(button);
    const lines = buildCurvedGlide(from.x, from.y, sx, sy);
    lines.push(`sleep ${(rand(35, 90) / 1000).toFixed(3)}`);
    lines.push(`mousedown ${btn}`);
    lines.push(`sleep ${((clampedHold > 0 ? clampedHold : rand(50, 120)) / 1000).toFixed(3)}`);
    let lastX = sx, lastY = sy;
    for (let i = 1; i <= moveSteps; i++) {
      let px = end.x;
      let py = end.y;
      const t = i / moveSteps;
      if (i < moveSteps && moveSteps >= 3) {
        const u = 10 * t ** 3 - 15 * t ** 4 + 6 * t ** 5;
        const m = 1 - u;
        const env = Math.sin(Math.PI * t);
        const j = jitterAmp > 0 ? rand(-jitterAmp, jitterAmp) * env : 0;
        px = m ** 3 * start.x + 3 * m ** 2 * u * c1x + 3 * m * u ** 2 * c2x + u ** 3 * end.x + nx * j;
        py = m ** 3 * start.y + 3 * m ** 2 * u * c1y + 3 * m * u ** 2 * c2y + u ** 3 * end.y + ny * j;
      }
      const ix = Math.max(0, Math.round(px + off.ox));
      const iy = Math.max(0, Math.round(py + off.oy));
      if (ix !== lastX || iy !== lastY) {
        lines.push(`mousemove ${ix} ${iy}`);
        lastX = ix;
        lastY = iy;
      }
      const pace = 1.35 - 0.65 * Math.sin(Math.PI * t);
      lines.push(`sleep ${((rand(6, 15) * pace) / 1000).toFixed(3)}`);
    }
    lines.push(`mousemove ${ex} ${ey}`);
    lines.push(`sleep ${(rand(50, 130) / 1000).toFixed(3)}`);
    lines.push(`mouseup ${btn}`);
    try {
      await x11Run(off.display, lines.join("\n") + "\n");
      x11Cursor = { x: ex, y: ey };
      mousePos.set(page, { x: end.x, y: end.y });
      return {
        from: { x: Math.round(start.x), y: Math.round(start.y) },
        to: { x: Math.round(end.x), y: Math.round(end.y) },
      };
    } catch {}
  }

  await humanMoveTo(page, start.x, start.y);
  await sleep(rand(35, 90));
  await page.mouse.down({ button });
  try {
    await sleep(clampedHold > 0 ? clampedHold : rand(50, 120));
    for (let i = 1; i <= moveSteps; i++) {
      let px = end.x;
      let py = end.y;
      const t = i / moveSteps;
      if (i < moveSteps && moveSteps >= 3) {
        // Minimum-jerk easing (zero velocity & acceleration at both endpoints)
        const u = 10 * t ** 3 - 15 * t ** 4 + 6 * t ** 5;
        const m = 1 - u;
        const env = Math.sin(Math.PI * t);
        const j = jitterAmp > 0 ? rand(-jitterAmp, jitterAmp) * env : 0;
        px = m ** 3 * start.x + 3 * m ** 2 * u * c1x + 3 * m * u ** 2 * c2x + u ** 3 * end.x + nx * j;
        py = m ** 3 * start.y + 3 * m ** 2 * u * c1y + 3 * m * u ** 2 * c2y + u ** 3 * end.y + ny * j;
      }
      await page.mouse.move(px, py);
      // Faster through mid-drag, slower takeoff and settle at the target
      const pace = 1.35 - 0.65 * Math.sin(Math.PI * t);
      await sleep(rand(6, 15) * pace);
    }
    await sleep(rand(50, 130));
  } finally {
    await page.mouse.up({ button }).catch(() => {});
  }
  mousePos.set(page, { x: end.x, y: end.y });
  return {
    from: { x: Math.round(start.x), y: Math.round(start.y) },
    to: { x: Math.round(end.x), y: Math.round(end.y) },
  };
}

/** Focus a field and type with human cadence (real X11 typing in headed mode for non-secret ASCII; CDP fallback). */
export async function humanType(page, locator, text, { clear = true, fast = false, secret = false, timeout } = {}) {
  if (fast) {
    await locator.fill(clear ? text : (await locator.inputValue({ timeout }).catch(() => "")) + text, { timeout });
    return;
  }
  await humanClick(page, locator, { timeout });
  await sleep(rand(35, 75));
  const display = x11Display();
  const canX11Type = Boolean(display && !secret && /^[\x20-\x7e]*$/.test(text));
  if (clear) {
    if (display) {
      await x11Run(display, "key --clearmodifiers ctrl+a BackSpace\n").catch(async () => {
        await page.keyboard.press("ControlOrMeta+A");
        await page.keyboard.press("Backspace");
      });
    } else {
      await page.keyboard.press("ControlOrMeta+A");
      await page.keyboard.press("Backspace");
    }
  }
  if (canX11Type) {
    // Type in variable-length chunks via execFile argv (never shell, preserves spaces & special chars).
    // Secrets deliberately bypass child processes so they never appear in /proc/<pid>/cmdline.
    const perChar = text.length > 120 ? [20, 48] : [40, 95];
    const pauseRange = text.length > 120 ? [30, 80] : [55, 160];
    let i = 0;
    while (i < text.length) {
      const chunkLen = Math.round(rand(3, 8));
      const chunk = text.slice(i, i + chunkLen);
      const delay = Math.round(rand(perChar[0], perChar[1]));
      await execFileAsync("xdotool", ["type", "--clearmodifiers", "--delay", String(delay), "--", chunk], {
        env: { ...process.env, DISPLAY: display },
        timeout: 15_000,
      });
      i += chunkLen;
      if (i < text.length) await sleep(rand(pauseRange[0], pauseRange[1]));
    }
    return;
  }
  const perChar = text.length > 120 ? [22, 55] : [35, 140];
  for (const ch of text) {
    await page.keyboard.type(ch);
    await humanPause(perChar[0], perChar[1]);
    if (ch === " ") await humanPause(70, 210); // word-boundary hesitation
  }
}

/** Wheel-scroll like a person. `how`: "down" | "up" | "top" | "bottom". */
export async function humanScroll(page, how = "down", px) {
  const size = await viewportSize(page);
  if (!mousePos.get(page)) await humanMoveTo(page, size.width / 2, size.height / 2);
  if (how === "top" || how === "bottom") {
    await page.evaluate((toTop) => window.scrollTo({ top: toTop ? 0 : document.documentElement.scrollHeight }), how === "top");
    return;
  }
  const off = await pageScreenOffset(page);
  if (off) {
    const remaining = px || Math.round(size.height * 0.8);
    const clicks = Math.max(1, Math.round(remaining / 110));
    const btn = how === "up" ? 4 : 5;
    const delay = Math.round(rand(75, 140));
    try {
      await x11Run(off.display, `click --repeat ${clicks} --delay ${delay} ${btn}\n`);
      await sleep(250);
      return;
    } catch {}
  }
  let remaining = px || Math.round(size.height * 0.8);
  const dir = how === "up" ? -1 : 1;
  while (remaining > 0) {
    const step = Math.min(remaining, Math.round(rand(80, 140)));
    await page.mouse.wheel(0, dir * step);
    remaining -= step;
    await humanPause(28, 75);
  }
  await sleep(250);
}

/** Scroll down repeatedly to trigger lazy/infinite loading. Stops early when nothing new loads. */
export async function autoScroll(page, rounds = 5) {
  let lastHeight = 0;
  for (let i = 0; i < rounds; i++) {
    await humanScroll(page, "down");
    await page.waitForLoadState("networkidle", { timeout: 2000 }).catch(() => {});
    const h = await page.evaluate(() => document.documentElement.scrollHeight).catch(() => 0);
    const atBottom = await page
      .evaluate(() => window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4)
      .catch(() => true);
    if (atBottom && h === lastHeight) break;
    lastHeight = h;
  }
}

export async function viewportSize(page) {
  return (
    page.viewportSize() ||
    (await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight })).catch(() => null)) || {
      width: 1440,
      height: 900,
    }
  );
}

// ---------------------------------------------------------------- snapshots

export const INTERACTIVE_ROLES = new Set([
  "button", "link", "textbox", "searchbox", "checkbox", "radio", "combobox", "listbox", "option",
  "menuitem", "menuitemcheckbox", "menuitemradio", "tab", "switch", "slider", "spinbutton", "treeitem",
]);

/**
 * Accessibility snapshot with element refs ([ref=e12]) usable by click/type/etc.
 * Covers iframes and shadow DOM. Refs stay valid until the next snapshot of the page.
 * `interactive` keeps only actionable elements, headings, and iframes.
 */
export async function aiSnapshot(page, { interactive = false, boxes = false } = {}) {
  const snap = await page.ariaSnapshot({ mode: "ai", boxes });
  if (!interactive) return snap;
  return snap
    .split("\n")
    .filter((line) => {
      const m = /^\s*- (\w+)/.exec(line);
      if (!m) return false;
      return INTERACTIVE_ROLES.has(m[1]) || m[1] === "heading" || m[1] === "iframe";
    })
    .join("\n");
}

/** Parse `- role "name" ... [ref=eN]` lines into { ref, role, name }. */
export function parseSnapshotRefs(snapshot) {
  const out = [];
  for (const line of snapshot.split("\n")) {
    const m = /^\s*- (\w+)(?: "((?:[^"\\]|\\.)*)")?.*?\[ref=([^\]]+)\]/.exec(line);
    if (m) out.push({ role: m[1], name: m[2] || "", ref: m[3] });
  }
  return out;
}

// ---------------------------------------------------------------- bot challenges

const CHALLENGE_TEXT_RE =
  /just a moment|attention required|verify (that )?you are (a )?human|are you a robot|checking (if the site connection is secure|your browser)|unusual traffic|press (&|and) hold|pardon our interruption|request (was )?blocked|access (is )?denied|captcha|ddos protection|please (confirm|wait)/i;

const PROVIDER_PATTERNS = {
  cloudflare: /challenges\.cloudflare\.com|cdn-cgi\/challenge-platform|just a moment|verify (that )?you are (a )?human|press (&|and) hold|cf_clearance/i,
  recaptcha: /google\.com\/recaptcha|recaptcha\.net|g-recaptcha|recaptcha-anchor/i,
  hcaptcha: /hcaptcha\.com|h-captcha/i,
  datadome: /captcha-delivery\.com|datadome|dd_cookie|geo\.captcha/i,
  perimeterx: /perimeterx|px-captcha|_px/i,
  arkose: /arkoselabs|funcaptcha/i,
  akamai: /akamai|_abck|bm-verify/i,
};

const PROVIDER_FRAME_RE = {
  cloudflare: /challenges\.cloudflare\.com|cdn-cgi\/challenge-platform/i,
  recaptcha: /google\.com\/recaptcha|recaptcha\.net/i,
  hcaptcha: /hcaptcha\.com/i,
  datadome: /captcha-delivery\.com|datadome/i,
  perimeterx: /perimeterx|px-captcha/i,
  arkose: /arkoselabs|funcaptcha/i,
  akamai: /akamai/i,
};

// The challenge widget usually lives in a cross-origin iframe. Find that frame,
// but never return the main frame: on demo pages the top-level URL itself matches
// e.g. /google\.com\/recaptcha/ or /hcaptcha\.com/, so `page.frames()[0]` would
// otherwise win and all clicks would land on the host page instead of the widget.
function providerFrames(page, provider) {
  const re = PROVIDER_FRAME_RE[provider];
  if (!re) return [];
  return page
    .frames()
    .filter((f) => f !== page.mainFrame() && f.url() && re.test(f.url()) && !/about:blank/.test(f.url()));
}

function challengeFrame(page, provider) {
  const candidates = providerFrames(page, provider);
  // Prefer the visible anchor/checkbox frame over hidden helpers (reCAPTCHA bframe, challenge frame).
  return candidates.find((f) => !/bframe/.test(f.url())) || candidates[0] || null;
}

const ANY_PROVIDER_RE = new RegExp(Object.values(PROVIDER_FRAME_RE).map((r) => r.source).join("|"));

/**
 * True when an interactive challenge window (image grid / drag puzzle) is already
 * open. Re-clicking the anchor checkbox would toggle it closed, so solveChallenge
 * must check this before touching the anchor.
 */
async function challengeWindowOpen(page) {
  // Primary: main-frame DOM scan. frameElement()/boundingBox() can miss
  // cross-origin OOPIFs; the DOM never does. Open window iframes are ~500px+
  // tall; the checkbox widget is ~76px and hidden bframes are 0x0.
  const domOpen = await page
    .evaluate(
      (reSrcs) => {
        const res = reSrcs.map((s) => new RegExp(s));
        return Array.from(document.querySelectorAll("iframe")).some((f) => {
          const r = f.getBoundingClientRect();
          if (r.height <= 150) return false;
          return res.some((re) => re.test(f.src || ""));
        });
      },
      Object.values(PROVIDER_FRAME_RE).map((r) => r.source),
    )
    .catch(() => false);
  if (domOpen) return true;
  // Fallback: frame handles (shadow DOM / nested; reCAPTCHA also expands its
  // grid inside the widget iframe itself).
  for (const f of page.frames()) {
    if (f === page.mainFrame() || !f.url() || !ANY_PROVIDER_RE.test(f.url())) continue;
    const el = await f.frameElement().catch(() => null);
    if (!el) continue;
    const b = await el.boundingBox().catch(() => null);
    if (b && b.height > 150) return true;
    const n = await f
      .locator('button:has-text("Skip"), button:has-text("Verify"), button:has-text("Next")')
      .count()
      .catch(() => 0);
    if (n > 0) return true;
  }
  return false;
}

/**
 * Clip rect covering the visible challenge widget(s) so handoff screenshots are
 * ≈ widget-sized at native resolution — no look/crop/zoom turns needed for the
 * agent's vision loop. Union of provider iframe bounding boxes (or the inline
 * .cf-turnstile container), plus a small pad.
 */
async function challengeClip(page, providers) {
  const union = (a, b) => ({
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    width: Math.max(a.x + a.width, b.x + b.width) - Math.min(a.x, b.x),
    height: Math.max(a.y + a.height, b.y + b.height) - Math.min(a.y, b.y),
  });
  let box = null;
  for (const name of providers || []) {
    const re = PROVIDER_FRAME_RE[name];
    if (!re) continue;
    for (const f of providerFrames(page, name)) {
      const el = await f.frameElement().catch(() => null);
      if (!el) continue;
      const b = await el.boundingBox().catch(() => null);
      if (b && b.width > 4) box = box ? union(box, b) : b;
    }
  }
  if (!box && (providers || []).includes("cloudflare")) {
    const r = await page
      .evaluate(() => {
        const el = document.querySelector(".cf-turnstile");
        if (!el) return null;
        const b = el.getBoundingClientRect();
        return { x: b.x, y: b.y, width: b.width, height: b.height };
      })
      .catch(() => null);
    if (r && r.width > 4) box = r;
  }
  if (!box) return null;
  const pad = 8;
  const clip = {
    x: Math.max(0, box.x - pad),
    y: Math.max(0, box.y - pad),
    width: box.width + pad * 2,
    height: box.height + pad * 2,
  };
  const vp = page.viewportSize();
  if (vp) {
    clip.width = Math.min(clip.width, vp.width - clip.x);
    clip.height = Math.min(clip.height, vp.height - clip.y);
  }
  return clip;
}

/** Best-effort handoff screenshot, tightly cropped to the challenge widget. */
async function challengeHandoffShot(page, providers, screenshotPath) {
  if (!screenshotPath) return null;
  try {
    fs.mkdirSync(path.dirname(screenshotPath), { recursive: true });
    const clip = await challengeClip(page, providers);
    await page.screenshot(clip ? { path: screenshotPath, clip } : { path: screenshotPath, fullPage: false });
    return screenshotPath;
  } catch {
    // screenshot is best-effort
    return null;
  }
}

/** A visible inline Cloudflare Turnstile widget (no recognizable provider frame URL). */
async function inlineTurnstile(page) {
  return page
    .evaluate(() => {
      const el = document.querySelector(".cf-turnstile");
      if (!el) return null;
      const r = el.getBoundingClientRect();
      if (r.width < 40 || r.height < 20) return null;
      const token = document.querySelector('input[name="cf-turnstile-response"]');
      return { visible: true, solved: Boolean(token && token.value) };
    })
    .catch(() => null);
}

async function challengeTokenPresent(page, provider) {
  if (provider === "recaptcha") {
    return page
      .evaluate(() => {
        const el = document.querySelector('textarea[name="g-recaptcha-response"], #g-recaptcha-response');
        return Boolean(el && el.value);
      })
      .catch(() => false);
  }
  if (provider === "hcaptcha") {
    return page
      .evaluate(() => {
        const el = document.querySelector('textarea[name="h-captcha-response"], [name="h-captcha-response"]');
        return Boolean(el && el.value);
      })
      .catch(() => false);
  }

  const cookies = await page.context().cookies().catch(() => []);
  const names = new Set(cookies.map((c) => c.name.toLowerCase()));
  if (provider === "cloudflare") {
    // A stale cf_clearance cookie does not mean an inline Turnstile widget is solved.
    const widget = await inlineTurnstile(page);
    if (widget?.visible) return widget.solved;
    return names.has("cf_clearance");
  }
  if (provider === "datadome") return names.has("datadome");
  if (provider === "perimeterx") return names.has("_px2") || names.has("_px3");
  if (provider === "akamai") return names.has("_abck");
  return false;
}

/** Detect a bot challenge from title/text/iframes, not from a bare clearance cookie. */
export async function detectChallenge(page) {
  const title = await page.title().catch(() => "");
  const text = await page.evaluate(() => (document.body?.innerText || "").slice(0, 4000)).catch(() => "");
  const frameUrls = page.frames().map((f) => f.url()).filter(Boolean);
  const hay = `${title}\n${text}\n${frameUrls.join("\n")}`;
  const challengeText = CHALLENGE_TEXT_RE.test(`${title}\n${text}`);
  const detected = [];

  for (const [name, re] of Object.entries(PROVIDER_PATTERNS)) {
    if (re.test(hay)) detected.push(name);
  }
  // Inline Turnstile widgets often render with no provider-matching iframe URL.
  if (!detected.includes("cloudflare") && (await inlineTurnstile(page))?.visible) {
    detected.push("cloudflare");
  }

  // A clearance cookie/token means the provider is no longer actively challenging.
  const active = [];
  for (const name of detected) {
    const token = await challengeTokenPresent(page, name);
    if ((name === "recaptcha" || name === "hcaptcha") && token) continue;
    if (token && !challengeText) continue;
    active.push(name);
  }

  const hasChallenge = active.length > 0 || (detected.length === 0 && challengeText);
  return {
    hasChallenge,
    providers: active,
    type: active[0] || (hasChallenge ? "generic" : null),
    title,
    text: text.slice(0, 900),
    frameUrls,
  };
}

/** Heuristic warnings: bot challenge / block page, login wall, HTTP errors. */
export async function detectIssues(page, status) {
  const warnings = [];
  if (status && status >= 400) warnings.push(`HTTP ${status} — the page may be an error or block page, not real content`);
  const challenge = await detectChallenge(page).catch(() => null);
  if (challenge?.hasChallenge) {
    warnings.push(`possible bot challenge / access block (${challenge.type}) on this page`);
  }
  const hasPassword = await page.locator("input[type=password]").count().catch(() => 0);
  if (hasPassword) warnings.push("login form detected (password field present)");
  return warnings;
}

// A point inside the challenge widget (left-side checkbox for Turnstile/reCAPTCHA).
async function challengeWidgetPoint(page, provider) {
  const frame = challengeFrame(page, provider);
  if (frame) {
    const bodyBox = await frame.locator("body").boundingBox({ timeout: 1500 }).catch(() => null);
    if (bodyBox && bodyBox.width > 0 && bodyBox.height > 0) {
      return {
        x: bodyBox.x + Math.min(32, bodyBox.width / 2),
        y: bodyBox.y + bodyBox.height / 2,
        frame,
      };
    }
  }

  const main = page
    .locator('button, [role="button"], .cf-turnstile, #challenge-stage')
    .filter({ hasText: /press|hold|verify|checkbox|confirm|slide|slider|drag/i })
    .first();
  if ((await main.count().catch(() => 0)) > 0) {
    const box = await main.boundingBox({ timeout: 1500 }).catch(() => null);
    if (box && box.width > 0 && box.height > 0) {
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    }
  }
  return null;
}

/** Visible bounding box of the real checkbox inside any provider widget frame. */
async function anchorBox(page, provider) {
  if (!PROVIDER_FRAME_RE[provider]) return null;
  const sel =
    provider === "recaptcha"
      ? '#recaptcha-anchor, .recaptcha-checkbox-border, [role="checkbox"]'
      : provider === "hcaptcha"
        ? '#checkbox, [role="checkbox"], .hcaptcha-checkbox, input[type="checkbox"]'
        : '[role="checkbox"], input[type="checkbox"], .cb-c';

  for (const frame of providerFrames(page, provider)) {
    const loc = frame.locator(sel).first();
    if ((await loc.count().catch(() => 0)) === 0) continue;
    const box = await loc.boundingBox({ timeout: 3_000 }).catch(() => null);
    if (box && box.width >= 8 && box.height >= 8) return box;
  }
  return null;
}

async function clickChallengeWidget(page, provider) {
  const anchor = await anchorBox(page, provider);
  if (anchor) {
    await clickAt(page, anchor.x + anchor.width / 2, anchor.y + anchor.height / 2);
    return "anchor-element";
  }

  const frame = challengeFrame(page, provider);
  if (frame) {
    const widget = frame
      .locator('[role="checkbox"], input[type="checkbox"], #recaptcha-anchor, #checkbox, label, button')
      .first();
    if ((await widget.count().catch(() => 0)) > 0) {
      try {
        await humanClick(page, widget, { timeout: 5_000 });
        return "widget-control";
      } catch {
        // fall through to coordinate click
      }
    }
    const point = await challengeWidgetPoint(page, provider);
    if (point) {
      await clickAt(page, point.x, point.y);
      return "widget-coordinate";
    }
  }

  const main = page
    .locator('#recaptcha-anchor, #checkbox, [role="checkbox"], .cf-turnstile, .g-recaptcha')
    .first();
  if ((await main.count().catch(() => 0)) > 0) {
    try {
      await humanClick(page, main, { timeout: 5_000 });
      return "main-control";
    } catch {
      // no-op
    }
  }

  const mainButton = page
    .locator('button, [role="button"]')
    .filter({ hasText: /verify|press|hold|confirm|checkbox|human|slide|slider|drag/i })
    .first();
  if ((await mainButton.count().catch(() => 0)) > 0) {
    try {
      await humanClick(page, mainButton, { timeout: 5_000 });
      return "main-button";
    } catch {
      // no-op
    }
  }
  return "not-found";
}

async function pressAndHoldChallenge(page, provider, holdMs = 3_500) {
  const point = await challengeWidgetPoint(page, provider);
  if (!point) return false;

  await humanMoveTo(page, point.x, point.y);
  await humanPause(80, 220);
  await page.mouse.down();
  const start = Date.now();
  try {
    while (Date.now() - start < holdMs) {
      await page.mouse.move(point.x + rand(-1.5, 1.5), point.y + rand(-1.5, 1.5));
      await humanPause(30, 90);
    }
  } finally {
    await page.mouse.up().catch(() => {});
  }
  return true;
}

async function waitForChallengeClearance(page, { timeout = 30_000, provider } = {}) {
  const deadline = Date.now() + timeout;
  let state = await detectChallenge(page);

  while (Date.now() < deadline) {
    const title = await page.title().catch(() => "");
    const text = await page.evaluate(() => (document.body?.innerText || "").slice(0, 1200)).catch(() => "");
    const token = await challengeTokenPresent(page, provider);
    const pageText = `${title}\n${text}`;

    if (provider === "recaptcha" || provider === "hcaptcha") {
      if (token) return { solved: true, state };
    } else if (provider === "cloudflare") {
      if (token && !/just a moment|verify (that )?you are (a )?human|press (&|and) hold|checking/i.test(pageText)) {
        return { solved: true, state };
      }
    } else if (provider === "datadome" || provider === "perimeterx" || provider === "akamai") {
      if (token && !/captcha|verify|blocked|access denied|please (confirm|wait)|robot/i.test(pageText)) {
        return { solved: true, state };
      }
    } else {
      const fresh = await detectChallenge(page);
      if (!fresh.hasChallenge) return { solved: true, state: fresh };
    }

    await humanPause(700, 1300);
    state = await detectChallenge(page);
  }

  return { solved: false, state };
}

/**
 * Try the standard autonomous challenge paths with a real browser:
 * Cloudflare interstitial/Turnstile/press-and-hold, DataDome JS/captcha,
 * reCAPTCHA v2 checkbox, hCaptcha checkbox, PerimeterX/Akamai JS challenges.
 * Image-grid captchas are left for the agent's vision (`look` + `click --at`).
 * No third-party solving service is used.
 */
export async function solveChallenge(page, { timeout = 30_000, screenshotPath = null } = {}) {
  const before = await detectChallenge(page);
  if (!before.hasChallenge) {
    return { solved: true, type: null, before, after: before, attempts: [], screenshotPath: null };
  }

  const providers = before.providers.length ? before.providers : [before.type || "generic"];
  const attempts = [];
  await humanPause(250, 650);

  // Never re-click the anchor while an interactive grid/drag window is open —
  // the click toggles it closed and destroys the puzzle. Hand off immediately
  // with a tight crop so the agent's vision loop can act on the live window.
  if (await challengeWindowOpen(page)) {
    attempts.push("handoff: interactive window already open");
    const after = await detectChallenge(page);
    return {
      solved: false,
      type: after.type || before.type,
      before,
      after,
      attempts,
      screenshotPath: await challengeHandoffShot(page, providers, screenshotPath),
    };
  }

  for (const provider of providers) {
    const text = `${before.title}\n${before.text}`;
    let action = "wait";

    if (provider === "cloudflare" && /press (&|and) hold/i.test(text)) {
      action = (await pressAndHoldChallenge(page, provider, 3_800)) ? "press-and-hold" : "wait";
    } else if (["cloudflare", "recaptcha", "hcaptcha", "datadome", "perimeterx", "arkose", "akamai"].includes(provider)) {
      action = await clickChallengeWidget(page, provider);

      if (provider === "datadome" && /slide|slider|drag/i.test(text)) {
        const point = await challengeWidgetPoint(page, provider);
        if (point) {
          await humanDrag(page, {
            fromAt: `${point.x},${point.y}`,
            dx: rand(90, 160),
            dy: 0,
            steps: 24,
          });
          action += "+slide";
        }
      }
    }

    attempts.push(`${provider}: ${action}`);
    // reCAPTCHA/hCaptcha outcomes arrive fast (token or open window); don't burn
    // the full timeout before handing off to agent vision.
    const fast = provider === "recaptcha" || provider === "hcaptcha";
    const wait = await waitForChallengeClearance(page, { timeout: fast ? Math.min(timeout, 6_000) : timeout, provider });
    if (wait.solved) {
      return {
        solved: true,
        type: provider,
        before,
        after: await detectChallenge(page),
        attempts,
        screenshotPath: null,
      };
    }

    // Image-grid reCAPTCHA/hCaptcha needs agent vision; stop and return a screenshot.
    if (provider === "recaptcha" || provider === "hcaptcha") break;
  }

  const after = await detectChallenge(page);
  const saved = after.hasChallenge ? await challengeHandoffShot(page, providers, screenshotPath) : null;

  return {
    solved: false,
    type: after.type || before.type,
    before,
    after,
    attempts,
    screenshotPath: saved,
  };
}

/** Values currently in password fields (all frames) — redacted from every output. */
export async function passwordValues(page) {
  const out = [];
  for (const frame of page.frames()) {
    const vals = await frame
      .evaluate(() => [...document.querySelectorAll("input[type=password],input[autocomplete=one-time-code],input[autocomplete^=cc-],input[name*=otp i],input[name*=token i],input[name*=secret i]")].map((i) => i.value).filter(Boolean))
      .catch(() => []);
    out.push(...vals);
  }
  return out;
}

export function redact(text, secrets) {
  let out = String(text);
  for (const s of secrets) {
    if (s && s.length >= 3) out = out.split(s).join("••••••");
  }
  return out;
}

// ---------------------------------------------------------------- text output

/** Slice long output with a paging hint. */
export function sliceText(text, offset = 0, max = 12000) {
  const total = text.length;
  const start = Math.max(0, Math.min(offset, total));
  const end = Math.min(total, start + max);
  let out = text.slice(start, end);
  if (end < total) out += `\n\n...[showing chars ${start}–${end} of ${total}; continue with --offset ${end}]`;
  else if (start > 0) out = `...[chars ${start}–${end} of ${total}]\n\n` + out;
  return out;
}

export async function extractMarkdown(page, { full = false } = {}) {
  const r = await page.evaluate(MARKDOWN_IN_PAGE, { full });
  const header = `${r.title ? `# ${r.title}\n` : ""}Source: ${r.url}\n\n`;
  return { ...r, markdown: header + r.markdown };
}

export async function mapLinks(page, { limit = 100, filter = "", allOrigins = false } = {}) {
  return page.evaluate(MAP_IN_PAGE, { maxLinks: limit, substr: filter.toLowerCase(), includeAllOrigins: allOrigins });
}

// ---------------------------------------------------------------- annotated screenshot

/**
 * Viewport screenshot with every visible interactive element outlined and labelled with its ref.
 * Drawn in a separate scratch tab, so nothing is injected into the target page.
 * Returns { path, elements: [{ ref, role, name, x, y, w, h }] } in viewport CSS pixels
 * (usable with `click --at x,y`).
 */
export async function annotatedScreenshot(page, outPath, { maxElements = 150 } = {}) {
  const snap = await aiSnapshot(page);
  const size = await viewportSize(page);
  const candidates = parseSnapshotRefs(snap).filter((e) => INTERACTIVE_ROLES.has(e.role)).slice(0, maxElements * 2);
  const elements = [];
  for (const el of candidates) {
    const box = await page.locator(`aria-ref=${el.ref}`).boundingBox({ timeout: 500 }).catch(() => null);
    if (!box || box.width < 2 || box.height < 2) continue;
    if (box.x + box.width < 0 || box.y + box.height < 0 || box.x > size.width || box.y > size.height) continue;
    elements.push({ ...el, x: Math.round(box.x), y: Math.round(box.y), w: Math.round(box.width), h: Math.round(box.height) });
    if (elements.length >= maxElements) break;
  }
  const png = await page.screenshot({ type: "png", mask:page.frames().map(f=>f.locator("input,textarea,[contenteditable=true],[data-private],[data-sensitive]")) });

  const COLORS = ["#e6194b", "#3cb44b", "#4363d8", "#f58231", "#911eb4", "#008080", "#9a6324", "#800000"];
  const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const boxesHtml = elements
    .map((e, i) => {
      const c = COLORS[i % COLORS.length];
      const ly = e.y >= 16 ? -16 : e.h;
      return `<div style="position:absolute;left:${e.x}px;top:${e.y}px;width:${e.w}px;height:${e.h}px;outline:2px solid ${c};">` +
        `<span style="position:absolute;left:-2px;top:${ly}px;background:${c};color:#fff;font:bold 12px/16px monospace;padding:0 3px;white-space:nowrap">${esc(e.ref)}</span></div>`;
    })
    .join("");
  const html = `<!doctype html><html><body style="margin:0"><div style="position:relative;width:${size.width}px;height:${size.height}px;background:url(data:image/png;base64,${png.toString("base64")}) no-repeat top left">${boxesHtml}</div></body></html>`;

  const scratch = await page.context().newPage();
  try {
    await scratch.setViewportSize({ width: size.width, height: size.height });
    await scratch.setContent(html);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    await scratch.screenshot({ path: outPath, clip: { x: 0, y: 0, width: size.width, height: size.height } });
  } finally {
    await scratch.close().catch(() => {});
    await page.bringToFront().catch(() => {});
  }
  return { path: outPath, elements };
}

// ---------------------------------------------------------------- in-page extractors

const MARKDOWN_IN_PAGE = ({ full }) => {
  const SKIP_TAGS = new Set([
    "SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "SVG", "IFRAME", "OBJECT", "EMBED", "CANVAS",
  ]);
  const CHROME_TAGS = new Set(["NAV", "HEADER", "FOOTER", "ASIDE"]);
  const NOISE_RE = /(cookie|consent|gdpr|onetrust|newsletter|popup|modal|banner|promo-bar|breadcrumb)/i;

  const cleanInline = (s) => (s || "").replace(/\s+/g, " ");
  const isHidden = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (el.hidden || el.getAttribute("aria-hidden") === "true") return true;
    const st = window.getComputedStyle(el);
    return st.display === "none" || st.visibility === "hidden";
  };
  const isNoise = (el) => {
    if (full || !el || el.nodeType !== 1) return false;
    if (CHROME_TAGS.has(el.tagName)) return true;
    const role = (el.getAttribute("role") || "").toLowerCase();
    if (role === "navigation" || role === "banner" || role === "contentinfo" || role === "dialog" || role === "alertdialog") {
      return true;
    }
    if (el.getAttribute("aria-modal") === "true") return true;
    const idClass = `${el.id || ""} ${typeof el.className === "string" ? el.className : ""}`;
    if (idClass.length < 180 && NOISE_RE.test(idClass) && (el.innerText || "").length < 600) {
      return true;
    }
    return false;
  };

  // Pick <main>/<article>/[role="main"] when it holds substantial page content; otherwise use cleaned body.
  let root = document.body;
  if (!full && document.body) {
    const bodyLen = (document.body.innerText || "").trim().length;
    const candidates = [
      document.querySelector("main"),
      document.querySelector('[role="main"]'),
      document.querySelector("article"),
    ].filter(Boolean);
    for (const cand of candidates) {
      const len = (cand.innerText || "").trim().length;
      if (len >= 200 && (bodyLen === 0 || len >= bodyLen * 0.28)) {
        root = cand;
        break;
      }
    }
  }

  const absUrl = (href) => {
    try {
      const u = new URL(href, location.href);
      return u.protocol === "http:" || u.protocol === "https:" ? u.href : "";
    } catch {
      return "";
    }
  };

  const renderTable = (tableEl) => {
    const rows = [...tableEl.querySelectorAll("tr")]
      .filter((tr) => !isHidden(tr))
      .map((tr) =>
        [...tr.children]
          .filter((c) => c.tagName === "TH" || c.tagName === "TD")
          .map((cell) => cleanInline(toMd(cell, true)).replace(/\|/g, "\\|").trim())
      )
      .filter((r) => r.length > 0 && r.some(Boolean));
    if (rows.length === 0) return "";
    const cols = Math.max(...rows.map((r) => r.length));
    const pad = (r) => Array.from({ length: cols }, (_, i) => r[i] || "");
    const head = pad(rows[0]);
    const sep = Array.from({ length: cols }, () => "---");
    const body = rows.slice(1).map(pad);
    return (
      "\n\n" +
      `| ${head.join(" | ")} |\n` +
      `| ${sep.join(" | ")} |\n` +
      body.map((r) => `| ${r.join(" | ")} |`).join("\n") +
      "\n\n"
    );
  };

  const toMd = (node, inlineOnly = false, depth = 0) => {
    if (!node) return "";
    if (node.nodeType === 3) {
      return node.nodeValue || "";
    }
    if (node.nodeType !== 1) return "";
    const el = node;
    if (SKIP_TAGS.has(el.tagName) || isHidden(el) || (el !== root && isNoise(el))) {
      return "";
    }

    const tag = el.tagName;
    const childrenMd = (inline = inlineOnly, nextDepth = depth) =>
      [...el.childNodes].map((c) => toMd(c, inline, nextDepth)).join("");

    if (tag === "BR") return inlineOnly ? " " : "  \n";
    if (tag === "HR") return inlineOnly ? " " : "\n\n---\n\n";

    if (/^H[1-6]$/.test(tag)) {
      const text = cleanInline(childrenMd(true)).trim();
      if (!text) return "";
      if (inlineOnly) return `**${text}**`;
      const level = Math.min(4, Number(tag[1]));
      return `\n\n${"#".repeat(level)} ${text}\n\n`;
    }

    if (tag === "PRE") {
      const code = (el.textContent || "").replace(/\n+$/, "");
      if (!code.trim()) return "";
      return inlineOnly ? `\`${cleanInline(code).trim()}\`` : `\n\n\`\`\`\n${code}\n\`\`\`\n\n`;
    }

    if (tag === "CODE") {
      const text = cleanInline(el.textContent || "").trim();
      return text ? `\`${text}\`` : "";
    }

    if (tag === "STRONG" || tag === "B") {
      const text = cleanInline(childrenMd(true)).trim();
      return text ? `**${text}**` : "";
    }

    if (tag === "EM" || tag === "I") {
      const text = cleanInline(childrenMd(true)).trim();
      return text ? `*${text}*` : "";
    }

    if (tag === "A") {
      const href = absUrl(el.getAttribute("href") || "");
      const label = cleanInline(childrenMd(true)).trim();
      if (!label) return "";
      if (!href) return label;
      return `[${label}](${href})`;
    }

    if (tag === "IMG") {
      const alt = cleanInline(el.getAttribute("alt") || "").trim();
      return alt ? `[Image: ${alt}]` : "";
    }

    if (tag === "BLOCKQUOTE") {
      const inner = childrenMd(false).trim();
      if (!inner) return "";
      if (inlineOnly) return inner;
      return (
        "\n\n" +
        inner
          .split("\n")
          .map((l) => `> ${l}`)
          .join("\n") +
        "\n\n"
      );
    }

    if (tag === "TABLE") {
      return renderTable(el);
    }

    if (tag === "UL" || tag === "OL") {
      const items = [...el.children].filter((c) => c.tagName === "LI" && !isHidden(c));
      if (items.length === 0) return "";
      const pad = "  ".repeat(Math.min(3, depth));
      const lines = items
        .map((li, idx) => {
          const marker = tag === "OL" ? `${idx + 1}.` : "-";
          const txt = toMd(li, false, depth + 1)
            .replace(/\n{2,}/g, "\n")
            .trim();
          if (!txt) return "";
          const firstAndRest = txt.split("\n");
          return (
            `${pad}${marker} ${firstAndRest[0]}` +
            (firstAndRest.length > 1
              ? "\n" + firstAndRest.slice(1).map((l) => `${pad}  ${l}`).join("\n")
              : "")
          );
        })
        .filter(Boolean);
      return lines.length > 0 ? `\n\n${lines.join("\n")}\n\n` : "";
    }

    if (tag === "LI") {
      return childrenMd(false, depth).trim();
    }

    if (tag === "P" || tag === "SECTION" || tag === "ARTICLE" || tag === "MAIN") {
      const inner = childrenMd(inlineOnly).trim();
      if (!inner) return "";
      return inlineOnly ? `${inner} ` : `\n\n${inner}\n\n`;
    }

    if (tag === "DIV") {
      const inner = childrenMd(inlineOnly);
      if (!inner.trim()) return "";
      return inlineOnly ? `${inner} ` : `\n${inner}\n`;
    }

    return childrenMd(inlineOnly);
  };

  const rawMd = toMd(root)
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  const description =
    document.querySelector('meta[name="description"]')?.getAttribute("content")?.trim() ||
    document.querySelector('meta[property="og:description"]')?.getAttribute("content")?.trim() ||
    "";

  const seenLinks = new Set();
  const links = [];
  for (const a of (root || document).querySelectorAll("a[href]")) {
    const href = absUrl(a.getAttribute("href") || "");
    if (!href || seenLinks.has(href)) continue;
    const text = cleanInline(a.textContent).trim().slice(0, 100);
    if (!text) continue;
    seenLinks.add(href);
    links.push({ text, href });
    if (links.length >= 40) break;
  }

  return {
    title: (document.title || "").trim(),
    url: location.href,
    description,
    markdown: rawMd,
    links,
  };
};

const MAP_IN_PAGE = ({ maxLinks, substr, includeAllOrigins }) => {
  const origin = location.origin;
  const clean = (s) => (s || "").replace(/\s+/g, " ").trim();
  const seen = new Set();
  const links = [];
  for (const a of document.querySelectorAll("a[href]")) {
    let u;
    try {
      u = new URL(a.getAttribute("href") || "", location.href);
    } catch {
      continue;
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") continue;
    if (!includeAllOrigins && u.origin !== origin) continue;
    u.hash = "";
    const href = u.href;
    if (seen.has(href)) continue;
    const text = clean(a.textContent || a.getAttribute("aria-label") || "").slice(0, 100);
    if (substr && !href.toLowerCase().includes(substr) && !text.toLowerCase().includes(substr)) {
      continue;
    }
    seen.add(href);
    links.push({ text, href });
    if (links.length >= maxLinks) break;
  }
  return {
    url: location.href,
    title: document.title,
    count: links.length,
    links,
  };
};

// ---------------------------------------------------------------- forms & smart combobox

const FORM_CONTROL_ROLES = new Set([
  "textbox",
  "searchbox",
  "combobox",
  "listbox",
  "checkbox",
  "radio",
  "switch",
  "spinbutton",
  "slider",
]);

/**
 * Inspect all interactive form controls on the current page (including iframes),
 * returning live aria-refs, labels, required status, current values (passwords redacted),
 * select options, submit/upload buttons, and visible validation errors.
 */
export async function inspectForms(page) {
  const snap = await aiSnapshot(page, { interactive: false });
  const refs = parseSnapshotRefs(snap);

  const fields = [];
  const buttons = [];

  for (const item of refs) {
    if (FORM_CONTROL_ROLES.has(item.role)) {
      if (fields.length >= 70) continue;
      const loc = resolveTarget(page, item.ref);
      const meta = await loc
        .evaluate((el) => {
          const tag = el.tagName ? el.tagName.toLowerCase() : "";
          const inputType = (el.getAttribute("type") || "").toLowerCase();
          const role = el.getAttribute("role") || "";
          const required = Boolean(el.required || el.getAttribute("aria-required") === "true");
          const disabled = Boolean(el.disabled || el.getAttribute("aria-disabled") === "true");
          const invalid = el.getAttribute("aria-invalid") === "true";
          const placeholder = (el.getAttribute("placeholder") || "").trim();
          const validationMessage = typeof el.validationMessage === "string" ? el.validationMessage.trim() : "";

          // Derive best human label if accessible name is empty
          let fallbackLabel = (el.getAttribute("aria-label") || "").trim();
          if (!fallbackLabel && el.id) {
            const lbl = el.ownerDocument.querySelector(`label[for="${CSS.escape(el.id)}"]`);
            if (lbl) fallbackLabel = (lbl.textContent || "").replace(/\s+/g, " ").trim();
          }
          if (!fallbackLabel) {
            const closestLabel = el.closest("label");
            if (closestLabel) fallbackLabel = (closestLabel.textContent || "").replace(/\s+/g, " ").trim();
          }
          if (!fallbackLabel) fallbackLabel = placeholder || el.getAttribute("name") || "";

          let value = "";
          let empty = true;
          let options = [];

          if (tag === "input" && (inputType === "password" || /one-time-code|cc-|password/i.test(el.autocomplete) || /otp|secret|token/i.test(el.name))) {
            value = el.value ? "[PASSWORD SET]" : "";
            empty = !el.value;
          } else if (tag === "input" && (inputType === "checkbox" || inputType === "radio")) {
            value = el.checked ? "checked" : "unchecked";
            empty = !el.checked;
          } else if (role === "checkbox" || role === "radio" || role === "switch") {
            const checked = el.getAttribute("aria-checked") === "true";
            value = checked ? "checked" : "unchecked";
            empty = !checked;
          } else if (tag === "input" && inputType === "file") {
            const names = el.files ? Array.from(el.files).map((f) => f.name) : [];
            value = names.join(", ");
            empty = names.length === 0;
          } else if (tag === "select") {
            const sel = Array.from(el.selectedOptions || [])
              .map((o) => (o.textContent || o.value || "").trim())
              .filter(Boolean);
            value = sel.join(", ");
            empty = !el.value || sel.length === 0;
            options = Array.from(el.options || [])
              .map((o) => (o.textContent || o.value || "").trim())
              .filter(Boolean)
              .slice(0, 12);
          } else if (tag === "input" || tag === "textarea") {
            value = String(el.value || "").trim().slice(0, 140);
            empty = value.length === 0;
          } else {
            value = (el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 140);
            empty = value.length === 0 || value === placeholder;
          }

          return {
            tag,
            inputType,
            required,
            disabled,
            invalid,
            validationMessage,
            fallbackLabel: fallbackLabel.slice(0, 120),
            value,
            empty,
            options,
          };
        })
        .catch(() => null);

      if (!meta) continue;
      const label = (item.name || meta.fallbackLabel || "(unlabeled)").slice(0, 120);
      const kind =
        meta.tag === "select"
          ? "select"
          : meta.tag === "textarea"
          ? "textarea"
          : meta.tag === "input" && meta.inputType
          ? meta.inputType
          : item.role;

      fields.push({
        ref: item.ref,
        kind,
        role: item.role,
        label,
        required: meta.required,
        disabled: meta.disabled,
        invalid: meta.invalid,
        validationMessage: meta.validationMessage,
        value: meta.value,
        empty: meta.empty,
        options: meta.options,
      });
    } else if (item.role === "button") {
      if (buttons.length >= 25) continue;
      const loc = resolveTarget(page, item.ref);
      const meta = await loc
        .evaluate((el) => ({
          disabled: Boolean(el.disabled || el.getAttribute("aria-disabled") === "true"),
          type: (el.getAttribute("type") || "").toLowerCase(),
        }))
        .catch(() => ({ disabled: false, type: "" }));
      const name = (item.name || "").trim();
      if (!name) continue;
      const isInteresting =
        meta.type === "submit" ||
        /submit|apply|next|continue|save|upload|attach|resume|cv|sign in|log in|send|confirm|checkout/i.test(name);
      if (isInteresting) {
        buttons.push({ ref: item.ref, name: name.slice(0, 80), disabled: meta.disabled });
      }
    }
  }

  // Also detect hidden <input type="file"> controls not represented in the ARIA tree
  const fileInputs = await page
    .evaluate(() => {
      const out = [];
      for (const el of document.querySelectorAll('input[type="file"]')) {
        const names = el.files ? Array.from(el.files).map((f) => f.name) : [];
        let label = el.getAttribute("aria-label") || el.getAttribute("name") || el.id || "file";
        if (el.id) {
          const lbl = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
          if (lbl) label = (lbl.textContent || "").replace(/\s+/g, " ").trim();
        }
        const selector = el.id
          ? `#${CSS.escape(el.id)}`
          : el.getAttribute("name")
          ? `input[type="file"][name="${el.getAttribute("name")}"]`
          : 'input[type="file"]';
        out.push({
          selector,
          label: label.slice(0, 100),
          required: Boolean(el.required || el.getAttribute("aria-required") === "true"),
          value: names.join(", "),
          empty: names.length === 0,
        });
        if (out.length >= 10) break;
      }
      return out;
    })
    .catch(() => []);

  const validationErrors = await page
    .evaluate(() => {
      const msgs = new Set();
      const sels = '[role="alert"], [aria-live="assertive"], .error, .field-error, .form-error, [data-error]';
      for (const el of document.querySelectorAll(sels)) {
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        const txt = (el.textContent || "").replace(/\s+/g, " ").trim();
        if (txt && txt.length <= 220) msgs.add(txt);
        if (msgs.size >= 8) break;
      }
      return [...msgs];
    })
    .catch(() => []);

  const requiredEmptyCount =
    fields.filter((f) => f.required && f.empty).length +
    fileInputs.filter((f) => f.required && f.empty).length;

  const lines = [];
  if (fields.length === 0 && fileInputs.length === 0) {
    lines.push("form fields: none detected on current page");
  } else {
    lines.push(
      `form fields (${fields.length + fileInputs.length} total${requiredEmptyCount > 0 ? `, ${requiredEmptyCount} required empty` : ""}):`
    );
    for (const f of fields) {
      const tags = [
        f.required ? "REQUIRED" : "",
        f.disabled ? "disabled" : "",
        f.invalid ? "INVALID" : "",
      ].filter(Boolean);
      const tagStr = tags.length ? ` (${tags.join(", ")})` : "";
      const valStr = f.value ? JSON.stringify(f.value) : '""';
      const optStr = f.options.length ? ` | options: ${f.options.join(", ")}` : "";
      const errStr = f.validationMessage ? ` | error: ${f.validationMessage}` : "";
      lines.push(`- [${f.ref}] ${f.kind} "${f.label}"${tagStr} = ${valStr}${optStr}${errStr}`);
    }
    for (const fi of fileInputs) {
      const reqStr = fi.required ? " (REQUIRED)" : "";
      lines.push(`- [${fi.selector}] file "${fi.label}"${reqStr} = ${fi.value ? JSON.stringify(fi.value) : "(none)"}`);
    }
  }
  if (buttons.length > 0) {
    lines.push(
      "action buttons: " +
        buttons.map((b) => `[${b.ref}] "${b.name}"${b.disabled ? " (disabled)" : ""}`).join(" · ")
    );
  }
  if (validationErrors.length > 0) {
    lines.push("validation errors: " + validationErrors.map((e) => JSON.stringify(e)).join(" | "));
  }

  return {
    text: lines.join("\n"),
    data: {
      fields,
      fileInputs,
      buttons,
      validationErrors,
      requiredEmptyCount,
    },
  };
}

/**
 * Select an option from either a native <select> OR a custom ARIA/React combobox/listbox
 * (Ashby, Greenhouse, Lever, Workday, Radix, MUI, React-Select).
 */
export async function smartSelect(page, locator, values, { timeout = 15_000 } = {}) {
  const list = Array.isArray(values) ? values : [values];
  const primary = String(list[0] ?? "").trim();
  if (!primary) throw new Error("select requires a non-empty value");

  const meta = await locator
    .evaluate((el) => ({
      tag: el.tagName ? el.tagName.toLowerCase() : "",
      role: (el.getAttribute("role") || "").toLowerCase(),
      isInput: el.tagName === "INPUT" || Boolean(el.querySelector("input")),
    }))
    .catch(() => ({ tag: "", role: "", isInput: false }));

  // 1. Native <select>
  if (meta.tag === "select") {
    try {
      return await locator.selectOption(list, { timeout });
    } catch {
      try {
        return await locator.selectOption(
          list.map((label) => ({ label })),
          { timeout }
        );
      } catch {
        // Case-insensitive exact or substring match on native <option> labels
        const needle = primary.toLowerCase();
        const opts = await locator.evaluate((el) =>
          Array.from(el.options || []).map((o) => ({
            value: o.value,
            label: (o.textContent || "").trim(),
          }))
        );
        const exact = opts.find((o) => o.label.toLowerCase() === needle || o.value.toLowerCase() === needle);
        const partial = exact || opts.find((o) => o.label.toLowerCase().includes(needle));
        if (partial) {
          return await locator.selectOption(partial.value, { timeout });
        }
        const preview = opts
          .map((o) => o.label)
          .filter(Boolean)
          .slice(0, 10)
          .join(", ");
        throw new Error(`option "${primary}" not found in <select>${preview ? ` (available: ${preview})` : ""}`);
      }
    }
  }

  // 2. Custom ARIA / React combobox or listbox button
  await humanClick(page, locator, { timeout });
  await sleep(250);

  const findVisibleOption = async (needleRaw) => {
    const needle = needleRaw.toLowerCase();
    const optionSel = '[role="option"], [role="menuitem"], [role="listbox"] li, [data-radix-collection-item], [class*="option"]';
    const candidates = page.locator(optionSel);
    const count = Math.min(await candidates.count().catch(() => 0), 80);
    const visibleLabels = [];
    let partialMatch = null;
    for (let i = 0; i < count; i++) {
      const item = candidates.nth(i);
      const vis = await item.isVisible().catch(() => false);
      if (!vis) continue;
      const txt = ((await item.innerText().catch(() => "")) || "").replace(/\s+/g, " ").trim();
      if (!txt) continue;
      if (visibleLabels.length < 12) visibleLabels.push(txt.slice(0, 60));
      const low = txt.toLowerCase();
      if (low === needle) return { locator: item, matchedText: txt, visibleLabels };
      if (!partialMatch && low.includes(needle)) partialMatch = { locator: item, matchedText: txt };
    }
    return { locator: partialMatch?.locator || null, matchedText: partialMatch?.matchedText || null, visibleLabels };
  };

  let found = await findVisibleOption(primary);

  // If no option visible yet and combobox is searchable/typeable, type to filter and search again.
  if (!found.locator && (meta.isInput || meta.role === "combobox")) {
    await page.keyboard.press("ControlOrMeta+A").catch(() => {});
    await page.keyboard.type(primary, { delay: 25 }).catch(() => {});
    await sleep(350);
    found = await findVisibleOption(primary);
  }

  if (found.locator) {
    await humanClick(page, found.locator, { timeout });
    return [found.matchedText || primary];
  }

  await page.keyboard.press("Escape").catch(() => {});
  const hintList = found.visibleLabels.length ? ` (visible options: ${found.visibleLabels.join(", ")})` : "";
  throw new Error(`could not find dropdown option "${primary}"${hintList}`);
}
