import { execFileSync } from "node:child_process";
import type { AgentPaths } from "./store.ts";

export const DEFAULT_DOCKER_IMAGE = process.env.BNK_DOCKER_IMAGE || "bnk-pi-agent";
const DEFAULT_MEMORY = process.env.BNK_DOCKER_MEMORY || "2g";
const DEFAULT_CPUS = process.env.BNK_DOCKER_CPUS || "2";
const DEFAULT_PIDS = process.env.BNK_DOCKER_PIDS_LIMIT || "256";

export type ContainerState = "running" | "stopped" | "missing";

export function getContainerName(agentId: string): string {
  const safe = agentId.toLowerCase().replace(/[^a-z0-9_.-]/g, "-").slice(0, 48);
  return `bnk-agent-${safe}`;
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
  image = DEFAULT_DOCKER_IMAGE
): string {
  const name = getContainerName(agentId);
  const state = getContainerState(agentId);

  if (state === "running") return name;

  if (state === "stopped") {
    execFileSync("docker", ["start", name], {
      stdio: ["ignore", "ignore", "pipe"],
      timeout: 15_000,
    });
    return name;
  }

  execFileSync(
    "docker",
    [
      "run",
      "-d",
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
      "--add-host",
      "host.docker.internal:host-gateway",
      "-v",
      `${paths.workspace}:/workspace`,
      "-v",
      `${paths.agentDir}:/pi-agent`,
      "-v",
      `${paths.sessionsDir}:/pi-sessions`,
      "--label",
      "bnk.managed=true",
      "--label",
      `bnk.agent=${agentId}`,
      image,
    ],
    {
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 30_000,
    }
  );
  return name;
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
