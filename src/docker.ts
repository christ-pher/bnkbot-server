import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import type { AgentPaths } from "./store.ts";

export const DEFAULT_DOCKER_IMAGE = process.env.BNK_DOCKER_IMAGE || "bnk-pi-agent";
const DEFAULT_MEMORY = process.env.BNK_DOCKER_MEMORY || "4g";
const DEFAULT_CPUS = process.env.BNK_DOCKER_CPUS || "4";
const DEFAULT_PIDS = process.env.BNK_DOCKER_PIDS_LIMIT || "1024";
const DEFAULT_SHM_SIZE = process.env.BNK_DOCKER_SHM_SIZE || "512m";

export type ContainerState = "running" | "stopped" | "missing";

export interface ContainerResourceStats {
  containerName: string;
  state: ContainerState;
  cpuPercent: number | null;
  cpuLimit: number | null;
  memUsageBytes: number | null;
  memLimitBytes: number | null;
  memPercent: number | null;
  shmSizeBytes: number | null;
  pids: number | null;
  pidsLimit: number | null;
  netRxBytes: number | null;
  netTxBytes: number | null;
  blockReadBytes: number | null;
  blockWriteBytes: number | null;
  startedAt: string | null;
  collectedAt: string;
}

const BYTE_UNITS: Record<string, number> = {
  b: 1,
  kb: 1e3,
  mb: 1e6,
  gb: 1e9,
  tb: 1e12,
  kib: 1024,
  mib: 1024 ** 2,
  gib: 1024 ** 3,
  tib: 1024 ** 4,
};

export function parseDockerByteSize(raw: string | undefined | null): number | null {
  if (!raw) return null;
  const m = /^\s*(\d+(?:\.\d+)?)\s*(b|kib|mib|gib|tib|kb|mb|gb|tb)?\s*$/i.exec(raw);
  if (!m) return null;
  const num = Number.parseFloat(m[1]);
  if (!Number.isFinite(num)) return null;
  const unit = (m[2] || "b").toLowerCase();
  const mult = BYTE_UNITS[unit];
  return mult ? Math.round(num * mult) : null;
}

function parseDockerPair(raw: string | undefined | null): [number | null, number | null] {
  if (!raw) return [null, null];
  const parts = raw.split(/\s*\/\s*/);
  if (parts.length !== 2) return [null, null];
  return [parseDockerByteSize(parts[0]), parseDockerByteSize(parts[1])];
}

function parseDockerPercent(raw: string | undefined | null): number | null {
  if (!raw) return null;
  const n = Number.parseFloat(raw.replace(/%/g, "").trim());
  return Number.isFinite(n) ? n : null;
}

function execFileAsync(cmd: string, args: string[], timeoutMs = 5000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { encoding: "utf8", timeout: timeoutMs }, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout);
    });
  });
}

export function getContainerName(agentId: string): string {
  const safe = agentId.toLowerCase().replace(/[^a-z0-9_.-]/g, "-").slice(0, 48);
  return `bnk-agent-${safe}`;
}

export function getGroupVolumeName(groupId: string): string {
  const safe = groupId.toLowerCase().replace(/[^a-z0-9_.-]/g, "-").slice(0, 48);
  return `bnk-group-${safe}`;
}

export function ensureGroupVolume(groupId: string): string {
  const vol = getGroupVolumeName(groupId);
  try {
    execFileSync("docker", ["volume", "inspect", vol], {
      stdio: ["ignore", "ignore", "ignore"],
      timeout: 5_000,
    });
    return vol;
  } catch {
    execFileSync(
      "docker",
      [
        "volume",
        "create",
        "--label",
        "bnk.managed=true",
        "--label",
        `bnk.group=${groupId}`,
        vol,
      ],
      {
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 10_000,
      }
    );
    return vol;
  }
}

export function removeGroupVolume(groupId: string): void {
  const vol = getGroupVolumeName(groupId);
  try {
    execFileSync("docker", ["volume", "rm", "-f", vol], {
      stdio: ["ignore", "ignore", "ignore"],
      timeout: 10_000,
    });
  } catch {
    // Volume already absent or Docker unavailable.
  }
}

function getContainerGroupLabel(name: string): string | null {
  try {
    return execFileSync(
      "docker",
      ["inspect", "-f", '{{index .Config.Labels "bnk.groups"}}', name],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 3000,
      }
    ).trim();
  } catch {
    return null;
  }
}

function isValidTimeZone(tz: string): boolean {
  if (!tz) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve the host VM's live IANA timezone (e.g. "America/New_York").
 * Checks explicit env overrides first, then reads /etc/localtime & /etc/timezone directly
 * so changes via `timedatectl` take effect even when Bun/systemd starts without TZ set.
 */
export function detectHostTimezone(opts?: {
  preferred?: string;
  env?: NodeJS.ProcessEnv;
  localtimePath?: string;
  timezoneFilePath?: string;
}): string {
  const preferred = opts?.preferred?.trim().replace(/^:/, "");
  if (preferred && isValidTimeZone(preferred)) return preferred;

  const env = opts?.env ?? process.env;
  for (const raw of [env.BNK_TIMEZONE, env.TZ]) {
    const candidate = raw?.trim().replace(/^:/, "");
    if (candidate && isValidTimeZone(candidate)) return candidate;
  }

  const localtimePath = opts?.localtimePath ?? "/etc/localtime";
  try {
    const resolved = fs.realpathSync(localtimePath);
    const marker = "/zoneinfo/";
    const idx = resolved.indexOf(marker);
    if (idx !== -1) {
      const candidate = resolved
        .slice(idx + marker.length)
        .replace(/^(?:posix|right)\//, "")
        .trim();
      if (isValidTimeZone(candidate)) return candidate;
    }
  } catch {
    // /etc/localtime missing or not a zoneinfo symlink
  }

  const timezoneFilePath = opts?.timezoneFilePath ?? "/etc/timezone";
  try {
    const candidate = fs.readFileSync(timezoneFilePath, "utf8").trim();
    if (isValidTimeZone(candidate)) return candidate;
  } catch {
    // /etc/timezone absent
  }

  const intlTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return intlTz && isValidTimeZone(intlTz) ? intlTz : "UTC";
}

function getContainerTimezoneLabel(name: string): string | null {
  try {
    return execFileSync(
      "docker",
      ["inspect", "-f", '{{index .Config.Labels "bnk.tz"}}', name],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 3000,
      }
    ).trim();
  } catch {
    return null;
  }
}

function getContainerHasInit(name: string): boolean | null {
  try {
    const out = execFileSync("docker", ["inspect", "-f", "{{.HostConfig.Init}}", name], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3000,
    }).trim();
    return out === "true";
  } catch {
    return null;
  }
}

export function getDockerStatus(image = DEFAULT_DOCKER_IMAGE): {
  available: boolean;
  imageReady: boolean;
  image: string;
} {
  try {
    execFileSync("docker", ["info", "--format", "{{.ServerVersion}}"], {
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3000,
    });
  } catch {
    return { available: false, imageReady: false, image };
  }

  try {
    execFileSync("docker", ["image", "inspect", image], {
      stdio: ["ignore", "ignore", "ignore"],
      timeout: 3000,
    });
    return { available: true, imageReady: true, image };
  } catch {
    return { available: true, imageReady: false, image };
  }
}

export function getContainerState(agentId: string): ContainerState {
  const name = getContainerName(agentId);
  try {
    const out = execFileSync("docker", ["inspect", "-f", "{{.State.Status}}", name], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3000,
    }).trim();
    return out === "running" ? "running" : "stopped";
  } catch {
    return "missing";
  }
}

export async function getContainerResources(agentId: string): Promise<ContainerResourceStats> {
  const containerName = getContainerName(agentId);
  const collectedAt = new Date().toISOString();
  const base: ContainerResourceStats = {
    containerName,
    state: "missing",
    cpuPercent: null,
    cpuLimit: null,
    memUsageBytes: null,
    memLimitBytes: null,
    memPercent: null,
    shmSizeBytes: null,
    pids: null,
    pidsLimit: null,
    netRxBytes: null,
    netTxBytes: null,
    blockReadBytes: null,
    blockWriteBytes: null,
    startedAt: null,
    collectedAt,
  };

  let inspectOut: string;
  try {
    inspectOut = (
      await execFileAsync(
        "docker",
        [
          "inspect",
          "-f",
          "{{.State.Status}}\t{{.HostConfig.Memory}}\t{{.HostConfig.NanoCpus}}\t{{.HostConfig.ShmSize}}\t{{.HostConfig.PidsLimit}}\t{{.State.StartedAt}}",
          containerName,
        ],
        4000
      )
    ).trim();
  } catch {
    return base;
  }

  const [statusRaw, memRaw, nanoCpusRaw, shmRaw, pidsLimitRaw, startedAtRaw] = inspectOut.split("\t");
  const state: ContainerState = statusRaw === "running" ? "running" : "stopped";
  const memLimNum = Number(memRaw);
  const nanoCpusNum = Number(nanoCpusRaw);
  const shmNum = Number(shmRaw);
  const pidsLimNum = Number(pidsLimitRaw);

  base.state = state;
  base.memLimitBytes = Number.isFinite(memLimNum) && memLimNum > 0 ? memLimNum : null;
  base.cpuLimit = Number.isFinite(nanoCpusNum) && nanoCpusNum > 0 ? nanoCpusNum / 1e9 : null;
  base.shmSizeBytes = Number.isFinite(shmNum) && shmNum > 0 ? shmNum : null;
  base.pidsLimit = Number.isFinite(pidsLimNum) && pidsLimNum > 0 ? pidsLimNum : null;
  base.startedAt = startedAtRaw && !startedAtRaw.startsWith("0001-") ? startedAtRaw : null;

  if (state !== "running") return base;

  try {
    const statsOut = (
      await execFileAsync("docker", ["stats", "--no-stream", "--format", "{{json .}}", containerName], 6000)
    ).trim();
    const firstLine = statsOut.split(/\r?\n/).find((l) => l.trim().startsWith("{"));
    if (!firstLine) return base;
    const raw = JSON.parse(firstLine) as {
      CPUPerc?: string;
      MemUsage?: string;
      MemPerc?: string;
      NetIO?: string;
      BlockIO?: string;
      PIDs?: string;
    };
    const [memUsage, statsMemLimit] = parseDockerPair(raw.MemUsage);
    const [netRx, netTx] = parseDockerPair(raw.NetIO);
    const [blockRead, blockWrite] = parseDockerPair(raw.BlockIO);
    const pidsParsed = raw.PIDs ? Number.parseInt(raw.PIDs, 10) : Number.NaN;

    base.cpuPercent = parseDockerPercent(raw.CPUPerc);
    base.memUsageBytes = memUsage;
    base.memLimitBytes = base.memLimitBytes ?? statsMemLimit;
    base.memPercent =
      parseDockerPercent(raw.MemPerc) ??
      (base.memUsageBytes !== null && base.memLimitBytes
        ? Number(((base.memUsageBytes / base.memLimitBytes) * 100).toFixed(2))
        : null);
    base.pids = Number.isFinite(pidsParsed) ? pidsParsed : null;
    base.netRxBytes = netRx;
    base.netTxBytes = netTx;
    base.blockReadBytes = blockRead;
    base.blockWriteBytes = blockWrite;
    base.collectedAt = new Date().toISOString();
  } catch {
    // Container stopped or stats timed out; return inspect metadata cleanly.
  }
  return base;
}

export function ensureContainerRunning(
  agentId: string,
  paths: AgentPaths,
  image = DEFAULT_DOCKER_IMAGE,
  groupIds: string[] = [],
  preferredTimezone?: string
): string {
  const name = getContainerName(agentId);
  const state = getContainerState(agentId);
  const sortedGroups = [...new Set(groupIds)].sort();
  const desiredLabel = sortedGroups.join(",");
  const effectiveTz = detectHostTimezone({ preferred: preferredTimezone });
  const browserTz =
    process.env.BNK_BROWSER_TIMEZONE && isValidTimeZone(process.env.BNK_BROWSER_TIMEZONE.trim())
      ? process.env.BNK_BROWSER_TIMEZONE.trim()
      : effectiveTz;

  if (state !== "missing") {
    const existingLabel = getContainerGroupLabel(name);
    const existingTz = getContainerTimezoneLabel(name);
    const hasInit = getContainerHasInit(name);
    if (
      (existingLabel !== null && existingLabel !== desiredLabel) ||
      (existingTz !== null && existingTz !== effectiveTz) ||
      hasInit === false
    ) {
      // Group memberships changed, timezone changed, or legacy container lacks --init:
      // recreate cleanly. Private /workspace, /pi-agent, /pi-sessions, and crontab persist.
      removeContainer(agentId);
    } else if (state === "running") {
      return name;
    } else if (state === "stopped") {
      execFileSync("docker", ["start", name], {
        stdio: ["ignore", "ignore", "pipe"],
        timeout: 15_000,
      });
      return name;
    }
  }

  const volumeArgs: string[] = [];
  for (const gid of sortedGroups) {
    const vol = ensureGroupVolume(gid);
    volumeArgs.push("-v", `${vol}:/groups/${gid}`);
  }

  execFileSync(
    "docker",
    [
      "run",
      "-d",
      "--init",
      "--name",
      name,
      "--restart",
      "unless-stopped",
      "--hostname",
      agentId.slice(0, 40),
      "--memory",
      DEFAULT_MEMORY,
      "--cpus",
      DEFAULT_CPUS,
      "--pids-limit",
      DEFAULT_PIDS,
      "--shm-size",
      DEFAULT_SHM_SIZE,
      "--ulimit",
      "core=0",
      "--log-opt",
      "max-size=10m",
      "--log-opt",
      "max-file=2",
      "--security-opt",
      "no-new-privileges:true",
      "--add-host",
      "host.docker.internal:host-gateway",
      // Match app profile / host VM timezone across shell, Node/Pi, cron, and Chrome.
      "-e",
      `TZ=${effectiveTz}`,
      "-e",
      `BNK_BROWSER_TIMEZONE=${browserTz}`,
      "-v",
      `${paths.workspace}:/workspace`,
      "-v",
      `${paths.agentDir}:/pi-agent`,
      "-v",
      `${paths.sessionsDir}:/pi-sessions`,
      ...volumeArgs,
      "--label",
      "bnk.managed=true",
      "--label",
      `bnk.agent=${agentId}`,
      "--label",
      `bnk.groups=${desiredLabel}`,
      "--label",
      `bnk.tz=${effectiveTz}`,
      image,
    ],
    {
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 30_000,
    }
  );
  return name;
}

export function restartContainer(agentId: string): boolean {
  const name = getContainerName(agentId);
  if (getContainerState(agentId) === "missing") return false;
  execFileSync("docker", ["restart", "-t", "5", name], {
    stdio: ["ignore", "ignore", "pipe"],
    timeout: 25_000,
  });
  return true;
}

export function removeContainer(agentId: string): void {
  const name = getContainerName(agentId);
  try {
    execFileSync("docker", ["rm", "-f", name], {
      stdio: ["ignore", "ignore", "ignore"],
      timeout: 15_000,
    });
  } catch {
    // Container already absent or Docker unavailable.
  }
}
