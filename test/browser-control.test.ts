import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Store } from "../src/store.ts";
import { syncDefaultSkills } from "../src/default-skills.ts";
import { browserArgs } from "../src/browser-control.ts";

test("browser control validates commands before calling Docker", () => {
  for (const input of [
    { action: "eval" },
    { action: "status", session: "../outside" },
    { action: "tab_switch", index: -1 },
    { action: "takeover", view: "abc", x: 2, y: 0 },
  ])
    assert.throws(() => browserArgs(input as never));
  assert.deepEqual(browserArgs({ action: "cancel", id: "one" }), [
    "cancel",
    "one",
    "--session",
    "default",
    "--json",
  ]);
});

test("cancellation waits for shutdown, suppresses retries and drops expired commands", async () => {
  const modulePath = "../docker/command-queue.mjs";
  const { CommandQueue } = await import(modulePath);
  const events: string[] = [];
  let done!: () => void, closed!: () => void;
  const queue = new CommandQueue(
    async ({ commandId }: { commandId: string }) => {
      events.push(commandId);
      if (commandId === "one")
        await new Promise<void>((r) => {
          done = r;
        });
      return { ok: true };
    },
    () =>
      new Promise<void>((r) => {
        closed = r;
      }),
    () => {},
  );
  const run = (commandId: string, deadline?: number) =>
    queue.submit({ commandId, deadline, argv: ["click"] });
  const first = run("one"),
    second = run("two");
  assert.equal((await run("one")).ok, false);
  await queue.submit({ argv: ["cancel", "one"] });
  assert.equal((await first).data.outcome, "uncertain");
  done();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(events, ["one"]);
  closed();
  await second;
  assert.equal((await run("expired", 1)).data.outcome, "cancelled");
  assert.deepEqual(events, ["one", "two"]);
});

test("generated skill tool protects managed skills and restores previous versions", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bnk-skills-"));
  const prev = process.env.PI_CODING_AGENT_DIR;
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    if (prev) process.env.PI_CODING_AGENT_DIR = prev;
    else delete process.env.PI_CODING_AGENT_DIR;
  });
  const store = new Store(dir);
  const paths = store.getAgentPaths(store.listAgents()[0].id);
  process.env.PI_CODING_AGENT_DIR = paths.agentDir;
  const shared = path.join(dir, "shared-skills");
  fs.mkdirSync(shared, { recursive: true });
  fs.writeFileSync(
    path.join(shared, "shared-test.md"),
    "---\nname: shared-test\ndescription: Shared\n---\nBody",
  );
  syncDefaultSkills(paths.skillsDir, shared);
  const file = path.join(dir, "bridge.ts");
  fs.writeFileSync(
    file,
    fs
      .readFileSync(path.join(paths.extensionsDir, "bnk-bridge.ts"), "utf8")
      .replace('import { Type } from "typebox";', "const Type=new Proxy({},{get:()=>()=>({})});"),
  );
  let tool: any;
  (await import(file)).default({
    registerTool: (x: any) => {
      if (x.name === "bnk_manage_skill") tool = x;
    },
  });
  const run = async (action: string, extra = {}) =>
    (await tool.execute("id", { action, name: "fixture", ...extra })).content[0].text;
  for (const name of ["shared-test", "bnk-browser-workflows", "bnk-ffmpeg"]) {
    await run("validate", { name });
    await assert.rejects(run("delete", { name }), /Managed/);
  }
  const data = { description: "Example", body: "original" };
  await run("create", data);
  await assert.rejects(run("create", data), /exists/);
  await run("patch", { oldText: "original", newText: "updated" });
  const revision = JSON.parse(await run("history")).revisions[0];
  assert.match(await run("read"), /updated/);
  await run("delete");
  await run("rollback", { revision });
  assert.match(await run("read"), /original/);
  await assert.rejects(run("read", { revision: "../invalid" }), /missing/);
  fs.unlinkSync(path.join(shared, "shared-test.md"));
  syncDefaultSkills(paths.skillsDir, shared);
  assert.ok(!fs.existsSync(path.join(paths.skillsDir, "shared-test", "SKILL.md")));
  assert.equal(JSON.parse(await run("history", { name: "shared-test" })).revisions.length, 1);
});

test("workspace skills survive new built-in names, shared publication and removal", t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "bnk-migration-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const local = path.join(base, "local");
  const shared = path.join(base, "shared");
  const file = (name: string) => path.join(local, name, "SKILL.md");
  const custom = "Workspace-owned procedure";
  for (const name of ["bnk-browser", "bnk-research", "shared-custom"]) {
    fs.mkdirSync(path.dirname(file(name)), { recursive: true });
    fs.writeFileSync(file(name), custom);
  }
  fs.mkdirSync(shared);
  for (const name of ["shared-custom", "shared-edited"]) {
    fs.writeFileSync(path.join(shared, name + ".md"), "---\nname: " + name + "\ndescription: Test\n---\nExample");
  }
  syncDefaultSkills(local, shared);
  fs.writeFileSync(file("shared-edited"), custom);
  fs.unlinkSync(path.join(shared, "shared-edited.md"));
  syncDefaultSkills(local, shared);
  const managed = JSON.parse(fs.readFileSync(path.join(local, ".managed.json"), "utf8"));
  for (const name of ["bnk-browser", "bnk-research", "shared-custom", "shared-edited"]) {
    assert.equal(fs.readFileSync(file(name), "utf8"), custom);
    assert.equal(managed[name], undefined);
  }
});

test("browser persona presets, partial overrides, persistence, validation, and reset", async (t) => {
  const stealthPath: string = "../docker/stealth.mjs";
  const stealth = await import(stealthPath);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bnk-persona-"));
  const file = path.join(dir, ".browser-persona.json");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // Default persona resolves cleanly with no saved file.
  const base = stealth.resolveEffectivePersona({ personaFile: file });
  assert.equal(base.preset, "default");
  assert.equal(base.isMobile, false);

  // Applying a macOS preset persists and merges custom locale/timezone overrides.
  stealth.savePersonaConfig(file, {
    preset: "desktop-mac",
    locale: "en-GB",
    timezoneId: "Europe/London",
    proxy: "http://user:pass@proxy.example:8080",
  });
  const mac = stealth.resolveEffectivePersona({ personaFile: file });
  assert.equal(mac.preset, "desktop-mac");
  assert.equal(mac.platform, "MacIntel");
  assert.equal(mac.deviceScaleFactor, 2);
  assert.equal(mac.locale, "en-GB");
  assert.equal(mac.timezoneId, "Europe/London");
  assert.equal(mac.proxy?.server, "http://proxy.example:8080");
  assert.equal(mac.proxy?.username, "user");

  // Partial update preserves active preset while updating fields and clearing proxy.
  stealth.savePersonaConfig(file, { timezoneId: "America/New_York", proxy: null });
  const updated = stealth.resolveEffectivePersona({ personaFile: file });
  assert.equal(updated.preset, "desktop-mac");
  assert.equal(updated.locale, "en-GB");
  assert.equal(updated.timezoneId, "America/New_York");
  assert.equal(updated.proxy, undefined);

  // Mobile iPhone preset keeps mobile 390x844 screen dimensions without clamping up to 800x600.
  stealth.savePersonaConfig(file, { preset: "mobile-iphone" });
  const iphone = stealth.resolveEffectivePersona({ personaFile: file });
  assert.equal(iphone.preset, "mobile-iphone");
  assert.deepEqual(iphone.screen, { width: 390, height: 844 });
  assert.equal(iphone.isMobile, true);
  assert.equal(iphone.hasTouch, true);
  assert.equal(iphone.platform, "iPhone");
  assert.equal(iphone.deviceMemory, null);

  // Invalid preset and timezone throw clear errors.
  assert.throws(() => stealth.savePersonaConfig(file, { preset: "nonexistent" }), /Unknown persona preset/);
  assert.throws(() => stealth.savePersonaConfig(file, { timezoneId: "Mars/Olympus" }), /Invalid timezoneId/);

  // Reset removes the file and restores default.
  stealth.savePersonaConfig(file, { reset: true });
  assert.ok(!fs.existsSync(file));
  assert.equal(stealth.resolveEffectivePersona({ personaFile: file }).preset, "default");
});
