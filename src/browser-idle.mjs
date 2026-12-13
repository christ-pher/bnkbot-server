// Executed inside the agent container. Talk to the existing socket directly:
// invoking the CLI for status would start a browser daemon on an idle agent.
// Only return activity metadata, never page contents, URLs or command arguments.
import net from "node:net";

const socket = process.env.BNK_BROWSE_SOCK || "/tmp/bnk-browse.sock";
const close = process.argv[1] === "close";
const cutoff = Date.now() - 5 * 60_000;

function request(session, command = "status") {
  return new Promise((resolve, reject) => {
    const client = net.connect(socket);
    let text = "";
    client.setTimeout(10000, () => client.destroy(Error("Browser timed out")));
    client.setEncoding("utf8");
    client.on("connect", () => client.write(JSON.stringify({
      session, argv: [command], supervisor: true, upgradeProbe: close ? "close" : "check",
    }) + "\n"));
    client.on("data", part => { text += part; });
    client.on("error", reject);
    client.on("end", () => {
      try {
        const reply = JSON.parse(text);
        if (!reply.ok) throw Error("Browser status unavailable");
        resolve(reply.data);
      } catch (err) { reject(err); }
    });
  });
}

async function check() {
  const first = await request("default").catch(err => {
    if (["ENOENT", "ECONNREFUSED"].includes(err.code)) return null;
    throw err;
  });
  if (first === null) return { absent: true };
  if (first.upgradeActivity) return first.upgradeActivity;

  // Earlier protocol 2 images expose history and downloads per session.
  // Re-read every session before closing, including non-default profiles.
  if (first.protocol !== 2 || !first.sessions) return { reason: "unsupported" };
  let last = 0;
  let tabs = false;
  for (const name of new Set(["default", ...Object.keys(first.sessions)])) {
    const report = name === "default" ? first : await request(name);
    if (!Array.isArray(report.history) || !Array.isArray(report.downloads)) return { reason: "unsupported" };
    if (report.paused) return { reason: "paused" };
    if (report.downloads.some(d => d.status === "pending")) return { reason: "download" };
    if (report.sessions?.[name]?.tabs?.length) tabs = true;
    for (const entry of report.history) {
      if (["status", "session_list", "preview"].includes(entry.action)) continue;
      if (["queued", "running"].includes(entry.status) || !entry.finished) return { reason: "command" };
      last = Math.max(last, entry.finished);
    }
  }
  let closed = false;
  if (close && last <= cutoff) {
    await request("default", "stop");
    // Legacy stop acknowledges before closing its Chrome contexts.
    await new Promise(resolve => setTimeout(resolve, 500));
    closed = true;
  }
  return { last, tabs, ...(closed ? { closed: true } : {}) };
}

console.log(JSON.stringify(await check()));
