import { readFileSync } from "node:fs";
import { readJson, writeJsonAtomic } from "./persistence.ts";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { DEFAULT_DOCKER_IMAGE, getContainerName } from "./docker.ts";
import type { BrowserControl, BrowserReport, BrowserUpgradeRow } from "./contract.ts";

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
    image: container[0] || "",
    target: image[0] || "",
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

const probeScript = readFileSync(new URL("./browser-idle.mjs", import.meta.url), "utf8");
const idleMs = 5 * 60_000;
const reasons = {
  command: "A browser command is running or queued.",
  download: "A browser download is in progress.",
  credential: "A browser sign-in is in progress.",
  paused: "Browser paused for review. Resume or close the session.",
  unsupported: "This browser cannot report activity. Close its session to continue.",
  unknown: "Could not verify browser activity. Retrying.",
  external: "An independent browser is running. Close it to continue.",
};
type Activity = { reason?: keyof typeof reasons; last?: number; tabs?: boolean; absent?: boolean; closed?: boolean };

const browserProcessPattern = /^\s*\d+\s+[^Z\s]\S*\s+.*(?:\b(?:chrome|chromium)\b|bnk-browse(?:-daemon)?(?:\.mjs)?\b)/i;
const standaloneRunPattern = /^\s*\d+\s+[^Z\s]\S*\s+.*\bbnk-browse(?:\.mjs)?\s+run\b/i;

export function hasLiveBrowserProcess(topStdout: string, standaloneOnly = false) {
  const pattern = standaloneOnly ? standaloneRunPattern : browserProcessPattern;
  return topStdout.split("\n").slice(1).some(line => pattern.test(line));
}

async function hasBrowserProcesses(name: string, standaloneOnly = false) {
  // Docker requires `pid` in `docker top -eo`. Use `args` because `comm` truncates and hides `node bnk-browse...`.
  const top = await run("docker", ["top", name, "-eo", "pid,stat,args"], { timeout: 4000 });
  return hasLiveBrowserProcess(top.stdout, standaloneOnly);
}

async function waitForBrowserExit(name: string) {
  for (let i = 0; i < 10; i++) {
    if (!(await hasBrowserProcesses(name))) return true;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  return !(await hasBrowserProcesses(name));
}

async function probeBrowser(id: string, close: boolean, protocol: number): Promise<Activity> {
  const name = getContainerName(id);
  try {
    let activity: Activity = { absent: true };
    // Polling a pre-v2 daemon would keep it alive without revealing activity.
    if (protocol === browserProtocol) {
      const { stdout } = await run("docker",
        ["exec", name, "node", "--input-type=module", "-e", probeScript, close ? "close" : "check"],
        { timeout: 15_000, maxBuffer: 4096 });
      activity = JSON.parse(stdout);
    }
    if (activity.absent) {
      if (await hasBrowserProcesses(name)) {
        return { reason: protocol === browserProtocol ? "external" : "unsupported" };
      }
    } else if (!close && !activity.reason) {
      // Detect standalone `bnk-browse run` scripts even while the daemon is idle.
      if (await hasBrowserProcesses(name, true)) return { reason: "external" };
    } else if (close && activity.closed) {
      // Confirm Chrome exited and no standalone browser script is still running before teardown.
      if (!(await waitForBrowserExit(name))) return { reason: "external" };
    }
    return activity;
  } catch (err) {
    const detail = err instanceof Error ? err.message.split("\n")[0] : String(err);
    console.warn(`[browser-upgrades] Probe failed for ${id}: ${detail}`);
    return { reason: "unknown" };
  }
}

type Job = Pick<BrowserUpgradeRow, "target" | "status" | "error" | "wait"> & {
  automatic?: boolean;
  force?: boolean;
  observedAt?: number;
  lastBusy?: number;
};

export function browserWait(activity: Activity, observedAt: number, now = Date.now()) {
  if (activity.reason) return reasons[activity.reason] || reasons.unknown;
  if (activity.absent) return;
  if (!Number.isFinite(activity.last)) return reasons.unknown;
  // Older daemons can have open tabs with no retained command history.
  const last = activity.last || (activity.tabs ? observedAt : 0);
  const seconds = Math.ceil((last + idleMs - now) / 1000);
  if (seconds > 0) return `Waiting for 5 minutes of browser inactivity (about ${seconds}s left).`;
}

type Agent = { id: string; name: string; runtime: string };

async function availableImage() {
  const [image, protocol] = await inspect("image", DEFAULT_DOCKER_IMAGE,
    '{{.Id}}|{{index .Config.Labels "bnk.browser_protocol"}}');
  if (!image || Number(protocol) !== browserProtocol) throw Error("No compatible browser image on the VM");
  return image;
}

const pausedOnFailure = "Paused after another agent failed to upgrade. Retry or dismiss the failure to continue.";

// The inspector and bulk action share one queue. Only one rebuild runs at a time.
export class BrowserUpgrades {
  private jobs = new Map<string, Job>();
  private busy = false;
  private inspect: typeof browserCompatibility;
  private probe: typeof probeBrowser;

  private file?: string;
  private lastImage: string | null = null;
  private image: typeof availableImage;
  private scanning = false;

  constructor(file?: string, inspect = browserCompatibility, probe = probeBrowser, image = availableImage) {
    this.file = file;
    this.image = image;
    if (file) {
      try {
        const state = readJson(file, { jobs: [] as [string, Job][], lastImage: null as string | null });
        this.jobs = new Map(state.jobs);
        this.lastImage = typeof state.lastImage === "string" ? state.lastImage : null;
        for (const job of this.jobs.values()) {
          if (job.status === "upgrading") {
            job.status = "failed";
            job.error = "Server restarted during upgrade. Check the container.";
          }
        }
      } catch {
        this.jobs.clear();
        this.lastImage = null;
        console.warn("Could not load browser upgrades. Automatic upgrades disabled.");
      }
    }
    this.inspect = inspect;
    this.probe = probe;
  }

  private save() {
    if (!this.file) return;
    writeJsonAtomic(this.file, { jobs: [...this.jobs], lastImage: this.lastImage });
  }

  get automatic() { return this.lastImage !== null; }

  async setAutomatic(enabled: boolean) {
    if (enabled === this.automatic) return;
    this.lastImage = enabled ? await this.image() : null;
    if (!enabled) {
      for (const [id, job] of this.jobs) {
        if (job.automatic && this.pending(id)) this.jobs.delete(id);
      }
    }
    this.save();
  }

  async discover(agents: Agent[]) {
    if (!this.automatic || this.scanning || this.busy || this.hasFailed()) return;
    this.scanning = true;
    const previous = this.lastImage;
    try {
      const target = await this.image();
      if (target === previous) return;
      const candidates: string[] = [];
      for (const { id, runtime } of agents) {
        if (runtime !== "docker") continue;
        const info = await this.inspect(id);
        if (!info.imageReady || info.target !== target) return;
        if (info.outdated && info.state === "running") candidates.push(id);
      }
      if (previous !== this.lastImage || this.hasFailed()) return;
      for (const id of candidates) {
        // A manual confirmation is specific to one image. Only automatic jobs follow a new tag.
        if (this.pending(id) && !this.jobs.get(id)?.automatic) continue;
        this.jobs.set(id, { target, status: "waiting", automatic: true });
      }
      this.lastImage = target;
      this.save();
    } finally {
      this.scanning = false;
    }
  }

  pending(id: string) {
    const status = this.jobs.get(id)?.status;
    return status === "waiting" || status === "browserBusy";
  }

  status(id: string) {
    return this.jobs.get(id)?.status;
  }

  error(id: string) {
    const job = this.jobs.get(id);
    return job?.status === "failed" ? job.error : undefined;
  }

  waitReason(id: string) {
    return this.pending(id) ? this.jobs.get(id)?.wait : undefined;
  }

  hasPending() {
    return [...this.jobs.keys()].some(id => this.pending(id));
  }

  hasFailed() {
    return [...this.jobs.values()].some(job => job.status === "failed");
  }

  active(id: string) {
    return this.jobs.get(id)?.status === "upgrading";
  }

  schedule(id: string, target: string) {
    this.scheduleAll([{ id, target }]);
  }

  scheduleAll(targets: { id: string; target: string }[]) {
    for (const { id, target } of targets) {
      if (!this.active(id) && !this.pending(id)) {
        const retry = this.jobs.get(id)?.status === "failed";
        this.jobs.set(id, { target, status: "waiting", ...(retry ? { force: true } : {}) });
      }
    }
    this.save();
  }

  cancel(id: string) {
    const status = this.jobs.get(id)?.status;
    if (status === "waiting" || status === "browserBusy" || status === "failed") {
      this.jobs.delete(id);
      this.save();
    }
  }

  clearJob(id: string) {
    if (!this.active(id) && this.jobs.delete(id)) this.save();
  }

  clear() {
    this.lastImage = null;
    this.jobs.clear();
    this.file = undefined;
  }

  async list(agents: Agent[]): Promise<BrowserUpgradeRow[]> {
    const rows: BrowserUpgradeRow[] = [];
    // Bound the number of Docker subprocesses even for large installations.
    for (const { id, name, runtime } of agents) {
      if (runtime !== "docker") continue;
      const info = await this.inspect(id);
      const job = this.jobs.get(id);
      const retryable = job?.status === "failed" && info.imageReady && info.state === "running";
      const eligible = !this.pending(id) && !this.active(id) && info.imageReady && info.state === "running" &&
        (info.outdated || retryable);
      if (job && (this.pending(id) || this.active(id) ||
          job.status === "failed" ||
          (job.target === info.target && info.image === job.target))) {
        rows.push({
          id,
          name,
          eligible,
          target: job.status === "failed" && info.imageReady ? info.target : job.target,
          status: job.status,
          error: job.error,
          wait: job.wait,
        });
      } else {
        const status = !info.imageReady ? "unavailable"
          : info.state === "missing" ? "missing"
          : info.state !== "running" ? "stopped"
          : info.outdated ? "available" : "current";
        rows.push({ id, name, target: info.target, status, eligible });
      }
    }
    return rows;
  }

  private pauseRemaining() {
    for (const [id, job] of this.jobs) {
      if (this.pending(id)) {
        job.status = "waiting";
        job.wait = pausedOnFailure;
      }
    }
  }

  async tick(busyReason: (id: string) => string | undefined, rebuild: (id: string, image: string) => Promise<void>) {
    if (this.busy || this.scanning) return;
    this.busy = true;
    let changed = false;
    try {
      if (this.hasFailed()) {
        this.pauseRemaining();
        return;
      }
      for (const [id, job] of this.jobs) {
        if (!this.pending(id)) continue;
        const wait = (reason: string, browser = false) => {
          job.status = browser ? "browserBusy" : "waiting";
          job.wait = reason;
        };
        const blocked = () => {
          if (this.jobs.get(id) !== job) return true;
          const reason = busyReason(id);
          if (reason) wait(reason);
          return !!reason;
        };
        try {
          if (blocked()) continue;
          const info = await this.inspect(id);
          if (this.jobs.get(id) !== job) continue;
          if (job.automatic && info.imageReady && info.target !== job.target) continue;
          if (!info.imageReady || info.target !== job.target || info.state === "missing") {
            throw Error("Image or container unavailable. Refresh and schedule again.");
          }
          if (info.state !== "running") {
            wait("Container is stopped. Start it or rebuild manually to upgrade.");
            continue;
          }
          if (!info.outdated && !job.force) {
            changed = true;
            delete job.wait;
            job.status = "updated";
            continue;
          }
          const activity = await this.probe(id, false, info.protocol);
          if (blocked()) continue;
          job.observedAt ??= Date.now();
          if (activity.reason === "download" || activity.reason === "command") job.lastBusy = Date.now();
          const reason = browserWait(activity, job.observedAt) ||
            (job.lastBusy && browserWait({ last: job.lastBusy }, job.observedAt));
          if (reason) {
            wait(reason, true);
            continue;
          }
          if (!activity.absent) {
            // Recheck all sessions immediately before graceful shutdown.
            const final = await this.probe(id, true, info.protocol);
            if (blocked()) continue;
            if (final.reason === "download" || final.reason === "command") job.lastBusy = Date.now();
            const changedActivity = browserWait(final, job.observedAt) ||
              (job.lastBusy && browserWait({ last: job.lastBusy }, job.observedAt)) ||
              (!final.absent && !final.closed ? reasons.unknown : undefined);
            if (changedActivity) {
              wait(changedActivity, true);
              continue;
            }
          }
          if (blocked()) continue;
          changed = true;
          delete job.wait;
          job.status = "upgrading";
          this.save();
          await rebuild(id, job.target);
          const result = await this.inspect(id);
          if (result.image !== job.target || result.protocol !== browserProtocol || result.state !== "running") {
            throw Error("Could not verify the upgraded container.");
          }
          delete job.force;
          job.status = "updated";
        } catch (err) {
          changed = true;
          delete job.wait;
          job.status = "failed";
          job.error = err instanceof Error ? err.message.split("\n")[0].slice(0, 160) : "Upgrade failed";
          this.pauseRemaining();
          // Stop on first failure so a bad image or package failure never cascades across agents.
          break;
        }
      }
    } finally {
      this.busy = false;
      if (changed) this.save();
    }
  }
}
