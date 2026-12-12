#!/usr/bin/env node
// bnk-browse CLI — thin client for the per-agent browser daemon (bnk-browse-daemon.mjs).
// The daemon is started on first use and keeps one stealth Chrome open so that pages,
// tabs, and element refs persist between commands. It exits after 10 idle minutes.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { DEFAULT_PROFILE_DIR, stopBrowseDaemon } from "./stealth.mjs";

const SOCK = process.env.BNK_BROWSE_SOCK || "/tmp/bnk-browse.sock";
const DAEMON = fileURLToPath(new URL("./bnk-browse-daemon.mjs", import.meta.url));
const DAEMON_LOG = process.env.BNK_BROWSE_LOG || "/tmp/bnk-browse-daemon.log";

const argv = process.argv.slice(2);
const cmd = argv[0];
const asJson = argv.includes("--json");

function flag(name) {
  const i = argv.indexOf(name);
  return i !== -1 && i + 1 < argv.length ? argv[i + 1] : undefined;
}

// ---------------------------------------------------------------- local-only commands

if (cmd === "-h" || cmd === "--help") argv[0] = "help";

if (cmd === "run") {
  const scriptPath = argv[1];
  if (!scriptPath) {
    console.error("usage: bnk-browse run <script.mjs> [args...]");
    process.exit(1);
  }
  // Unnamed scripts retain the original interactive profile and login state.
  const profile = flag("--profile-name") || process.env.BNK_BROWSE_SESSION;
  if (profile && profile !== "default") {
    if (!/^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,47}$/.test(profile)) throw Error("Invalid profile name");
    process.env.BNK_BROWSER_PROFILE = "/pi-agent/browser-scripts/" + profile;
    process.env.BNK_BROWSE_SOCK = "/tmp/bnk-script-" + profile + ".sock";
  } else {
    await stopBrowseDaemon();
    if (fs.existsSync(SOCK)) throw Error("Browser is still using the interactive profile");
  }
  const res = spawnSync(process.execPath, [scriptPath, ...argv.slice(2)], {
    stdio: "inherit",
    env: { ...process.env, NODE_PATH: process.env.NODE_PATH || "/usr/local/lib/node_modules" },
  });
  process.exit(res.status ?? 1);
}

if (cmd === "reset-profile") {
  await stopBrowseDaemon();
  if (fs.existsSync(SOCK)) throw Error("Browser is still running. Profile reset cancelled.");
  fs.rmSync(DEFAULT_PROFILE_DIR, { recursive: true, force: true });
  console.log("Cleared browser profile:", DEFAULT_PROFILE_DIR);
  process.exit(0);
}

if (cmd === "stop" || cmd === "close") {
  const stopped = await stopBrowseDaemon();
  console.log(stopped ? "browser stopped" : "browser was not running");
  process.exit(0);
}

// ---------------------------------------------------------------- daemon round-trip

function send(payload) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(SOCK);
    let buf = "";
    sock.setTimeout(95000,()=>sock.destroy(new Error("Unknown outcome. Check result "+payload.commandId)));
    sock.setEncoding("utf8");
    sock.on("connect", () => sock.write(JSON.stringify(payload) + "\n"));
    sock.on("data", (d) => (buf += d));
    sock.on("end", () => {
      try {
        resolve(JSON.parse(buf));
      } catch {
        reject(new Error("browser daemon closed the connection unexpectedly (see " + DAEMON_LOG + ")"));
      }
    });
    sock.on("error", reject);
  });
}

function startDaemon() {
  const log = fs.openSync(DAEMON_LOG, "a", 0o600);
  try {
    fs.chmodSync(DAEMON_LOG, 0o600);
  } catch {}
  const child = spawn(process.execPath, [DAEMON], {
    detached: true,
    stdio: ["ignore", log, log],
    env: Object.fromEntries(Object.entries(process.env).filter(([key])=>!key.startsWith("CRED_") && key!=="BNK_SERVER_TOKEN" && !/^BNK_BROWSER_(LEASE|FIRST|LAST|DEADLINE|SUPERVISOR)$/.test(key))),
  });
  fs.closeSync(log);
  child.unref();
}

async function request(payload) {
  try {
    return await send(payload);
  } catch (err) {
    if (!["ENOENT", "ECONNREFUSED"].includes(err.code)) throw err;
  }
  startDaemon();
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 150));
    try {
      return await send(payload);
    } catch (err) {
      if (!["ENOENT", "ECONNREFUSED"].includes(err.code)) throw err;
    }
  }
  throw new Error("browser daemon did not start within 15s (see " + DAEMON_LOG + ")");
}

const payload = {
 commandId:flag("--command-id")||crypto.randomUUID(),deadline:Number(process.env.BNK_BROWSER_DEADLINE)||Date.now()+90000,
 params:flag("--params")?JSON.parse(flag("--params")):{},
 lease:process.env.BNK_BROWSER_LEASE,first:process.env.BNK_BROWSER_FIRST==="1",last:process.env.BNK_BROWSER_LAST==="1",
 supervisor:process.env.BNK_BROWSER_SUPERVISOR==="1",
 argv: argv.length ? argv : ["help"], session: flag("--session") || process.env.BNK_BROWSE_SESSION || "default" };

// `type <ref> --env VAR`: read the secret here so it never appears in argv, shell history, or output.
const envVar = flag("--env");
if (envVar) {
  if (process.env[envVar] === undefined) {
    console.error(`error: environment variable ${envVar} is not set (run this via bnk_credentials so the vault injects it)`);
    process.exit(1);
  }
  payload.secret = process.env[envVar];
  // Propagate domain-lock allowlist injected by the host vault (CRED_<KEY>_ALLOWED_DOMAINS).
  let matchedPrefix = "";
  let matchedDomains = "";
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.endsWith("_ALLOWED_DOMAINS") || !v) continue;
    const prefix = k.slice(0, -"_ALLOWED_DOMAINS".length);
    if ((envVar === prefix || envVar.startsWith(`${prefix}_`)) && prefix.length > matchedPrefix.length) {
      matchedPrefix = prefix;
      matchedDomains = v;
    }
  }
  if (matchedDomains) {
    payload.allowedDomains = matchedDomains
      .split(",")
      .map((d) => d.trim().toLowerCase())
      .filter(Boolean);
  }
}

try {
  const reply = await request(payload);
  if (asJson) {
    console.log(JSON.stringify(reply.ok ? { ok: true, ...(reply.data ?? { text: reply.text }) } : reply, null, 2));
  } else if (reply.ok) {
    console.log(reply.text);
  } else {
    if(reply.commandId)console.error("command: "+reply.commandId);
    console.error(`error: ${reply.error}${reply.hint ? `\nhint: ${reply.hint}` : ""}`);
  }
  process.exit(reply.ok ? 0 : 1);
} catch (err) {
  console.error(`error: ${err.message}`);
  process.exit(1);
}
