import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { parseContainerCrons, toggleScript } from "../src/container-cron.ts";

test("toggle one duplicate, preserve comments and commands, reject stale or failed installs", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bnk-cron-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "crontab.txt");
  const job = "  */5 * * * * echo '$HOME' && echo hello   \n";
  const original = "# hello\nPATH = /usr/bin\n@daily /bin/report\n" + job + job;
  fs.writeFileSync(file, original);
  const rows = () => parseContainerCrons("bot", fs.readFileSync(file, "utf8"));
  const run = (script: string, fail = false) => {
    const local = script.replaceAll("/pi-agent", dir)
      .replace("/usr/bin/crontab.real -l", 'cat "$file"')
      .replace('/usr/bin/crontab "$tmp"', fail ? "false" : 'cp "$tmp" "$file"');
    return spawnSync("bash", ["-c", local]).status;
  };
  assert.equal(rows().length, 3);
  assert.equal(rows()[0].schedule, "@daily");
  const id = rows()[2].id;
  assert.notEqual(id, rows()[1].id);
  const pause = toggleScript(rows()[2]);
  assert.ok(!pause.includes("$HOME"));
  assert.notEqual(run(pause, true), 0);
  assert.equal(fs.readFileSync(file, "utf8"), original);
  assert.equal(run(pause), 0);
  assert.equal(rows()[2].enabled, false);
  assert.equal(rows()[2].id, id);
  assert.equal(rows()[1].enabled, true);
  assert.equal(run(pause), 42);
  assert.equal(run(toggleScript(rows()[2])), 0);
  assert.equal(fs.readFileSync(file, "utf8"), original);
});
