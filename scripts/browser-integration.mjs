import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { createBnkServer } from "../src/index.ts";
import { getContainerName, DEFAULT_DOCKER_IMAGE } from "../src/docker.ts";
import { closeBrain } from "../src/brain.ts";
const { BnkApi } = await import(resolve(process.argv[2], "src/api.ts"));
assert.equal(DEFAULT_DOCKER_IMAGE, "bnk-browser-additive:isolated");
const dataDir = mkdtempSync(join(tmpdir(), "bnk-review-"));
const app = createBnkServer({
  dataDir,
  host: "127.0.0.1",
  port: 0,
  authToken: "fixture",
  enableCronLoop: false,
  defaultRuntime: "docker",
});
const docker = (...args) => execFileSync("docker", args, { encoding: "utf8", timeout: 45000 }).trim();
let container;
const { id } = app.store.listAgents()[0];
try {
  const { port } = await app.start();
  const base = "http://127.0.0.1:" + port;
  const api = new BnkApi(base, "fixture");
  const call = (action, args = {}) => api.browserControl(id, { action, ...args });
  await assert.rejects(new BnkApi(base).browserControl(id, { action: "status" }), /Unauthorized/);
  assert.equal((await call("status")).compatibility.state, "missing");
  container = docker(
    "run",
    "--rm",
    "-d",
    "--init",
    "--network",
    "none",
    "--shm-size",
    "512m",
    "--name",
    getContainerName(id),
    "-v",
    resolve("test/browser/site") + ":/t:ro",
    DEFAULT_DOCKER_IMAGE,
    "python3",
    "-m",
    "http.server",
    "--directory",
    "/t",
    "8765",
  );
  assert.equal((await call("status")).compatibility.outdated, false);
  docker("exec", container, "bnk-browse", "open", "http://127.0.0.1:8765/data.html");
  await call("pause");
  const { view, image } = await call("preview");
  assert.ok(image.length > 100);
  const click = { view, x: 0.9, y: 0.85 };
  assert.ok((await call("takeover", click)).clicked);
  await assert.rejects(call("takeover", click));
  await call("release");
  assert.equal((await call("status")).paused, false);
  docker("exec", container, "bnk-browse", "click", "#download");
  docker("exec", container, "bnk-browse", "download_wait");
  const download = (await call("status")).downloads.at(-1);
  assert.equal(download.file, "/workspace/downloads/file.txt");
  // Mirror just the test download into the temporary workspace without a writable host mount.
  docker("cp", container + ":/workspace/downloads", app.store.getAgentPaths(id).workspace);
  const shared = await api.sendBrowserDownload(id, download.file);
  assert.equal(shared.file.size, download.size);
  assert.ok(shared.messageId);
  await call("session_close");
  console.log("Mobile browser controls passed");
} finally {
  try {
    if (container) docker("rm", "-f", container);
  } finally {
    closeBrain(app.store.getAgentPaths(id).brainDb);
    await app.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}
