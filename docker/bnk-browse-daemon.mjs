#!/usr/bin/env node
// bnk-browse daemon: keeps ONE stealth browser open per agent container so that
// multi-step commands (open → snapshot → click e5 → type e7 …) share live page state
// and element refs. Started on demand by the `bnk-browse` CLI; exits after idling.
//
// Protocol: one JSON request per Unix-socket connection, one JSON reply.
//   request  { argv: string[], session?: string, secret?: string }
//   reply    { ok: true, text, data } | { ok: false, error, hint? }
import fs from "node:fs";
import {CommandQueue} from "./command-queue.mjs";
import {extraAction,mask,protocol,result,publicUrl} from "./browser-tools.mjs";
import net from "node:net";
import path from "node:path";
import {
  DEFAULT_PERSONA_FILE,
  DEFAULT_PROFILE_DIR,
  PERSONA_PRESETS,
  launchStealthContext,
  loadPersonaConfig,
  resolveEffectivePersona,
  savePersonaConfig,
} from "./stealth.mjs";
import * as lib from "./browser-lib.mjs";

export const SOCK = process.env.BNK_BROWSE_SOCK || "/tmp/bnk-browse.sock";
const IDLE_MS = Number(process.env.BNK_BROWSE_IDLE_MS || 10 * 60_000);
const DOWNLOAD_DIR = process.env.BNK_BROWSE_DOWNLOADS || "/workspace/downloads";
const SCREENSHOT_DIR = process.env.BNK_BROWSE_SCREENSHOTS || "/workspace/screenshots";
const ACTION_TIMEOUT = 15_000;
const NAV_TIMEOUT = 30_000;
const SNAPSHOT_AFTER_ACTION_CHARS = 5000;

const BOOL_FLAGS = new Set([
  "full", "json", "submit", "full-page", "annotate", "interactive", "all-origins", "fast", "append",
  "no-snapshot", "double", "right", "new-tab", "boxes", "forms",
  "reset", "reset-profile", "mobile", "touch", "apply", "no-apply",
]);

process.umask(0o077);
const sessions=new Map();
const pageState=new WeakMap();
let idleTimer;
let lastInteraction = 0;
let activeDownloads = 0;
let activeCommands = 0;
const passive = new Set(["status", "session_list", "preview", "history", "result"]);
const sessionRoot="/pi-agent/browser-sessions";
// Plain tab collections keep their original shared login. Background work and
// explicitly isolated sessions have independent cookies, secrets and lifecycle.
const profiles = new Map();
function getSession(name) {
  if (!/^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,47}$/.test(name)) throw Error("Invalid browser session");
  if (sessions.has(name)) return sessions.get(name);
  if (sessions.size >= 32) throw Error("Close unused browser sessions first");
  const ephemeral = /^(research|sensitive)(-|$)/.test(name);
  const isolated = ephemeral || /^(scheduled|group|isolated)-/.test(name);
  const key = isolated ? name : "default";
  const dir = ephemeral ? fs.mkdtempSync("/tmp/bnk-private-") : path.join(sessionRoot, name);
  fs.mkdirSync(dir, {recursive:true,mode:0o700});
  let checkpoint = null;
  try { checkpoint = JSON.parse(fs.readFileSync(path.join(dir, "checkpoint.json"), "utf8")); } catch {}
  if (!profiles.has(key)) {
    profiles.set(key, {key, secrets:new Set(), sensitive:name.startsWith("sensitive"), context:null});
  }
  const profile = profiles.get(key);
  const session = {
    name, dir, ephemeral, checkpoint, profile, pages:[], current:0, dialogs:"dismiss",
    errors:[], downloads:[], secrets:profile.secrets,
    get context() {return profile.context},
    get sensitive() {return profile.sensitive},
    set sensitive(value) {profile.sensitive=value},
    get lock() {return profile.lock},
    set lock(value) {profile.lock=value},
  };
  sessions.set(name, session);
  return session;
}

async function closeSession(name) {
  const s = sessions.get(name);
  if (!s || s.closing) return;
  s.closing = true;
  const profile = s.profile;
  sessions.delete(name);
  const remaining = [...sessions.values()].filter(other => other.profile === profile);
  if (remaining.some(other => other.pages.length > 0)) {
    await Promise.all(s.pages.map(p => p.close().catch(() => {})));
  } else {
    if (!remaining.length) profiles.delete(profile.key);
    const ctx = profile.context;
    profile.context = null;
    await ctx?.close().catch(() => {});
    if (remaining.length) {
      profile.secrets.clear();
      profile.sensitive = false;
      profile.lock = null;
    }
  }
  if (s.ephemeral) fs.rmSync(s.dir, {recursive:true,force:true});
}

function personaFileFor(s) {
  return s.profile.key === "default" ? DEFAULT_PERSONA_FILE : path.join(s.dir, "persona.json");
}

function profileDirFor(s) {
  return s.profile.key === "default" ? DEFAULT_PROFILE_DIR : path.join(s.dir, "profile");
}

async function ensureContext(name) {
  const s = getSession(name);
  const {profile} = s;
  if (profile.context) return profile.context;
  if ([...profiles.values()].filter(x => x.context).length >= 4)
    throw Error("Four active browser profiles. Close an idle session.");
  const options =
    profile.key === "default"
      ? { personaFile: personaFileFor(s) }
      : { profileDir: profileDirFor(s), personaFile: personaFileFor(s) };
  const ctx = await launchStealthContext({fromDaemon:true, ...options});
  if (s.closing) {await ctx.close(); throw Error("Session closed")}
  ctx.on("close", () => {
    if (profile.context !== ctx) return;
    profile.context = null;
    for (const other of sessions.values()) {
      if (other.profile === profile) { other.pages=[]; other.current=0; }
    }
  });
  profile.context = ctx;
  return ctx;
}

function claimedPages() {
  const set = new Set();
  for (const s of sessions.values()) for (const p of s.pages) set.add(p);
  return set;
}

function track(page, sessionName) {
  if (pageState.has(page)) return pageState.get(page);
  const st = { status: null, events: [], session: sessionName };
  pageState.set(page, st);
  page.setDefaultTimeout(ACTION_TIMEOUT);
  page.setDefaultNavigationTimeout(NAV_TIMEOUT);
  page.on("response", (res) => {
    try {
      if (res.request().isNavigationRequest() && res.frame() === page.mainFrame()) st.status = res.status();
    } catch {}
  });
  const owner=sessions.get(sessionName);
  page.on("framenavigated",()=>{if(owner?.view?.page===page)owner.view=null});
  page.on("pageerror",err=>{
    if(owner){owner.errors.push(firstLine(err).slice(0,240));owner.errors=owner.errors.slice(-20)}
  });
  page.on("console",msg=>{
    if(owner&&msg.type()==="error"){owner.errors.push(msg.text().slice(0,240));owner.errors=owner.errors.slice(-20)}
  });
  page.on("download", async (dl) => {
    if(!owner)return dl.cancel().catch(()=>{});
    activeDownloads++;
    const item={id:crypto.randomUUID(),status:"pending"};
    owner.downloads.push(item);
    owner.downloads=owner.downloads.slice(-50);
    const folder=sessionName==="default"?DOWNLOAD_DIR:path.join(DOWNLOAD_DIR,sessionName);
    try{
    fs.mkdirSync(folder, { recursive: true });
    const target = uniquePath(path.join(folder, safeFilename(dl.suggestedFilename())));
    st.events.push(`download started: ${dl.suggestedFilename()}`);
    await dl.saveAs(target);
      Object.assign(item,{file:target,size:fs.statSync(target).size,status:"saved"});
      st.events.push(`download saved: ${target}`);
    } catch (err) {
      item.status="failed";st.events.push(`download failed: ${firstLine(err)}`);
    } finally {
      activeDownloads--;
      lastInteraction = Date.now();
      if (!commands.running) resetIdle();
    }
  });
  page.on("dialog", async (dlg) => {
    const dialogPolicy=owner?.dialogs==="accept-once"?"accept":owner?.dialogs;
    if(owner?.dialogs==="accept-once")owner.dialogs="dismiss";
    st.events.push(`${dlg.type()} dialog ${dialogPolicy === "accept" ? "accepted" : "dismissed"}: "${dlg.message().slice(0, 200)}"`);
    await (dialogPolicy === "accept" ? dlg.accept() : dlg.dismiss()).catch(() => {});
  });
  page.on("popup", (popup) => {
    const s = sessions.get(st.session);
    if (!s) {
      popup.close().catch(() => {});
      return;
    }
    const popupState = track(popup, st.session);
    if (!s.pages.includes(popup)) s.pages.push(popup);
    s.current = s.pages.indexOf(popup);
    popupState.events.push(`new tab opened and now active (tab ${s.current}) — use \`tabs\` / \`tab <n>\` to switch`);
  });
  page.on("close", () => {
    const s = sessions.get(st.session);
    if (!s) return;
    const idx = s.pages.indexOf(page);
    if (idx === -1) return;
    s.pages.splice(idx, 1);
    if (s.current >= s.pages.length) s.current = Math.max(0, s.pages.length - 1);
  });
  return st;
}

async function currentPage(sessionName, { fresh = false } = {}) {
  const ctx = await ensureContext(sessionName);
  const s = getSession(sessionName);
  if (!fresh && s.pages[s.current] && !s.pages[s.current].isClosed()) return s.pages[s.current];
  const claimed = claimedPages();
  const unclaimed = ctx.pages().find((p) => !claimed.has(p) && !p.isClosed() && p.url() === "about:blank");
  const page = !fresh && unclaimed ? unclaimed : await ctx.newPage();
  track(page, sessionName);
  s.pages.push(page);
  s.current = s.pages.length - 1;
  return page;
}

/** Run fn on a throwaway tab (read-only one-shot commands) so the session's page is untouched. */
async function withTempPage(sessionName,url, flags, fn) {
  const ctx = await ensureContext(sessionName);
  const page = await ctx.newPage();
  const st = track(page, "__temp__");
  try {
    await navigate(page, url, flags);
    return await fn(page, st);
  } finally {
    await page.close().catch(() => {});
    for (const s of sessions.values()) await s.pages[s.current]?.bringToFront().catch(() => {});
  }
}

// ---------------------------------------------------------------- helpers

// The filename comes from the remote server (Content-Disposition): keep only a plain basename.
function safeFilename(name) {
  const base = path.basename(String(name || "").replace(/\\/g, "/")).replace(/[\x00-\x1f]/g, "").trim();
  return !base || base === "." || base === ".." ? "download" : base.slice(0, 200);
}

// Only web pages, blank/data pages, and local files inside /workspace may be opened.
function assertAllowedUrl(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    throw new Error(`invalid URL: ${url} (include the scheme, e.g. https://)`);
  }
  if (["http:", "https:", "data:"].includes(u.protocol) || u.href === "about:blank") return;
  if (u.protocol === "file:") {
    const p = path.resolve(decodeURIComponent(u.pathname));
    if (p === "/workspace" || p.startsWith("/workspace/")) return;
    throw new Error(`file:// URLs are limited to /workspace (got ${p})`);
  }
  throw new Error(`unsupported URL scheme '${u.protocol}' — use http(s)://`);
}

function hostnameMatchesAllowed(rawUrl, allowedDomains) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    return { ok: false, host: rawUrl || "(unknown)" };
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    return { ok: false, host: u.protocol };
  }
  let host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  const normalizedHost = host.startsWith("www.") && host.split(".").length >= 3 ? host.slice(4) : host;
  const ok = allowedDomains.some((raw) => {
    const d = String(raw || "").trim().toLowerCase().replace(/^www\./, "");
    if (!d) return false;
    return (
      host === d ||
      normalizedHost === d ||
      host.endsWith(`.${d}`) ||
      normalizedHost.endsWith(`.${d}`)
    );
  });
  return { ok, host };
}

function assertSecretDomainAllowed(pageUrl, frameUrl, allowedDomains, envName) {
  if (!Array.isArray(allowedDomains) || allowedDomains.length === 0) return;
  const mainCheck = hostnameMatchesAllowed(pageUrl, allowedDomains);
  if (!mainCheck.ok) {
    throw new Error(
      `refused to type $${envName || "SECRET"} on "${mainCheck.host}" — credential is domain-locked to: ${allowedDomains.join(", ")}`
    );
  }
  if (frameUrl && frameUrl !== "about:blank") {
    const frameCheck = hostnameMatchesAllowed(frameUrl, allowedDomains);
    if (!frameCheck.ok) {
      throw new Error(
        `refused to type $${envName || "SECRET"} into embedded frame "${frameCheck.host}" — credential is domain-locked to: ${allowedDomains.join(", ")}`
      );
    }
  }
}

function uniquePath(p) {
  if (!fs.existsSync(p)) return p;
  const { dir, name, ext } = path.parse(p);
  for (let i = 1; ; i++) {
    const c = path.join(dir, `${name} (${i})${ext}`);
    if (!fs.existsSync(c)) return c;
  }
}

function firstLine(err) {
  return String(err?.message || err)
    .split("\n")[0]
    .replace(/^\w+\.\w+: /, "")
    .trim();
}

function parseArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--") && a.length > 2) {
      const name = a.slice(2);
      if (BOOL_FLAGS.has(name)) flags[name] = true;
      else flags[name] = argv[++i];
    } else pos.push(a);
  }
  return { pos, flags };
}

const num = (v, d) => {
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : d;
};
const looksLikeUrl = (s) => typeof s === "string" && /^(https?:|file:|about:|data:)/i.test(s);

async function navigate(page, url, flags = {}) {
  const st = track(page, pageState.get(page)?.session || "default");
  const timeout = num(flags.timeout, NAV_TIMEOUT);
  assertAllowedUrl(url);
  const res = await page.goto(url, { waitUntil: "domcontentloaded", timeout });
  st.status = res?.status() ?? st.status;
  await lib.settle(page, { timeout: 5000 });
  await lib.humanPause(120, 380);
  const notes = [];
  if (flags["wait-for"]) {
    const ok = await page
      .locator(flags["wait-for"])
      .first()
      .waitFor({ state: "visible", timeout: num(flags.timeout, 10_000) })
      .then(() => true)
      .catch(() => false);
    if (!ok) notes.push(`--wait-for "${flags["wait-for"]}" did not appear before timeout; content may be incomplete`);
  }
  st.events.push(...notes);
  return res;
}

async function pageHeader(page, sessionName) {
  const st = pageState.get(page) || { events: [] };
  const s = sessions.get(sessionName);
  const idx = s ? s.pages.indexOf(page) : -1;
  const title = await page.title().catch(() => "");
  const lines = [
    `page: ${title ? `"${title}" ` : ""}${page.url()}${st.status ? ` — HTTP ${st.status}` : ""}${
      idx >= 0 && s.pages.length > 1 ? ` [tab ${idx} of ${s.pages.length}]` : ""
    }`,
  ];
  const events = st.events.splice(0);
  for (const e of events) lines.push(`event: ${e}`);
  const warnings = await lib.detectIssues(page, st.status);
  for (const w of warnings) lines.push(`warning: ${w}`);
  return { text: lines.join("\n"), data: { url: page.url(), title, status: st.status, tab: idx, events, warnings } };
}

async function stateWithSnapshot(page, sessionName, flags, okLine) {
  const header = await pageHeader(page, sessionName);
  const parts = [okLine, header.text].filter(Boolean);
  const data = { ...header.data };
  if (!flags["no-snapshot"]) {
    const snap = await lib.aiSnapshot(page, { interactive: !!flags.interactive }).catch((e) => `(snapshot failed: ${firstLine(e)})`);
    data.snapshot = snap;
    parts.push("snapshot:\n" + lib.sliceText(snap, num(flags.offset, 0), num(flags["max-chars"], SNAPSHOT_AFTER_ACTION_CHARS)));
  }
  if (flags.forms) {
    const f = await lib.inspectForms(page).catch((e) => ({ text: `(forms failed: ${firstLine(e)})`, data: null }));
    data.forms = f.data;
    parts.push(f.text);
  }
  return { text: parts.join("\n"), data };
}

async function afterAction(page, sessionName, flags, okLine) {
  // Give a click/keypress a moment to start a navigation before deciding the page is settled.
  await page.waitForTimeout(300).catch(() => {});
  await lib.humanPause(100, 300);
  await lib.settle(page, { timeout: 5000 });
  // An action may have opened a popup that is now the active tab.
  const s = getSession(sessionName);
  const active = s.pages[s.current] || page;
  return stateWithSnapshot(active, sessionName, flags, okLine);
}

// ---------------------------------------------------------------- commands

const HELP = `bnk-browse — stealth Chrome for agents (one persistent browser per agent)

Interactive (stateful — refs like e12 come from the latest snapshot):
  open <url> [--wait-for "<css>"] [--new-tab] [--forms] [--timeout ms]   navigate, then print page state + snapshot
  snapshot [url] [--interactive] [--max-chars 12000] [--offset N]   accessibility tree with refs
  forms                      inspect every form field (refs, labels, required, current values, options, errors)
  batch '<json-steps>' [--forms] [--interactive]   execute multiple live actions in one turn (stops on error or navigation)
  click <ref|selector> [--double] [--right]     |  click --at <x>,<y>   (coords from screenshot --annotate)
  drag <fromRef> <toRef> | drag <ref> --by <dx>,<dy> | drag --at <x1>,<y1> --to-at <x2>,<y2> [--steps N] [--hold ms] [--right]
  type <ref|selector> "<text>" [--submit] [--append] [--fast]   |  type <ref> --env CRED_SITE_PASSWORD
  press <key> [ref]          (Enter, Tab, Escape, ArrowDown, ControlOrMeta+A, ...)
  select <ref> <value> [value...]   |  check <ref>  |  uncheck <ref>  |  hover <ref>
  scroll [down|up|top|bottom|<ref>] [--px N]
  wait [ms] [--text "..."] [--gone "..."] [--for <ref|selector>] [--url "<substr>"] [--timeout ms]
  back | forward | reload
  tabs | tab <n> | tab new [url] | tab close [n]
  upload <ref> <file> [file...]
  screenshot [path] [--annotate] [--full-page] [--for <ref>]
  dialogs accept|dismiss     how to answer alert/confirm/prompt (default dismiss)
  challenge [--timeout ms]   detect and attempt autonomous Cloudflare/DataDome/reCAPTCHA/hCaptcha challenge handling
  Add --no-snapshot to any action to skip the page snapshot in the reply.

Reading (current page, or pass a URL to read it in a throwaway tab):
  markdown|scrape [url] [--max-chars 12000] [--offset N] [--wait-for "<css>"] [--scroll N] [--full] [--json]
  text [url] [--max-chars 8000] [--offset N]
  map [url] [--limit 100] [--filter "<substr>"] [--all-origins]
  parse_html <workspace.html> <row-selector> <fields-json> [--empty-selector <css>]
  eval [url] "<js>"          runs in the page; supports await and multi-statement bodies (use return)

Housekeeping:
  handoff | session_list | session_close | history | result <id> | cancel <id>
  status | stop | doctor [url] | reset-profile | run <script.mjs>
Global: --session <name> (shared login by default, isolated-<name> for a separate profile), --json (structured output)`;

// A ref identifies one DOM node. Never redirect a click to a replacement node.
async function clickTarget(page, target, opts) {
  const locator = lib.resolveTarget(page, target);
  if (lib.isRef(target) && await locator.count() !== 1)
    throw Error("Stale aria-ref " + target + ". Click was not sent. Choose the target from the latest snapshot.");
  return lib.humanClick(page, locator, opts);
}

async function handle(req) {
  const { pos, flags } = parseArgs(req.argv || []);
  const sessionName = req.session || flags.session || "default";
  const cmd = pos.shift();
  const page = () => currentPage(sessionName);
  const timeout = Math.max(1,Math.min(60000,num(flags.timeout, ACTION_TIMEOUT)));
  const session=getSession(sessionName);
  const context=session.context;
  const secrets=session.secrets;
  const current=session.pages[session.current];
  const params=req.params||{};
  if(!["preview","takeover","status","session_list"].includes(cmd))session.view=null;
  if(session.paused && !req.supervisor && !["status","session_list","history","checkpoint","stop"].includes(cmd))throw Error("Session paused. Wait for the user to resume.");
  if(session.lock && session.lock.until>Date.now() && req.lease!==session.lock.id && !["status","session_list"].includes(cmd))throw Error("Credential operation in progress");
  if(req.lease){
    if(req.first){
      if(!current)throw Error("Open the login page first");
      session.lock={id:req.lease,page:current,url:current.url(),until:Date.now()+65000};
      current.once("framenavigated",()=>{if(session.lock?.id===req.lease)session.lock.changed=true});
    }
    const lock=session.lock;
    if(!lock||lock.id!==req.lease||lock.changed||lock.url!==current?.url()||lock.page!==current||lock.until<Date.now())throw Error("Credential page changed or expired. Inspect before continuing.");
    lock.until=Date.now()+65000;
  }
  if(session.sensitive&&["screenshot","preview","pdf"].includes(cmd))throw Error("Private session. Close this session before capturing images.");


  switch (cmd) {
    case undefined:
    case "help":
      return { text: HELP };

    case "parse_html": {
      const { parseFile } = await import("./parser/index.mjs");
      return result(parseFile(params.file ?? pos[0], {
        target: params.target ?? pos[1],
        fields: params.fields ?? JSON.parse(pos[2] || "[]"),
        emptySelector: params.emptySelector ?? flags["empty-selector"],
      }));
    }

    case "session_list":
    case "status": {
      const info = {
        browser: context ? "running" : "not started",
        stealth: context?.bnkStealth || null,
        protocol,dialogs: session.dialogs,
        downloads:session.downloads,history:commands.history(sessionName).filter(x=>!["status","preview","session_list"].includes(x.action)),
        paused:session.paused||false,sensitive:session.sensitive,checkpoint:session.checkpoint,
        sessions: Object.fromEntries(
          [...sessions].map(([n, s]) => [n, { current: s.current, tabs: s.pages.map((p) => publicUrl(p.url())),paused:!!s.paused }])
        ),
      };
      return { text: JSON.stringify(info, null, 2), data: info };
    }

    case "stop":
    case "close":
      if(sessionName!=="default"){await closeSession(sessionName);return result({closed:true})}
      setTimeout(() => shutdown(0), 50);
      return { text: "browser stopped" };

    case "dialogs":
      if(!["accept","accept-once","dismiss"].includes(pos[0]))throw Error("Invalid dialog policy");
      session.dialogs=pos[0];
      return result({dialogs:session.dialogs});
    case "session_close":
      await closeSession(sessionName);return result({closed:true});
    case "download_list":return result({downloads:session.downloads});
    case "checkpoint":{
      if(!current)throw Error("No active page");
      const checkpoint={url:publicUrl(current.url()),step:String(params.step||"review").slice(0,100),at:Date.now()};
      if(session.sensitive)throw Error("Cannot persist sensitive state");
      session.checkpoint=checkpoint;
      fs.writeFileSync(path.join(session.dir,"checkpoint.json"),JSON.stringify(checkpoint));
      return result({checkpoint});
    }
    case "resume":{
      if(!session.checkpoint)throw Error("No checkpoint");
      return result({checkpoint:session.checkpoint,samePage:!!current && publicUrl(current.url())===session.checkpoint.url,instruction:"Inspect current state. Never replay a submission automatically."});
    }
    case "handoff":
    case "pause":
      session.paused=true;return result({paused:true,reason:"User review required. No further actions until resumed."});
    case "release":
      if(!req.supervisor)throw Error("Requires mobile supervision");
      session.paused=false;return result({paused:false});
    case "preview":{
      if(!req.supervisor||!current)throw Error("No active page");
      const size=await lib.viewportSize(current);
      const bytes=await current.screenshot({type:"jpeg",quality:55,mask:mask(current)});
      session.view={scroll:await current.evaluate(()=>[scrollX,scrollY].join()),page:current,url:current.url(),id:crypto.randomUUID(),expires:Date.now()+30000};

      return result({image:bytes.toString("base64"),...size,view:session.view.id});
    }
    case "takeover":{
      const v=session.view;session.view=null;
      if(!req.supervisor||!session.paused||!current||v?.page!==current||v.url!==current.url()||v.id!==params.view||v.scroll!==await current.evaluate(()=>[scrollX,scrollY].join())||Date.now()>v.expires)throw Error("Pause and refresh preview before interacting");
      if(![params.x,params.y].every(n=>Number.isFinite(n)&&n>=0&&n<=1))throw Error("Invalid position");
      const {width,height}=await lib.viewportSize(current);
      await current.mouse.click(params.x*width,params.y*height);
      return result({clicked:true});
    }
    case "verify": case "extract_table": case "extract_schema":case "snapshot_diff":
    case "accessibility":case "console_errors":case "permissions":case "download_wait":case "pdf":
      return extraAction(cmd,await page(),session,params,timeout,sessionName==="default"?DOWNLOAD_DIR:path.join(DOWNLOAD_DIR,sessionName));

    case "open": {
      const url = pos[0];
      if (!url) throw new Error("usage: open <url>");
      const p = await currentPage(sessionName, { fresh: !!flags["new-tab"] });
      await navigate(p, url, flags);
      return stateWithSnapshot(p, sessionName, flags, null);
    }

    case "snapshot": {
      const p = await page();
      if (pos[0]) await navigate(p, pos[0], flags);
      return stateWithSnapshot(p, sessionName, { ...flags, "max-chars": flags["max-chars"] || "12000" }, null);
    }

    case "forms": {
      const p = await page();
      if (pos[0] && looksLikeUrl(pos[0])) await navigate(p, pos[0], flags);
      const header = await pageHeader(p, sessionName);
      const forms = await lib.inspectForms(p);
      return {
        text: `${header.text}\n${forms.text}`,
        data: { ...header.data, forms: forms.data },
      };
    }

    case "batch": {
      const p = await page();
      let steps = Array.isArray(req.steps) ? req.steps : null;
      if (!steps && pos[0]) {
        try {
          steps = JSON.parse(pos[0]);
        } catch {
          throw new Error('usage: batch \'[{"action":"type","target":"e5","text":"Ada"}, ...]\'');
        }
      }
      if (!Array.isArray(steps) || steps.length === 0) {
        throw new Error("batch requires a non-empty array of steps");
      }
      if (steps.length > 20) {
        throw new Error("batch supports at most 20 steps per call");
      }
      const startUrl = p.url();
      const s = getSession(sessionName);
      const startTabCount = s.pages.length;
      const log = [];
      const results=[];
      let outcome="completed";
      let stoppedAt = null;
      let stoppedReason = null;

      for (let i = 0; i < steps.length; i++) {
        const step = steps[i] || {};
        const act = String(step.action || "").toLowerCase();
        const stepTimeout = Math.max(1,Math.min(60000,num(step.timeout, timeout)));
        const started=Date.now();
        try {
          if (act === "click") {
            const opts = { button: step.right ? "right" : "left", clickCount: step.double ? 2 : 1, timeout: stepTimeout };
            if (step.at) {
              const [x, y] = String(step.at).split(",").map(Number);
              if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error("click at requires 'x,y'");
              await lib.clickAt(p, x, y, opts);
              log.push(`✓ ${i + 1}. click @ ${x},${y}`);
            } else {
              await clickTarget(p, step.target, opts);
              log.push(`✓ ${i + 1}. click ${step.target}`);
            }
          } else if (act === "drag") {
            const dragRes = await lib.humanDrag(p, {
              fromTarget: step.from ?? step.target,
              fromAt: step.fromAt ?? step.at,
              toTarget: step.to,
              toAt: step.toAt,
              dx: step.dx,
              dy: step.dy,
              steps: step.dragSteps ?? step.steps,
              holdMs: step.holdMs,
              button: step.right ? "right" : "left",
              timeout: stepTimeout,
            });
            const srcLabel = step.from ?? step.target ?? `@${step.fromAt ?? step.at}`;
            const dstLabel = step.to ?? (step.toAt ? `@${step.toAt}` : `by(${step.dx ?? 0},${step.dy ?? 0})`);
            log.push(
              `✓ ${i + 1}. drag ${srcLabel} (${dragRes.from.x},${dragRes.from.y}) -> ${dstLabel} (${dragRes.to.x},${dragRes.to.y})`
            );
          } else if (act === "type" || act === "fill") {
            if (step.text === undefined || step.text === null) throw new Error(`${act} requires text`);
            const val = String(step.text);
            const loc = lib.resolveTarget(p, step.target);
            await lib.humanType(p, loc, val, { clear: !step.append, fast: !!step.fast, timeout: stepTimeout });
            if (step.submit) await p.keyboard.press("Enter");
            log.push(`✓ ${i + 1}. ${act} ${step.target}${step.submit ? " + Enter" : ""}`);
          } else if (act === "select") {
            const vals = Array.isArray(step.values) ? step.values : [step.value ?? step.text];
            const loc = lib.resolveTarget(p, step.target);
            const chosen = await lib.smartSelect(p, loc, vals, { timeout: stepTimeout });
            log.push(`✓ ${i + 1}. select ${step.target} -> ${JSON.stringify(chosen)}`);
          } else if (act === "check" || act === "uncheck") {
            const loc = lib.resolveTarget(p, step.target);
            const want = act === "check";
            if ((await loc.isChecked({ timeout: stepTimeout })) !== want) await lib.humanClick(p, loc, { timeout: stepTimeout });
            if ((await loc.isChecked({ timeout: stepTimeout }).catch(() => want)) !== want) await loc.setChecked(want, { timeout: stepTimeout });
            log.push(`✓ ${i + 1}. ${act} ${step.target}`);
          } else if (act === "press") {
            if (!step.key) throw new Error("press requires key");
            if (step.target) await lib.resolveTarget(p, step.target).press(String(step.key), { timeout: stepTimeout });
            else await p.keyboard.press(String(step.key));
            log.push(`✓ ${i + 1}. press ${step.key}`);
          } else if (act === "hover") {
            const loc = lib.resolveTarget(p, step.target);
            await loc.scrollIntoViewIfNeeded({ timeout: stepTimeout });
            const box = await loc.boundingBox();
            if (box) await lib.humanMoveTo(p, box.x + box.width / 2, box.y + box.height / 2);
            else await loc.hover({ timeout: stepTimeout });
            log.push(`✓ ${i + 1}. hover ${step.target}`);
          } else if (act === "scroll") {
            const how = step.target || "down";
            if (["down", "up", "top", "bottom"].includes(how)) await lib.humanScroll(p, how, num(step.px, 0) || undefined);
            else await lib.resolveTarget(p, how).scrollIntoViewIfNeeded({ timeout: stepTimeout });
            log.push(`✓ ${i + 1}. scroll ${how}`);
          } else if (act === "upload") {
            const files = Array.isArray(step.files) ? step.files : step.path ? [step.path] : [];
            if (files.length === 0) throw new Error("upload requires files or path");
            for (const f of files) if (!fs.existsSync(f)) throw new Error(`file not found: ${f}`);
            const loc = lib.resolveTarget(p, step.target);
            const tag = await loc.evaluate((el) => `${el.tagName}:${el.getAttribute("type") || ""}`).catch(() => "");
            if (/^INPUT:file$/i.test(tag)) {
              await loc.setInputFiles(files, { timeout: stepTimeout });
            } else {
              const [chooser] = await Promise.all([p.waitForEvent("filechooser", { timeout: stepTimeout }), lib.humanClick(p, loc, { timeout: stepTimeout })]);
              await chooser.setFiles(files);
            }
            log.push(`✓ ${i + 1}. upload ${files.join(", ")} -> ${step.target}`);
          } else if (act === "wait") {
            const wt = num(step.timeout, 10_000);
            if (step.text) {
              await p.getByText(String(step.text)).first().waitFor({ state: "visible", timeout: wt });
              log.push(`✓ ${i + 1}. wait text "${step.text}"`);
            } else if (step.gone) {
              await p.getByText(String(step.gone)).first().waitFor({ state: "hidden", timeout: wt });
              log.push(`✓ ${i + 1}. wait gone "${step.gone}"`);
            } else if (step.for || step.target) {
              await lib.resolveTarget(p, step.for || step.target).waitFor({ state: "visible", timeout: wt });
              log.push(`✓ ${i + 1}. wait for ${step.for || step.target}`);
            } else if (step.url) {
              await p.waitForURL((u) => u.href.includes(String(step.url)), { timeout: wt });
              log.push(`✓ ${i + 1}. wait url "${step.url}"`);
            } else {
              const ms = Math.min(num(step.ms, 500), 15_000);
              await p.waitForTimeout(ms);
              log.push(`✓ ${i + 1}. wait ${ms}ms`);
            }
          } else {
            throw new Error(`unsupported batch step action "${act}"`);
          }

          results.push({step:i+1,action:act,status:"completed",durationMs:Date.now()-started});
          // Human cadence between form steps without making batch calls painfully slow.
          await lib.humanPause(180, 620);
          // Stop cleanly if this step navigated or opened a new tab so remaining steps don't hit stale refs.
          await p.waitForTimeout(120).catch(() => {});
          if (i < steps.length - 1 && (p.url() !== startUrl || s.pages.length !== startTabCount)) {
            stoppedAt = i + 1;
            outcome="paused";
            stoppedReason = "page navigated or opened a new tab — paused so you can inspect fresh refs before continuing";
            log.push(`⏸ paused after step ${i + 1}: ${stoppedReason}`);
            break;
          }
        } catch (err) {
          outcome="failed";results.push({step:i+1,action:act,status:"failed",durationMs:Date.now()-started});
          const { error, hint } = explain(err);
          stoppedAt = i + 1;
          stoppedReason = `${error}${hint ? ` (hint: ${hint})` : ""}`;
          log.push(`✗ ${i + 1}. ${act}${step.target ? ` ${step.target}` : ""} failed: ${stoppedReason}`);
          break;
        }
      }

      const active = s.pages[s.current] || p;
      await lib.settle(active, { timeout: 5000 });
      const res = await stateWithSnapshot(
        active,
        sessionName,
        { ...flags, interactive: flags.interactive !== false, forms: Boolean(flags.forms || req.includeForms) },
        `batch (${results.filter(x=>x.status==="completed").length}/${steps.length} steps):\n${log.join("\n")}`
      );
      return {
        text: res.text,
        ...(outcome==="failed"?{error:stoppedReason}:{}),
        data: { ...res.data, outcome, results, log, stoppedAt, stoppedReason, completedSteps: results.filter(x=>x.status==="completed").length, totalSteps: steps.length },
      };
    }

    case "click": {
      const p = await page();
      const opts = { button: flags.right ? "right" : "left", clickCount: flags.double ? 2 : 1, timeout };
      if (flags.at) {
        const [x, y] = flags.at.split(",").map(Number);
        if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error("usage: click --at <x>,<y>");
        await lib.clickAt(p, x, y, opts);
        return afterAction(p, sessionName, flags, `ok: clicked at ${x},${y}`);
      }
      await clickTarget(p, pos[0], opts);
      return afterAction(p, sessionName, flags, `ok: clicked ${pos[0]}`);
    }

    case "drag": {
      const p = await page();
      const fromAt = flags["from-at"] ?? flags.at;
      const fromTarget = fromAt ? undefined : pos[0];
      const toAt = flags["to-at"];
      const toTarget = flags.to ?? (fromAt ? pos[0] : pos[1]);
      let dx = flags.dx !== undefined ? Number(flags.dx) : undefined;
      let dy = flags.dy !== undefined ? Number(flags.dy) : undefined;
      if (flags.by !== undefined) {
        const parts = String(flags.by).split(",").map((s) => Number(s.trim()));
        if (parts.length !== 2 || !Number.isFinite(parts[0]) || !Number.isFinite(parts[1])) {
          throw new Error("usage: drag <ref> --by <dx>,<dy>");
        }
        dx = parts[0];
        dy = parts[1];
      }
      const res = await lib.humanDrag(p, {
        fromTarget,
        fromAt,
        toTarget,
        toAt,
        dx,
        dy,
        steps: flags.steps !== undefined ? Number(flags.steps) : undefined,
        holdMs: flags.hold !== undefined ? Number(flags.hold) : undefined,
        button: flags.right ? "right" : "left",
        timeout,
      });
      const srcLabel = fromTarget || `@${fromAt}`;
      const dstLabel = toTarget || (toAt ? `@${toAt}` : `by(${dx ?? 0},${dy ?? 0})`);
      return afterAction(
        p,
        sessionName,
        flags,
        `ok: dragged ${srcLabel} (${res.from.x},${res.from.y}) -> ${dstLabel} (${res.to.x},${res.to.y})`
      );
    }

    case "type":
    case "fill": {
      const p = await page();
      const target = pos[0];
      let text = pos[1];
      let shown = text;
      if (req.secret !== undefined) {
        text = req.secret;
        secrets.add(text);
        shown = `$${flags.env}`;
      }
      if (text === undefined) throw new Error('usage: type <ref> "<text>"  or  type <ref> --env VAR');
      const loc = lib.resolveTarget(p, target);
      if (req.secret !== undefined && Array.isArray(req.allowedDomains) && req.allowedDomains.length > 0) {
        const frameUrl = await loc
          .evaluate((el) => el.ownerDocument?.defaultView?.location?.href || "")
          .catch(() => "");
        assertSecretDomainAllowed(p.url(), frameUrl, req.allowedDomains, flags.env);
      }
      await lib.humanType(p, loc, text, { clear: !flags.append, fast: !!flags.fast, secret: req.secret !== undefined, timeout });
      if (flags.submit) await p.keyboard.press("Enter");
      return afterAction(p, sessionName, flags, `ok: typed ${req.secret !== undefined ? shown : JSON.stringify(shown)} into ${target}${flags.submit ? " and pressed Enter" : ""}`);
    }

    case "press": {
      const p = await page();
      if (!pos[0]) throw new Error("usage: press <key> [ref]");
      if (pos[1]) await lib.resolveTarget(p, pos[1]).press(pos[0], { timeout });
      else await p.keyboard.press(pos[0]);
      return afterAction(p, sessionName, flags, `ok: pressed ${pos[0]}`);
    }

    case "select": {
      const p = await page();
      if (pos.length < 2) throw new Error("usage: select <ref> <value> [value...]");
      const loc = lib.resolveTarget(p, pos[0]);
      const chosen = await lib.smartSelect(p, loc, pos.slice(1), { timeout });
      return afterAction(p, sessionName, flags, `ok: selected ${JSON.stringify(chosen)} in ${pos[0]}`);
    }

    case "check":
    case "uncheck": {
      const p = await page();
      const loc = lib.resolveTarget(p, pos[0]);
      const want = cmd === "check";
      if ((await loc.isChecked({ timeout })) !== want) await lib.humanClick(p, loc, { timeout });
      if ((await loc.isChecked({ timeout }).catch(() => want)) !== want) await loc.setChecked(want, { timeout });
      return afterAction(p, sessionName, flags, `ok: ${cmd}ed ${pos[0]}`);
    }

    case "hover": {
      const p = await page();
      const loc = lib.resolveTarget(p, pos[0]);
      await loc.scrollIntoViewIfNeeded({ timeout });
      const box = await loc.boundingBox();
      if (box) await lib.humanMoveTo(p, box.x + box.width / 2, box.y + box.height / 2);
      else await loc.hover({ timeout });
      return afterAction(p, sessionName, flags, `ok: hovering ${pos[0]}`);
    }

    case "scroll": {
      const p = await page();
      const how = pos[0] || "down";
      if (["down", "up", "top", "bottom"].includes(how)) await lib.humanScroll(p, how, num(flags.px, 0) || undefined);
      else await lib.resolveTarget(p, how).scrollIntoViewIfNeeded({ timeout });
      return afterAction(p, sessionName, { ...flags, interactive: flags.interactive }, `ok: scrolled ${how}`);
    }

    case "wait": {
      const p = await page();
      const t = num(flags.timeout, 10_000);
      let what;
      if (flags.text) {
        await p.getByText(flags.text).first().waitFor({ state: "visible", timeout: t });
        what = `text "${flags.text}" visible`;
      } else if (flags.gone) {
        await p.getByText(flags.gone).first().waitFor({ state: "hidden", timeout: t });
        what = `text "${flags.gone}" gone`;
      } else if (flags.for) {
        await lib.resolveTarget(p, flags.for).waitFor({ state: "visible", timeout: t });
        what = `${flags.for} visible`;
      } else if (flags.url) {
        await p.waitForURL((u) => u.href.includes(flags.url), { timeout: t });
        what = `URL contains "${flags.url}"`;
      } else {
        const ms = Math.min(num(pos[0], 1000), 60_000);
        await p.waitForTimeout(ms);
        what = `${ms}ms`;
      }
      return afterAction(p, sessionName, flags, `ok: waited for ${what}`);
    }

    case "back":
    case "forward":
    case "reload": {
      const p = await page();
      // waitUntil "commit": back/forward-cache restores never fire a load event.
      const nav = { waitUntil: "commit", timeout: NAV_TIMEOUT };
      const res = await (cmd === "back" ? p.goBack(nav) : cmd === "forward" ? p.goForward(nav) : p.reload(nav));
      if (res) pageState.get(p).status = res.status();
      return afterAction(p, sessionName, flags, `ok: ${cmd}`);
    }

    case "tabs": {
      await page();
      const s = getSession(sessionName);
      const rows = await Promise.all(
        s.pages.map(async (p, i) => `${i === s.current ? "*" : " "} ${i}: ${(await p.title().catch(() => "")) || "(untitled)"} — ${p.url()}`)
      );
      return { text: rows.join("\n"), data: { current: s.current, tabs: s.pages.map((p) => p.url()) } };
    }

    case "tab": {
      const s = getSession(sessionName);
      const sub = pos[0];
      if (sub === "new") {
        const p = await currentPage(sessionName, { fresh: true });
        if (pos[1]) await navigate(p, pos[1], flags);
        return stateWithSnapshot(p, sessionName, flags, `ok: opened tab ${s.current}`);
      }
      if (sub === "close") {
        await page();
        const idx = pos[1] !== undefined ? num(pos[1], -1) : s.current;
        const target = s.pages[idx];
        if (!target) throw new Error(`no tab ${idx}`);
        await target.close();
        const p = await page();
        await p.bringToFront().catch(() => {});
        return stateWithSnapshot(p, sessionName, { ...flags, "no-snapshot": true }, `ok: closed tab ${idx}`);
      }
      const idx = num(sub, -1);
      await page();
      if (!s.pages[idx]) throw new Error(`no tab ${sub} (see \`tabs\`)`);
      s.current = idx;
      await s.pages[idx].bringToFront().catch(() => {});
      return stateWithSnapshot(s.pages[idx], sessionName, flags, `ok: switched to tab ${idx}`);
    }

    case "upload": {
      const p = await page();
      if (pos.length < 2) throw new Error("usage: upload <ref> <file> [file...]");
      for (const f of pos.slice(1)) if (!fs.existsSync(f)) throw new Error(`file not found: ${f}`);
      const loc = lib.resolveTarget(p, pos[0]);
      const tag = await loc.evaluate((el) => `${el.tagName}:${el.getAttribute("type") || ""}`).catch(() => "");
      if (/^INPUT:file$/i.test(tag)) {
        await loc.setInputFiles(pos.slice(1), { timeout });
      } else {
        // A styled "Upload" button: click it and catch the file chooser.
        const [chooser] = await Promise.all([p.waitForEvent("filechooser", { timeout }), lib.humanClick(p, loc, { timeout })]);
        await chooser.setFiles(pos.slice(1));
      }
      return afterAction(p, sessionName, flags, `ok: uploaded ${pos.slice(1).join(", ")}`);
    }

    case "screenshot": {
      // Legacy form: screenshot <url> <outPath> [--full-page]
      if (looksLikeUrl(pos[0])) {
        const out = pos[1] || path.join(SCREENSHOT_DIR, `shot-${Date.now()}.png`);
        return withTempPage(sessionName,pos[0], flags, async (p) => {
          fs.mkdirSync(path.dirname(out), { recursive: true });
          await p.screenshot({mask:mask(p), path: out, fullPage: !!flags["full-page"] });
          return { text: `saved: ${out}`, data: { saved: out, url: p.url(), title: await p.title() } };
        });
      }
      const p = await page();
      const out = pos[0] || path.join(SCREENSHOT_DIR, `shot-${Date.now()}.png`);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      if (flags.annotate) {
        const { elements } = await lib.annotatedScreenshot(p, out);
        const legend = elements.map((e) => `${e.ref}\t${e.role} "${e.name}" @ ${e.x + Math.round(e.w / 2)},${e.y + Math.round(e.h / 2)}`);
        const header = await pageHeader(p, sessionName);
        return {
          text: [`saved: ${out} (labels = refs; click by ref, or click --at x,y)`, header.text, "elements (ref, role, name, center):", ...legend].join("\n"),
          data: { saved: out, ...header.data, elements },
        };
      }
      if (flags.for) await lib.resolveTarget(p, flags.for).screenshot({mask:mask(p),path:out,timeout});
      else await p.screenshot({mask:mask(p), path: out, fullPage: !!flags["full-page"] });
      const header = await pageHeader(p, sessionName);
      return { text: `saved: ${out}\n${header.text}`, data: { saved: out, ...header.data } };
    }

    case "markdown":
    case "scrape":
    case "text":
    case "map": {
      const run = async (p) => {
        if (flags.scroll) await lib.autoScroll(p, num(flags.scroll, 5));
        const header = await pageHeader(p, sessionName);
        const headerLines = header.text.split("\n").filter((l) => !l.startsWith("page:"));
        if (cmd === "map") {
          const mapped = await lib.mapLinks(p, {
            limit: num(flags.limit, 100),
            filter: flags.filter || "",
            allOrigins: !!flags["all-origins"],
          });
          const data = { ...mapped, status: header.data.status, warnings: header.data.warnings };
          return { text: JSON.stringify(data, null, 2), data };
        }
        if (cmd === "text") {
          const body = await p.evaluate(() => (document.body?.innerText || "").trim());
          const text = `Source: ${p.url()}${header.data.status ? ` (HTTP ${header.data.status})` : ""}\n${headerLines.join("\n")}\n\n${body}`;
          return { text: lib.sliceText(text, num(flags.offset, 0), num(flags["max-chars"], 8000)), data: { ...header.data, text: body } };
        }
        const md = await lib.extractMarkdown(p, { full: !!flags.full });
        if (flags.json) {
          const data = { ...md, status: header.data.status, warnings: header.data.warnings };
          return { text: JSON.stringify(data, null, 2), data };
        }
        const prefix = [header.data.status && header.data.status >= 400 ? `HTTP ${header.data.status}` : "", ...headerLines]
          .filter(Boolean)
          .join("\n");
        const body = (prefix ? prefix + "\n\n" : "") + md.markdown;
        return { text: lib.sliceText(body, num(flags.offset, 0), num(flags["max-chars"], 12000)), data: md };
      };
      if (pos[0]) return withTempPage(sessionName,pos[0], flags, run);
      return run(await page());
    }

    case "eval": {
      // Legacy form: eval <url> <js> navigates the session page first.
      let code = pos[0];
      const p = await page();
      if (pos.length >= 2 && looksLikeUrl(pos[0])) {
        await navigate(p, pos[0], flags);
        code = pos[1];
      }
      if (!code) throw new Error('usage: eval [url] "<js>"');
      const asExpr = `(async () => (${code}\n))()`;
      const asBody = `(async () => { ${code}\n })()`;
      let result;
      try {
        result = await p.evaluate(asExpr, undefined, undefined, false);
      } catch (err) {
        if (!/SyntaxError|Unexpected token|missing \) /i.test(String(err?.message))) throw err;
        result = await p.evaluate(asBody, undefined, undefined, false);
      }
      const text = result === undefined ? "undefined" : JSON.stringify(result, null, 2);
      return { text, data: { result } };
    }

    case "challenge": {
      const p = await page();
      const shot = path.join(SCREENSHOT_DIR, `challenge-${Date.now()}.png`);
      const res = await lib.solveChallenge(p, {
        timeout: num(flags.timeout, 30_000),
        screenshotPath: shot,
      });
      const okLine = res.solved
        ? (res.type ? `ok: challenge solved (${res.type})` : "ok: no challenge detected")
        : `challenge: still present (${res.type || "unknown"})`;
      const state = await stateWithSnapshot(p, sessionName, flags, okLine);
      const extra = [
        `attempts: ${res.attempts.join(" · ") || "none"}`,
        res.screenshotPath ? `screenshot: ${res.screenshotPath}` : "",
        !res.solved
          ? "hint: use `look` / `screenshot --annotate` to inspect image-grid captcha cells, then click --at x,y (no third-party solver used)"
          : "",
      ].filter(Boolean);
      return {
        text: `${state.text}\n${extra.join("\n")}`,
        data: { ...state.data, challenge: res },
      };
    }

    case "persona": {
      const personaFile = personaFileFor(session);
      const input = params.persona && typeof params.persona === "object" ? { ...params.persona } : {};
      // Allow CLI flags or top-level params as well as params.persona object.
      if (flags.preset !== undefined) input.preset = flags.preset;
      if (flags.locale !== undefined) input.locale = flags.locale;
      if (flags.languages !== undefined) input.languages = flags.languages;
      if (flags.timezone !== undefined) input.timezoneId = flags.timezone;
      if (flags["timezone-id"] !== undefined) input.timezoneId = flags["timezone-id"];
      if (flags.screen !== undefined) input.screen = flags.screen;
      if (flags.viewport !== undefined) input.viewport = flags.viewport;
      if (flags["device-scale-factor"] !== undefined) input.deviceScaleFactor = Number(flags["device-scale-factor"]);
      if (flags.mobile !== undefined) input.isMobile = Boolean(flags.mobile);
      if (flags.touch !== undefined) input.hasTouch = Boolean(flags.touch);
      if (flags["max-touch-points"] !== undefined) input.maxTouchPoints = Number(flags["max-touch-points"]);
      if (flags["user-agent"] !== undefined) input.userAgent = flags["user-agent"];
      if (flags.platform !== undefined) input.platform = flags.platform;
      if (flags["webgl-vendor"] !== undefined || flags["webgl-renderer"] !== undefined) {
        input.webgl = {
          ...(flags["webgl-vendor"] ? { vendor: flags["webgl-vendor"] } : {}),
          ...(flags["webgl-renderer"] ? { renderer: flags["webgl-renderer"] } : {}),
        };
      }
      if (flags.cores !== undefined) input.hardwareConcurrency = Number(flags.cores);
      if (flags.memory !== undefined) input.deviceMemory = Number(flags.memory);
      if (flags.proxy !== undefined) input.proxy = flags.proxy === "none" ? null : flags.proxy;
      if (flags.reset === true) input.reset = true;
      if (flags["reset-profile"] === true) input.resetProfile = true;
      if (pos[0] && input.preset === undefined && !input.reset) {
        if (pos[0] === "reset") input.reset = true;
        else if (pos[0] !== "show" && pos[0] !== "get") input.preset = pos[0];
      }

      const resetProfile = Boolean(input.resetProfile);
      const shouldApply = flags["no-apply"] ? false : input.apply !== false;
      const mutationKeys = Object.keys(input).filter((k) => k !== "apply" && k !== "resetProfile");

      const formatPersona = (eff) => ({
        preset: eff.preset,
        locale: eff.locale,
        languages: eff.languages,
        timezoneId: eff.timezoneId || null,
        screen: eff.screen,
        viewport: eff.viewport,
        deviceScaleFactor: eff.deviceScaleFactor,
        isMobile: eff.isMobile,
        hasTouch: eff.hasTouch,
        maxTouchPoints: eff.maxTouchPoints ?? null,
        platform: eff.platform || null,
        userAgent: eff.userAgent || null,
        ...(eff.userAgentMetadata !== undefined ? { userAgentMetadata: eff.userAgentMetadata } : {}),
        webgl: eff.webgl,
        hardwareConcurrency: eff.hardwareConcurrency ?? null,
        deviceMemory: eff.deviceMemory ?? null,
        proxy: eff.proxy ? { server: eff.proxy.server, username: eff.proxy.username || null } : null,
        ...(eff.brave !== undefined ? { brave: eff.brave } : {}),
        ...(eff.darkMode !== undefined ? { darkMode: eff.darkMode } : {}),
        ...(eff.reducedMotion !== undefined ? { reducedMotion: eff.reducedMotion } : {}),
        ...(eff.notifications !== undefined ? { notifications: eff.notifications } : {}),
        ...(eff.hideConnection !== undefined ? { hideConnection: eff.hideConnection } : {}),
        ...(eff.fileSystemAccess !== undefined ? { fileSystemAccess: eff.fileSystemAccess } : {}),
        ...(eff.bluetooth !== undefined ? { bluetooth: eff.bluetooth } : {}),
        ...(eff.mediaDevices !== undefined ? { mediaDevices: eff.mediaDevices } : {}),
        ...(eff.hevc !== undefined ? { hevc: eff.hevc } : {}),
      });

      if (mutationKeys.length === 0 && !resetProfile) {
        const saved = loadPersonaConfig(personaFile);
        const effective = resolveEffectivePersona({ personaFile });
        const data = {
          persona: formatPersona(effective),
          saved,
          personaFile,
          presets: Object.keys(PERSONA_PRESETS),
          browserRunning: Boolean(session.profile.context),
          activeStealth: session.profile.context?.bnkStealth || null,
        };
        return { text: JSON.stringify(data, null, 2), data };
      }

      const saved = mutationKeys.length > 0 ? savePersonaConfig(personaFile, input) : loadPersonaConfig(personaFile);

      // Tear down the active browser context so the new persona takes effect cleanly.
      const prevCtx = session.profile.context;
      if (prevCtx) {
        session.profile.context = null;
        for (const other of sessions.values()) {
          if (other.profile === session.profile) {
            other.pages = [];
            other.current = 0;
            other.view = null;
          }
        }
        await prevCtx.close().catch(() => {});
      }

      if (resetProfile) {
        fs.rmSync(profileDirFor(session), { recursive: true, force: true });
      }

      let stealth = null;
      if (shouldApply) {
        const nextCtx = await ensureContext(sessionName);
        stealth = nextCtx?.bnkStealth || null;
      }
      const effective = resolveEffectivePersona({ personaFile });
      const data = {
        applied: shouldApply,
        profileReset: resetProfile,
        saved,
        persona: formatPersona(effective),
        stealth,
        presets: Object.keys(PERSONA_PRESETS),
      };
      return { text: JSON.stringify(data, null, 2), data };
    }

    case "doctor": {
      const url = params.url || pos[0] || "https://example.com";
      return withTempPage(sessionName,url, flags, async (p) => {
        const seen = await p.evaluate(DOCTOR_PROBE, undefined, undefined, false);
        const launch = session.context?.bnkStealth ?? null;
        const warnings = [];
        const isMobilePersona = Boolean(launch?.isMobile);
        if (seen.webdriver) warnings.push("navigator.webdriver is true");
        if (/Headless/i.test(seen.userAgent) || (seen.uaBrands || []).some((b) => /Headless/i.test(b))) warnings.push("UA / client hints mention Headless");
        if (/swiftshader|llvmpipe|softpipe|software/i.test(seen.webglRenderer || "")) warnings.push("WebGL exposes a software renderer");
        if (!seen.webglRenderer) warnings.push("WebGL unavailable");
        if (!isMobilePersona && seen.plugins === 0) warnings.push("navigator.plugins is empty");
        if (!/\[native code\]/.test(seen.getParameterToString || "[native code]")) warnings.push("getParameter override is visible");
        if (!isMobilePersona && !seen.windowChrome) warnings.push("window.chrome missing");
        if (!isMobilePersona && seen.pdfViewerEnabled === false) warnings.push("navigator.pdfViewerEnabled is false");
        if (!Array.isArray(seen.languages) || seen.languages.length === 0) warnings.push("navigator.languages is empty");
        if (seen.hardwareConcurrency > 32) warnings.push("hardwareConcurrency is unusually high (>32)");
        if (seen.deviceMemory != null && seen.deviceMemory > 32) warnings.push("deviceMemory is unusually high (>32 GB)");
        if (launch?.locale && seen.language !== launch.locale) warnings.push(`locale mismatch: browser reports ${seen.language}, persona is ${launch.locale}`);
        if (launch?.timezoneId && String(seen.timezone).replace(/^Etc\//, "") !== String(launch.timezoneId).replace(/^Etc\//, "")) warnings.push(`timezone mismatch: browser reports ${seen.timezone}, persona is ${launch.timezoneId}`);
        if (launch?.screen && seen.screen !== `${launch.screen.width}x${launch.screen.height}`) warnings.push(`screen mismatch: browser reports ${seen.screen}, persona is ${launch.screen.width}x${launch.screen.height}`);
        const data = { launch, seen, warnings };
        return { text: JSON.stringify(data, null, 2), data };
      });
    }

    default:
      throw new Error(`unknown command '${cmd}' — run \`bnk-browse help\``);
  }
}

const DOCTOR_PROBE = `(async () => {
  const gl = document.createElement("canvas").getContext("webgl");
  const gl2 = document.createElement("canvas").getContext("webgl2");
  const dbg = gl && gl.getExtension("WEBGL_debug_renderer_info");
  const dbg2 = gl2 && gl2.getExtension("WEBGL_debug_renderer_info");
  const hints = navigator.userAgentData
    ? await navigator.userAgentData.getHighEntropyValues([
        "fullVersionList", "platform", "platformVersion", "architecture",
        "bitness", "model", "uaFullVersion", "wow64"
      ]).catch(() => null)
    : null;
  const notif = await navigator.permissions.query({ name: "notifications" }).then((r) => r.state).catch(() => "error");

  const canvas = document.createElement("canvas");
  canvas.width = 300;
  canvas.height = 80;
  const ctx = canvas.getContext("2d");
  if (ctx) {
    ctx.textBaseline = "top";
    ctx.fillStyle = "#f2f2f2";
    ctx.fillRect(0, 0, 300, 80);
    ctx.fillStyle = "#123456";
    ctx.font = "16px sans-serif";
    ctx.fillText("BNK fingerprint probe 0123456789", 8, 12);
    ctx.strokeStyle = "#654321";
    ctx.beginPath();
    ctx.arc(240, 40, 18, 0, Math.PI * 2);
    ctx.stroke();
  }
  const canvasHash = canvas.toDataURL().slice(-80);

  const fontProbe = {};
  const fonts = [
    "Arial", "Helvetica", "Times New Roman", "Georgia", "Verdana",
    "Courier New", "Tahoma", "Trebuchet MS", "Comic Sans MS", "Impact",
    "Arial Black", "Palatino Linotype", "Lucida Console", "Segoe UI",
    "Roboto", "Noto Sans", "DejaVu Sans", "Liberation Sans", "Cantarell",
    "Ubuntu", "Open Sans", "FreeSans", "Croscore", "Wingdings"
  ];
  const fctx = document.createElement("canvas").getContext("2d");
  if (fctx) {
    for (const f of fonts) {
      fctx.font = '48px "' + f + '", monospace';
      fontProbe[f] = Math.round(fctx.measureText("mmmmmmmmmmlli").width * 100) / 100;
    }
  }

  const media = {};
  for (const q of [
    "(prefers-color-scheme: dark)",
    "(prefers-reduced-motion: reduce)",
    "(prefers-contrast: high)",
    "(hover: hover)",
    "(pointer: fine)"
  ]) media[q] = window.matchMedia(q).matches;

  return {
    userAgent: navigator.userAgent,
    uaBrands: hints && hints.fullVersionList ? hints.fullVersionList.map((b) => b.brand + " " + b.version) : null,
    uaPlatform: hints ? hints.platform : null,
    uaPlatformVersion: hints ? hints.platformVersion : null,
    uaArchitecture: hints ? hints.architecture : null,
    uaBitness: hints ? hints.bitness : null,
    uaModel: hints ? hints.model : null,
    uaFullVersion: hints ? hints.uaFullVersion : null,
    webdriver: navigator.webdriver,
    language: navigator.language,
    languages: navigator.languages,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    timezoneOffset: new Date().getTimezoneOffset(),
    plugins: navigator.plugins.length,
    pluginNames: Array.from(navigator.plugins).map((p) => p.name),
    mimeTypes: navigator.mimeTypes.length,
    pdfViewerEnabled: navigator.pdfViewerEnabled,
    hardwareConcurrency: navigator.hardwareConcurrency,
    deviceMemory: navigator.deviceMemory ?? null,
    maxTouchPoints: navigator.maxTouchPoints,
    cookieEnabled: navigator.cookieEnabled,
    windowChrome: typeof window.chrome === "object" && !!window.chrome,
    chromeKeys: window.chrome ? Object.keys(window.chrome) : null,
    notificationPermission: (typeof Notification !== "undefined" ? Notification.permission : "n/a") + " / query=" + notif,
    webglVendor: dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : null,
    webglRenderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : null,
    webgl2Vendor: dbg2 ? gl2.getParameter(dbg2.UNMASKED_VENDOR_WEBGL) : null,
    webgl2Renderer: dbg2 ? gl2.getParameter(dbg2.UNMASKED_RENDERER_WEBGL) : null,
    getParameterToString: gl ? Function.prototype.toString.call(gl.getParameter) : null,
    canvasHash,
    fontProbe,
    screen: screen.width + "x" + screen.height,
    screenAvail: screen.availWidth + "x" + screen.availHeight,
    colorDepth: screen.colorDepth,
    pixelDepth: screen.pixelDepth,
    devicePixelRatio,
    window: "outer " + outerWidth + "x" + outerHeight + " / inner " + innerWidth + "x" + innerHeight,
    visibility: document.visibilityState,
    media,
    connection: navigator.connection ? {
      effectiveType: navigator.connection.effectiveType,
      rtt: navigator.connection.rtt,
      downlink: navigator.connection.downlink,
      saveData: navigator.connection.saveData
    } : null
  };
})()`;

// ---------------------------------------------------------------- errors

function explain(err) {
  const msg = firstLine(err);
  let hint;
  if (/aria-ref|Unable to find .*ref|No element.*ref/i.test(String(err?.message)) || /strict mode violation/i.test(msg)) {
    hint = "element ref is stale or ambiguous — run `bnk-browse snapshot` to get fresh refs";
  } else if (/Timeout .*exceeded/i.test(msg)) {
    const log = String(err?.message || "");
    if (/intercepts pointer events/i.test(log)) {
      hint = "another element (cookie banner / modal / overlay) is covering the target — close it first, or use `click --at x,y` from `screenshot --annotate`";
    } else if (/not visible|element is not visible/i.test(log)) {
      hint = "target exists but is hidden — scroll, open its menu, or snapshot again";
    } else if (/not enabled|disabled/i.test(log)) {
      hint = "target is disabled — a required field or step is probably missing";
    } else {
      hint = "timed out — the element may not exist on this page; run `snapshot` (or `screenshot --annotate`) to check";
    }
  } else if (/ERR_NAME_NOT_RESOLVED/.test(msg)) {
    hint = "DNS lookup failed — check the URL";
  } else if (/ERR_CONNECTION|ERR_TIMED_OUT|ERR_ADDRESS_UNREACHABLE/.test(msg)) {
    hint = "site unreachable from this machine";
  } else if (/Target (page|closed)|has been closed/i.test(msg)) {
    hint = "the tab was closed — run `tabs` to see what's open";
  }
  return { error: msg, hint };
}

// ---------------------------------------------------------------- server

async function processRequest(req){
 const session=getSession(req.session);
 let response;
 try{response=await handle(req)}
 catch(err){response=explain(err)}
 finally{if(req.lease && session.lock?.id===req.lease && (req.last||response?.error))session.lock=null}
 const values=[...session.secrets];
 if(!["status","session_list"].includes(req.pos[0]))for(const p of session.pages)if(!p.isClosed())values.push(...await lib.passwordValues(p).catch(()=>[]));
 function clean(x){
   if(typeof x==="string")return lib.redact(x,values);
   if(Array.isArray(x))return x.map(clean);
   if(x&&typeof x==="object")return Object.fromEntries(Object.entries(x).map(([k,v])=>[k,clean(v)]));
   return x;
 }
 const reply=clean({ok:!response.error,...response});
 if(req.pos[0]==="preview"&&response.data?.image){reply.data.image=response.data.image;reply.text="Masked preview";}
 return reply;
}

const commands=new CommandQueue(processRequest,closeSession,resetIdle);
function resetIdle() {
  clearTimeout(idleTimer);
  if (!activeDownloads && !shuttingDown) idleTimer = setTimeout(() => shutdown(0), IDLE_MS);
}

let shuttingDown = false;
async function shutdown(code, done) {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    server.close();
  } catch {}
  try {
    fs.unlinkSync(SOCK);
  } catch {}
  await Promise.race([Promise.all([...sessions.keys()].map(closeSession)),new Promise(r=>setTimeout(r,8000))]);
  if (done) await done();
  process.exit(code);
}

const server = net.createServer((sock) => {
  let buf = "";
  sock.setEncoding("utf8");
  sock.on("data", (chunk) => {
    buf += chunk;
    if(buf.length>2000000){sock.destroy();return}
    const nl = buf.indexOf("\n");
    if (nl === -1) return;
    let req;
    try {
      req = JSON.parse(buf.slice(0, nl));
    } catch {
      sock.end(JSON.stringify({ ok: false, error: "bad request" }) + "\n");
      return;
    }
    sock.removeAllListeners("data");
    if(!Array.isArray(req?.argv)||!req.argv.every(x=>typeof x==="string")|| (req.commandId&&!/^[a-zA-Z0-9_-]{1,100}$/.test(req.commandId))){
      sock.end(JSON.stringify({ok:false,error:"Invalid command"}));return;
    }
    req.pos=parseArgs(req.argv).pos;
    req.session ||= "default";
    if (shuttingDown) {
      sock.end(JSON.stringify({ ok: false, error: "Browser is closing" }));
      return;
    }
    // Check and start shutdown in the same event-loop turn. A maintenance
    // probe never creates a profile or resets the normal inactivity timer.
    if (req.supervisor && req.upgradeProbe && req.pos[0] === "status") {
      const all = [...sessions.values()];
      const reason = (activeCommands || commands.running) ? "command" : activeDownloads ? "download"
        : all.some(s => s.lock?.until > Date.now()) ? "credential"
        : all.some(s => s.paused) ? "paused" : undefined;
      const willClose = req.upgradeProbe === "close" && !reason && Date.now() - lastInteraction >= 300_000;
      const upgradeActivity = { reason, last: lastInteraction, ...(willClose ? { closed: true } : {}) };
      const reply = JSON.stringify({ ok: true, data: { upgradeActivity } }) + "\n";
      if (willClose) {
        void shutdown(0, () => new Promise(resolve => sock.end(reply, resolve)));
      } else sock.end(reply);
      return;
    }
    const interactive = !passive.has(req.pos[0]);
    if (interactive) activeCommands++;
    clearTimeout(idleTimer);
    void commands.submit(req).then(reply=>sock.end(JSON.stringify(reply)+"\n")).catch(()=>sock.end(JSON.stringify({ok:false,error:"Command rejected"}))).finally(() => {
      if (interactive) {
        activeCommands--;
        lastInteraction = Date.now();
      }
      if (!commands.running) resetIdle();
    });
  });
  sock.on("error", () => {});
});

async function start() {
  if (fs.existsSync(SOCK)) {
    const alive = await new Promise((resolve) => {
      const c = net.connect(SOCK, () => {
        c.destroy();
        resolve(true);
      });
      c.on("error", () => resolve(false));
    });
    if (alive) process.exit(0); // another daemon already serving
    try {
      fs.unlinkSync(SOCK);
    } catch {}
  }
  server.on("error", (err) => {
    if (err.code === "EADDRINUSE") process.exit(0);
    console.error(err);
    process.exit(1);
  });
  server.listen(SOCK, () => {
    try {
      fs.chmodSync(SOCK, 0o600);
    } catch {}
    resetIdle();
  });
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(sig, () => shutdown(0));
}

start();
