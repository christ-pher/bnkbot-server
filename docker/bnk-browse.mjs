#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { DEFAULT_PROFILE_DIR, launchStealthContext } from "./stealth.mjs";

const args = process.argv.slice(2);
const cmd = args[0];

function flagValue(name, fallback) {
  const idx = args.indexOf(name);
  if (idx !== -1 && args[idx + 1]) return args[idx + 1];
  return fallback;
}

if (!cmd || cmd === "-h" || cmd === "--help") {
  console.log(`bnk-browse — Stealth Chromium CLI

Usage:
  bnk-browse snapshot <url> [--max-chars 6000]
  bnk-browse text <url> [--max-chars 8000]
  bnk-browse screenshot <url> <outPath> [--full-page]
  bnk-browse eval <url> <jsExpression>
  bnk-browse run <script.mjs>
  bnk-browse reset-profile`);
  process.exit(0);
}

if (cmd === "reset-profile") {
  fs.rmSync(DEFAULT_PROFILE_DIR, { recursive: true, force: true });
  console.log("Cleared browser profile:", DEFAULT_PROFILE_DIR);
  process.exit(0);
}

if (cmd === "run") {
  const scriptPath = args[1];
  if (!scriptPath) {
    console.error("Usage: bnk-browse run <script.mjs>");
    process.exit(1);
  }
  const res = spawnSync(process.execPath, [scriptPath, ...args.slice(2)], {
    stdio: "inherit",
    env: {
      ...process.env,
      NODE_PATH: process.env.NODE_PATH || "/usr/local/lib/node_modules",
    },
  });
  process.exit(res.status ?? 1);
}

const url = args[1];
if (!url) {
  console.error(`Missing URL for '${cmd}'`);
  process.exit(1);
}

const context = await launchStealthContext();
try {
  const page = context.pages()[0] || (await context.newPage());
  page.setDefaultTimeout(25_000);
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
  await page.waitForLoadState("networkidle", { timeout: 6_000 }).catch(() => {});

  if (cmd === "screenshot") {
    const outPath = args[2] || "/workspace/screenshot.png";
    const fullPage = args.includes("--full-page");
    await page.screenshot({ path: outPath, fullPage });
    console.log(JSON.stringify({ saved: outPath, url: page.url(), title: await page.title() }));
  } else if (cmd === "text") {
    const maxChars = Number.parseInt(flagValue("--max-chars", "8000"), 10) || 8000;
    const text = await page.evaluate(() => (document.body?.innerText || "").trim());
    console.log(text.slice(0, maxChars));
  } else if (cmd === "eval") {
    const expr = args[2];
    if (!expr) throw new Error("Missing JS expression for eval");
    const result = await page.evaluate((code) => (0, eval)(code), expr);
    console.log(JSON.stringify(result, null, 2));
  } else if (cmd === "snapshot") {
    const maxChars = Number.parseInt(flagValue("--max-chars", "6000"), 10) || 6000;
    const snap = await page.evaluate((limit) => {
      const clean = (s) => (s || "").replace(/\s+/g, " ").trim();
      const cssSelector = (el) => {
        if (el.id) return `#${el.id}`;
        const name = el.getAttribute("name");
        if (name) return `${el.tagName.toLowerCase()}[name="${name}"]`;
        const aria = el.getAttribute("aria-label");
        if (aria) return `${el.tagName.toLowerCase()}[aria-label="${aria.slice(0, 40)}"]`;
        return el.tagName.toLowerCase();
      };
      const links = [...document.querySelectorAll("a[href]")]
        .map((a) => ({ text: clean(a.textContent).slice(0, 80), href: a.href }))
        .filter((l) => l.text && /^https?:/.test(l.href))
        .slice(0, 30);
      const inputs = [...document.querySelectorAll("input, textarea, select")]
        .filter((el) => el.type !== "hidden")
        .map((el) => ({
          selector: cssSelector(el),
          type: el.type || el.tagName.toLowerCase(),
          placeholder: clean(el.getAttribute("placeholder") || el.getAttribute("aria-label")),
        }))
        .slice(0, 25);
      const buttons = [...document.querySelectorAll("button, input[type='submit'], [role='button']")]
        .map((el) => ({
          selector: cssSelector(el),
          text: clean(el.textContent || el.value || el.getAttribute("aria-label")).slice(0, 60),
        }))
        .filter((b) => b.text)
        .slice(0, 20);
      return {
        title: document.title,
        url: location.href,
        text: (document.body?.innerText || "").replace(/\n{3,}/g, "\n\n").trim().slice(0, limit),
        links,
        inputs,
        buttons,
      };
    }, maxChars);
    console.log(JSON.stringify(snap, null, 2));
  } else {
    console.error(`Unknown command: ${cmd}`);
    process.exit(1);
  }
} finally {
  await context.close();
}
