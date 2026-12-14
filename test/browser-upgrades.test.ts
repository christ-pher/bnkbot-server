import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BrowserUpgrades, browserProtocol, browserWait, hasLiveBrowserProcess } from "../src/browser-control.ts";
import { agentPackages } from "../src/agent-packages.ts";

const agents = ["busy", "browser", "broken", "ok", "host"].map(id => ({
  id, name: id, runtime: id === "host" ? "host" : "docker",
}));

function fixture(file?: string) {
  let target = "sha256:2222222222222222";
  const installed = new Map<string, string>();
  const states = new Map<string, string>();
  const inspect = async (id: string) => ({
    image: installed.get(id) || "sha256:1111111111111111", target, imageReady: true,
    outdated: (installed.get(id) || "sha256:1111111111111111") !== target,
    state: states.get(id) || "running", protocol: browserProtocol, expected: browserProtocol,
  });
  const open = new Set(["browser"]);
  const create = () => new BrowserUpgrades(file, inspect, async id => open.has(id) ? { reason: "paused" } : { absent: true }, async () => target);
  return { create, inspect, open, installed, states, setImage: (value: string) => { target = value; } };
}

test("idle upgrades skip host/busy/browsers, stop on first failure, and resume after dismissing failure", async () => {
  const f = fixture();
  const q = f.create();
  const rows = await q.list(agents);
  assert.equal(rows.length, 4);
  for (const row of rows) q.schedule(row.id, row.target);
  const rebuilt: string[] = [];
  const rebuild = async (id: string, image: string) => {
    assert.ok(q.active(id));
    rebuilt.push(id);
    if (id === "broken") throw Error("Cannot start");
    f.installed.set(id, image);
  };
  await q.tick(id => id === "busy" ? "Agent is responding." : undefined, rebuild);
  // Stop on first failure: `ok` must not run after `broken` fails.
  assert.deepEqual(rebuilt, ["broken"]);
  const report = await q.list(agents);
  assert.deepEqual(report.map(row => row.status), ["waiting", "waiting", "failed", "waiting"]);
  assert.match(report[0].wait!, /Paused after another agent failed/);
  assert.match(report[3].wait!, /Paused after another agent failed/);
  assert.equal(report[2].error, "Cannot start");
  assert.deepEqual(report.map(row => row.eligible), [false, false, true, false]);

  // A subsequent tick stays paused while the failed job remains unresolved.
  await q.tick(() => undefined, rebuild);
  assert.deepEqual(rebuilt, ["broken"]);

  // Dismissing the failed job unblocks remaining queued agents.
  q.cancel("broken");
  q.cancel("busy");
  f.open.clear();
  await Promise.all([q.tick(() => undefined, rebuild), q.tick(() => undefined, rebuild)]);
  assert.deepEqual(rebuilt, ["broken", "browser", "ok"]);
  assert.equal(q.hasPending(), false);
});

test("failed package restore stays retryable even when already on target image, and clearJob clears it", async () => {
  const f = fixture();
  const q = f.create();
  const target = (await f.inspect("ok")).target;
  q.schedule("ok", target);
  let attempts = 0;
  await q.tick(() => undefined, async (id, image) => {
    attempts++;
    f.installed.set(id, image);
    if (attempts === 1) throw Error("Container rebuilt, but package restore failed.");
  });
  const afterFail = (await q.list(agents)).find(r => r.id === "ok")!;
  assert.equal(afterFail.status, "failed");
  assert.equal(afterFail.eligible, true);
  assert.match(afterFail.error!, /package restore failed/);

  // Re-scheduling retries even though image ID already matches target.
  q.scheduleAll([{ id: "ok", target: afterFail.target }]);
  await q.tick(() => undefined, async () => { attempts++; });
  assert.equal(attempts, 2);
  assert.equal((await q.list(agents)).find(r => r.id === "ok")!.status, "current");

  // Manual rebuild clears a failed job cleanly.
  q.schedule("broken", target);
  await q.tick(() => undefined, async () => { throw Error("boom"); });
  assert.equal(q.status("broken"), "failed");
  q.clearJob("broken");
  assert.equal(q.status("broken"), undefined);
});

test("stopped containers are not eligible, skipped by discovery, and not started automatically", async () => {
  const f = fixture();
  f.states.set("ok", "exited");
  const q = f.create();
  const rows = await q.list(agents);
  const okRow = rows.find(r => r.id === "ok")!;
  assert.equal(okRow.status, "stopped");
  assert.equal(okRow.eligible, false);

  await q.setAutomatic(true);
  f.setImage("sha256:3333333333333333");
  await q.discover(agents);
  assert.equal(q.pending("ok"), false);

  // Even if manually queued before stopping, tick waits instead of starting a stopped container.
  q.schedule("ok", "sha256:3333333333333333");
  const rebuilt: string[] = [];
  await q.tick(() => undefined, async (id, image) => {
    rebuilt.push(id);
    f.installed.set(id, image);
  });
  assert.equal(rebuilt.includes("ok"), false);
  assert.match(q.waitReason("ok")!, /stopped/i);
});

test("automatic mode watches only future images, pauses on failure, persists and respects manual queues", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "upgrade-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const f = fixture(path.join(dir, "state.json"));
  let q = f.create();
  assert.equal(q.automatic, false);
  await q.setAutomatic(true);
  await q.discover(agents);
  assert.equal(q.hasPending(), false);
  f.setImage("sha256:3333333333333333");
  q.schedule("busy", "sha256:3333333333333333");
  await q.discover(agents);
  assert.ok(q.pending("browser"));
  q.cancel("ok");
  q = f.create();
  assert.equal(q.automatic, true);
  await q.discover(agents);
  assert.equal(q.pending("ok"), false);
  assert.ok(q.pending("browser"));
  await q.setAutomatic(false);
  assert.ok(q.pending("busy"));
  assert.equal(q.pending("browser"), false);
  assert.equal(f.create().automatic, false);
});

test("a changed target, late cancellation or new activity prevents a rebuild", async () => {
  const f = fixture();
  const target = (await f.inspect("ok")).target;
  const q = new BrowserUpgrades(undefined, f.inspect, async id => {
    if (id === "cancel") q.cancel(id);
    return { absent: true };
  });
  q.schedule("cancel", target);
  q.schedule("stale", "sha256:0000000000000000");
  q.schedule("late", target);
  let calls = 0;
  let rebuilds = 0;
  await q.tick(id => id === "late" && ++calls > 1 ? "Active" : undefined, async () => { rebuilds++; });
  assert.equal(rebuilds, 0);
  assert.equal(q.pending("cancel"), false);
  assert.equal(q.status("stale"), "failed");
  assert.equal(q.pending("late"), true);
});

test("package manifests are optional and accept plain names only", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "package-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(agentPackages(dir), []);
  const file = path.join(dir, "apt-packages.txt");
  fs.writeFileSync(file, "ffmpeg # video\nlibstdc++6 ffmpeg");
  assert.deepEqual(agentPackages(dir), ["ffmpeg", "libstdc++6"]);
  for (const name of ["--option", "foo;bar", "/tmp/file.deb", "abc=1"]) {
    fs.writeFileSync(file, name);
    assert.throws(() => agentPackages(dir));
  }
});

test("a newer compatible image supersedes only automatic jobs", async () => {
  const f = fixture();
  const q = f.create();
  await q.setAutomatic(true);
  f.setImage("sha256:3333333333333333");
  q.schedule("busy", "sha256:3333333333333333");
  await q.discover(agents);
  f.setImage("sha256:4444444444444444");
  const rebuilt: string[] = [];
  const rebuild = async (id: string, target: string) => {
    rebuilt.push(id);
    assert.equal(target, "sha256:4444444444444444");
    f.installed.set(id, target);
  };
  await q.tick(id => id === "busy" ? "Agent is responding." : undefined, rebuild);
  assert.deepEqual(rebuilt, []);
  await q.discover(agents);
  // Cancel stale manual job for `busy` so its failure does not pause the automatic jobs.
  q.cancel("busy");
  await q.tick(() => undefined, rebuild);
  assert.deepEqual(rebuilt, ["broken", "ok"]);
  assert.equal(q.pending("busy"), false);
});

test("idle window uses real activity and does not add five minutes to a long-idle session", () => {
  const now = 12 * 3600_000;
  assert.equal(browserWait({ last: now - 11 * 3600_000, tabs: true }, now, now), undefined);
  assert.equal(browserWait({ last: now - 300_000 }, now, now), undefined);
  assert.match(browserWait({ last: now - 299_001 }, now, now)!, /1s left/);
  assert.match(browserWait({ last: 0, tabs: true }, now, now)!, /300s left/);
  assert.equal(browserWait({ last: 0, tabs: true }, now - 300_000, now), undefined);
  assert.equal(browserWait({ absent: true }, now, now), undefined);
  assert.match(browserWait({}, now, now)!, /verify/);
});

test("recheck before closing protects a new download with cooldown and requires close confirmation", async () => {
  const f = fixture();
  const target = (await f.inspect("ok")).target;
  const calls: boolean[] = [];
  let mode: "download" | "unclosed" | "closed" = "download";
  const q = new BrowserUpgrades(undefined, f.inspect, async (_, close) => {
    calls.push(close);
    if (close && mode === "download") return { reason: "download" };
    if (close && mode === "unclosed") return { last: Date.now() - 11 * 3600_000, tabs: true };
    return { last: Date.now() - 11 * 3600_000, tabs: true, ...(close ? { closed: true } : {}) };
  });
  q.schedule("ok", target);
  const tick = () => q.tick(() => undefined, async (id, image) => { f.installed.set(id, image); });
  await tick();
  assert.equal(f.installed.size, 0);
  assert.match(q.waitReason("ok")!, /download/);

  // Immediate follow-up tick respects the 5-minute cooldown from the late download.
  mode = "closed";
  await tick();
  assert.equal(f.installed.size, 0);
  assert.match(q.waitReason("ok")!, /5 minutes of browser inactivity/);

  // Without closed: true confirmation on the final probe, teardown is blocked.
  const q2 = new BrowserUpgrades(undefined, f.inspect, async (_, close) => {
    return close && mode === "unclosed"
      ? { last: Date.now() - 11 * 3600_000, tabs: true }
      : { last: Date.now() - 11 * 3600_000, tabs: true, ...(close ? { closed: true } : {}) };
  });
  mode = "unclosed";
  q2.schedule("ok", target);
  await q2.tick(() => undefined, async (id, image) => { f.installed.set(id, image); });
  assert.equal(f.installed.size, 0);
  assert.match(q2.waitReason("ok")!, /verify/);

  mode = "closed";
  await q2.tick(() => undefined, async (id, image) => { f.installed.set(id, image); });
  assert.equal(f.installed.get("ok"), target);
});

test("process check detects chrome, daemon and standalone runs while ignoring zombies", () => {
  const header = "PID                 STAT                COMMAND\n";
  assert.equal(hasLiveBrowserProcess(header + "101                 Z                   [chrome] <defunct>\n102                 S                   sleep infinity\n"), false);
  assert.equal(hasLiveBrowserProcess(header + "103                 Sl                  /opt/google/chrome/chrome --headless\n"), true);
  assert.equal(hasLiveBrowserProcess(header + "104                 Ssl                 node /usr/local/lib/bnk-browser/bnk-browse-daemon.mjs\n"), true);
  assert.equal(hasLiveBrowserProcess(header + "104                 Ssl                 node /usr/local/lib/bnk-browser/bnk-browse-daemon.mjs\n", true), false);
  assert.equal(hasLiveBrowserProcess(header + "105                 S                   node /usr/local/bin/bnk-browse run /workspace/job.mjs\n", true), true);
});
