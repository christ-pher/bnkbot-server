// bnk-browse stealth launcher.
//
// Strategy (most effective first):
//   1. Patchright instead of stock Playwright — removes CDP-level automation leaks
//      (Runtime.enable / Console.enable, automation command-line flags) that no
//      injected JS can hide.
//   2. Real Google Chrome (channel "chrome") when installed, running HEADED on a
//      virtual X display (Xvfb). A genuine headed browser has no headless tells, and
//      its UA, client hints, plugins, and window.chrome are all naturally consistent.
//   3. No spoofed user agent or viewport. Real Chrome values are better than fake ones.
//   4. Normalize only container-specific leaks (software WebGL, host CPU/RAM values,
//      missing plugins in headless fallback, single-language locale) with native-looking
//      overrides hidden behind Function.prototype.toString.
//   5. Keep locale, Accept-Language, timezone, screen, and proxy coherent so the
//      browser persona matches the network path instead of contradicting it.
//   6. Harden launch/lifecycle for Docker: Xvfb on demand, sandbox flags for root,
//      profile-lock retry, Patchright -> Playwright fallback, and optional proxy.
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

const DEFAULT_PROFILE = process.env.BNK_BROWSER_PROFILE || "/workspace/.browser-profile";
export const DEFAULT_PROFILE_DIR = path.resolve(DEFAULT_PROFILE);

const BROWSE_SOCK = process.env.BNK_BROWSE_SOCK || "/tmp/bnk-browse.sock";
const XVFB_DISPLAY = process.env.BNK_BROWSER_DISPLAY || ":99";
const DEFAULT_SCREEN = { width: 1920, height: 1080 };

const CHROME_CANDIDATES = [
  "/opt/google/chrome/chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
];

export const DEFAULT_WEBGL = {
  vendor: "Google Inc. (Intel)",
  renderer: "ANGLE (Intel, Mesa Intel(R) UHD Graphics 620 (KBL GT2), OpenGL 4.6)",
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseScreen(raw) {
  if (raw && typeof raw === "object") {
    const width = Number(raw.width);
    const height = Number(raw.height);
    if (Number.isFinite(width) && Number.isFinite(height)) {
      return { width: Math.round(width), height: Math.round(height) };
    }
  }
  const m = /^(\d+)\s*[xX]\s*(\d+)$/.exec(String(raw || "").trim());
  if (!m) return DEFAULT_SCREEN;
  return {
    width: Math.max(800, Math.min(3840, Number(m[1]))),
    height: Math.max(600, Math.min(2160, Number(m[2]))),
  };
}

const SCREEN = parseScreen(process.env.BNK_BROWSER_SCREEN);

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

function findChromePath() {
  for (const p of CHROME_CANDIDATES) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function intEnv(name, fallback) {
  const n = Number.parseInt(process.env[name] || "", 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// Use RAM-backed /dev/shm when the container mounts >= 256 MiB; fall back to /tmp otherwise.
function shouldDisableDevShm() {
  try {
    const st = fs.statfsSync("/dev/shm");
    return st.bsize * st.blocks < 256 * 1024 * 1024;
  } catch {
    return true;
  }
}

/**
 * Stop the bnk-browse daemon (if running) so its browser releases the profile.
 * Resolves true if a daemon was stopped.
 */
export async function stopBrowseDaemon() {
  if (!fs.existsSync(BROWSE_SOCK)) return false;

  const replied = await new Promise((resolve) => {
    const sock = net.connect(BROWSE_SOCK);
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      try {
        sock.destroy();
      } catch {}
      resolve(value);
    };
    sock.setTimeout(5_000, () => finish(false));
    sock.on("connect", () => sock.write(JSON.stringify({ argv: ["stop"] }) + "\n"));
    sock.on("data", () => {});
    sock.on("end", () => finish(true));
    sock.on("error", () => finish(false));
  });

  if (!replied) {
    try {
      fs.unlinkSync(BROWSE_SOCK);
    } catch {}
    return false;
  }

  const deadline = Date.now() + 10_000;
  while (fs.existsSync(BROWSE_SOCK) && Date.now() < deadline) await sleep(100);
  await sleep(300); // let Chrome release the profile lock
  return true;
}

async function loadChromiumEngines() {
  const engines = [];
  for (const name of ["patchright", "patchright-core", "playwright-core", "playwright"]) {
    try {
      const mod = await import(name);
      if (mod.chromium) engines.push({ chromium: mod.chromium, engine: name });
    } catch {
      // try the next engine
    }
  }
  return engines;
}

// Returns true when a usable X display is available, starting Xvfb on demand.
async function ensureDisplay(screen) {
  const current = displaySocket(process.env.DISPLAY);
  if (current && fs.existsSync(current)) return true;

  const xvfb = which("Xvfb");
  if (!xvfb) return false;

  const display = XVFB_DISPLAY;
  const sock = displaySocket(display);
  if (!fs.existsSync(sock)) {
    const child = spawn(
      xvfb,
      [
        display,
        "-screen", "0", `${screen.width}x${screen.height}x24`,
        "-dpi", "96",
        "-nolisten", "tcp",
        "-ac",
      ],
      { detached: true, stdio: "ignore" }
    );
    child.unref();
    const deadline = Date.now() + 5_000;
    while (!fs.existsSync(sock) && Date.now() < deadline) await sleep(100);
  }
  if (!fs.existsSync(sock)) return false;
  process.env.DISPLAY = display;
  return true;
}

function resolveLanguages(locale) {
  const raw = process.env.BNK_BROWSER_LANGUAGES;
  if (raw) {
    return raw.split(",").map((s) => s.trim()).filter(Boolean);
  }
  const base = String(locale || "en-US").split("-")[0];
  return base && base !== locale ? [locale, base] : [locale];
}

function acceptLanguageHeader(languages) {
  if (process.env.BNK_BROWSER_ACCEPT_LANGUAGE) return process.env.BNK_BROWSER_ACCEPT_LANGUAGE;
  return languages
    .map((lang, i) => (i === 0 ? lang : `${lang};q=${Math.max(0.1, 0.9 - i * 0.1).toFixed(1)}`))
    .join(",");
}

function resolveProxy(optProxy) {
  if (optProxy) return optProxy;
  const raw = process.env.BNK_BROWSER_PROXY;
  if (!raw) return undefined;

  let server = raw;
  let username = process.env.BNK_BROWSER_PROXY_USERNAME;
  let password = process.env.BNK_BROWSER_PROXY_PASSWORD;

  try {
    const u = new URL(raw);
    if (u.username || u.password) {
      server = `${u.protocol}//${u.host}`;
      if (u.username) username = decodeURIComponent(u.username);
      if (u.password) password = decodeURIComponent(u.password);
    }
  } catch {
    // leave the raw server string; Playwright will validate it
  }

  return {
    server,
    ...(username ? { username } : {}),
    ...(password ? { password } : {}),
    ...(process.env.BNK_BROWSER_PROXY_BYPASS ? { bypass: process.env.BNK_BROWSER_PROXY_BYPASS } : {}),
  };
}

// Runs in every page/frame before site scripts. Must be self-contained.
const FINGERPRINT_PATCH = ({
  webgl,
  languages,
  maxHardwareConcurrency,
  maxDeviceMemory,
  ensurePlugins,
}) => {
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
  const toStringDesc = Object.getOwnPropertyDescriptor(Function.prototype, "toString");
  if (toStringDesc) {
    Object.defineProperty(Function.prototype, "toString", { ...toStringDesc, value: toStringProxy });
  }

  const patchGetter = (proto, prop, transform) => {
    if (!proto) return;
    const desc = Object.getOwnPropertyDescriptor(proto, prop);
    if (!desc || typeof desc.get !== "function") return;
    const original = desc.get;
    const patched = new Proxy(original, {
      apply(target, thisArg, args) {
        return transform(Reflect.apply(target, thisArg, args));
      },
    });
    disguise.set(patched, original);
    Object.defineProperty(proto, prop, { ...desc, get: patched });
  };

  // Patch only when the real value would look container-specific.
  if (typeof navigator.webdriver !== "undefined" && navigator.webdriver !== false) {
    patchGetter(Navigator.prototype, "webdriver", () => false);
  }

  if (languages && languages.length && navigator.languages.join(",") !== languages.join(",")) {
    patchGetter(Navigator.prototype, "languages", () => languages.slice());
  }

  if (maxHardwareConcurrency && navigator.hardwareConcurrency > maxHardwareConcurrency) {
    patchGetter(Navigator.prototype, "hardwareConcurrency", (v) =>
      Math.min(Number(v) || 0, maxHardwareConcurrency)
    );
  }

  if (maxDeviceMemory && navigator.deviceMemory != null && navigator.deviceMemory > maxDeviceMemory) {
    patchGetter(Navigator.prototype, "deviceMemory", (v) =>
      Math.min(Number(v) || 0, maxDeviceMemory)
    );
  }

  // Headless fallback can expose zero plugins/MIME types. Give it the real Chrome PDF
  // viewer shape without changing the headed Chrome case.
  if (ensurePlugins && navigator.plugins.length === 0 && self.PluginArray && self.Plugin) {
    const makePlugin = (name) => {
      const plugin = Object.create(Plugin.prototype);
      const item = (i) => (i === 0 ? plugin : null);
      const namedItem = (n) => (n === name ? plugin : null);
      Object.defineProperties(plugin, {
        name: { value: name, enumerable: true },
        filename: { value: "internal-pdf-viewer", enumerable: true },
        description: { value: "Portable Document Format", enumerable: true },
        length: { value: 1, enumerable: false },
        item: { value: item, enumerable: false },
        namedItem: { value: namedItem, enumerable: false },
        0: { value: plugin, enumerable: true },
      });
      return plugin;
    };

    const pluginList = [
      "PDF Viewer",
      "Chrome PDF Viewer",
      "Chromium PDF Viewer",
      "Microsoft Edge PDF Viewer",
      "WebKit built-in PDF",
    ].map(makePlugin);

    const plugins = Object.create(PluginArray.prototype);
    Object.defineProperties(plugins, {
      length: { value: pluginList.length, enumerable: false },
      item: { value: (i) => pluginList[i] || null, enumerable: false },
      namedItem: { value: (n) => pluginList.find((p) => p.name === n) || null, enumerable: false },
    });
    pluginList.forEach((p, i) => Object.defineProperty(plugins, i, { value: p, enumerable: true }));

    patchGetter(Navigator.prototype, "plugins", () => plugins);

    if (self.MimeTypeArray && self.MimeType) {
      const makeMime = (type) => {
        const mime = Object.create(MimeType.prototype);
        Object.defineProperties(mime, {
          type: { value: type, enumerable: true },
          description: { value: "Portable Document Format", enumerable: true },
          suffixes: { value: "pdf", enumerable: true },
          enabledPlugin: { value: pluginList[0], enumerable: true },
        });
        return mime;
      };

      const mimeList = ["application/pdf", "text/pdf"].map(makeMime);
      const mimeTypes = Object.create(MimeTypeArray.prototype);
      Object.defineProperties(mimeTypes, {
        length: { value: mimeList.length, enumerable: false },
        item: { value: (i) => mimeList[i] || null, enumerable: false },
        namedItem: { value: (n) => mimeList.find((m) => m.type === n) || null, enumerable: false },
      });
      mimeList.forEach((m, i) => Object.defineProperty(mimeTypes, i, { value: m, enumerable: true }));

      patchGetter(Navigator.prototype, "mimeTypes", () => mimeTypes);
    }

    if (typeof navigator.pdfViewerEnabled !== "undefined") {
      patchGetter(Navigator.prototype, "pdfViewerEnabled", () => true);
    }
  }

  // Real headed Chrome has window.chrome; headless fallback sometimes does not.
  if (!self.chrome) {
    Object.defineProperty(self, "chrome", {
      value: { loadTimes: function () {}, csi: function () {}, app: {} },
      writable: true,
      configurable: true,
    });
  }

  if (webgl) {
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
              return param === UNMASKED_VENDOR ? webgl.vendor : webgl.renderer;
            }
          }
          return Reflect.apply(target, thisArg, args);
        },
      });
      disguise.set(patched, original);
      Object.defineProperty(Ctx.prototype, "getParameter", { ...desc, value: patched });
    }
  }
};

/**
 * Launch a persistent, stealth-configured browser context.
 *
 * opts: profileDir, headless (force; default = headed when a display is available),
 *       channel ("chrome" | "chromium"), locale, languages, timezoneId, proxy, args,
 *       screen ({ width, height } or "1920x1080"), webgl ({ vendor, renderer } or false),
 *       maxHardwareConcurrency, maxDeviceMemory, ensurePlugins.
 *
 * Env overrides: BNK_BROWSER_TIMEZONE, BNK_BROWSER_LOCALE, BNK_BROWSER_LANGUAGES,
 *                BNK_BROWSER_ACCEPT_LANGUAGE, BNK_BROWSER_HEADLESS=1,
 *                BNK_BROWSER_CHANNEL, BNK_BROWSER_SCREEN, BNK_BROWSER_PROFILE,
 *                BNK_BROWSER_DISPLAY, BNK_BROWSER_PROXY,
 *                BNK_BROWSER_PROXY_USERNAME, BNK_BROWSER_PROXY_PASSWORD,
 *                BNK_BROWSER_PROXY_BYPASS, BNK_BROWSER_MAX_HARDWARE_CONCURRENCY,
 *                BNK_BROWSER_MAX_DEVICE_MEMORY, BNK_BROWSER_ENSURE_PLUGINS=0.
 */
export async function launchStealthContext(opts = {}) {
  const profileDir = path.resolve(opts.profileDir || DEFAULT_PROFILE_DIR);
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });

  // A standalone script and the bnk-browse daemon can't share one profile at the same time.
  if (!opts.fromDaemon && profileDir === DEFAULT_PROFILE_DIR) await stopBrowseDaemon();

  const engines = await loadChromiumEngines();
  if (engines.length === 0) {
    throw new Error("No browser engine found (install patchright, patchright-core, playwright-core, or playwright)");
  }

  const locale = opts.locale || process.env.BNK_BROWSER_LOCALE || "en-US";
  const languages = opts.languages || resolveLanguages(locale);
  const timezoneId =
    opts.timezoneId || process.env.BNK_BROWSER_TIMEZONE || process.env.TZ || undefined;
  const screen = parseScreen(opts.screen || process.env.BNK_BROWSER_SCREEN);

  const requestedChannel = opts.channel || process.env.BNK_BROWSER_CHANNEL;
  const chromePath = findChromePath();
  const channel =
    requestedChannel === "chromium"
      ? undefined
      : requestedChannel || (chromePath ? "chrome" : undefined);

  const explicitHeadless =
    opts.headless ?? (process.env.BNK_BROWSER_HEADLESS === "1" ? true : undefined);
  let haveDisplay = false;
  if (explicitHeadless !== true) haveDisplay = await ensureDisplay(screen);
  let headless = explicitHeadless ?? !haveDisplay;
  if (explicitHeadless === false && !haveDisplay) {
    process.stderr.write("[bnk-browse] no X display available; falling back to headless (more detectable)\n");
    headless = true;
  }

  const proxy = resolveProxy(opts.proxy);
  const maxHardwareConcurrency = opts.maxHardwareConcurrency ?? intEnv("BNK_BROWSER_MAX_HARDWARE_CONCURRENCY", 16);
  const maxDeviceMemory = opts.maxDeviceMemory ?? intEnv("BNK_BROWSER_MAX_DEVICE_MEMORY", 16);
  const ensurePlugins = opts.ensurePlugins ?? process.env.BNK_BROWSER_ENSURE_PLUGINS !== "0";
  const webgl = opts.webgl === false ? null : { ...DEFAULT_WEBGL, ...(opts.webgl || {}) };

  const extraArgs = [
    `--window-size=${screen.width},${screen.height}`,
    "--window-position=0,0",
    `--lang=${locale}`,
    `--accept-lang=${acceptLanguageHeader(languages)}`,
    ...(shouldDisableDevShm() ? ["--disable-dev-shm-usage"] : []),
    // Keep WebGL available on GPU-less VMs; the patch above hides SwiftShader.
    "--enable-unsafe-swiftshader",
    // Don't leak the container's internal Docker IP through WebRTC ICE candidates.
    "--webrtc-ip-handling-policy=disable_non_proxied_udp",
    "--force-webrtc-ip-handling-policy",
    // Remove residual automation tells even if Patchright misses one.
    "--disable-blink-features=AutomationControlled",
    "--no-first-run",
    "--no-default-browser-check",
    "--force-color-profile=srgb",
    "--force-device-scale-factor=1",
    "--password-store=basic",
    ...(typeof process.getuid === "function" && process.getuid() === 0
      ? ["--no-sandbox", "--disable-setuid-sandbox"]
      : []),
    ...(opts.args || []),
  ];

  let lastErr;
  for (const { chromium, engine } of engines) {
    if (engine !== "patchright" && engine !== "patchright-core") {
      process.stderr.write(
        `[bnk-browse] ${engine} selected (Patchright unavailable); stealth quality is lower\n`
      );
    }

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const context = await chromium.launchPersistentContext(profileDir, {
          channel,
          headless,
          timeout: 45_000,
          // Headed: let the real window define the viewport (no emulation mismatch).
          viewport: headless ? { width: 1440, height: 900 } : null,
          locale,
          ...(timezoneId ? { timezoneId } : {}),
          ...(timezoneId ? { env: { ...process.env, TZ: timezoneId } } : {}),
          ...(proxy ? { proxy } : {}),
          extraHTTPHeaders: {
            "Accept-Language": acceptLanguageHeader(languages),
          },
          args: extraArgs,
        });

        await context.addInitScript(FINGERPRINT_PATCH, {
          webgl,
          languages,
          maxHardwareConcurrency,
          maxDeviceMemory,
          ensurePlugins,
        });

        Object.defineProperty(context, "bnkStealth", {
          value: {
            engine,
            headless,
            channel: channel || "chromium",
            locale,
            languages,
            timezoneId: timezoneId || null,
            screen: { width: screen.width, height: screen.height },
            proxy: proxy ? { server: proxy.server, username: proxy.username || null } : null,
          },
          enumerable: false,
        });
        return context;
      } catch (err) {
        lastErr = err;
        const msg = String(err?.message || err);
        const lock = /ProcessSingleton|already in use|profile.*in use|SingletonLock/i.test(msg);
        if (lock && attempt === 0) {
          if (!opts.fromDaemon && profileDir === DEFAULT_PROFILE_DIR) {
            await stopBrowseDaemon();
          }
          await sleep(1_000);
          continue;
        }
        break;
      }
    }
  }

  throw lastErr;
}
