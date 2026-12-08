#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { DEFAULT_PROFILE_DIR, launchStealthContext } from "./stealth.mjs";

const args = process.argv.slice(2);
const cmd = args[0];

function flagValue(name, fallback) {
  const idx = args.indexOf(name);
  if (idx !== -1 && args[idx + 1] && !args[idx + 1].startsWith("--")) return args[idx + 1];
  return fallback;
}

if (!cmd || cmd === "-h" || cmd === "--help") {
  console.log(`bnk-browse — Stealth Chromium CLI

Usage:
  bnk-browse markdown <url> [--max-chars 12000] [--wait-for "<css>"] [--full] [--json]
  bnk-browse scrape <url> [--max-chars 12000] [--wait-for "<css>"] [--full] [--json]
  bnk-browse map <url> [--limit 100] [--filter "<substr>"] [--all-origins]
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

const waitForSelector = flagValue("--wait-for", "");

const context = await launchStealthContext();
try {
  const page = context.pages()[0] || (await context.newPage());
  page.setDefaultTimeout(25_000);
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
  await page.waitForLoadState("networkidle", { timeout: 6_000 }).catch(() => {});
  if (waitForSelector) {
    await page.waitForSelector(waitForSelector, { timeout: 10_000 }).catch(() => {});
  }

  if (cmd === "markdown" || cmd === "scrape") {
    const maxChars = Number.parseInt(flagValue("--max-chars", "12000"), 10) || 12000;
    const includeFull = args.includes("--full");
    const asJson = args.includes("--json");

    const extracted = await page.evaluate(({ limit, full }) => {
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

      const title = (document.title || "").trim();
      const header = `${title ? `# ${title}\n` : ""}Source: ${location.href}\n\n`;
      const markdown = (header + rawMd).slice(0, limit);
      const truncated = header.length + rawMd.length > limit;

      return {
        title,
        url: location.href,
        description,
        markdown,
        truncated,
        links,
      };
    }, { limit: maxChars, full: includeFull });

    if (asJson) {
      console.log(JSON.stringify(extracted, null, 2));
    } else {
      console.log(extracted.markdown);
      if (extracted.truncated) {
        console.log(`\n...[truncated at ${maxChars} chars — re-run with --max-chars <N> for more]`);
      }
    }
  } else if (cmd === "map") {
    const limit = Number.parseInt(flagValue("--limit", "100"), 10) || 100;
    const filter = (flagValue("--filter", "") || "").toLowerCase();
    const allOrigins = args.includes("--all-origins");

    const mapped = await page.evaluate(({ maxLinks, substr, includeAllOrigins }) => {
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
    }, { maxLinks: limit, substr: filter, includeAllOrigins: allOrigins });

    console.log(JSON.stringify(mapped, null, 2));
  } else if (cmd === "screenshot") {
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
