import { execFileSync } from "node:child_process";
import fs from "node:fs";
import type { AgentPaths } from "./store.ts";

export const DEFAULT_DOCKER_IMAGE = process.env.BNK_DOCKER_IMAGE || "bnk-pi-agent";
const DEFAULT_MEMORY = process.env.BNK_DOCKER_MEMORY || "2g";
const DEFAULT_CPUS = process.env.BNK_DOCKER_CPUS || "2";
const DEFAULT_PIDS = process.env.BNK_DOCKER_PIDS_LIMIT || "1024";

export type ContainerState = "running" | "stopped" | "missing";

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
  env?: NodeJS.ProcessEnv;
  localtimePath?: string;
  timezoneFilePath?: string;
}): string {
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

export function ensureContainerRunning(
  agentId: string,
  paths: AgentPaths,
  image = DEFAULT_DOCKER_IMAGE,
  groupIds: string[] = []
): string {
  const name = getContainerName(agentId);
  const state = getContainerState(agentId);
  const sortedGroups = [...new Set(groupIds)].sort();
  const desiredLabel = sortedGroups.join(",");
  const hostTz = detectHostTimezone();
  const browserTz =
    process.env.BNK_BROWSER_TIMEZONE && isValidTimeZone(process.env.BNK_BROWSER_TIMEZONE.trim())
      ? process.env.BNK_BROWSER_TIMEZONE.trim()
      : hostTz;

  if (state !== "missing") {
    const existingLabel = getContainerGroupLabel(name);
    const existingTz = getContainerTimezoneLabel(name);
    const hasInit = getContainerHasInit(name);
    if (
      (existingLabel !== null && existingLabel !== desiredLabel) ||
      (existingTz !== null && existingTz !== hostTz) ||
      hasInit === false
    ) {
      // Group memberships changed, VM timezone changed, or legacy container lacks --init:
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
  const tzMountArgs: string[] = [];
  if (fs.existsSync("/etc/localtime")) {
    tzMountArgs.push("-v", "/etc/localtime:/etc/localtime:ro");
  }
  if (fs.existsSync("/etc/timezone")) {
    tzMountArgs.push("-v", "/etc/timezone:/etc/timezone:ro");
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
      "256m",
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
      // Match the host VM's timezone across shell, Node/Pi, cron, and Chrome.
      "-e",
      `TZ=${hostTz}`,
      "-e",
      `BNK_BROWSER_TIMEZONE=${browserTz}`,
      ...tzMountArgs,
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
      `bnk.tz=${hostTz}`,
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
