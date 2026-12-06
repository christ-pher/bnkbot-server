import fs from "node:fs";
import { chromium } from "playwright";

export const DEFAULT_PROFILE_DIR = "/workspace/.browser-profile";

const STEALTH_INIT_SCRIPT = () => {
  Object.defineProperty(navigator, "webdriver", { get: () => undefined });
  Object.defineProperty(navigator, "languages", { get: () => ["en-US", "en"] });
  Object.defineProperty(navigator, "platform", { get: () => "Linux x86_64" });
  Object.defineProperty(navigator, "hardwareConcurrency", { get: () => 4 });
  Object.defineProperty(navigator, "deviceMemory", { get: () => 8 });
  Object.defineProperty(navigator, "plugins", {
    get: () => [
      { name: "Chrome PDF Plugin", filename: "internal-pdf-viewer" },
      { name: "Chrome PDF Viewer", filename: "mhjfbmdgcfjbbpaeojofohoefgiehjai" },
      { name: "Native Client", filename: "internal-nacl-plugin" },
    ],
  });
  if (!window.chrome) {
    Object.defineProperty(window, "chrome", {
      value: { runtime: {}, loadTimes: () => ({}), csi: () => ({}) },
      configurable: true,
    });
  }
  const origQuery = window.navigator.permissions?.query?.bind(window.navigator.permissions);
  if (origQuery) {
    window.navigator.permissions.query = (params) =>
      params?.name === "notifications"
        ? Promise.resolve({ state: Notification.permission })
        : origQuery(params);
  }
  const origGetParam = WebGLRenderingContext.prototype.getParameter;
  WebGLRenderingContext.prototype.getParameter = function (param) {
    if (param === 37445) return "Intel Inc.";
    if (param === 37446) return "Intel Iris OpenGL Engine";
    return origGetParam.call(this, param);
  };
};

export async function launchStealthContext(opts = {}) {
  const profileDir = opts.profileDir || DEFAULT_PROFILE_DIR;
  fs.mkdirSync(profileDir, { recursive: true });

  const context = await chromium.launchPersistentContext(profileDir, {
    headless: opts.headless ?? true,
    viewport: opts.viewport || { width: 1440, height: 900 },
    userAgent:
      opts.userAgent ||
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36",
    locale: opts.locale || "en-US",
    args: [
      "--disable-blink-features=AutomationControlled",
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--disable-infobars",
      "--window-size=1440,900",
    ],
    ignoreDefaultArgs: ["--enable-automation"],
  });

  await context.addInitScript(STEALTH_INIT_SCRIPT);
  return context;
}
