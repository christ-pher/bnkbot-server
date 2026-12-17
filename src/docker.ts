import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { AgentPaths } from "./store.ts";

export const DEFAULT_DOCKER_IMAGE = process.env.BNK_DOCKER_IMAGE || "bnk-pi-agent";
export const ISOLATED_LOOPBACK_PORT = 18787;
export const ISOLATED_CONTAINER_SOCKET_DIR = "/run/bnk";
export const ISOLATED_CONTAINER_SOCKET_PATH = `${ISOLATED_CONTAINER_SOCKET_DIR}/bnk-internal.sock`;
export const ISOLATED_BRIDGE_SCRIPT = `${ISOLATED_CONTAINER_SOCKET_DIR}/bnk-sock-bridge.mjs`;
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
  storageBytes: number | null;
  workspaceBytes: number | null;
  containerRwBytes: number | null;
  startedAt: string | null;
  collectedAt: string;
}

const STORAGE_CACHE_TTL_MS = 15_000;
const RESOURCE_FRESH_TTL_MS = 4_000;
const RESOURCE_SWR_TTL_MS = 60_000;
const storageCache = new Map<
  string,
  { at: number; storageBytes: number | null; workspaceBytes: number | null; containerRwBytes: number | null }
>();
const resourceCache = new Map<string, { at: number; stats: ContainerResourceStats }>();
const resourceInFlight = new Map<string, Promise<ContainerResourceStats>>();

export function parseDuBytesOutput(raw: string): number | null {
  let total = 0;
  let matched = 0;
  for (const line of raw.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+\S/.exec(line);
    if (m) {
      total += Number(m[1]);
      matched += 1;
    }
  }
  return matched > 0 && Number.isFinite(total) ? total : null;
}

async function getContainerStorageUsage(
  containerName: string,
  running: boolean
): Promise<{ storageBytes: number | null; workspaceBytes: number | null; containerRwBytes: number | null }> {
  const now = Date.now();
  const cached = storageCache.get(containerName);
  if (cached && now - cached.at < STORAGE_CACHE_TTL_MS) {
    return {
      storageBytes: cached.storageBytes,
      workspaceBytes: cached.workspaceBytes,
      containerRwBytes: cached.containerRwBytes,
    };
  }

  const [rwRes, wsRes] = await Promise.all([
    execFileAsync("docker", ["inspect", "-s", "-f", "{{.SizeRw}}", containerName], 4000).catch(() => ""),
    running
      ? execFileAsync(
          "docker",
          ["exec", containerName, "du", "-sb", "/workspace", "/pi-agent", "/pi-sessions"],
          4000
        ).catch(() => "")
      : Promise.resolve(""),
  ]);

  const rwNum = Number(rwRes.trim());
  const containerRwBytes = Number.isFinite(rwNum) && rwNum >= 0 && rwRes.trim() !== "" ? rwNum : null;
  const workspaceBytes = wsRes ? parseDuBytesOutput(wsRes) : null;
  const storageBytes =
    containerRwBytes !== null || workspaceBytes !== null
      ? (containerRwBytes ?? 0) + (workspaceBytes ?? 0)
      : null;

  const entry = { at: now, storageBytes, workspaceBytes, containerRwBytes };
  storageCache.set(containerName, entry);
  return { storageBytes, workspaceBytes, containerRwBytes };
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

function getContainerNetworkLabel(name: string): string | null {
  try {
    return execFileSync(
      "docker",
      ["inspect", "-f", '{{index .Config.Labels "bnk.net"}}', name],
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

export interface ContainerRunOptions {
  networkIsolated?: boolean;
  internalSocketDir?: string;
}

/**
 * Tiny loopback TCP -> host Unix socket bridge run inside `--network none` containers so
 * Pi and bnk-bridge can reach the auth-gated local bnk-agentd inference/control endpoints
 * without giving the container any network interface, DNS, LAN, or internet route.
 */
export function writeIsolatedSocketBridge(targetDir: string): string {
  fs.mkdirSync(targetDir, { recursive: true });
  const scriptPath = path.join(targetDir, "bnk-sock-bridge.mjs");
  const source = `import net from "node:net";

const PORT = ${ISOLATED_LOOPBACK_PORT};
const SOCKET_PATH = ${JSON.stringify(ISOLATED_CONTAINER_SOCKET_PATH)};

const server = net.createServer((client) => {
  const upstream = net.createConnection(SOCKET_PATH);
  client.pipe(upstream);
  upstream.pipe(client);
  const cleanup = () => {
    client.destroy();
    upstream.destroy();
  };
  client.on("error", cleanup);
  upstream.on("error", cleanup);
  client.on("close", () => upstream.destroy());
  upstream.on("close", () => client.destroy());
});

server.on("error", (err) => {
  console.error("bnk-sock-bridge error:", err.message);
  process.exit(1);
});

server.listen(PORT, "127.0.0.1");

const shutdown = () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
`;
  fs.writeFileSync(scriptPath, source, { encoding: "utf8", mode: 0o644 });
  return scriptPath;
}

export function buildContainerRunArgs(opts: {
  agentId: string;
  name: string;
  paths: AgentPaths;
  image: string;
  sortedGroups: string[];
  volumeArgs: string[];
  effectiveTz: string;
  browserTz: string;
  networkIsolated?: boolean;
  internalSocketDir?: string;
}): string[] {
  const isolated = Boolean(opts.networkIsolated);
  const desiredLabel = opts.sortedGroups.join(",");
  const networkArgs = isolated
    ? [
        "--network",
        "none",
        "-e",
        "BNK_NETWORK_ISOLATED=1",
        ...(opts.internalSocketDir
          ? ["-v", `${opts.internalSocketDir}:${ISOLATED_CONTAINER_SOCKET_DIR}:ro`]
          : []),
      ]
    : ["--add-host", "host.docker.internal:host-gateway"];

  const cmdArgs = isolated ? ["node", ISOLATED_BRIDGE_SCRIPT] : [];

  return [
    "run",
    "-d",
    "--init",
    "--name",
    opts.name,
    "--restart",
    "unless-stopped",
    "--hostname",
    opts.agentId.slice(0, 40),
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
    ...networkArgs,
    // Match app profile / host VM timezone across shell, Node/Pi, cron, and Chrome.
    "-e",
    `TZ=${opts.effectiveTz}`,
    "-e",
    `BNK_BROWSER_TIMEZONE=${opts.browserTz}`,
    "-v",
    `${opts.paths.workspace}:/workspace`,
    "-v",
    `${opts.paths.agentDir}:/pi-agent`,
    "-v",
    `${opts.paths.sessionsDir}:/pi-sessions`,
    ...opts.volumeArgs,
    "--label",
    "bnk.managed=true",
    "--label",
    `bnk.agent=${opts.agentId}`,
    "--label",
    `bnk.groups=${desiredLabel}`,
    "--label",
    `bnk.tz=${opts.effectiveTz}`,
    "--label",
    `bnk.net=${isolated ? "none" : "default"}`,
    opts.image,
    ...cmdArgs,
  ];
}

export function getDockerStatus(image = DEFAULT_DOCKER_IMAGE): {
  available: boolean;
  imageReady: boolean;
  browserProtocol?:number;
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
    const protocol=execFileSync("docker", ["image", "inspect", "--format", '{{index .Config.Labels "bnk.browser_protocol"}}',image], {
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3000,
    });
    return { available: true, imageReady: true, image, browserProtocol:Number(protocol.toString().trim())||0 };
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

async function collectContainerResources(agentId: string): Promise<ContainerResourceStats> {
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
    storageBytes: null,
    workspaceBytes: null,
    containerRwBytes: null,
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
    const [statsOut, storage] = await Promise.all([
      execFileAsync("docker", ["stats", "--no-stream", "--format", "{{json .}}", containerName], 6000),
      getContainerStorageUsage(containerName, true),
    ]);
    base.storageBytes = storage.storageBytes;
    base.workspaceBytes = storage.workspaceBytes;
    base.containerRwBytes = storage.containerRwBytes;
    const firstLine = statsOut
      .trim()
      .split(/\r?\n/)
      .find((l) => l.trim().startsWith("{"));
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

export async function getContainerResources(
  agentId: string,
  opts?: { fresh?: boolean }
): Promise<ContainerResourceStats> {
  const containerName = getContainerName(agentId);
  const now = Date.now();
  const cached = resourceCache.get(containerName);

  const refresh = () => {
    let pending = resourceInFlight.get(containerName);
    if (!pending) {
      pending = collectContainerResources(agentId)
        .then((stats) => {
          resourceCache.set(containerName, { at: Date.now(), stats });
          return stats;
        })
        .finally(() => {
          resourceInFlight.delete(containerName);
        });
      resourceInFlight.set(containerName, pending);
    }
    return pending;
  };

  if (!opts?.fresh && cached) {
    const age = now - cached.at;
    if (age < RESOURCE_FRESH_TTL_MS) {
      return cached.stats;
    }
    if (age < RESOURCE_SWR_TTL_MS) {
      void refresh();
      return cached.stats;
    }
  }

  return refresh();
}

export function containerNeedsRecreate(
  agentId: string,
  groupIds: string[] = [],
  preferredTimezone?: string,
  opts?: ContainerRunOptions
): boolean {
  const state = getContainerState(agentId);
  if (state === "missing") return false;
  const name = getContainerName(agentId);
  const desiredLabel = [...new Set(groupIds)].sort().join(",");
  const effectiveTz = detectHostTimezone({ preferred: preferredTimezone });
  const desiredNet = opts?.networkIsolated ? "none" : "default";
  const existingLabel = getContainerGroupLabel(name);
  const existingTz = getContainerTimezoneLabel(name);
  const existingNet = getContainerNetworkLabel(name);
  const hasInit = getContainerHasInit(name);
  const netMismatch =
    existingNet !== null &&
    ((existingNet === "" && desiredNet === "none") || (existingNet !== "" && existingNet !== desiredNet));
  return (
    (existingLabel !== null && existingLabel !== desiredLabel) ||
    (existingTz !== null && existingTz !== effectiveTz) ||
    netMismatch ||
    hasInit === false
  );
}

export function ensureContainerRunning(
  agentId: string,
  paths: AgentPaths,
  image = DEFAULT_DOCKER_IMAGE,
  groupIds: string[] = [],
  preferredTimezone?: string,
  opts?: ContainerRunOptions
): string {
  const name = getContainerName(agentId);
  const state = getContainerState(agentId);
  const sortedGroups = [...new Set(groupIds)].sort();
  const desiredLabel = sortedGroups.join(",");
  const effectiveTz = detectHostTimezone({ preferred: preferredTimezone });
  const desiredNet = opts?.networkIsolated ? "none" : "default";
  const browserTz =
    process.env.BNK_BROWSER_TIMEZONE && isValidTimeZone(process.env.BNK_BROWSER_TIMEZONE.trim())
      ? process.env.BNK_BROWSER_TIMEZONE.trim()
      : effectiveTz;

  if (opts?.networkIsolated && opts.internalSocketDir) {
    writeIsolatedSocketBridge(opts.internalSocketDir);
  }

  if (state !== "missing") {
    const existingLabel = getContainerGroupLabel(name);
    const existingTz = getContainerTimezoneLabel(name);
    const existingNet = getContainerNetworkLabel(name);
    const hasInit = getContainerHasInit(name);
    const netMismatch =
      existingNet !== null &&
      ((existingNet === "" && desiredNet === "none") || (existingNet !== "" && existingNet !== desiredNet));
    if (
      (existingLabel !== null && existingLabel !== desiredLabel) ||
      (existingTz !== null && existingTz !== effectiveTz) ||
      netMismatch ||
      hasInit === false
    ) {
      // Group memberships, timezone, network isolation, or legacy --init changed:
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

  const runArgs = buildContainerRunArgs({
    agentId,
    name,
    paths,
    image,
    sortedGroups,
    volumeArgs,
    effectiveTz,
    browserTz,
    networkIsolated: opts?.networkIsolated,
    internalSocketDir: opts?.internalSocketDir,
  });

  execFileSync("docker", runArgs, {
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 30_000,
  });
  return name;
}

export function restartContainer(agentId: string): boolean {
  const name = getContainerName(agentId);
  resourceCache.delete(name);
  storageCache.delete(name);
  if (getContainerState(agentId) === "missing") return false;
  execFileSync("docker", ["restart", "-t", "5", name], {
    stdio: ["ignore", "ignore", "pipe"],
    timeout: 25_000,
  });
  return true;
}

export function removeContainer(agentId: string): void {
  const name = getContainerName(agentId);
  resourceCache.delete(name);
  storageCache.delete(name);
  try {
    execFileSync("docker", ["rm", "-f", name], {
      stdio: ["ignore", "ignore", "ignore"],
      timeout: 15_000,
    });
  } catch {
    // Container already absent or Docker unavailable.
  }
}
