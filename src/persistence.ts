import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

export function readJson<T>(file: string, fallback: T): T {
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value) !== Array.isArray(fallback))
      throw new Error("Unexpected JSON structure");
    if (Array.isArray(value) && /^(agents|crons|tasks|groups)\.json$/.test(path.basename(file))) {
      const ids = new Set<string>();
      for (const row of value) {
        if (!row || typeof row.id !== "string" || !row.id || ids.has(row.id))
          throw new Error("Missing or duplicate record ID");
        ids.add(row.id);
      }
    }
    return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    throw new Error(
      "Cannot read " +
        path.basename(file) +
        ". Check permissions or restore a verified backup before restarting.",
      { cause: error },
    );
  }
}

export function writeJsonAtomic(file: string, data: unknown, mode = 0o600): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + "." + randomUUID() + ".tmp";
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode, flag: "wx" });
    if (
      /^(agents|groups|crons|tasks|profile|search|inference)\.json$/.test(path.basename(file)) &&
      fs.existsSync(file)
    ) {
      readJson(file, data);
      const backup = tmp + ".bak";
      fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
      fs.chmodSync(backup, 0o600);
      if (fs.existsSync(file + ".bak")) fs.renameSync(file + ".bak", file + ".bak.2");
      fs.renameSync(backup, file + ".bak");
    }
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
    fs.rmSync(tmp + ".bak", { force: true });
  }
}
