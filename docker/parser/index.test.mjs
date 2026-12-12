import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseFile, parseHtml } from "./index.mjs";

const fields = [
  { name: "link", selector: "a", attribute: "href" },
  { name: "title", selector: "h3" },
  { name: "count", selector: ".count", type: "number" },
  { name: "date", selector: "time", attribute: "datetime" },
];
const opts = { target: "li", fields };
const card =
  '<li class="item"><h3>A &amp; B</h3><a href="/view?id=1&amp;x=2">Link</a><span class="count">0</span></li>';

test("doctype plus bare cards and complete documents preserve fields without executing scripts", () => {
  const cards = card.repeat(10);
  for (const body of [cards, "<html><body><ul>" + cards + "</ul></body></html>"]) {
    const res = parseHtml("<!DOCTYPE html>\n<script>throw Error()</script>" + body, opts);
    assert.equal(res.matched, 10);
    assert.equal(res.truncated, false);
    assert.deepEqual({ ...res.rows[0] }, { title: "A & B", link: "/view?id=1&x=2", count: 0, date: null });
  }
});

test("distinguish real empty results from stripped markup, selector drift, or missing fields", () => {
  assert.equal(parseHtml("", opts).matched, 0);
  assert.equal(parseHtml('<div class="empty"></div>', { ...opts, emptySelector: ".empty" }).matched, 0);
  for (const input of ["title ".repeat(5000), "<article>new structure</article>", "<li>unknown</li>"])
    assert.throws(() => parseHtml(input, opts), /Parse anomaly/);
  const large = parseHtml(card.repeat(101), opts);
  assert.equal(large.truncated, true);
  assert.equal(large.rows.length, 100);
  assert.equal(large.matched, 101);
});

test("workspace HTML only, with size limit and no symlink escape", (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "parser-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const dir = path.join(base, "workspace");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "ok.html"), card);
  fs.writeFileSync(path.join(base, "other.html"), card);
  fs.symlinkSync("../other.html", path.join(dir, "link.html"));
  assert.equal(parseFile("ok.html", opts, dir).matched, 1);
  assert.throws(() => parseFile("link.html", opts, dir), /outside workspace/);
  assert.throws(() => parseFile("../other.html", opts, dir), /outside workspace/);
  assert.throws(() => parseHtml("x".repeat(2097153), opts), /2 MiB/);
});
