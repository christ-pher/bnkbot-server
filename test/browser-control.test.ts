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

test("extended persona config and FINGERPRINT_PATCH apply all Brave/Win detail signals and leave unset fields native", async (t) => {
  const vm = await import("node:vm");
  const stealthPath: string = "../docker/stealth.mjs";
  const stealth = await import(stealthPath);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bnk-persona-ext-"));
  const file = path.join(dir, ".browser-persona.json");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const extensions = [
    "EXT_clip_control", "EXT_color_buffer_float", "EXT_color_buffer_half_float",
    "EXT_conservative_depth", "EXT_depth_clamp", "EXT_disjoint_timer_query_webgl2",
    "EXT_float_blend", "EXT_polygon_offset_clamp", "EXT_render_snorm",
    "EXT_texture_compression_bptc", "EXT_texture_compression_rgtc",
    "EXT_texture_filter_anisotropic", "EXT_texture_mirror_clamp_to_edge", "EXT_texture_norm16",
    "KHR_parallel_shader_compile", "NV_shader_noperspective_interpolation",
    "OES_draw_buffers_indexed", "OES_sample_variables", "OES_shader_multisample_interpolation",
    "OES_texture_float_linear", "OVR_multiview2", "WEBGL_blend_func_extended",
    "WEBGL_clip_cull_distance", "WEBGL_compressed_texture_s3tc", "WEBGL_compressed_texture_s3tc_srgb",
    "WEBGL_debug_renderer_info", "WEBGL_debug_shaders", "WEBGL_lose_context", "WEBGL_multi_draw",
    "WEBGL_polygon_mode", "WEBGL_provoking_vertex", "WEBGL_shader_pixel_local_storage",
    "WEBGL_stencil_texturing",
  ];

  const fixture = {
    preset: "desktop-windows",
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36",
    userAgentMetadata: {
      brands: [
        { brand: "Brave", version: "159" },
        { brand: "Not/A)Brand", version: "8" },
        { brand: "Chromium", version: "159" },
      ],
      fullVersionList: [
        { brand: "Brave", version: "159.0.0.0" },
        { brand: "Not/A)Brand", version: "8.0.0.0" },
        { brand: "Chromium", version: "159.0.0.0" },
      ],
      fullVersion: "159.0.0.0",
      platform: "Windows",
      platformVersion: "19.0.0",
      architecture: "x86",
      model: "",
      mobile: false,
      bitness: "64",
      wow64: false,
      formFactors: ["Desktop"],
    },
    platform: "Win32",
    webgl: {
      vendor: "Google Inc. (NVIDIA)",
      renderer: "ANGLE (NVIDIA, NVIDIA GeForce RTX 3070 (0x00002484) Direct3D11 vs_5_0 ps_5_0, D3D11)",
      maxTextureSize: 16384,
      maxViewportDims: [32767, 32767],
      maxRenderbufferSize: 16384,
      maxSamples: 8,
      maxVaryingVectors: 30,
      maxVaryingComponents: 120,
      extensions,
    },
    hardwareConcurrency: 16,
    deviceMemory: 32,
    screen: {
      width: 1920,
      height: 1080,
      availWidth: 1920,
      availHeight: 1032,
      innerWidth: 1920,
      innerHeight: 917,
      outerWidth: 1920,
      outerHeight: 1032,
    },
    brave: true,
    darkMode: true,
    reducedMotion: true,
    notifications: "denied",
    hideConnection: true,
    fileSystemAccess: false,
    bluetooth: true,
    mediaDevices: [{ kind: "videoinput" }, { kind: "audiooutput" }],
    hevc: "probably",
  };

  stealth.savePersonaConfig(file, fixture);
  const eff = stealth.resolveEffectivePersona({ personaFile: file });
  assert.equal(eff.brave, true);
  assert.equal(eff.darkMode, true);
  assert.equal(eff.reducedMotion, true);
  assert.equal(eff.notifications, "denied");
  assert.equal(eff.hideConnection, true);
  assert.equal(eff.fileSystemAccess, false);
  assert.equal(eff.bluetooth, true);
  assert.equal(eff.hevc, "probably");
  assert.equal(eff.hasCustomScreenGeometry, true);
  assert.equal(eff.screen.availHeight, 1032);
  assert.equal(eff.screen.innerHeight, 917);
  assert.deepEqual(eff.webgl.extensions, extensions);
  assert.equal(eff.webgl.maxTextureSize, 16384);
  assert.deepEqual(eff.webgl.maxViewportDims, [32767, 32767]);
  assert.equal(eff.webgl.maxRenderbufferSize, 16384);

  const makeSandbox = () => {
    const sandbox: Record<string, any> = {};
    sandbox.self = sandbox;
    sandbox.window = sandbox;
    sandbox.Navigator = function Navigator() {};
    Object.defineProperties(sandbox.Navigator.prototype, {
      webdriver: { get: () => true, configurable: true },
      languages: { get: () => ["en-US"], configurable: true },
      platform: { get: () => "Linux x86_64", configurable: true },
      maxTouchPoints: { get: () => 0, configurable: true },
      hardwareConcurrency: { get: () => 4, configurable: true },
      deviceMemory: { get: () => 8, configurable: true },
      plugins: { get: () => ({ length: 5 }), configurable: true },
      connection: { get: () => ({ effectiveType: "4g" }), configurable: true },
    });
    sandbox.navigator = Object.create(sandbox.Navigator.prototype);
    sandbox.Screen = function Screen() {};
    Object.defineProperties(sandbox.Screen.prototype, {
      width: { get: () => 1920, configurable: true },
      height: { get: () => 1080, configurable: true },
      availWidth: { get: () => 1920, configurable: true },
      availHeight: { get: () => 1080, configurable: true },
    });
    sandbox.screen = Object.create(sandbox.Screen.prototype);
    Object.defineProperties(sandbox, {
      innerWidth: { get: () => 1280, configurable: true },
      innerHeight: { get: () => 720, configurable: true },
      outerWidth: { get: () => 1280, configurable: true },
      outerHeight: { get: () => 720, configurable: true },
      devicePixelRatio: { get: () => 1, configurable: true },
    });
    sandbox.VisualViewport = function VisualViewport() {};
    Object.defineProperties(sandbox.VisualViewport.prototype, {
      width: { get: () => 1280, configurable: true },
      height: { get: () => 720, configurable: true },
      scale: { get: () => 1, configurable: true },
    });
    sandbox.visualViewport = Object.create(sandbox.VisualViewport.prototype);
    sandbox.showOpenFilePicker = () => {};
    sandbox.showSaveFilePicker = () => {};
    sandbox.showDirectoryPicker = () => {};
    sandbox.getDirectoryPicker = () => {};
    sandbox.chrome = { runtime: {} };
    sandbox.PermissionStatus = function PermissionStatus() {};
    sandbox.Permissions = function Permissions() {};
    sandbox.Permissions.prototype.query = async (q: { name: string }) => ({ name: q.name, state: "prompt" });
    sandbox.navigator.permissions = Object.create(sandbox.Permissions.prototype);
    sandbox.Notification = {};
    Object.defineProperty(sandbox.Notification, "permission", { get: () => "default", configurable: true });
    sandbox.MediaDeviceInfo = function MediaDeviceInfo() {};
    sandbox.MediaDevices = function MediaDevices() {};
    sandbox.MediaDevices.prototype.enumerateDevices = async () => [];
    sandbox.navigator.mediaDevices = Object.create(sandbox.MediaDevices.prototype);
    sandbox.HTMLMediaElement = function HTMLMediaElement() {};
    sandbox.HTMLMediaElement.prototype.canPlayType = (t: string) => (t.includes("avc1") ? "probably" : "");
    const GL_CONSTS = {
      MAX_TEXTURE_SIZE: 0x0d33,
      MAX_VIEWPORT_DIMS: 0x0d3a,
      MAX_RENDERBUFFER_SIZE: 0x84e8,
      MAX_CUBE_MAP_TEXTURE_SIZE: 0x851c,
      MAX_VERTEX_ATTRIBS: 0x8869,
      MAX_TEXTURE_IMAGE_UNITS: 0x8872,
      MAX_VARYING_COMPONENTS: 0x8b4b,
      MAX_VERTEX_TEXTURE_IMAGE_UNITS: 0x8b4c,
      MAX_COMBINED_TEXTURE_IMAGE_UNITS: 0x8b4d,
      MAX_SAMPLES: 0x8d57,
      MAX_VERTEX_UNIFORM_VECTORS: 0x8dfb,
      MAX_VARYING_VECTORS: 0x8dfc,
      MAX_FRAGMENT_UNIFORM_VECTORS: 0x8dfd,
    };
    sandbox.WebGLRenderingContext = Object.assign(function WebGLRenderingContext() {}, GL_CONSTS);
    sandbox.WebGLRenderingContext.prototype.getParameter = (p: number) =>
      p === 0x9246 ? "ANGLE (Google, Vulkan 1.3.0 (SwiftShader))" : p === 0x0d3a ? new Int32Array([8192, 8192]) : 8192;
    sandbox.WebGLRenderingContext.prototype.getSupportedExtensions = () => ["WEBGL_debug_renderer_info"];
    sandbox.WebGL2RenderingContext = Object.assign(function WebGL2RenderingContext() {}, GL_CONSTS);
    sandbox.WebGL2RenderingContext.prototype.getParameter = sandbox.WebGLRenderingContext.prototype.getParameter;
    sandbox.WebGL2RenderingContext.prototype.getSupportedExtensions = sandbox.WebGLRenderingContext.prototype.getSupportedExtensions;
    return sandbox;
  };

  // 1. Apply full Brave/Win persona inside vm sandbox.
  const ctx = vm.createContext(makeSandbox());
  vm.runInContext(`(${stealth.FINGERPRINT_PATCH.toString()})`, ctx)({
    webgl: eff.webgl,
    forceWebgl: eff.customWebgl,
    languages: eff.languages,
    maxHardwareConcurrency: 16,
    exactHardwareConcurrency: eff.hardwareConcurrency,
    maxDeviceMemory: 16,
    exactDeviceMemory: eff.deviceMemory,
    hideDeviceMemory: false,
    platform: eff.platform,
    maxTouchPoints: eff.maxTouchPoints,
    screenConfig: eff.screen,
    patchScreenSize: true,
    deviceScaleFactor: eff.deviceScaleFactor,
    hideWindowChrome: false,
    ensurePlugins: eff.ensurePlugins,
    brave: eff.brave,
    notifications: eff.notifications,
    hideConnection: eff.hideConnection,
    fileSystemAccess: eff.fileSystemAccess,
    bluetooth: eff.bluetooth,
    mediaDevices: eff.mediaDevices,
    hevc: eff.hevc,
  });

  assert.equal(await ctx.navigator.brave.isBrave(), true);
  assert.equal(ctx.navigator.connection, undefined);
  assert.equal(ctx.showOpenFilePicker, undefined);
  assert.equal(ctx.showSaveFilePicker, undefined);
  assert.equal(ctx.showDirectoryPicker, undefined);
  assert.equal(await ctx.navigator.bluetooth.getAvailability(), true);
  assert.deepEqual(
    (await ctx.navigator.mediaDevices.enumerateDevices()).map((d: any) => d.kind),
    ["videoinput", "audiooutput"]
  );
  assert.equal((await ctx.navigator.permissions.query({ name: "notifications" })).state, "denied");
  assert.equal((await ctx.navigator.permissions.query({ name: "geolocation" })).state, "prompt");
  assert.equal(ctx.Notification.permission, "denied");
  assert.equal(ctx.HTMLMediaElement.prototype.canPlayType('video/mp4; codecs="hvc1.1.6.L93.B0"'), "probably");
  assert.equal(ctx.HTMLMediaElement.prototype.canPlayType('video/mp4; codecs="avc1.42E01E"'), "probably");
  assert.equal(ctx.HTMLMediaElement.prototype.canPlayType("video/ogg"), "");
  assert.equal(ctx.screen.availHeight, 1032);
  assert.equal(ctx.innerWidth, 1920);
  assert.equal(ctx.innerHeight, 917);
  assert.equal(ctx.outerWidth, 1920);
  assert.equal(ctx.outerHeight, 1032);
  assert.equal(ctx.visualViewport.width, 1920);
  assert.equal(ctx.visualViewport.height, 917);
  const gl = Object.create(ctx.WebGL2RenderingContext.prototype);
  assert.equal(gl.getParameter(ctx.WebGL2RenderingContext.MAX_TEXTURE_SIZE), 16384);
  assert.deepEqual(Array.from(gl.getParameter(ctx.WebGL2RenderingContext.MAX_VIEWPORT_DIMS)), [32767, 32767]);
  assert.equal(gl.getParameter(ctx.WebGL2RenderingContext.MAX_RENDERBUFFER_SIZE), 16384);
  assert.equal(gl.getParameter(ctx.WebGL2RenderingContext.MAX_SAMPLES), 8);
  assert.equal(gl.getParameter(ctx.WebGL2RenderingContext.MAX_VARYING_VECTORS), 30);
  assert.equal(gl.getParameter(ctx.WebGL2RenderingContext.MAX_VARYING_COMPONENTS), 120);
  assert.deepEqual(gl.getSupportedExtensions(), extensions);

  // 2. Unset fields remain native (no regressions for default/minimal persona).
  const nativeCtx = vm.createContext(makeSandbox());
  vm.runInContext(`(${stealth.FINGERPRINT_PATCH.toString()})`, nativeCtx)({
    webgl: stealth.DEFAULT_WEBGL,
    forceWebgl: false,
    languages: ["en-US"],
    maxHardwareConcurrency: 16,
    maxDeviceMemory: 16,
    ensurePlugins: true,
  });
  assert.equal(nativeCtx.navigator.brave, undefined);
  assert.equal(nativeCtx.navigator.connection.effectiveType, "4g");
  assert.equal(typeof nativeCtx.showOpenFilePicker, "function");
  assert.equal(nativeCtx.navigator.bluetooth, undefined);
  assert.equal((await nativeCtx.navigator.permissions.query({ name: "notifications" })).state, "prompt");
  assert.equal(nativeCtx.screen.availHeight, 1080);
  assert.equal(nativeCtx.innerHeight, 720);
  assert.equal(nativeCtx.HTMLMediaElement.prototype.canPlayType('video/mp4; codecs="hvc1"'), "");
});
