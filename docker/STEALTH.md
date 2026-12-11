# BNKBot Stealth Browser — Design, Configuration, and Operations

`bnk-browse` is the per-agent browser daemon used by `bnk_browser`, `bnk-browse`, and agent-written Playwright scripts. The goal is a **real, headed Google Chrome with a coherent desktop persona**, not a pile of fake navigator values.

## What is already strong

1. **Patchright, not stock Playwright.** Patchright removes CDP-level automation leaks (`Runtime.enable`, `Console.enable`, automation command-line flags) that ordinary JS patches cannot hide.
2. **Real Chrome, headed on Xvfb.** The browser uses `channel: "chrome"`, a persistent profile, and a virtual X display. That gives natural `navigator.userAgent`, client hints, `navigator.plugins`, `window.chrome`, and window dimensions instead of HeadlessChrome tells.
3. **No spoofed UA or viewport.** Headed Chrome defines the real viewport. Fake UA/viewport values that disagree with `userAgentData`, `screen`, and `innerWidth` are what fingerprinters catch.
4. **One narrow WebGL patch.** GPU-less VMs expose SwiftShader/llvmpipe. The launcher reports a plausible Intel ANGLE renderer only when the real renderer is software, and masks the override with a native-looking `Function.prototype.toString`.

## Added hardening in this revision

### Coherent persona across locale, timezone, screen, and proxy
- `locale`, `navigator.languages`, and `Accept-Language` are set together. For `en-US`, the browser reports `["en-US", "en"]` and sends `en-US,en;q=0.9`, matching an English desktop Chrome.
- `BNK_BROWSER_TIMEZONE` / `TZ` drives the browser timezone. Keep it aligned with the proxy/IP region.
- `BNK_BROWSER_SCREEN` drives Xvfb and window size together, so `screen`, `outerWidth`, and `innerWidth` cannot contradict each other.
- Proxy support includes credentials and bypass rules, and `Accept-Language` is consistent with the persona.

### Container-leak normalization
- `hardwareConcurrency` is clamped only when the host exposes an implausible value (`>16` by default).
- `deviceMemory` is clamped only when the host exposes an implausible value (`>16` by default).
- Headless fallback gets a realistic Chrome PDF-viewer plugin/MIME-type shape when plugins are empty.
- `window.chrome` is restored if a fallback engine omits it.
- Patched functions stringify as native code; the WebGL override is not obviously injected JS.

### Human behavior
- Mouse movement follows a curved, eased path; clicks land at random points inside the element.
- Dragging uses a minimum-jerk curve with capped bow and jitter.
- Typing uses per-character cadence plus word-boundary hesitation.
- Wheel scrolling uses realistic notch sizes and pauses.
- Navigation and post-action reads include short human dwell; batch form steps include human pauses.
- Set `BNK_BROWSER_HUMAN_PACE=0` for speed-sensitive cron jobs, but keep the default for bot-sensitive sites.

### Resilience
- Xvfb starts on demand with a realistic 96 DPI screen.
- Chrome runs with `--no-sandbox` / `--disable-setuid-sandbox` when the container user is root.
- Profile-lock errors are retried once.
- Engine fallback order: `patchright` → `patchright-core` → `playwright-core` → `playwright`.
- The image installs Patchright, Patchright Core, Playwright Core, and Chrome, so fallback does not depend on the bundled Chromium download.
- The Docker image now installs a realistic desktop font set: Liberation, DejaVu, Noto (including CJK and emoji), Croscore (Arimo/Tinos/Cousine), FreeFont, URW Nimbus, Roboto, Open Sans, and Cantarell.

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `BNK_BROWSER_PROFILE` | `/workspace/.browser-profile` | Persistent Chrome profile (cookies, local storage, history) |
| `BNK_BROWSER_DISPLAY` | `:99` | X display used for headed Chrome |
| `BNK_BROWSER_SCREEN` | `1920x1080` | Xvfb screen + Chrome window size |
| `BNK_BROWSER_LOCALE` | `en-US` | Chrome locale / `navigator.language` |
| `BNK_BROWSER_LANGUAGES` | derived from locale | `navigator.languages` (e.g. `en-US,en`) |
| `BNK_BROWSER_ACCEPT_LANGUAGE` | derived from languages | `Accept-Language` header |
| `BNK_BROWSER_TIMEZONE` | host `TZ` | Browser timezone; align with proxy/IP region |
| `BNK_BROWSER_HEADLESS` | unset | `1` forces headless fallback (more detectable) |
| `BNK_BROWSER_CHANNEL` | `chrome` when installed | `chromium` uses bundled Chromium instead |
| `BNK_BROWSER_PROXY` | unset | HTTP/SOCKS proxy server URL |
| `BNK_BROWSER_PROXY_USERNAME` | unset | Proxy username |
| `BNK_BROWSER_PROXY_PASSWORD` | unset | Proxy password |
| `BNK_BROWSER_PROXY_BYPASS` | unset | Proxy bypass list |
| `BNK_BROWSER_MAX_HARDWARE_CONCURRENCY` | `16` | Clamp host CPU count when higher |
| `BNK_BROWSER_MAX_DEVICE_MEMORY` | `16` | Clamp host RAM value when higher |
| `BNK_BROWSER_ENSURE_PLUGINS` | on | `0` disables the headless plugin fallback |
| `BNK_BROWSER_HUMAN_PACE` | on | `0` disables human delays for speed |
| `BNK_BROWSE_IDLE_MS` | `600000` | Daemon idle shutdown (10 min) |

Example persona for a US proxy:

```bash
export BNK_BROWSER_PROXY="http://proxy.example:8080"
export BNK_BROWSER_PROXY_USERNAME="agent"
export BNK_BROWSER_PROXY_PASSWORD="secret"
export BNK_BROWSER_LOCALE="en-US"
export BNK_BROWSER_TIMEZONE="America/New_York"
export BNK_BROWSER_SCREEN="1920x1080"
```

## Agent-facing verification

Run the fingerprint audit before a bot-sensitive workflow:

```bash
bnk-browse doctor https://example.com
bnk-browse status
```

`doctor` now checks:
- `navigator.webdriver`
- UA/client-hint Headless tells
- WebGL1 and WebGL2 vendor/renderer and native `toString`
- plugin count/names, MIME types, PDF viewer
- locale, languages, timezone, timezone offset
- `screen`, outer/inner window, device pixel ratio
- hardware concurrency, device memory, touch points
- `window.chrome` shape
- canvas hash and common font measurements
- media preferences and network information

A clean headed launch should report `warnings: []`. A headless fallback will legitimately report Headless UA, missing WebGL, and a screen mismatch.

## Bot challenge helpers (no third-party services)

`bnk-browse challenge [--timeout 30000]` and `bnk_browser({ "action": "challenge" })` are local helpers only. No captcha API, solving service, or farm is used.

What the helper can do autonomously:
- Detect Cloudflare "Just a moment", Turnstile, "Press & Hold", DataDome, reCAPTCHA, hCaptcha, PerimeterX, Akamai, and generic "verify you are human" pages.
- Wait for JS clearance and clearance cookies (`cf_clearance`, `datadome`, `_abck`, `_px2/_px3`).
- Click Turnstile/reCAPTCHA/hCaptcha checkbox widgets inside their iframes.
- Hold the mouse on a Cloudflare "Press & Hold" widget.
- Drag a DataDome slider when the page advertises a slider challenge.
- Return a screenshot when an image-grid captcha remains.

For image grids (reCAPTCHA "select all traffic lights", hCaptcha image tiles, Arkose FunCaptcha), use the agent's own vision:

```bash
bnk-browse look
# or
bnk-browse screenshot /workspace/challenge.png --annotate
bnk-browse click --at 120,240
```

The agent sees the screenshot, decides which cells match, and clicks them by coordinates. That is local automation plus the agent's vision, not an external solver.

Limits:
- These helpers do not defeat every vendor. IP reputation, browser fingerprint, and challenge version still matter.
- Image grids are not automatically classified without the agent's vision.
- If the challenge does not clear after the timeout, report what remains; do not spam reloads.

## Reset and lifecycle

```bash
bnk-browse stop            # stop the daemon and release the profile
bnk-browse reset-profile   # stop + delete cookies/local storage/history
bnk-browse run script.mjs  # standalone script; daemon is stopped first
```

## Limits

- The stealth layer cannot change the **network reputation** of the host IP. A datacenter IP is still a datacenter IP; use a residential/quality proxy for high-value sites.
- It does not use third-party CAPTCHA solvers. `bnk-browse challenge` autonomously handles clearance cookies, checkbox widgets, press-and-hold, and DataDome sliders; image-grid captchas are handed to the agent's vision (`look` / `screenshot --annotate` + `click --at x,y`).
- Chrome version, TLS stack, HTTP/2 behavior, and IP-geolocation remain real signals. Keep Chrome updated for high-value targets.
- Persistent profiles are realistic but can become stale. Reset before persona changes or after experiments.
- `doctor` is a sanity check, not a guarantee against every anti-bot vendor.
