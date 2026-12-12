import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { DEFAULT_DOCKER_IMAGE, getContainerName } from "./docker.ts";
import type { BrowserControl, BrowserReport } from "./contract.ts";

const run = promisify(execFile);
export const browserProtocol = 2;
const inspect = async (kind: string, target: string, format: string) => {
  const { stdout } = await run("docker", [kind, "inspect", "--format", format, target], { timeout: 4000 });
  return stdout.trim().split("|");
};
export async function browserCompatibility(agentId: string) {
  const [image, container] = await Promise.all([
    inspect("image", DEFAULT_DOCKER_IMAGE, '{{.Id}}|{{index .Config.Labels "bnk.browser_protocol"}}').catch(
      () => [],
    ),
    inspect(
      "container",
      getContainerName(agentId),
      '{{.Image}}|{{index .Config.Labels "bnk.browser_protocol"}}|{{.State.Status}}',
    ).catch(() => []),
  ]);
  const current = Number(container[1]) || 0;
  return {
    protocol: current,
    expected: browserProtocol,
    imageReady: Number(image[1]) === browserProtocol,
    outdated: !!container[0] && (image[0] !== container[0] || current !== browserProtocol),
    state: container[2] || "missing",
    image: container[0]?.slice(7, 19) || "",
    target: image[0]?.slice(7, 19) || "",
  };
}

export function browserArgs(input: BrowserControl) {
  const session = input.session || "default";
  if (!/^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,47}$/.test(session)) throw Error("Invalid session");
  let argv: string[];
  switch (input.action) {
    case "status":
    case "preview":
    case "pause":
    case "release":
    case "session_close":
    case "scroll":
      argv =
        input.action === "scroll" ? ["scroll", input.up ? "up" : "down", "--no-snapshot"] : [input.action];
      break;
    case "takeover":
      if (!input.view || ![input.x, input.y].every((v) => typeof v === "number" && v >= 0 && v <= 1))
        throw Error("Invalid preview");
      argv = ["takeover", "--params", JSON.stringify({ view: input.view, x: input.x, y: input.y })];
      break;
    case "tab_switch":
    case "tab_close":
      if (!Number.isSafeInteger(input.index) || input.index! < 0) throw Error("Invalid tab");
      argv = [
        "tab",
        ...(input.action === "tab_close" ? ["close"] : []),
        String(input.index),
        "--no-snapshot",
      ];
      break;
    case "cancel":
      if (!input.id || !/^[\w-]{1,100}$/.test(input.id)) throw Error("Invalid command ID");
      argv = ["cancel", input.id];
      break;
    default:
      throw Error("Unknown browser control");
  }
  return [...argv, "--session", session, "--json"];
}

export async function browserControl(agentId: string, input: BrowserControl): Promise<BrowserReport> {
  const argv = browserArgs(input);
  const compatibility = await browserCompatibility(agentId);
  if (compatibility.protocol !== browserProtocol || compatibility.state !== "running") {
    if (input.action === "status") return { compatibility };
    throw Error("Start an agent container with a compatible browser image first");
  }
  const { stdout } = await run(
    "docker",
    [
      "exec",
      "-e",
      "BNK_BROWSER_SUPERVISOR=1",
      getContainerName(agentId),
      "/usr/local/bin/bnk-browse",
      ...argv,
    ],
    { timeout: 98000, maxBuffer: 5 * 1024 * 1024 },
  ).catch((err: { stdout?: string }) => {
    if (err.stdout) return { stdout: err.stdout };
    throw Error("Browser unavailable. Check status before retrying.");
  });
  const data = JSON.parse(stdout);
  if (!data.ok) throw Error(data.error || "Browser control failed");
  return { ...data, compatibility };
}

// Rebuilding is opt-in. Defer until both the agent and its browser have gone idle.
export class BrowserUpgrades {
  pending = new Map<string, string>();
  busy = false;
  async tick(isBusy: (id: string) => boolean, rebuild: (id: string) => Promise<void>) {
    if (this.busy) return;
    this.busy = true;
    try {
      for (const [id, target] of this.pending) {
        if (isBusy(id)) continue;
        const info = await browserCompatibility(id);
        if (!info.imageReady || !info.outdated || info.target !== target) {
          this.pending.delete(id);
          continue;
        }
        if (info.state === "running") {
          const { stdout } = await run("docker", ["top", getContainerName(id), "-eo", "comm"], {
            timeout: 4000,
          });
          if (/chrome|chromium|bnk-browse/i.test(stdout)) continue;
        }
        if (isBusy(id) || this.pending.get(id) !== target) continue;
        this.pending.delete(id);
        await rebuild(id);
      }
    } finally {
      this.busy = false;
    }
  }
}
