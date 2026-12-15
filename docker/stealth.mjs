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
export const DEFAULT_PERSONA_FILE = path.resolve(
  process.env.BNK_BROWSER_PERSONA_FILE || "/workspace/.browser-persona.json"
);

const BROWSE_SOCK = process.env.BNK_BROWSE_SOCK || "/tmp/bnk-browse.sock";
const XVFB_DISPLAY = process.env.BNK_BROWSER_DISPLAY || ":99";
const DEFAULT_SCREEN = { width: 1920, height: 1080 };

const CHROME_MAJOR = "136";
const CHROME_FULL = "136.0.7103.92";
const CHROME_BRANDS = [
  { brand: "Chromium", version: CHROME_MAJOR },
  { brand: "Google Chrome", version: CHROME_MAJOR },
  { brand: "Not.A/Brand", version: "99" },
];
const CHROME_FULL_BRANDS = [
  { brand: "Chromium", version: CHROME_FULL },
  { brand: "Google Chrome", version: CHROME_FULL },
  { brand: "Not.A/Brand", version: "99.0.0.0" },
];

export const PERSONA_PRESETS = Object.freeze({
  default: Object.freeze({}),
  "desktop-linux": Object.freeze({
    screen: { width: 1920, height: 1080 },
    viewport: null,
    deviceScaleFactor: 1,
    isMobile: false,
    hasTouch: false,
    maxTouchPoints: 0,
    platform: "Linux x86_64",
    webgl: {
      vendor: "Google Inc. (Intel)",
      renderer: "ANGLE (Intel, Mesa Intel(R) UHD Graphics 620 (KBL GT2), OpenGL 4.6)",
    },
    hardwareConcurrency: 8,
    deviceMemory: 8,
  }),
  "desktop-mac": Object.freeze({
    screen: { width: 1440, height: 900 },
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 2,
    isMobile: false,
    hasTouch: false,
    maxTouchPoints: 0,
    platform: "MacIntel",
    userAgent: `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME_MAJOR}.0.0.0 Safari/537.36`,
    userAgentMetadata: {
      brands: CHROME_BRANDS,
      fullVersionList: CHROME_FULL_BRANDS,
      fullVersion: CHROME_FULL,
      platform: "macOS",
      platformVersion: "15.2.0",
      architecture: "arm",
      model: "",
      mobile: false,
      bitness: "64",
      wow64: false,
    },
    webgl: {
      vendor: "Apple Inc.",
      renderer: "ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)",
    },
    hardwareConcurrency: 8,
    deviceMemory: 8,
  }),
  "desktop-windows": Object.freeze({
    screen: { width: 1920, height: 1080 },
    viewport: null,
    deviceScaleFactor: 1,
    isMobile: false,
    hasTouch: false,
    maxTouchPoints: 0,
    platform: "Win32",
    userAgent: `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME_MAJOR}.0.0.0 Safari/537.36`,
    userAgentMetadata: {
      brands: CHROME_BRANDS,
      fullVersionList: CHROME_FULL_BRANDS,
      fullVersion: CHROME_FULL,
      platform: "Windows",
      platformVersion: "15.0.0",
      architecture: "x86",
      model: "",
      mobile: false,
      bitness: "64",
      wow64: false,
    },
    webgl: {
      vendor: "Google Inc. (NVIDIA)",
      renderer: "ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)",
    },
    hardwareConcurrency: 8,
    deviceMemory: 8,
  }),
  "mobile-iphone": Object.freeze({
    screen: { width: 390, height: 844 },
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
    maxTouchPoints: 5,
    platform: "iPhone",
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.4 Mobile/15E148 Safari/604.1",
    userAgentMetadata: null,
    webgl: {
      vendor: "Apple Inc.",
      renderer: "Apple GPU",
    },
    hardwareConcurrency: 6,
    deviceMemory: null,
    ensurePlugins: false,
  }),
  "mobile-android": Object.freeze({
    screen: { width: 412, height: 915 },
    viewport: { width: 412, height: 915 },
    deviceScaleFactor: 2.625,
    isMobile: true,
    hasTouch: true,
    maxTouchPoints: 5,
    platform: "Linux armv8l",
    userAgent: `Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME_FULL} Mobile Safari/537.36`,
    userAgentMetadata: {
      brands: CHROME_BRANDS,
      fullVersionList: CHROME_FULL_BRANDS,
      fullVersion: CHROME_FULL,
      platform: "Android",
      platformVersion: "15.0.0",
      architecture: "",
      model: "Pixel 8",
      mobile: true,
      bitness: "",
      wow64: false,
    },
    webgl: {
      vendor: "Qualcomm",
      renderer: "Adreno (TM) 740",
    },
    hardwareConcurrency: 8,
    deviceMemory: 8,
    ensurePlugins: false,
  }),
});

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

function clampDim(val, min, max) {
  const n = Number(val);
  if (!Number.isFinite(n)) return undefined;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function parseScreen(raw, fallback = DEFAULT_SCREEN) {
  if (raw && typeof raw === "object") {
    const out = {};
    const w = clampDim(raw.width, 320, 3840);
    const h = clampDim(raw.height, 480, 2160);
    if (w !== undefined) out.width = w;
    if (h !== undefined) out.height = h;
    for (const [k, min, max] of [
      ["availWidth", 320, 3840],
      ["availHeight", 320, 2160],
      ["innerWidth", 320, 3840],
      ["innerHeight", 200, 2160],
      ["outerWidth", 320, 3840],
      ["outerHeight", 200, 2160],
    ]) {
      if (raw[k] !== undefined && raw[k] !== null) {
        const v = clampDim(raw[k], min, max);
        if (v !== undefined) out[k] = v;
      }
    }
    if (raw.visualViewport && typeof raw.visualViewport === "object") {
      const vv = {};
      const vw = clampDim(raw.visualViewport.width, 200, 3840);
      const vh = clampDim(raw.visualViewport.height, 200, 2160);
      const vs = Number(raw.visualViewport.scale);
      if (vw !== undefined) vv.width = vw;
      if (vh !== undefined) vv.height = vh;
      if (Number.isFinite(vs) && vs >= 0.25 && vs <= 5) vv.scale = vs;
      if (Object.keys(vv).length > 0) out.visualViewport = vv;
    }
    if (Object.keys(out).length > 0) {
      if (fallback && (out.width === undefined || out.height === undefined)) {
        return { width: fallback.width, height: fallback.height, ...out };
      }
      return out;
    }
  }
  const m = /^(\d+)\s*[xX]\s*(\d+)$/.exec(String(raw || "").trim());
  if (!m) return fallback;
  return {
    width: Math.max(320, Math.min(3840, Number(m[1]))),
    height: Math.max(480, Math.min(2160, Number(m[2]))),
  };
}

function sanitizeWebgl(raw) {
  if (raw === null || raw === false) return raw;
  if (!raw || typeof raw !== "object") return undefined;
  const out = {};
  if (typeof raw.vendor === "string" && raw.vendor.trim()) out.vendor = raw.vendor.trim();
  if (typeof raw.renderer === "string" && raw.renderer.trim()) out.renderer = raw.renderer.trim();
  if (Array.isArray(raw.extensions)) {
    out.extensions = raw.extensions.map((s) => String(s).trim()).filter(Boolean);
  }
  for (const key of [
    "maxTextureSize",
    "maxRenderbufferSize",
    "maxSamples",
    "maxVertexUniformVectors",
    "maxFragmentUniformVectors",
    "maxVaryingVectors",
    "maxVaryingComponents",
    "maxCombinedTextureImageUnits",
    "maxTextureImageUnits",
    "maxVertexTextureImageUnits",
    "maxVertexAttribs",
    "maxCubeMapTextureSize",
  ]) {
    if (raw[key] !== undefined && raw[key] !== null) {
      const n = Number(raw[key]);
      if (Number.isFinite(n) && n >= 0) out[key] = Math.round(n);
    }
  }
  if (Array.isArray(raw.maxViewportDims) && raw.maxViewportDims.length === 2) {
    const a = Number(raw.maxViewportDims[0]);
    const b = Number(raw.maxViewportDims[1]);
    if (Number.isFinite(a) && Number.isFinite(b) && a > 0 && b > 0) {
      out.maxViewportDims = [Math.round(a), Math.round(b)];
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeMediaDevices(raw) {
  if (raw === null) return null;
  if (!Array.isArray(raw)) return undefined;
  const validKinds = new Set(["audioinput", "audiooutput", "videoinput"]);
  const cleaned = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const kind = typeof item.kind === "string" ? item.kind.trim() : "";
    if (!validKinds.has(kind)) continue;
    cleaned.push({
      kind,
      label: typeof item.label === "string" ? item.label : "",
      deviceId: typeof item.deviceId === "string" ? item.deviceId : "",
      groupId: typeof item.groupId === "string" ? item.groupId : "",
    });
  }
  return cleaned;
}

function sanitizeProxy(raw) {
  if (raw === null) return null;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    return resolveProxy(undefined, trimmed);
  }
  if (!raw || typeof raw !== "object") return undefined;
  const server = typeof raw.server === "string" ? raw.server.trim() : "";
  if (!server) return null;
  return {
    server,
    ...(typeof raw.username === "string" && raw.username ? { username: raw.username } : {}),
    ...(typeof raw.password === "string" && raw.password ? { password: raw.password } : {}),
    ...(typeof raw.bypass === "string" && raw.bypass.trim() ? { bypass: raw.bypass.trim() } : {}),
  };
}

export function sanitizePersonaPatch(input) {
  if (!input || typeof input !== "object") return {};
  const out = {};
  if (input.preset !== undefined) {
    const p = String(input.preset).trim().toLowerCase();
    if (!Object.prototype.hasOwnProperty.call(PERSONA_PRESETS, p)) {
      throw new Error(`Unknown persona preset '${input.preset}'. Valid presets: ${Object.keys(PERSONA_PRESETS).join(", ")}`);
    }
    out.preset = p;
  }
  if (input.locale !== undefined) {
    out.locale = input.locale === null ? null : String(input.locale).trim() || null;
  }
  if (input.languages !== undefined) {
    if (input.languages === null) {
      out.languages = null;
    } else if (Array.isArray(input.languages)) {
      out.languages = input.languages.map((s) => String(s).trim()).filter(Boolean);
    } else if (typeof input.languages === "string") {
      out.languages = input.languages.split(",").map((s) => s.trim()).filter(Boolean);
    }
  }
  if (input.timezoneId !== undefined) {
    const tz = input.timezoneId === null ? null : String(input.timezoneId).trim() || null;
    if (tz) {
      try {
        Intl.DateTimeFormat(undefined, { timeZone: tz });
      } catch {
        throw new Error(`Invalid timezoneId '${tz}'`);
      }
    }
    out.timezoneId = tz;
  }
  if (input.screen !== undefined) {
    out.screen = input.screen === null ? null : parseScreen(input.screen, null);
  }
  if (input.viewport !== undefined) {
    out.viewport = input.viewport === null ? null : parseScreen(input.viewport, null);
  }
  if (input.deviceScaleFactor !== undefined) {
    if (input.deviceScaleFactor === null) out.deviceScaleFactor = null;
    else {
      const n = Number(input.deviceScaleFactor);
      if (Number.isFinite(n) && n >= 0.5 && n <= 4) out.deviceScaleFactor = n;
    }
  }
  if (input.isMobile !== undefined) out.isMobile = Boolean(input.isMobile);
  if (input.hasTouch !== undefined) out.hasTouch = Boolean(input.hasTouch);
  if (input.maxTouchPoints !== undefined) {
    const n = Number(input.maxTouchPoints);
    if (Number.isFinite(n) && n >= 0 && n <= 20) out.maxTouchPoints = Math.round(n);
  }
  if (input.userAgent !== undefined) {
    out.userAgent = input.userAgent === null ? null : String(input.userAgent).trim() || null;
  }
  if (input.platform !== undefined) {
    out.platform = input.platform === null ? null : String(input.platform).trim() || null;
  }
  if (input.userAgentMetadata !== undefined) {
    out.userAgentMetadata = input.userAgentMetadata && typeof input.userAgentMetadata === "object"
      ? input.userAgentMetadata
      : null;
  }
  if (input.webgl !== undefined) {
    const wgl = sanitizeWebgl(input.webgl);
    if (wgl !== undefined) out.webgl = wgl;
  }
  if (input.hardwareConcurrency !== undefined) {
    if (input.hardwareConcurrency === null) out.hardwareConcurrency = null;
    else {
      const n = Number(input.hardwareConcurrency);
      if (Number.isFinite(n) && n >= 1 && n <= 64) out.hardwareConcurrency = Math.round(n);
    }
  }
  if (input.deviceMemory !== undefined) {
    if (input.deviceMemory === null) out.deviceMemory = null;
    else {
      const n = Number(input.deviceMemory);
      if (Number.isFinite(n) && n >= 0.25 && n <= 64) out.deviceMemory = n;
    }
  }
  if (input.ensurePlugins !== undefined) out.ensurePlugins = Boolean(input.ensurePlugins);
  if (input.proxy !== undefined) out.proxy = sanitizeProxy(input.proxy);
  if (input.brave !== undefined) out.brave = input.brave === null ? null : Boolean(input.brave);
  if (input.darkMode !== undefined) out.darkMode = input.darkMode === null ? null : Boolean(input.darkMode);
  if (input.reducedMotion !== undefined) out.reducedMotion = input.reducedMotion === null ? null : Boolean(input.reducedMotion);
  if (input.notifications !== undefined) {
    if (input.notifications === null) {
      out.notifications = null;
    } else {
      const n = String(input.notifications).trim().toLowerCase();
      if (!["granted", "denied", "prompt"].includes(n)) {
        throw new Error(`Invalid notifications value '${input.notifications}'. Expected granted, denied, or prompt`);
      }
      out.notifications = n;
    }
  }
  if (input.hideConnection !== undefined) out.hideConnection = input.hideConnection === null ? null : Boolean(input.hideConnection);
  if (input.fileSystemAccess !== undefined) out.fileSystemAccess = input.fileSystemAccess === null ? null : Boolean(input.fileSystemAccess);
  if (input.bluetooth !== undefined) out.bluetooth = input.bluetooth === null ? null : Boolean(input.bluetooth);
  if (input.mediaDevices !== undefined) {
    const md = sanitizeMediaDevices(input.mediaDevices);
    if (md !== undefined) out.mediaDevices = md;
  }
  if (input.hevc !== undefined) {
    if (input.hevc === null) {
      out.hevc = null;
    } else if (typeof input.hevc === "boolean") {
      out.hevc = input.hevc;
    } else {
      const h = String(input.hevc).trim().toLowerCase();
      if (!["probably", "maybe", ""].includes(h)) {
        throw new Error(`Invalid hevc value '${input.hevc}'. Expected boolean, 'probably', or 'maybe'`);
      }
      out.hevc = h;
    }
  }
  return out;
}

export function loadPersonaConfig(personaFile = DEFAULT_PERSONA_FILE) {
  try {
    if (!personaFile || !fs.existsSync(personaFile)) return {};
    const parsed = JSON.parse(fs.readFileSync(personaFile, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function savePersonaConfig(personaFile = DEFAULT_PERSONA_FILE, input = {}) {
  const target = path.resolve(personaFile || DEFAULT_PERSONA_FILE);
  if (input.reset === true) {
    fs.rmSync(target, { force: true });
    return { preset: "default" };
  }
  const patch = sanitizePersonaPatch(input);
  const current = loadPersonaConfig(target);
  // Switching presets resets prior preset-specific overrides unless explicitly re-supplied in patch.
  const base = patch.preset !== undefined ? { preset: patch.preset } : { ...current };
  const merged = { ...base, ...patch };
  for (const [k, v] of Object.entries(merged)) {
    if (v === undefined) delete merged[k];
  }
  const nonPresetKeys = Object.keys(merged).filter((k) => k !== "preset");
  if ((merged.preset === "default" || !merged.preset) && nonPresetKeys.length === 0) {
    fs.rmSync(target, { force: true });
    return { preset: "default" };
  }
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(merged, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, target);
  return merged;
}

export function resolveEffectivePersona(opts = {}) {
  const personaFile = opts.personaFile === false ? null : (opts.personaFile || DEFAULT_PERSONA_FILE);
  const saved = personaFile ? loadPersonaConfig(personaFile) : {};
  const presetName = (opts.preset || saved.preset || process.env.BNK_BROWSER_PERSONA || "default")
    .trim()
    .toLowerCase();
  const preset = PERSONA_PRESETS[presetName] || PERSONA_PRESETS.default;
  const merged = {
    ...preset,
    ...saved,
    ...(opts.persona && typeof opts.persona === "object" ? sanitizePersonaPatch(opts.persona) : {}),
  };
  const locale = opts.locale || merged.locale || process.env.BNK_BROWSER_LOCALE || "en-US";
  const languages =
    opts.languages ||
    (Array.isArray(merged.languages) && merged.languages.length ? merged.languages : null) ||
    resolveLanguages(locale);
  const timezoneId =
    opts.timezoneId || merged.timezoneId || process.env.BNK_BROWSER_TIMEZONE || process.env.TZ || undefined;
  const rawScreen = opts.screen || merged.screen || process.env.BNK_BROWSER_SCREEN;
  const screen = parseScreen(rawScreen, DEFAULT_SCREEN);
  const hasCustomScreenGeometry = Boolean(
    rawScreen &&
      typeof rawScreen === "object" &&
      (rawScreen.availWidth !== undefined ||
        rawScreen.availHeight !== undefined ||
        rawScreen.innerWidth !== undefined ||
        rawScreen.innerHeight !== undefined ||
        rawScreen.outerWidth !== undefined ||
        rawScreen.outerHeight !== undefined ||
        rawScreen.visualViewport !== undefined)
  );
  const viewport =
    opts.viewport !== undefined
      ? opts.viewport
      : merged.viewport !== undefined
      ? merged.viewport
      : null;
  const deviceScaleFactor =
    opts.deviceScaleFactor ??
    (typeof merged.deviceScaleFactor === "number" ? merged.deviceScaleFactor : 1);
  const isMobile = opts.isMobile ?? Boolean(merged.isMobile);
  const hasTouch = opts.hasTouch ?? Boolean(merged.hasTouch || isMobile);
  const maxTouchPoints =
    opts.maxTouchPoints ??
    (typeof merged.maxTouchPoints === "number" ? merged.maxTouchPoints : hasTouch ? 5 : undefined);
  const userAgent = opts.userAgent ?? (typeof merged.userAgent === "string" ? merged.userAgent : undefined);
  const platform = opts.platform ?? (typeof merged.platform === "string" ? merged.platform : undefined);
  const userAgentMetadata =
    opts.userAgentMetadata !== undefined
      ? opts.userAgentMetadata
      : merged.userAgentMetadata !== undefined
      ? merged.userAgentMetadata
      : undefined;
  const customWebgl = Boolean(opts.webgl || merged.webgl);
  const webgl =
    opts.webgl === false || merged.webgl === false || opts.webgl === null || merged.webgl === null
      ? null
      : {
          ...DEFAULT_WEBGL,
          ...(preset.webgl || {}),
          ...(saved.webgl && typeof saved.webgl === "object" ? saved.webgl : {}),
          ...(opts.persona?.webgl && typeof opts.persona.webgl === "object" ? opts.persona.webgl : {}),
          ...(opts.webgl && typeof opts.webgl === "object" ? opts.webgl : {}),
        };
  const hardwareConcurrency =
    opts.hardwareConcurrency ??
    (typeof merged.hardwareConcurrency === "number" ? merged.hardwareConcurrency : undefined);
  const deviceMemory =
    opts.deviceMemory !== undefined
      ? opts.deviceMemory
      : merged.deviceMemory !== undefined
      ? merged.deviceMemory
      : undefined;
  const ensurePlugins =
    opts.ensurePlugins ??
    (merged.ensurePlugins !== undefined
      ? Boolean(merged.ensurePlugins)
      : isMobile
      ? false
      : process.env.BNK_BROWSER_ENSURE_PLUGINS !== "0");
  const proxy =
    opts.proxy !== undefined
      ? resolveProxy(opts.proxy)
      : merged.proxy === null
      ? undefined
      : resolveProxy(merged.proxy);

  const brave = opts.brave !== undefined ? opts.brave : merged.brave === null ? undefined : merged.brave;
  const darkMode = opts.darkMode !== undefined ? opts.darkMode : merged.darkMode === null ? undefined : merged.darkMode;
  const reducedMotion =
    opts.reducedMotion !== undefined ? opts.reducedMotion : merged.reducedMotion === null ? undefined : merged.reducedMotion;
  const notifications =
    opts.notifications !== undefined ? opts.notifications : merged.notifications === null ? undefined : merged.notifications;
  const hideConnection =
    opts.hideConnection !== undefined ? opts.hideConnection : merged.hideConnection === null ? undefined : merged.hideConnection;
  const fileSystemAccess =
    opts.fileSystemAccess !== undefined ? opts.fileSystemAccess : merged.fileSystemAccess === null ? undefined : merged.fileSystemAccess;
  const bluetooth =
    opts.bluetooth !== undefined ? opts.bluetooth : merged.bluetooth === null ? undefined : merged.bluetooth;
  const mediaDevices =
    opts.mediaDevices !== undefined ? opts.mediaDevices : merged.mediaDevices === null ? undefined : merged.mediaDevices;
  const hevc = opts.hevc !== undefined ? opts.hevc : merged.hevc === null ? undefined : merged.hevc;

  return {
    preset: PERSONA_PRESETS[presetName] ? presetName : "default",
    locale,
    languages,
    timezoneId,
    screen,
    hasCustomScreenGeometry,
    viewport,
    deviceScaleFactor,
    isMobile,
    hasTouch,
    maxTouchPoints,
    userAgent,
    platform,
    userAgentMetadata,
    webgl,
    customWebgl,
    hardwareConcurrency,
    deviceMemory,
    ensurePlugins,
    proxy,
    brave,
    darkMode,
    reducedMotion,
    notifications,
    hideConnection,
    fileSystemAccess,
    bluetooth,
    mediaDevices,
    hevc,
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
    const dispW = Math.max(1280, screen.width);
    const dispH = Math.max(800, screen.height);
    const child = spawn(
      xvfb,
      [
        display,
        "-screen", "0", `${dispW}x${dispH}x24`,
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

function resolveProxy(optProxy, rawOverride) {
  if (optProxy) return optProxy;
  const raw = rawOverride ?? process.env.BNK_BROWSER_PROXY;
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
export const FINGERPRINT_PATCH = ({
  webgl,
  forceWebgl,
  languages,
  maxHardwareConcurrency,
  exactHardwareConcurrency,
  maxDeviceMemory,
  exactDeviceMemory,
  hideDeviceMemory,
  platform,
  maxTouchPoints,
  screenConfig,
  patchScreenSize,
  deviceScaleFactor,
  hideWindowChrome,
  ensurePlugins,
  brave,
  notifications,
  hideConnection,
  fileSystemAccess,
  bluetooth,
  mediaDevices,
  hevc,
}) => {
  const UNMASKED_VENDOR = 0x9245;
  const UNMASKED_RENDERER = 0x9246;
  const SOFTWARE_RE = /swiftshader|llvmpipe|softpipe|software/i;

  // Make patched functions stringify like the natives they replace.
  const nativeToString = Function.prototype.toString;
  const disguise = new WeakMap();
  const disguiseStr = new WeakMap();
  const toStringProxy = new Proxy(nativeToString, {
    apply(target, thisArg, args) {
      if (disguiseStr.has(thisArg)) return disguiseStr.get(thisArg);
      return Reflect.apply(target, disguise.get(thisArg) || thisArg, args);
    },
  });
  disguise.set(toStringProxy, nativeToString);
  const toStringDesc = Object.getOwnPropertyDescriptor(Function.prototype, "toString");
  if (toStringDesc) {
    Object.defineProperty(Function.prototype, "toString", { ...toStringDesc, value: toStringProxy });
  }

  const markNative = (fn, name) => {
    disguiseStr.set(fn, `function ${name}() { [native code] }`);
    return fn;
  };

  const patchGetter = (proto, prop, transform) => {
    if (!proto) return false;
    const desc = Object.getOwnPropertyDescriptor(proto, prop);
    if (!desc || typeof desc.get !== "function") return false;
    const original = desc.get;
    const patched = new Proxy(original, {
      apply(target, thisArg, args) {
        return transform(Reflect.apply(target, thisArg, args));
      },
    });
    disguise.set(patched, original);
    Object.defineProperty(proto, prop, { ...desc, get: patched });
    return true;
  };

  const defineGetter = (target, prop, valueFn) => {
    if (!target) return;
    if (patchGetter(target, prop, valueFn)) return;
    const getter = markNative(function () {
      return valueFn();
    }, `get ${prop}`);
    try {
      Object.defineProperty(target, prop, {
        get: getter,
        enumerable: true,
        configurable: true,
      });
    } catch {}
  };

  // Patch only when the real value would look container-specific.
  if (typeof navigator.webdriver !== "undefined" && navigator.webdriver !== false) {
    patchGetter(Navigator.prototype, "webdriver", () => false);
  }

  if (languages && languages.length && navigator.languages.join(",") !== languages.join(",")) {
    patchGetter(Navigator.prototype, "languages", () => languages.slice());
  }

  if (platform && navigator.platform !== platform) {
    patchGetter(Navigator.prototype, "platform", () => platform);
  }

  if (typeof maxTouchPoints === "number" && navigator.maxTouchPoints !== maxTouchPoints) {
    patchGetter(Navigator.prototype, "maxTouchPoints", () => maxTouchPoints);
  }

  if (typeof exactHardwareConcurrency === "number") {
    patchGetter(Navigator.prototype, "hardwareConcurrency", () => exactHardwareConcurrency);
  } else if (maxHardwareConcurrency && navigator.hardwareConcurrency > maxHardwareConcurrency) {
    patchGetter(Navigator.prototype, "hardwareConcurrency", (v) =>
      Math.min(Number(v) || 0, maxHardwareConcurrency)
    );
  }

  if (hideDeviceMemory) {
    patchGetter(Navigator.prototype, "deviceMemory", () => undefined);
  } else if (typeof exactDeviceMemory === "number" && navigator.deviceMemory != null) {
    patchGetter(Navigator.prototype, "deviceMemory", () => exactDeviceMemory);
  } else if (maxDeviceMemory && navigator.deviceMemory != null && navigator.deviceMemory > maxDeviceMemory) {
    patchGetter(Navigator.prototype, "deviceMemory", (v) =>
      Math.min(Number(v) || 0, maxDeviceMemory)
    );
  }

  // Screen & window geometry (avail/inner/outer/visualViewport work on desktop and mobile alike).
  if (screenConfig) {
    if (self.Screen) {
      if (patchScreenSize && typeof screenConfig.width === "number") {
        patchGetter(Screen.prototype, "width", () => screenConfig.width);
      }
      if (patchScreenSize && typeof screenConfig.height === "number") {
        patchGetter(Screen.prototype, "height", () => screenConfig.height);
      }
      const availW =
        typeof screenConfig.availWidth === "number"
          ? screenConfig.availWidth
          : patchScreenSize && typeof screenConfig.width === "number"
          ? screenConfig.width
          : undefined;
      const availH =
        typeof screenConfig.availHeight === "number"
          ? screenConfig.availHeight
          : patchScreenSize && typeof screenConfig.height === "number"
          ? screenConfig.height
          : undefined;
      if (availW !== undefined) patchGetter(Screen.prototype, "availWidth", () => availW);
      if (availH !== undefined) patchGetter(Screen.prototype, "availHeight", () => availH);
    }
    if (typeof screenConfig.innerWidth === "number") {
      defineGetter(self, "innerWidth", () => screenConfig.innerWidth);
    }
    if (typeof screenConfig.innerHeight === "number") {
      defineGetter(self, "innerHeight", () => screenConfig.innerHeight);
    }
    if (typeof screenConfig.outerWidth === "number") {
      defineGetter(self, "outerWidth", () => screenConfig.outerWidth);
    }
    if (typeof screenConfig.outerHeight === "number") {
      defineGetter(self, "outerHeight", () => screenConfig.outerHeight);
    }
    if (self.VisualViewport) {
      const vvW = screenConfig.visualViewport?.width ?? screenConfig.innerWidth;
      const vvH = screenConfig.visualViewport?.height ?? screenConfig.innerHeight;
      const vvS = screenConfig.visualViewport?.scale;
      if (typeof vvW === "number") patchGetter(VisualViewport.prototype, "width", () => vvW);
      if (typeof vvH === "number") patchGetter(VisualViewport.prototype, "height", () => vvH);
      if (typeof vvS === "number") patchGetter(VisualViewport.prototype, "scale", () => vvS);
    }
  }

  if (typeof deviceScaleFactor === "number" && deviceScaleFactor > 0 && self.devicePixelRatio !== deviceScaleFactor) {
    defineGetter(self, "devicePixelRatio", () => deviceScaleFactor);
  }

  if (brave === true) {
    const braveApi = {
      isBrave: markNative(() => Promise.resolve(true), "isBrave"),
      runtime: {},
    };
    defineGetter(Navigator.prototype, "brave", () => braveApi);
  } else if (brave === false) {
    patchGetter(Navigator.prototype, "brave", () => undefined);
  }

  if (hideConnection === true) {
    defineGetter(Navigator.prototype, "connection", () => undefined);
  }

  if (fileSystemAccess === false) {
    for (const fnName of ["showOpenFilePicker", "showSaveFilePicker", "showDirectoryPicker", "getDirectoryPicker"]) {
      try {
        delete self[fnName];
      } catch {
        try {
          Object.defineProperty(self, fnName, { value: undefined, configurable: true, writable: true });
        } catch {}
      }
    }
  }

  if (bluetooth === true) {
    const btApi = {
      getAvailability: markNative(() => Promise.resolve(true), "getAvailability"),
      requestDevice: markNative(() => Promise.resolve([]), "requestDevice"),
      getDevices: markNative(() => Promise.resolve([]), "getDevices"),
    };
    defineGetter(Navigator.prototype, "bluetooth", () => btApi);
  } else if (bluetooth === false) {
    patchGetter(Navigator.prototype, "bluetooth", () => undefined);
  }

  if (Array.isArray(mediaDevices)) {
    const buildDeviceList = () =>
      mediaDevices.map((d) => {
        const info = self.MediaDeviceInfo ? Object.create(MediaDeviceInfo.prototype) : {};
        const plain = {
          deviceId: d.deviceId || "",
          kind: d.kind,
          label: d.label || "",
          groupId: d.groupId || "",
        };
        Object.defineProperties(info, {
          deviceId: { value: plain.deviceId, enumerable: true },
          kind: { value: plain.kind, enumerable: true },
          label: { value: plain.label, enumerable: true },
          groupId: { value: plain.groupId, enumerable: true },
          toJSON: { value: markNative(() => ({ ...plain }), "toJSON"), enumerable: false },
        });
        return info;
      });
    const enumFn = markNative(() => Promise.resolve(buildDeviceList()), "enumerateDevices");
    if (self.MediaDevices && MediaDevices.prototype) {
      const desc = Object.getOwnPropertyDescriptor(MediaDevices.prototype, "enumerateDevices");
      if (desc && typeof desc.value === "function") {
        const patched = new Proxy(desc.value, { apply: () => Promise.resolve(buildDeviceList()) });
        disguise.set(patched, desc.value);
        Object.defineProperty(MediaDevices.prototype, "enumerateDevices", { ...desc, value: patched });
      } else {
        Object.defineProperty(MediaDevices.prototype, "enumerateDevices", {
          value: enumFn,
          configurable: true,
          writable: true,
        });
      }
    } else {
      defineGetter(Navigator.prototype, "mediaDevices", () => ({ enumerateDevices: enumFn }));
    }
  }

  if (notifications) {
    if (self.Permissions && Permissions.prototype) {
      const desc = Object.getOwnPropertyDescriptor(Permissions.prototype, "query");
      if (desc && typeof desc.value === "function") {
        const original = desc.value;
        const patched = new Proxy(original, {
          apply(target, thisArg, args) {
            const q = args[0];
            if (q && q.name === "notifications") {
              const status = self.PermissionStatus ? Object.create(PermissionStatus.prototype) : {};
              Object.defineProperties(status, {
                name: { value: "notifications", enumerable: true },
                state: { value: notifications, enumerable: true },
                onchange: { value: null, writable: true, enumerable: true },
                addEventListener: { value: markNative(() => {}, "addEventListener") },
                removeEventListener: { value: markNative(() => {}, "removeEventListener") },
                dispatchEvent: { value: markNative(() => false, "dispatchEvent") },
              });
              return Promise.resolve(status);
            }
            return Reflect.apply(target, thisArg, args);
          },
        });
        disguise.set(patched, original);
        Object.defineProperty(Permissions.prototype, "query", { ...desc, value: patched });
      }
    }
    if (self.Notification) {
      defineGetter(self.Notification, "permission", () =>
        notifications === "prompt" ? "default" : notifications
      );
    }
  }

  if (hevc !== undefined && self.HTMLMediaElement && HTMLMediaElement.prototype) {
    const hevcResult = hevc === true ? "probably" : hevc === false ? "" : String(hevc);
    const desc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "canPlayType");
    if (desc && typeof desc.value === "function") {
      const original = desc.value;
      const patched = new Proxy(original, {
        apply(target, thisArg, args) {
          const type = String(args[0] || "");
          if (/\b(?:hvc1|hev1|hevc)\b/i.test(type)) return hevcResult;
          return Reflect.apply(target, thisArg, args);
        },
      });
      disguise.set(patched, original);
      Object.defineProperty(HTMLMediaElement.prototype, "canPlayType", { ...desc, value: patched });
    }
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
  if (hideWindowChrome) {
    try {
      delete self.chrome;
    } catch {
      try {
        Object.defineProperty(self, "chrome", { value: undefined, configurable: true });
      } catch {}
    }
  } else if (!self.chrome) {
    Object.defineProperty(self, "chrome", {
      value: { loadTimes: function () {}, csi: function () {}, app: {} },
      writable: true,
      configurable: true,
    });
  }

  if (webgl) {
    // Resolve each WebGL limit pname from the browser's own WebGL constructor constants
    // (falling back to Khronos WebGL 1/2 spec hex values only if absent).
    const GL_LIMITS = [
      ["MAX_TEXTURE_SIZE", 0x0d33, "maxTextureSize"],
      ["MAX_RENDERBUFFER_SIZE", 0x84e8, "maxRenderbufferSize"],
      ["MAX_SAMPLES", 0x8d57, "maxSamples"],
      ["MAX_VERTEX_UNIFORM_VECTORS", 0x8dfb, "maxVertexUniformVectors"],
      ["MAX_FRAGMENT_UNIFORM_VECTORS", 0x8dfd, "maxFragmentUniformVectors"],
      ["MAX_VARYING_VECTORS", 0x8dfc, "maxVaryingVectors"],
      ["MAX_VARYING_COMPONENTS", 0x8b4b, "maxVaryingComponents"],
      ["MAX_COMBINED_TEXTURE_IMAGE_UNITS", 0x8b4d, "maxCombinedTextureImageUnits"],
      ["MAX_TEXTURE_IMAGE_UNITS", 0x8872, "maxTextureImageUnits"],
      ["MAX_VERTEX_TEXTURE_IMAGE_UNITS", 0x8b4c, "maxVertexTextureImageUnits"],
      ["MAX_VERTEX_ATTRIBS", 0x8869, "maxVertexAttribs"],
      ["MAX_CUBE_MAP_TEXTURE_SIZE", 0x851c, "maxCubeMapTextureSize"],
    ];
    for (const Ctx of [self.WebGLRenderingContext, self.WebGL2RenderingContext]) {
      if (!Ctx) continue;
      const viewportDimsPname = typeof Ctx.MAX_VIEWPORT_DIMS === "number" ? Ctx.MAX_VIEWPORT_DIMS : 0x0d3a;
      const resolvedLimits = GL_LIMITS.map(([constName, fallback, key]) => [
        typeof Ctx[constName] === "number" ? Ctx[constName] : fallback,
        key,
      ]);
      const desc = Object.getOwnPropertyDescriptor(Ctx.prototype, "getParameter");
      if (desc && typeof desc.value === "function") {
        const original = desc.value;
        const patched = new Proxy(original, {
          apply(target, thisArg, args) {
            const param = args[0];
            if (param === UNMASKED_VENDOR || param === UNMASKED_RENDERER) {
              const realRenderer = Reflect.apply(target, thisArg, [UNMASKED_RENDERER]);
              if (forceWebgl || (typeof realRenderer === "string" && SOFTWARE_RE.test(realRenderer))) {
                return param === UNMASKED_VENDOR ? webgl.vendor : webgl.renderer;
              }
            }
            if (param === viewportDimsPname && Array.isArray(webgl.maxViewportDims) && webgl.maxViewportDims.length === 2) {
              return new Int32Array(webgl.maxViewportDims);
            }
            for (const [pname, key] of resolvedLimits) {
              if (param === pname && typeof webgl[key] === "number") return webgl[key];
            }
            return Reflect.apply(target, thisArg, args);
          },
        });
        disguise.set(patched, original);
        Object.defineProperty(Ctx.prototype, "getParameter", { ...desc, value: patched });
      }
      if (Array.isArray(webgl.extensions)) {
        const extDesc = Object.getOwnPropertyDescriptor(Ctx.prototype, "getSupportedExtensions");
        if (extDesc && typeof extDesc.value === "function") {
          const origExt = extDesc.value;
          const patchedExt = new Proxy(origExt, {
            apply() {
              return webgl.extensions.slice();
            },
          });
          disguise.set(patchedExt, origExt);
          Object.defineProperty(Ctx.prototype, "getSupportedExtensions", { ...extDesc, value: patchedExt });
        }
      }
    }
  }
};

async function applyCdpPersona(page, persona) {
  const needsUa = Boolean(persona.userAgent || persona.userAgentMetadata || persona.platform);
  const mediaFeatures = [];
  if (persona.darkMode !== undefined) {
    mediaFeatures.push({ name: "prefers-color-scheme", value: persona.darkMode ? "dark" : "light" });
  }
  if (persona.reducedMotion !== undefined) {
    mediaFeatures.push({ name: "prefers-reduced-motion", value: persona.reducedMotion ? "reduce" : "no-preference" });
  }
  if (!needsUa && mediaFeatures.length === 0) return;
  try {
    const cdp = await page.context().newCDPSession(page);
    if (needsUa) {
      const payload = {
        userAgent: persona.userAgent || (await page.evaluate(() => navigator.userAgent)),
        acceptLanguage: acceptLanguageHeader(persona.languages),
        ...(persona.platform ? { platform: persona.platform } : {}),
        ...(persona.userAgentMetadata ? { userAgentMetadata: persona.userAgentMetadata } : {}),
      };
      await cdp.send("Emulation.setUserAgentOverride", payload);
    }
    if (mediaFeatures.length > 0) {
      await cdp.send("Emulation.setEmulatedMedia", { features: mediaFeatures });
    }
  } catch {
    // Non-fatal on closed/non-CDP pages
  }
}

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

  const persona = resolveEffectivePersona(opts);
  const {
    locale,
    languages,
    timezoneId,
    screen,
    hasCustomScreenGeometry,
    deviceScaleFactor,
    isMobile,
    hasTouch,
    maxTouchPoints,
    userAgent,
    platform,
    userAgentMetadata,
    webgl,
    customWebgl,
    hardwareConcurrency,
    deviceMemory,
    ensurePlugins,
    proxy,
    brave,
    darkMode,
    reducedMotion,
    notifications,
    hideConnection,
    fileSystemAccess,
    bluetooth,
    mediaDevices,
    hevc,
  } = persona;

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

  const maxHardwareConcurrency = opts.maxHardwareConcurrency ?? intEnv("BNK_BROWSER_MAX_HARDWARE_CONCURRENCY", 16);
  const maxDeviceMemory = opts.maxDeviceMemory ?? intEnv("BNK_BROWSER_MAX_DEVICE_MEMORY", 16);
  const effectiveViewport =
    persona.viewport ||
    (isMobile || deviceScaleFactor !== 1 ? { width: screen.width, height: screen.height } : null) ||
    (headless ? { width: 1440, height: 900 } : null);
  const windowWidth = Math.max(screen.width, effectiveViewport?.width || 0);
  const windowHeight = Math.max(screen.height, effectiveViewport?.height || 0);

  const extraArgs = [
    `--window-size=${windowWidth},${windowHeight}`,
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
    `--force-device-scale-factor=${deviceScaleFactor}`,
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
          viewport: effectiveViewport,
          ...(effectiveViewport ? { screen: { width: screen.width, height: screen.height } } : {}),
          ...(effectiveViewport && deviceScaleFactor !== 1 ? { deviceScaleFactor } : {}),
          ...(isMobile ? { isMobile: true } : {}),
          ...(hasTouch ? { hasTouch: true } : {}),
          ...(userAgent ? { userAgent } : {}),
          ...(darkMode !== undefined ? { colorScheme: darkMode ? "dark" : "light" } : {}),
          ...(reducedMotion !== undefined ? { reducedMotion: reducedMotion ? "reduce" : "no-preference" } : {}),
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
          forceWebgl: customWebgl,
          languages,
          maxHardwareConcurrency,
          exactHardwareConcurrency: hardwareConcurrency,
          maxDeviceMemory,
          exactDeviceMemory: typeof deviceMemory === "number" ? deviceMemory : undefined,
          hideDeviceMemory: deviceMemory === null,
          platform,
          maxTouchPoints,
          screenConfig: effectiveViewport || hasCustomScreenGeometry ? screen : null,
          patchScreenSize: Boolean(effectiveViewport || hasCustomScreenGeometry),
          deviceScaleFactor,
          hideWindowChrome: Boolean(isMobile && platform === "iPhone"),
          ensurePlugins,
          brave,
          notifications,
          hideConnection,
          fileSystemAccess,
          bluetooth,
          mediaDevices,
          hevc,
        });

        if (
          userAgent ||
          userAgentMetadata ||
          platform ||
          darkMode !== undefined ||
          reducedMotion !== undefined
        ) {
          context.on("page", (p) => {
            void applyCdpPersona(p, persona);
          });
          await Promise.all(context.pages().map((p) => applyCdpPersona(p, persona)));
        }

        Object.defineProperty(context, "bnkStealth", {
          value: {
            engine,
            headless,
            channel: channel || "chromium",
            preset: persona.preset,
            locale,
            languages,
            timezoneId: timezoneId || null,
            screen,
            viewport: effectiveViewport,
            deviceScaleFactor,
            isMobile,
            hasTouch,
            platform: platform || null,
            userAgent: userAgent || null,
            webgl: webgl ? { ...webgl } : null,
            proxy: proxy ? { server: proxy.server, username: proxy.username || null } : null,
            ...(brave !== undefined ? { brave } : {}),
            ...(darkMode !== undefined ? { darkMode } : {}),
            ...(reducedMotion !== undefined ? { reducedMotion } : {}),
            ...(notifications !== undefined ? { notifications } : {}),
            ...(hideConnection !== undefined ? { hideConnection } : {}),
            ...(fileSystemAccess !== undefined ? { fileSystemAccess } : {}),
            ...(bluetooth !== undefined ? { bluetooth } : {}),
            ...(mediaDevices !== undefined ? { mediaDevices } : {}),
            ...(hevc !== undefined ? { hevc } : {}),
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
