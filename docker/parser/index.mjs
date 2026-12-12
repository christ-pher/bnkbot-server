import fs from "node:fs";
import path from "node:path";
import { load } from "cheerio";

const maxBytes = 2 * 1024 * 1024;

// Parse a captured response as data. No page globals, script execution, or subresource loads.
export function parseHtml(html, { target, fields, emptySelector } = {}) {
  if (typeof html !== "string" || Buffer.byteLength(html) > maxBytes)
    throw Error("Expected HTML up to 2 MiB");
  if (!target || typeof target !== "string") throw Error("Provide a row selector in target");
  if (!Array.isArray(fields) || !fields.length || fields.length > 30)
    throw Error("Provide 1–30 named fields");
  const names = new Set();
  for (const field of fields) {
    if (
      !field?.name ||
      typeof field.name !== "string" ||
      field.name.length > 80 ||
      names.has(field.name) ||
      typeof field.selector !== "string" ||
      !field.selector ||
      (field.attribute != null && !/^[\w:-]+$/.test(field.attribute))
    )
      throw Error("Each field needs a unique name, selector and optional attribute");
    names.add(field.name);
  }
  const $ = load(html, {}, false);
  const elementCount = $("*").length;
  const matches = $.root().find(target);
  const matched = matches.length;
  if (html.trim() && !matched && !(emptySelector && $.root().find(emptySelector).length)) {
    throw Error(
      `Parse anomaly: ${html.length} characters, ${elementCount} elements, 0 matching rows. Check the selector and response before reporting zero results.`,
    );
  }
  const rows = [];
  let truncated = false;
  let budget = 48000;
  for (const el of matches.slice(0, 100)) {
    const row = Object.create(null);
    for (const { name, selector, type = "text", attribute } of fields) {
      const node = selector === ":scope" ? $(el) : $(el).find(selector).first();
      const value = !node.length ? null : ((attribute ? node.attr(attribute) : node.text())?.trim() ?? null);
      if (value == null || value === "") row[name] = null;
      else if (type === "number") {
        if (!Number.isFinite(Number(value))) throw Error("Expected numeric field " + name);
        row[name] = Number(value);
      } else {
        if (value.length > 2000) truncated = true;
        row[name] = value.slice(0, 2000);
      }
    }
    if (Object.values(row).every((v) => v === null))
      throw Error(`Parse anomaly: no requested fields found on row ${rows.length + 1}`);
    budget -= JSON.stringify(row).length;
    if (budget < 0) {
      if (!rows.length) throw Error("Row too large. Request fewer fields.");
      break;
    }
    rows.push(row);
  }
  return { elementCount, matched, rows, truncated: truncated || rows.length < matched };
}

export function parseFile(file, options, root = "/workspace") {
  if (typeof file !== "string" || !/\.html?$/i.test(file)) throw Error("Provide an HTML file in /workspace");
  const resolved = fs.realpathSync(path.resolve(root, file));
  if (!resolved.startsWith(fs.realpathSync(root) + path.sep)) throw Error("File outside workspace");
  const fd = fs.openSync(resolved, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) throw Error("Expected a regular file up to 2 MiB");
    return parseHtml(fs.readFileSync(fd, "utf8"), options);
  } finally {
    fs.closeSync(fd);
  }
}
