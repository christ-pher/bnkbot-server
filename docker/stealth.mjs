// bnk-browse stealth launcher.
//
// Strategy (most effective first):
//   1. Patchright instead of stock Playwright — removes CDP-level automation leaks
//      (Runtime.enable / Console.enable, automation command-line flags) that no
//      injected JS can hide.
//   2. Real Google Chrome (channel "chrome") when installed, running HEADED on a
//      virtual X display (Xvfb). A genuine headed browser has no headless tells, and
//      its UA, client hints, plugins, and window.chrome are all naturally consistent.
//   3. No spoofed user agent, viewport, or navigator properties — fake values that
//      disagree with the real browser are what fingerprinters look for.
//   4. One narrow patch: if WebGL reports a software rasterizer (SwiftShader/llvmpipe,
//      which is what a GPU-less VM has), report a plausible Linux Intel GPU instead,
//      with Function.prototype.toString masked so the override looks native.
//   5. WebRTC restricted so it can't leak the container's internal Docker IP.
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";

export const DEFAULT_PROFILE_DIR = "/workspace/.browser-profile";
const CHROME_PATH = "/opt/google/chrome/chrome";
const XVFB_DISPLAY = ":99";
const SCREEN = { width: 1920, height: 1080 };

export const DEFAULT_WEBGL = {
  vendor: "Google Inc. (Intel)",
  renderer: "ANGLE (Intel, Mesa Intel(R) UHD Graphics 620 (KBL GT2), OpenGL 4.6)",
};

const BROWSE_SOCK = process.env.BNK_BROWSE_SOCK || "/tmp/bnk-browse.sock";

/**
 * Stop the bnk-browse daemon (if running) so its browser releases the profile.
 * Resolves true if a daemon was stopped.
 */
export async function stopBrowseDaemon() {
  if (!fs.existsSync(BROWSE_SOCK)) return false;
  const replied = await new Promise((resolve) => {
    const sock = net.connect(BROWSE_SOCK, () => sock.write(JSON.stringify({ argv: ["stop"] }) + "\n"));
    sock.on("data", () => {});
    sock.on("end", () => resolve(true));
    sock.on("error", () => resolve(false));
  });
  if (!replied) {
    try {
      fs.unlinkSync(BROWSE_SOCK);
    } catch {}
    return false;
  }
  const deadline = Date.now() + 10_000;
  while (fs.existsSync(BROWSE_SOCK) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  await new Promise((r) => setTimeout(r, 300)); // let Chrome release the profile lock
  return true;
}

async function loadChromium() {
  try {
    const mod = await import("patchright");
    return { chromium: mod.chromium, engine: "patchright" };
  } catch {
    const mod = await import("playwright");
    return { chromium: mod.chromium, engine: "playwright" };
  }
}

function displaySocket(display) {
  const m = /^:(\d+)/.exec(display || "");
  return m ? `/tmp/.X11-unix/X${m[1]}` : null;
}

function which(bin) {
  for (const dir of (process.env.PATH || "").split(":")) {
    if (dir && fs.existsSync(`${dir}/${bin}`)) return `${dir}/${bin}`;
  }
  return null;
}

// Returns true when a usable X display is available, starting Xvfb on demand.
async function ensureDisplay() {
  const current = displaySocket(process.env.DISPLAY);
  if (current && fs.existsSync(current)) return true;

  const xvfb = which("Xvfb");
  if (!xvfb) return false;

  const sock = displaySocket(XVFB_DISPLAY);
  if (!fs.existsSync(sock)) {
    const child = spawn(
      xvfb,
      [XVFB_DISPLAY, "-screen", "0", `${SCREEN.width}x${SCREEN.height}x24`, "-nolisten", "tcp", "-ac"],
      { detached: true, stdio: "ignore" }
    );
    child.unref();
    const deadline = Date.now() + 5_000;
    while (!fs.existsSync(sock) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  if (!fs.existsSync(sock)) return false;
  process.env.DISPLAY = XVFB_DISPLAY;
  return true;
}

// Runs in every page/frame before site scripts. Must be self-contained.
const WEBGL_PATCH = ({ vendor, renderer }) => {
  const UNMASKED_VENDOR = 0x9245;
  const UNMASKED_RENDERER = 0x9246;
  const SOFTWARE_RE = /swiftshader|llvmpipe|softpipe|software/i;

  // Make patched functions stringify like the natives they replace.
  const nativeToString = Function.prototype.toString;
  const disguise = new WeakMap();
  const toStringProxy = new Proxy(nativeToString, {
    apply(target, thisArg, args) {
      return Reflect.apply(target, disguise.get(thisArg) || thisArg, args);
    },
  });
  disguise.set(toStringProxy, nativeToString);
  Object.defineProperty(Function.prototype, "toString", {
    ...Object.getOwnPropertyDescriptor(Function.prototype, "toString"),
    value: toStringProxy,
  });

  for (const Ctx of [self.WebGLRenderingContext, self.WebGL2RenderingContext]) {
    if (!Ctx) continue;
    const desc = Object.getOwnPropertyDescriptor(Ctx.prototype, "getParameter");
    if (!desc || typeof desc.value !== "function") continue;
    const original = desc.value;
    const patched = new Proxy(original, {
      apply(target, thisArg, args) {
        const param = args[0];
        if (param === UNMASKED_VENDOR || param === UNMASKED_RENDERER) {
          const realRenderer = Reflect.apply(target, thisArg, [UNMASKED_RENDERER]);
          if (typeof realRenderer === "string" && SOFTWARE_RE.test(realRenderer)) {
            return param === UNMASKED_VENDOR ? vendor : renderer;
          }
        }
        return Reflect.apply(target, thisArg, args);
      },
    });
    disguise.set(patched, original);
    Object.defineProperty(Ctx.prototype, "getParameter", { ...desc, value: patched });
  }
};

/**
 * Launch a persistent, stealth-configured browser context.
 *
 * opts: profileDir, headless (force; default = headed when a display is available),
 *       channel ("chrome" | "chromium"), locale, timezoneId, proxy, args (extra flags),
 *       webgl ({ vendor, renderer } or false to disable the WebGL patch).
 *
 * Env overrides: BNK_BROWSER_TIMEZONE, BNK_BROWSER_LOCALE, BNK_BROWSER_HEADLESS=1,
 *                BNK_BROWSER_CHANNEL.
 */
export async function launchStealthContext(opts = {}) {
  const profileDir = opts.profileDir || DEFAULT_PROFILE_DIR;
  fs.mkdirSync(profileDir, { recursive: true });
  // A standalone script and the bnk-browse daemon can't share one profile at the same time.
  if (!opts.fromDaemon && profileDir === DEFAULT_PROFILE_DIR) await stopBrowseDaemon();

  const { chromium, engine } = await loadChromium();
  if (engine !== "patchright") {
    process.stderr.write("[bnk-browse] patchright not found; falling back to stock playwright (less stealthy)\n");
  }

  const forceHeadless = opts.headless ?? (process.env.BNK_BROWSER_HEADLESS === "1" ? true : undefined);
  const headless = forceHeadless ?? !(await ensureDisplay());
  if (headless && forceHeadless === undefined) {
    process.stderr.write("[bnk-browse] no X display available; running headless (more detectable)\n");
  }

  const requestedChannel = opts.channel || process.env.BNK_BROWSER_CHANNEL;
  const channel =
    requestedChannel === "chromium"
      ? undefined
      : requestedChannel || (fs.existsSync(CHROME_PATH) ? "chrome" : undefined);

  const locale = opts.locale || process.env.BNK_BROWSER_LOCALE || "en-US";
  const timezoneId = opts.timezoneId || process.env.BNK_BROWSER_TIMEZONE || process.env.TZ || undefined;

  const context = await chromium.launchPersistentContext(profileDir, {
    channel,
    headless,
    // Headed: let the real window define the viewport (no emulation mismatch).
    viewport: headless ? { width: 1440, height: 900 } : null,
    locale,
    ...(timezoneId ? { timezoneId } : {}),
    ...(timezoneId ? { env: { ...process.env, TZ: timezoneId } } : {}),
    ...(opts.proxy ? { proxy: opts.proxy } : {}),
    args: [
      `--window-size=${SCREEN.width},${SCREEN.height}`,
      "--window-position=0,0",
      `--lang=${locale}`,
      "--disable-dev-shm-usage",
      // Keep WebGL available on GPU-less VMs (Chrome no longer auto-falls back).
      "--enable-unsafe-swiftshader",
      // Don't leak the container's internal IP through WebRTC ICE candidates.
      "--webrtc-ip-handling-policy=disable_non_proxied_udp",
      "--force-webrtc-ip-handling-policy",
      ...(opts.args || []),
    ],
  });

  const webgl = opts.webgl === false ? null : { ...DEFAULT_WEBGL, ...(opts.webgl || {}) };
  if (webgl) await context.addInitScript(WEBGL_PATCH, webgl);

  Object.defineProperty(context, "bnkStealth", {
    value: { engine, headless, channel: channel || "chromium", locale, timezoneId: timezoneId || null },
    enumerable: false,
  });
  return context;
}
