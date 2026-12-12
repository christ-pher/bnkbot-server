import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import WebSocket from "ws";
import { createBnkServer } from "../src/index.ts";
import { DEFAULT_BNK_EXTENSIONS } from "../src/default-extensions.ts";

test("ask_user forwards deadlines and distinguishes answers, dismissal and timeout", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bnk-ask-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filename = path.join(dir, "ask.ts");
  const code = DEFAULT_BNK_EXTENSIONS.find((e) => e.id === "bnk-ask-user")!.content;
  fs.writeFileSync(
    filename,
    code.replace('import { Type } from "typebox";', "const Type=new Proxy({},{get:()=>()=>({})});"),
  );
  let tool: any;
  (await import(filename)).default({
    registerTool: (x: any) => {
      tool = x;
    },
  });
  const ask = (ui: object, params = {}) =>
    tool.execute("id", { question: "Continue?", ...params }, undefined, undefined, { hasUI: true, ui });
  const selected = await ask(
    {
      select: (_q: string, _options: string[], opts: any) => {
        assert.equal(opts.timeout, 120000);
        return "Yes";
      },
    },
    { options: ["Yes", "No"], timeoutSeconds: 120 },
  );
  assert.equal(selected.details.answer, "Yes");
  const dismissed = await ask({
    input: (_q: string, _hint: string, opts: any) => {
      assert.equal(opts.timeout, 300000);
    },
  });
  assert.equal(dismissed.details.cancelled, true);
  await assert.rejects(ask({}, { timeoutSeconds: 1.5 }), /whole number/);
  const timeout = await ask(
    {
      input: (_q: string, _hint: string, opts: any) =>
        new Promise((resolve) => setTimeout(resolve, opts.timeout)),
    },
    { timeoutSeconds: 1 },
  );
  assert.equal(timeout.details.timedOut, true);
  assert.match(timeout.content[0].text, /not permission/);
});

test(
  "server expires both kinds of prompts, broadcasts resolution and rejects late replies",
  { timeout: 10000 },
  async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bnk-deadlines-"));
    const app = createBnkServer({
      host: "127.0.0.1",
      port: 0,
      dataDir: dir,
      authToken: "fixture",
      defaultRuntime: "host",
      enableCronLoop: false,
    });
    const { port } = await app.start();
    const ws = new WebSocket("ws://127.0.0.1:" + port + "/ws?token=fixture");
    t.after(async () => {
      ws.terminate();
      await app.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    await once(ws, "open");
    const agent = app.store.listAgents()[0];
    const proc = (app.runtime as any).getOrCreate(agent.id);
    const sent: any[] = [];
    proc.writeRecord = (rec: unknown) => sent.push(rec);
    const event = (type: string) =>
      new Promise<any>((resolve) => {
        function handle(raw: WebSocket.RawData) {
          const ev = JSON.parse(raw.toString());
          if (ev.type === type) {
            ws.off("message", handle);
            resolve(ev);
          }
        }
        ws.on("message", handle);
      });
    const resolved = event("extension_ui_resolved");
    proc.handleExtensionUiRequest({ id: "a", method: "input", title: "Test", timeout: 100 });
    assert.equal(app.runtime.getPendingUiRequests(agent.id)[0].timeout, 100);
    assert.equal((await resolved).requestId, "a");
    assert.equal(sent[0].cancelled, true);
    assert.equal(proc.respondUi({ id: "a", value: "late" }), false);
    proc.handleExtensionUiRequest({
      id: "b",
      method: "select",
      options: ["a", "b"],
      title: "Test",
      timeout: 120000,
    });
    assert.equal(proc.respondUi({ id: "b", value: "a" }), true);
    assert.equal(sent[1].value, "a");
    assert.equal(app.runtime.getPendingUiRequests(agent.id).length, 0);
    const post = (op: string, body: object) =>
      fetch("http://127.0.0.1:" + port + "/api/agents/" + agent.id + "/credentials/" + op, {
        method: "POST",
        headers: { Authorization: "Bearer fixture", "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    for (const timeoutSeconds of [0, 1.5, 301])
      assert.equal((await post("request", { key: "test", timeoutSeconds })).status, 400);
    const request = event("credential_request");
    const done = event("credential_resolved");
    const pending = post("request", { key: "test", timeoutSeconds: 1 });
    const {
      request: { id, expiresAt, createdAt },
    } = await request;
    assert.ok(Math.abs(expiresAt - Date.parse(createdAt) - 1000) < 100);
    assert.deepEqual(await (await pending).json(), { cancelled: true, timedOut: true });
    assert.equal((await done).requestId, id);
    assert.equal((await post("respond", { requestId: id, fields: { token: "late" } })).status, 404);
  },
);
