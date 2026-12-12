import fs from "node:fs";
import path from "node:path";
import * as lib from "./browser-lib.mjs";
export const protocol = 2;
export const mask = (page) =>
  page
    .frames()
    .map((f) => f.locator("input,textarea,[contenteditable=true],[data-private],[data-sensitive]"));
export function publicUrl(raw) {
  try {
    const u = new URL(raw);
    return /^https?:$/.test(u.protocol) ? u.origin + u.pathname : "local page";
  } catch {
    return "unknown";
  }
}
export function result(data) {
  return { data, text: JSON.stringify(data) };
}
export async function extraAction(cmd, p, s, params, timeout, dir) {
  switch (cmd) {
    case "verify": {
      const conditions = params.conditions;
      if (!Array.isArray(conditions) || !conditions.length || conditions.length > 20)
        throw Error("Provide 1–20 conditions");
      const tests = [];
      for (const c of conditions) {
        let pass = false;
        if (c.textVisible) pass = await p.getByText(c.textVisible).first().isVisible();
        else if (c.urlContains) pass = p.url().includes(c.urlContains);
        else if (c.target) pass = await lib.resolveTarget(p, c.target).isVisible();
        else throw Error("Expected textVisible, urlContains or target");
        tests.push(pass);
      }
      const verified = tests.every(Boolean);
      return { ...result({ verified, tests }), ...(verified ? {} : { error: "Verification failed" }) };
    }
    case "snapshot_diff": {
      const lines = (await lib.aiSnapshot(p, { interactive: true })).split("\n").slice(0, 500);
      const before = s.snapshot?.page === p ? s.snapshot.lines : [];
      s.snapshot = { page: p, lines };
      return result({
        added: lines.filter((x) => !before.includes(x)).slice(0, 80),
        removed: before.filter((x) => !lines.includes(x)).slice(0, 80),
      });
    }
    case "accessibility":
      return result({ tree: (await p.locator("body").ariaSnapshot({ timeout })).slice(0, 16000) });
    case "extract_table": {
      const rows = await p
        .locator(params.target || "table")
        .first()
        .locator("tr")
        .evaluateAll((rs) =>
          rs.slice(0, 100).map((r) =>
            Array.from(r.cells || [])
              .slice(0, 25)
              .map((c) => c.innerText.trim().slice(0, 300)),
          ),
        );
      return result({ rows });
    }
    case "extract_schema": {
      const fields = params.fields;
      if (!Array.isArray(fields) || !fields.length || fields.length > 30)
        throw Error("Provide 1–30 named fields");
      const values = Object.create(null);
      for (const { name, selector, type = "text" } of fields) {
        if (!name || !selector) throw Error("Missing field name or selector");
        const value = (await p.locator(selector).first().innerText({ timeout })).trim().slice(0, 2000);
        if (type === "number" && (!value || !Number.isFinite(Number(value))))
          throw Error("Expected numeric field " + name);
        values[name] = type === "number" ? Number(value) : value;
      }
      return result({ values });
    }
    case "permissions":
      await p.context().clearPermissions();
      return result({ permissions: "reset to browser defaults" });
    case "console_errors":
      return result({ errors: s.errors });
    case "download_wait": {
      const item = params.id ? s.downloads.find((x) => x.id === params.id) : s.downloads.at(-1);
      if (!item) throw Error("No matching download. Inspect download_list first.");
      const end = Date.now() + timeout;
      while (item.status === "pending" && Date.now() < end) await p.waitForTimeout(100);
      if (item.status !== "saved") throw Error("Download " + item.status);
      return result(item);
    }
    case "pdf": {
      if (
        s.sensitive ||
        (await p
          .locator("input,textarea,[contenteditable=true],iframe,[data-private],[data-sensitive]")
          .count())
      )
        throw Error("PDF export requires a non-sensitive document without forms or frames");
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, "document-" + crypto.randomUUID() + ".pdf");
      await p.pdf({ path: file, format: "A4" });
      s.downloads.push({ id: crypto.randomUUID(), file, status: "saved", size: fs.statSync(file).size });
      s.downloads = s.downloads.slice(-50);
      return result({ file });
    }
    default:
      throw Error("Unknown browser operation");
  }
}
