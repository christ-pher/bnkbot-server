import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

const run = promisify(execFile);
const probe = fs.readFileSync(new URL("../src/browser-idle.mjs", import.meta.url), "utf8");

function fixture(t: test.TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bnk-idle-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const socket = path.join(dir, "browser.sock");
  const env = { ...process.env, BNK_BROWSE_SOCK: socket };
  async function check(close = false) {
    const { stdout } = await run(process.execPath, ["--input-type=module", "-e", probe, close ? "close" : "check"],
      { env, timeout: 5000 });
    return JSON.parse(stdout);
  }
  return { socket, env, check };
}

test("legacy probe checks every profile, ignores previews, and only stops an idle browser", async t => {
  const { socket, check } = fixture(t);
  assert.deepEqual(await check(), { absent: true });
  let download = true;
  let stops = 0;
  let status = "running";
  const finished = Date.now() - 11 * 3600_000;
  const server = net.createServer(client => client.once("data", chunk => {
    const { session, argv } = JSON.parse(chunk.toString());
    if (argv[0] === "stop") stops++;
    const data = {
      protocol: 2,
      sessions: { default: { tabs: [] }, research: { tabs: ["example"] } },
      downloads: session === "research" && download ? [{ status: "pending" }] : [],
      history: session === "research" ? [{ action: "open", status, finished }] : [{ action: "preview", status: "running" }],
    };
    client.end(JSON.stringify({ ok: true, data }) + "\n");
  }));
  server.listen(socket);
  await once(server, "listening");
  t.after(() => { server.close(); });
  assert.deepEqual(await check(true), { reason: "download" });
  download = false;
  assert.deepEqual(await check(true), { reason: "command" });
  status = "completed";
  assert.deepEqual(await check(), { last: finished, tabs: true });
  assert.equal(stops, 0);
  assert.deepEqual(await check(true), { last: finished, tabs: true, closed: true });
  assert.equal(stops, 1);
});

test("real daemon ignores passive polls, honors a pause and prevents shutdown after a real action", async t => {
  const { socket, env, check } = fixture(t);
  const docker = path.resolve(import.meta.dirname, "../docker");
  const daemon = spawn(process.execPath, [path.join(docker, "bnk-browse-daemon.mjs")], { env });
  t.after(() => { daemon.kill(); });
  for (let i = 0; i < 100 && !fs.existsSync(socket); i++) await sleep(25);
  assert.ok(fs.existsSync(socket));
  const command = (action: string) => run(process.execPath,
    [path.join(docker, "bnk-browse.mjs"), action, "--session", "research-idle", "--json"],
    { env: { ...env, BNK_BROWSER_SUPERVISOR: "1" }, timeout: 5000 });
  await command("status");
  assert.deepEqual(await check(), { last: 0 });
  await command("pause");
  assert.equal((await check(true)).reason, "paused");
  await command("release");
  const { last } = await check(true);
  assert.ok(last > 0);
  await command("status");
  assert.deepEqual(await check(), { last });
  await command("session_close");
});

test("real idle daemon closes gracefully on the final probe", async t => {
  const { socket, env, check } = fixture(t);
  const daemon = spawn(process.execPath, [path.resolve(import.meta.dirname, "../docker/bnk-browse-daemon.mjs")], { env });
  t.after(() => { daemon.kill(); });
  for (let i = 0; i < 100 && !fs.existsSync(socket); i++) await sleep(25);
  assert.ok(fs.existsSync(socket));
  const exit = once(daemon, "exit");
  assert.deepEqual(await check(true), { last: 0, closed: true });
  assert.equal((await exit)[0], 0);
  assert.equal(fs.existsSync(socket), false);
});
