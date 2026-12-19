import { messagePage } from "./message-page.ts";
import {browserControl,browserCompatibility,BrowserUpgrades,browserProtocol} from "./browser-control.ts";
import type { BrowserControl } from "./contract.ts";
import {readJsonBody,sendJson} from "./http.ts";
import { publicSchedule, toggleScript } from "./container-cron.ts";
import {jobsApi} from "./jobs-api.ts";
import { Operations } from "./operations.ts";
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { fileURLToPath } from "node:url";
import { WebSocketServer, type WebSocket } from "ws";
import {
  BRAIN_SCHEMA_SUMMARY,
  deleteBrainRow,
  deleteWorkingStateByKey,
  getBrainStats,
  listWorkingState,
  recordEpisode,
  recordLesson,
  renderActiveWorkingState,
  runReadOnlyBrainSql,
  searchBrainFts,
  upsertEntity,
  upsertMemory,
  upsertWorkingState,
} from "./brain.ts";
import { matchesCron } from "./cron.ts";
import {
  detectHostTimezone,
  getContainerResources,
  getContainerState,
  getDockerStatus,
  getGroupVolumeName,
  getIsolatedNetworkGateway,
  removeGroupVolume,
  setContainerNetworkIsolation,
} from "./docker.ts";
import { GroupRuntimeManager } from "./group-runtime.ts";
import { PiRuntimeManager, resolvePiBinary } from "./pi-runtime.ts";
import { Store } from "./store.ts";
import type {
  AgentRuntimeMode,
  CredentialFieldSpec,
  FileAttachment,
  ImageAttachment,
  InferenceConfig,
  PendingCredentialRequest,
  PendingUiRequest,
  ServerEvent,
  ThinkingLevel,
} from "./types.ts";
import { CredentialVault, looksLikeOneTimeRequest, redactSecrets, type CredentialMeta } from "./vault.ts";
import { executeWebSearch, type WebSearchProvider } from "./web-search.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const MAX_PROXY_BODY_BYTES = 32 * 1024 * 1024; // 32 MB cap on /internal/v1 inference proxy

function safeSecretEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export interface BnkServerOptions {
  port?: number;
  host?: string;
  dataDir?: string;
  authToken?: string;
  enableCronLoop?: boolean;
  modelSyncIntervalMs?: number;
  defaultRuntime?: AgentRuntimeMode;
  pushRelayUrl?: string;
  pushRelayToken?: string;
  updateScriptPath?: string;
  getIsolatedGateway?: () => string | null;
  bnkBrowseBin?: string;
}

interface ServerUpdateStatus {
  running: boolean;
  mode: string;
  startedAt: string;
  finishedAt?: string;
  ok?: boolean;
  exitCode?: number | null;
  pid?: number;
}

function getNetworkAddresses(): { lan: string[]; tailscale: string[] } {
  const lan: string[] = [];
  const tailscale: string[] = [];
  const ifaces = os.networkInterfaces();
  for (const [name, list] of Object.entries(ifaces)) {
    for (const addr of list || []) {
      if (addr.family !== "IPv4" || addr.internal) continue;
      if (name.startsWith("tailscale") || addr.address.startsWith("100.")) {
        tailscale.push(addr.address);
      } else if (!name.startsWith("docker") && !name.startsWith("br-")) {
        lan.push(addr.address);
      }
    }
  }
  return { lan, tailscale };
}

let cachedDockerPiVersion: string | null = null;

function getPiVersion(): string {
  try {
    return execFileSync(resolvePiBinary(), ["--version"], { encoding: "utf8", timeout: 4000 }).trim();
  } catch {
    if (cachedDockerPiVersion) return cachedDockerPiVersion;
    const docker = getDockerStatus();
    if (docker.available && docker.imageReady) {
      try {
        const ver = execFileSync(
          "docker",
          ["run", "--rm", "--entrypoint", "pi", docker.image, "--version"],
          { encoding: "utf8", timeout: 8000 }
        ).trim();
        if (ver) {
          cachedDockerPiVersion = ver;
          return ver;
        }
      } catch {
        // fall through
      }
    }
    return "unavailable";
  }
}

const APNS_HEX_TOKEN_RE = /^[a-fA-F0-9]{64,200}$/;

interface PushSenderMeta {
  name: string;
  color: string;
  isGroup?: boolean;
  members?: Array<{ name: string; color: string }>;
  memberCount?: number;
}

async function sendPushNotifications(opts: {
  tokens: string[];
  title: string;
  body: string;
  data: Record<string, unknown>;
  sender?: PushSenderMeta;
  threadId?: string;
  relayUrl?: string;
  relayToken?: string;
  onUnregistered?: (token: string) => void;
}): Promise<{ delivered: number; failed: number; lastError?: string }> {
  const { tokens, title, body, data, sender, threadId, relayUrl, relayToken, onUnregistered } = opts;
  let delivered = 0;
  let failed = 0;
  let lastError: string | undefined;

  const cleanTitle = title.trim().slice(0, 120) || "BNKBot";
  const cleanBody = body.trim().slice(0, 220);

  // 1. Native Apple APNs hex tokens via hardened push relay (BNK_PUSH_RELAY_URL)
  const apnsTokens = tokens.filter((t) => APNS_HEX_TOKEN_RE.test(t));
  if (apnsTokens.length > 0 && relayUrl) {
    const endpoint = relayUrl.replace(/\/+$/, "").endsWith("/v1/push")
      ? relayUrl.replace(/\/+$/, "")
      : `${relayUrl.replace(/\/+$/, "")}/v1/push`;
    const headers: Record<string, string> = {
      "content-type": "application/json",
      ...(relayToken ? { authorization: `Bearer ${relayToken}` } : {}),
    };
    for (const deviceToken of apnsTokens) {
      try {
        const res = await fetch(endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify({
            deviceToken,
            title: cleanTitle,
            body: cleanBody,
            data,
            ...(sender ? { sender } : {}),
            ...(threadId ? { threadId } : {}),
          }),
          signal: AbortSignal.timeout(10_000),
        });
        if (res.ok) {
          delivered += 1;
        } else if (res.status === 410) {
          onUnregistered?.(deviceToken);
          failed += 1;
          lastError = "Device token unregistered by Apple APNs";
        } else {
          failed += 1;
          const errJson = (await res.json().catch(() => ({}))) as { error?: string; reason?: string };
          lastError = errJson.reason || errJson.error || `Relay HTTP ${res.status}`;
        }
      } catch (err) {
        failed += 1;
        lastError = err instanceof Error ? err.message : String(err);
      }
    }
  } else if (apnsTokens.length > 0 && !relayUrl) {
    lastError = "BNK_PUSH_RELAY_URL is not configured on this server yet.";
  }

  // 2. Legacy Expo Push tokens (backward compatibility)
  const expoTokens = tokens.filter(
    (t) => t.startsWith("ExponentPushToken[") || t.startsWith("ExpoPushToken[")
  );
  if (expoTokens.length > 0) {
    try {
      const res = await fetch("https://exp.host/--/api/v2/push/send", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(
          expoTokens.map((to) => ({
            to,
            sound: "default",
            title: cleanTitle,
            body: cleanBody.slice(0, 180),
            data,
          }))
        ),
        signal: AbortSignal.timeout(10_000),
      });
      if (res.ok) delivered += expoTokens.length;
      else failed += expoTokens.length;
    } catch {
      failed += expoTokens.length;
    }
  }

  return { delivered, failed, lastError };
}

export function createBnkServer(opts: BnkServerOptions = {}) {
  const host = opts.host ?? process.env.BNK_HOST ?? "0.0.0.0";
  const port = opts.port ?? Number.parseInt(process.env.BNK_PORT || "8787", 10);
  const dataDir = opts.dataDir ?? process.env.BNK_DATA_DIR ?? path.resolve(__dirname, "../data");
  const authToken = (opts.authToken ?? process.env.BNK_SERVER_TOKEN ?? "").trim();
  const proxySecret = (process.env.BNK_PROXY_SECRET || crypto.randomBytes(24).toString("hex")).trim();
  const pushRelayUrl = (opts.pushRelayUrl ?? process.env.BNK_PUSH_RELAY_URL ?? "").trim();
  const pushRelayToken = (opts.pushRelayToken ?? process.env.BNK_PUSH_RELAY_TOKEN ?? "").trim();
  const updateScriptPath = opts.updateScriptPath ?? path.resolve(__dirname, "../update.sh");
  const bnkBrowseBin = opts.bnkBrowseBin ?? "/usr/local/bin/bnk-browse";
  const updateStatusFile = path.join(dataDir, "update-status.json");
  const updateLogFile = path.join(dataDir, "update.log");

  function isPidAlive(pid?: number): boolean {
    if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  function readUpdateStatus(): ServerUpdateStatus | null {
    try {
      const parsed = JSON.parse(fs.readFileSync(updateStatusFile, "utf8")) as ServerUpdateStatus;
      if (parsed && parsed.running) {
        const ageMs = Date.now() - Date.parse(parsed.startedAt || "");
        const stale = (Number.isFinite(ageMs) && ageMs > 15 * 60_000) || (parsed.pid && !isPidAlive(parsed.pid));
        if (stale) {
          return {
            ...parsed,
            running: false,
            ok: false,
            exitCode: parsed.exitCode ?? null,
            finishedAt: parsed.finishedAt || new Date().toISOString(),
          };
        }
      }
      return parsed;
    } catch {
      return null;
    }
  }

  function readUpdateLogTail(): string {
    try {
      const stat = fs.statSync(updateLogFile);
      const maxBytes = 6144;
      const start = Math.max(0, stat.size - maxBytes);
      const len = stat.size - start;
      if (len <= 0) return "";
      const fd = fs.openSync(updateLogFile, "r");
      try {
        const buf = Buffer.alloc(len);
        fs.readSync(fd, buf, 0, len, start);
        let text = buf.toString("utf8");
        if (authToken) text = text.split(authToken).join("[REDACTED]");
        if (pushRelayToken) text = text.split(pushRelayToken).join("[REDACTED]");
        return text;
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return "";
    }
  }

  function startServerUpdate(reqOpts: { rebuildContainers?: boolean; rebuildImage?: boolean }): ServerUpdateStatus {
    if (!fs.existsSync(updateScriptPath)) {
      throw new Error("update.sh not found on server");
    }
    const existing = readUpdateStatus();
    if (existing?.running) {
      const err = new Error("An update is already in progress");
      (err as Error & { statusCode?: number }).statusCode = 409;
      throw err;
    }

    const flags: string[] = [];
    if (reqOpts.rebuildImage) flags.push("--rebuild-image");
    if (reqOpts.rebuildContainers) flags.push("--rebuild-containers");
    const mode = flags.length ? `bnkbot-update ${flags.join(" ")}` : "bnkbot-update";
    const startedAt = new Date().toISOString();

    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(updateLogFile, `==> Triggered ${mode} at ${startedAt}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    const initial: ServerUpdateStatus = { running: true, mode, startedAt };
    fs.writeFileSync(updateStatusFile, JSON.stringify(initial, null, 2) + "\n", {
      encoding: "utf8",
      mode: 0o600,
    });

    // Wrapper writes its own PID, executes update.sh, then atomically records final status.
    // All user-controlled values are strictly boolean-mapped flags; no user strings interpolated.
    const wrapper = [
      'UPDATE_SCRIPT="$1"; STATUS_FILE="$2"; LOG_FILE="$3"; MODE="$4"; STARTED="$5"; shift 5',
      'TMP_FILE="${STATUS_FILE}.tmp.$$"',
      'printf \'{"running":true,"mode":"%s","startedAt":"%s","pid":%d}\\n\' "$MODE" "$STARTED" "$$" > "$TMP_FILE" && chmod 600 "$TMP_FILE" && mv "$TMP_FILE" "$STATUS_FILE"',
      'set +e',
      'bash "$UPDATE_SCRIPT" "$@" >> "$LOG_FILE" 2>&1',
      'RC=$?',
      'FINISHED="$(date -u +%Y-%m-%dT%H:%M:%SZ)"',
      'OK="false"; [ "$RC" -eq 0 ] && OK="true"',
      'printf \'{"running":false,"mode":"%s","startedAt":"%s","finishedAt":"%s","ok":%s,"exitCode":%d}\\n\' "$MODE" "$STARTED" "$FINISHED" "$OK" "$RC" > "$TMP_FILE" && chmod 600 "$TMP_FILE" && mv "$TMP_FILE" "$STATUS_FILE"',
      'exit "$RC"',
    ].join("\n");

    const bashArgs = ["-c", wrapper, "bnk-updater", updateScriptPath, updateStatusFile, updateLogFile, mode, startedAt, ...flags];
    let useSystemdRun = false;
    if (process.env.INVOCATION_ID && process.platform === "linux") {
      try {
        execFileSync("systemd-run", ["--version"], { stdio: "ignore", timeout: 2000 });
        useSystemdRun = true;
      } catch {
        useSystemdRun = false;
      }
    }

    const child = useSystemdRun
      ? spawn(
          "systemd-run",
          ["--scope", "--quiet", "--unit", `bnkbot-update-${Date.now()}`, "bash", ...bashArgs],
          { detached: true, stdio: "ignore" }
        )
      : spawn("bash", bashArgs, { detached: true, stdio: "ignore" });
    child.unref();

    const withPid: ServerUpdateStatus = { ...initial, ...(child.pid ? { pid: child.pid } : {}) };
    return withPid;
  }

  let actualPort = port;
  const dockerInfo = getDockerStatus();
  if(dockerInfo.imageReady && dockerInfo.browserProtocol!==browserProtocol){
    console.warn("Browser controls require protocol "+browserProtocol+". Rebuild "+dockerInfo.image+" and schedule upgrades in the agent inspector.");
  }
  const defaultRuntime: AgentRuntimeMode =
    opts.defaultRuntime ?? (dockerInfo.available && dockerInfo.imageReady ? "docker" : "host");

  const resolveIsolatedGateway = opts.getIsolatedGateway ?? getIsolatedNetworkGateway;

  const getInternalUrl = (forDocker: boolean, networkIsolated?: boolean): string => {
    if (!forDocker) return `http://127.0.0.1:${actualPort}`;
    if (networkIsolated) {
      const gw = resolveIsolatedGateway();
      if (gw) return `http://${gw}:${actualPort}`;
    }
    return `http://host.docker.internal:${actualPort}`;
  };

  const store = new Store(dataDir, {
    defaultRuntime,
    getDockerInferenceProxy: (agent) => ({
      baseUrl: `${getInternalUrl(true, Boolean(agent.networkIsolated))}/internal/v1`,
      apiKey: proxySecret,
    }),
  });
  const operations = new Operations(path.join(dataDir,"activity.sqlite"));
  let activityError: string | undefined;
  function track(operation:()=>void){
    try { operation(); }
    catch { activityError="Run logging unavailable. Check storage and restart the daemon."; }
  }
  const vault = new CredentialVault(dataDir);
  const clients = new Set<WebSocket>();
  const runningCrons = new Set<string>();
  const runningTasks = new Set<string>();
  const wakeCooldowns = new Map<string, number>();
  const pendingCredRequests = new Map<
    string,
    {
      request: PendingCredentialRequest;
      resolve: (res: { cancelled: boolean; timedOut?: boolean; credential?: CredentialMeta }) => void;
      timer: NodeJS.Timeout;
    }
  >();

  const activePromptWaiters = new Map<string, number>();
  const pendingGroupPush = new Map<string, { agentName: string; text: string }>();
  const activeDelegationCounts = new Map<string, number>();
  const orchestratedGroupCreations = new Map<string, number[]>();
  const orchestratedAgentCreations = new Map<string, number[]>();
  const MAX_CONCURRENT_DELEGATIONS = 5;
  const MAX_GROUPS_PER_HOUR = 10;
  const MAX_AGENTS_CREATED_PER_HOUR = 5;
  const MAX_TOTAL_AGENTS = 25;
  const MAX_DELEGATE_MESSAGE_CHARS = 16_000;
  const VALID_THINKING_LEVELS = new Set<ThinkingLevel>([
    "off",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ]);
  const pendingServerUi = new Map<
    string,
    {
      request: PendingUiRequest;
      targetAgentId?: string;
      timer: NodeJS.Timeout;
      resolve: (outcome: { confirmed?: boolean; cancelled?: boolean; timedOut?: boolean }) => void;
    }
  >();
  const incPromptWaiter = (agentId: string) => {
    activePromptWaiters.set(agentId, (activePromptWaiters.get(agentId) || 0) + 1);
  };
  const decPromptWaiter = (agentId: string) => {
    const next = (activePromptWaiters.get(agentId) || 0) - 1;
    if (next <= 0) activePromptWaiters.delete(agentId);
    else activePromptWaiters.set(agentId, next);
  };

  const pushToDevices = async (
    title: string,
    body: string,
    data: Record<string, unknown>,
    sender?: PushSenderMeta,
    threadId?: string
  ) => {
    if (data.type !== "test" && typeof data.agentId === "string" && operations.muted(data.agentId)) {
      return { delivered: 0, failed: 0, lastError: undefined };
    }
    const res = await sendPushNotifications({
      tokens: store.getPushTokens(),
      title,
      body,
      data,
      sender,
      threadId,
      relayUrl: pushRelayUrl || undefined,
      relayToken: pushRelayToken || undefined,
      onUnregistered: (tok) => store.removePushToken(tok),
    });
    if (res.failed > 0 && res.delivered === 0 && res.lastError) {
      console.error(`[push] delivery failed (${title}): ${res.lastError}`);
    }
    return res;
  };

  const agentSenderMeta = (agentId?: string): PushSenderMeta | undefined => {
    if (!agentId) return undefined;
    const a = store.getAgent(agentId);
    if (!a) return undefined;
    return { name: a.name, color: a.color || "#0A84FF" };
  };

  const groupSenderMeta = (groupId: string, speakerId?: string): PushSenderMeta | undefined => {
    const g = store.getGroup(groupId);
    if (!g) return undefined;
    const allMembers = g.memberIds
      .map((mid) => store.getAgent(mid))
      .filter((a): a is NonNullable<typeof a> => Boolean(a));
    const ordered = speakerId
      ? [
          ...allMembers.filter((a) => a.id === speakerId),
          ...allMembers.filter((a) => a.id !== speakerId),
        ]
      : allMembers;
    const members = ordered
      .slice(0, 5)
      .map((a) => ({ name: a.name, color: a.color || "#0A84FF" }));
    return {
      name: g.name,
      color: g.color || "#5E5CE6",
      isGroup: true,
      members,
      memberCount: allMembers.length,
    };
  };

  const broadcast = (event: ServerEvent) => {
    track(()=>operations.observe(event,store));
    const serialized = JSON.stringify(event);
    for (const ws of clients) {
      if (ws.readyState === ws.OPEN) {
        ws.send(serialized);
      }
    }
    // Push once when a turn finishes: always for chat turns, and as a safety net for
    // long-running cron/task/wake turns whose promptAndWait waiter already timed out.
    // Never push for delegated sub-runs (only the orchestrator's own final reply pushes).
    if (
      event.type === "run_settled" &&
      !event.aborted &&
      event.source !== "delegate" &&
      event.finalText?.trim() &&
      (event.source === "chat" || !activePromptWaiters.has(event.agentId))
    ) {
      const agent = store.getAgent(event.agentId);
      void pushToDevices(
        agent?.name || "BNKBot",
        event.finalText.trim(),
        { agentId: event.agentId, type: event.source === "chat" ? "chat_reply" : `agent_${event.source || "reply"}` },
        agentSenderMeta(event.agentId),
        `agent:${event.agentId}`
      );
    } else if (
      event.type === "group_message_created" &&
      event.message.role === "assistant" &&
      event.message.source !== "cron" &&
      event.message.source !== "delegate" &&
      !groupRuntime.isGroupPushSuppressed(event.groupId) &&
      event.message.agentId &&
      event.message.text.trim()
    ) {
      pendingGroupPush.set(`${event.groupId}:${event.message.agentId}`, {
        agentName: event.message.agentName || "",
        text: event.message.text.trim(),
      });
    } else if (event.type === "group_turn_done" && event.settled) {
      const key = `${event.groupId}:${event.agentId}`;
      const pending = pendingGroupPush.get(key);
      pendingGroupPush.delete(key);
      if (!event.failed && pending) {
        const group = store.getGroup(event.groupId);
        const prefix = pending.agentName ? `${pending.agentName}: ` : "";
        void pushToDevices(
          group?.name || "Group Chat",
          `${prefix}${pending.text}`,
          { groupId: event.groupId, type: "group_reply" },
          groupSenderMeta(event.groupId, event.agentId),
          `group:${event.groupId}`
        );
      }
    } else if (event.type === "group_deleted") {
      const prefix = `${event.groupId}:`;
      for (const k of pendingGroupPush.keys()) {
        if (k.startsWith(prefix)) pendingGroupPush.delete(k);
      }
    } else if (event.type === "extension_ui_request") {
      const agent = store.getAgent(event.agentId);
      const body =
        [event.request.title, event.request.message]
          .map((s) => (typeof s === "string" ? s.trim() : ""))
          .filter(Boolean)
          .join(" — ") || "Tap to respond.";
      void pushToDevices(
        `${agent?.name || "BNKBot"} needs your input`,
        body,
        { agentId: event.agentId, requestId: event.request.id, type: "ui_request" },
        agentSenderMeta(event.agentId),
        `agent:${event.agentId}`
      );
    }
  };

  function mintAgentToken(agentId: string): string {
    const sig = crypto
      .createHmac("sha256", proxySecret)
      .update(`agent-token:${agentId}`)
      .digest("hex");
    return `bnk_ag_${agentId}.${sig}`;
  }

  function verifyAgentToken(raw: string): string | null {
    if (!raw.startsWith("bnk_ag_")) return null;
    const dot = raw.lastIndexOf(".");
    if (dot <= "bnk_ag_".length) return null;
    const candidateId = raw.slice("bnk_ag_".length, dot);
    if (!candidateId || !store.getAgent(candidateId)) return null;
    const expected = mintAgentToken(candidateId);
    return safeSecretEqual(raw, expected) ? candidateId : null;
  }

  const upgrades = new BrowserUpgrades(path.join(dataDir, "browser-upgrades.json"));
  let nextDiscovery = 0;
  let upgradeTimer: NodeJS.Timeout | undefined;
  const runtime = new PiRuntimeManager({
    journal:{
      automationTool: (agentId, name) => track(() => operations.recordTool("agent:" + agentId, name)),
      queue:(id,agentId,source)=>track(()=>operations.queue(id,agentId,source,store)),
      finishQueued:(id,failed)=>track(()=>operations.finishQueued(id,failed))
    },
    store,
    emit: broadcast,
    usage: (thread,tokens)=>track(()=>operations.usage(thread,tokens)),
    hasConnectedClients: () => clients.size > 0 || store.getPushTokens().length > 0,
    getInternalUrl,
    getAgentToken: mintAgentToken,
  });

  const groupRuntime = new GroupRuntimeManager({
    store,
    emit: broadcast,
    usage: (thread,tokens)=>track(()=>operations.usage(thread,tokens)),
    getInternalUrl,
    getAgentToken: mintAgentToken,
    waitAgentIdle: (aid) => runtime.waitForIdle(aid),
  });

  function getPendingUiForAgent(agentId: string): PendingUiRequest[] {
    const serverReqs = [...pendingServerUi.values()]
      .filter((p) => p.request.agentId === agentId)
      .map((p) => p.request);
    return [...runtime.getPendingUiRequests(agentId), ...serverReqs];
  }

  function respondUiForAgent(
    agentId: string,
    response: { id: string; value?: string; confirmed?: boolean; cancelled?: boolean }
  ): boolean {
    const serverEntry = pendingServerUi.get(response.id);
    if (serverEntry && serverEntry.request.agentId === agentId) {
      clearTimeout(serverEntry.timer);
      pendingServerUi.delete(response.id);
      broadcast({ type: "extension_ui_resolved", agentId, requestId: response.id });
      const expired = Date.now() >= (serverEntry.request.expiresAt ?? Infinity);
      serverEntry.resolve(
        expired
          ? { cancelled: true, timedOut: true }
          : { confirmed: response.confirmed === true, cancelled: response.cancelled === true }
      );
      return !expired;
    }
    return runtime.respondUi(agentId, response);
  }

  async function deleteAgentFully(targetId: string): Promise<void> {
    for (const [reqId, entry] of [...pendingServerUi.entries()]) {
      if (entry.request.agentId === targetId || entry.targetAgentId === targetId) {
        clearTimeout(entry.timer);
        pendingServerUi.delete(reqId);
        broadcast({ type: "extension_ui_resolved", agentId: entry.request.agentId, requestId: reqId });
        entry.resolve({ cancelled: true });
      }
    }
    const affectedGroupIds = store.getAgentGroupIds(targetId);
    const affectedDmIds = store
      .listBotDms()
      .filter((d) => d.agentIds.includes(targetId))
      .map((d) => d.id);
    for (const dmId of affectedDmIds) {
      runtime.abortBotDm(dmId);
    }
    for (const gid of affectedGroupIds) {
      if (groupRuntime.getStatus(gid).activeAgentId === targetId) {
        groupRuntime.abort(gid);
      }
    }
    await runtime.stopAgent(targetId, true);
    upgrades.clearJob(targetId);
    store.deleteAgent(targetId);
    for (const gid of affectedGroupIds) {
      const g = store.getGroup(gid);
      if (g) broadcast({ type: "group_updated", group: g });
    }
    for (const dmId of affectedDmIds) {
      broadcast({ type: "bot_dm_deleted", dmId });
    }
    broadcast({ type: "agent_deleted", agentId: targetId });
  }

  type AuthContext =
    | { ok: false }
    | { ok: true; role: "admin" }
    | { ok: true; role: "agent"; agentId: string };

  function resolveAuth(req: IncomingMessage, url: URL): AuthContext {
    const header = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
    const bearer = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    const qp = url.searchParams.get("token")?.trim() || "";
    const supplied = bearer || qp;

    if (supplied.startsWith("bnk_ag_")) {
      const scopedId = verifyAgentToken(supplied);
      return scopedId ? { ok: true, role: "agent", agentId: scopedId } : { ok: false };
    }
    if (!authToken) return { ok: true, role: "admin" };
    if (supplied && safeSecretEqual(supplied, authToken)) {
      return { ok: true, role: "admin" };
    }
    return { ok: false };
  }

  function isAuthorized(req: IncomingMessage, url: URL): boolean {
    const ctx = resolveAuth(req, url);
    return ctx.ok && ctx.role === "admin";
  }

  function isAllowedForAgent(
    scopedAgentId: string,
    method: string,
    pathname: string,
    url: URL
  ): boolean {
    // 1. Own agent-scoped tool endpoints only (never another agent, never /credentials/respond or DELETE/POST /credentials)
    const selfPrefix = `/api/agents/${encodeURIComponent(scopedAgentId)}/`;
    const decodedAgentMatch = pathname.match(/^\/api\/agents\/([^/]+)\/(.+)$/);
    if (decodedAgentMatch) {
      const targetId = decodeURIComponent(decodedAgentMatch[1]);
      const rest = decodedAgentMatch[2];
      if (targetId !== scopedAgentId) return false;
      if (
        (rest === "credentials" || rest === "brain/state" || rest === "orchestrate/agents") &&
        method === "GET"
      ) {
        return true;
      }
      if (
        (rest === "credentials/request" ||
          rest === "credentials/generate" ||
          rest === "credentials/browser-fill" ||
          rest === "credentials/run" ||
          rest === "brain/query" ||
          rest === "brain/write" ||
          rest === "notify" ||
          rest === "wake" ||
          rest === "reload" ||
          rest === "files/send" ||
          rest === "orchestrate/delegate" ||
          rest === "orchestrate/groups" ||
          rest === "orchestrate/manage") &&
        method === "POST"
      ) {
        return true;
      }
      return false;
    }
    void selfPrefix;

    // 2. Own crons
    if (pathname === "/api/crons") {
      if (method === "GET") {
        const q = url.searchParams.get("agentId");
        return !q || q === scopedAgentId;
      }
      if (method === "POST") return true; // body.agentId enforced inside handler
      return false;
    }
    const cronM = pathname.match(/^\/api\/crons\/([^/]+)$/);
    if (cronM && (method === "PATCH" || method === "DELETE")) {
      const c = store.getCron(decodeURIComponent(cronM[1]));
      return Boolean(c && c.agentId === scopedAgentId);
    }

    // 3. Own tasks
    if (pathname === "/api/tasks") {
      if (method === "GET") {
        const q = url.searchParams.get("agentId");
        return !q || q === scopedAgentId;
      }
      if (method === "POST") return true; // body.agentId enforced inside handler
      return false;
    }
    const taskM = pathname.match(/^\/api\/tasks\/([^/]+)$/);
    if (taskM && (method === "PATCH" || method === "DELETE")) {
      const t = store.getTask(decodeURIComponent(taskM[1]));
      return Boolean(t && t.agentId === scopedAgentId);
    }

    // 4. Groups this agent actually belongs to (info, whiteboard, shared brain)
    const groupM = pathname.match(/^\/api\/groups\/([^/]+)\/(info|whiteboard|brain\/query|brain\/write)$/);
    if (groupM) {
      const groupId = decodeURIComponent(groupM[1]);
      const sub = groupM[2];
      const grp = store.getGroup(groupId);
      if (!grp || !grp.memberIds.includes(scopedAgentId)) return false;
      if (sub === "info" && method === "GET") return true;
      if (sub === "whiteboard" && method === "PUT") return true;
      if ((sub === "brain/query" || sub === "brain/write") && method === "POST") return true;
      return false;
    }

    // 5. Built-in web search (uses host-configured SearXNG/Brave/Tavily/DDG without exposing API keys to containers)
    if (pathname === "/api/web/search" && method === "POST") {
      return true;
    }

    return false;
  }

  const modelSyncIntervalMs = opts.modelSyncIntervalMs ?? 60_000;
  let lastInferenceSync: {
    reachable?: boolean;
    liveModels?: string[];
    error?: string;
    lastSyncedAt?: string;
  } = {};
  let inFlightModelSync: Promise<{ changed: boolean; reachable: boolean }> | null = null;
  let cached: {key:string,until:number,value: ReturnType<typeof fetchModels>} | undefined;
  function discoverRemoteModels(props=false) {
    const cfg=store.getInferenceConfig();
    const key=JSON.stringify([cfg.baseUrl,cfg.apiKey]);
    if (!props && cached && cached.key===key && cached.until>Date.now()) return cached.value;
    const value=fetchModels(props);
    cached={key,until:Date.now()+10000,value};
    return value;
  }
  async function fetchModels(includeProps = false): Promise<{
    reachable: boolean;
    liveModels: string[];
    liveModelDetails: Array<{ id: string; contextWindow?: number; maxTokens?: number }>;
    error?: string;
  }> {
    const cfg = store.getInferenceConfig();
    const base = cfg.baseUrl.replace(/\/+$/, "");
    const headers: Record<string, string> = cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {};
    try {
      const res = await fetch(`${base}/models`, {
        headers,
        signal: AbortSignal.timeout(4000),
      });
      if (!res.ok) {
        return { reachable: false, liveModels: [], liveModelDetails: [], error: `HTTP ${res.status}` };
      }
      const json = (await res.json()) as {
        data?: Array<{
          id?: string;
          context_length?: number;
          context_window?: number;
          max_model_len?: number;
          n_ctx?: number;
          max_tokens?: number;
          max_output_tokens?: number;
          meta?: { n_ctx_train?: number };
        }>;
      };

      // Optional: probe llama.cpp JSON /props for active n_ctx during sync
      let propsCtx: number | undefined;
      if (includeProps) {
        try {
          const root = base.replace(/\/v1\/?$/, "");
          const pr = await fetch(`${root}/props`, { headers, signal: AbortSignal.timeout(1500) });
          const ct = pr.headers.get("content-type") || "";
          if (pr.ok && ct.includes("application/json")) {
            const pj = (await pr.json()) as { default_generation_settings?: { n_ctx?: number } };
            const nCtx = pj?.default_generation_settings?.n_ctx;
            if (typeof nCtx === "number" && nCtx >= 4096) propsCtx = nCtx;
          }
        } catch {
          // non-fatal
        }
      }

      const liveModelDetails = (json.data || [])
        .filter((m): m is NonNullable<typeof m> & { id: string } => Boolean(m?.id))
        .map((m) => {
          // Active loaded context (/props n_ctx) takes precedence over static training max (meta.n_ctx_train).
          const rawCtx =
            m.context_length ?? m.context_window ?? m.max_model_len ?? m.n_ctx ?? propsCtx ?? m.meta?.n_ctx_train;
          const rawMax = m.max_output_tokens ?? m.max_tokens;
          return {
            id: m.id,
            ...(typeof rawCtx === "number" && rawCtx >= 4096 ? { contextWindow: Math.round(rawCtx) } : {}),
            ...(typeof rawMax === "number" && rawMax >= 256 ? { maxTokens: Math.round(rawMax) } : {}),
          };
        });
      const liveModels = liveModelDetails.map((m) => m.id);
      return { reachable: true, liveModels, liveModelDetails };
    } catch (err) {
      return {
        reachable: false,
        liveModels: [],
        liveModelDetails: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  function buildPublicInferenceWithSync() {
    return {
      ...store.getPublicInferenceConfig(),
      ...lastInferenceSync,
    };
  }

  function buildModelOptions(liveModels: string[] = lastInferenceSync.liveModels || []) {
    const cfg = store.getInferenceConfig();
    const merged = Array.from(new Set([...liveModels, ...cfg.models.map((m) => m.id)]));
    return merged.map((id) => ({
      id,
      qualified: `${cfg.provider}/${id}`,
      live: liveModels.includes(id),
    }));
  }

  function broadcastInferenceUpdated(liveModels?: string[]) {
    broadcast({
      type: "inference_updated",
      inference: buildPublicInferenceWithSync(),
      models: buildModelOptions(liveModels),
    });
  }

  function broadcastMigratedAgents(prevSnapshots: Map<string, { model: string; thinkingLevel: ThinkingLevel }>) {
    for (const agent of store.listAgents()) {
      const prev = prevSnapshots.get(agent.id);
      if (prev && (prev.model !== agent.model || prev.thinkingLevel !== agent.thinkingLevel)) {
        broadcast({ type: "agent_updated", agent });
      }
    }
  }

  async function syncInferenceFromApi(): Promise<{ changed: boolean; reachable: boolean }> {
    if (inFlightModelSync) return inFlightModelSync;
    const run = (async () => {
      const discovery = await discoverRemoteModels(true);
      const prevStatusKey = JSON.stringify([
        lastInferenceSync.reachable,
        lastInferenceSync.liveModels,
        lastInferenceSync.error,
      ]);

      let modelsChanged = false;
      if (discovery.reachable && discovery.liveModelDetails.length > 0) {
        const beforeCfg = store.getInferenceConfig();
        const beforeKey = JSON.stringify([
          beforeCfg.defaultModel,
          beforeCfg.models.map((m) => [m.id, m.contextWindow, m.maxTokens]),
        ]);
        const fallbackCtx = beforeCfg.models[0]?.contextWindow || 131072;
        const fallbackMax = beforeCfg.models[0]?.maxTokens || 32768;
        const prevById = new Map(beforeCfg.models.map((m) => [m.id, m]));
        const nextPreview = discovery.liveModelDetails.map((lm) => {
          const existing = prevById.get(lm.id);
          return [
            lm.id,
            lm.contextWindow || existing?.contextWindow || fallbackCtx,
            lm.maxTokens || existing?.maxTokens || fallbackMax,
          ];
        });
        const liveIds = new Set(discovery.liveModelDetails.map((m) => m.id));
        const nextDefault = liveIds.has(beforeCfg.defaultModel)
          ? beforeCfg.defaultModel
          : discovery.liveModelDetails[0].id;
        const afterKey = JSON.stringify([nextDefault, nextPreview]);

        if (beforeKey !== afterKey) {
          modelsChanged = true;
          const prevAgents = new Map(
            store.listAgents().map((a) => [a.id, { model: a.model, thinkingLevel: a.thinkingLevel }])
          );
          store.syncDiscoveredModels(discovery.liveModelDetails);
          await Promise.all(
            store
              .listAgents()
              .map((a) => runtime.stopAgent(a.id, false, { deferIfBusy: true }).catch(() => {}))
          );
          broadcastMigratedAgents(prevAgents);
        }
      }

      lastInferenceSync = {
        reachable: discovery.reachable,
        liveModels: discovery.liveModels,
        error: discovery.error,
        lastSyncedAt: discovery.reachable ? new Date().toISOString() : lastInferenceSync.lastSyncedAt,
      };
      const nextStatusKey = JSON.stringify([
        lastInferenceSync.reachable,
        lastInferenceSync.liveModels,
        lastInferenceSync.error,
      ]);
      if (modelsChanged || prevStatusKey !== nextStatusKey) {
        broadcastInferenceUpdated(discovery.liveModels);
      }
      return { changed: modelsChanged, reachable: discovery.reachable };
    })();

    inFlightModelSync = run;
    try {
      return await run;
    } finally {
      if (inFlightModelSync === run) inFlightModelSync = null;
    }
  }

  async function executeCronJob(cronId: string): Promise<void> {
    const cron = store.getCron(cronId);
    if (!cron || runningCrons.has(cronId)) return;
    const agent = store.getAgent(cron.agentId);
    if (!agent) return;

    runningCrons.add(cronId);
    incPromptWaiter(cron.agentId);
    const startedAt = new Date().toISOString();
    try {
      const targetGroup = cron.groupId ? store.getGroup(cron.groupId) : undefined;
      if (cron.groupId && (!targetGroup || !targetGroup.memberIds.includes(agent.id))) {
        throw new Error("Target group no longer exists or agent is no longer a member");
      }
      const output = targetGroup
        ? await groupRuntime.runScheduledTurn(targetGroup.id, agent, {
            name: cron.name,
            prompt: cron.prompt,
            browserSession: "scheduled-" + cronId.slice(0, 38),
          })
        : await runtime.promptAndWait(cron.agentId, {
            browserSession: "scheduled-" + cronId.slice(0, 38),
            message: `[Scheduled Cron: ${cron.name}]\n${cron.prompt}`,
            source: "cron",
          });
      const silent = !output.trim();
      const updated = store.recordCronRun(cronId, {
        startedAt,
        finishedAt: new Date().toISOString(),
        status: "ok",
        output: silent ? "(silent — nothing to report)" : output,
      });
      if (updated) {
        broadcast({ type: "cron_updated", cron: updated });
        if (!silent) {
          if (targetGroup) {
            void pushToDevices(
              targetGroup.name,
              `${agent.name} · ${cron.name}: ${output}`,
              { groupId: targetGroup.id, cronId: cron.id, type: "group_reply" },
              groupSenderMeta(targetGroup.id, agent.id),
              `group:${targetGroup.id}`
            );
          } else {
            void pushToDevices(
              `${agent.name} · ${cron.name}`,
              output,
              { agentId: agent.id, cronId: cron.id },
              agentSenderMeta(agent.id),
              `agent:${agent.id}`
            );
          }
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const updated = store.recordCronRun(cronId, {
        startedAt,
        finishedAt: new Date().toISOString(),
        status: "error",
        output: msg,
      });
      if (updated) {
        broadcast({ type: "cron_updated", cron: updated });
      }
    } finally {
      decPromptWaiter(cron.agentId);
      runningCrons.delete(cronId);
    }
  }

  async function executeTask(taskId: string): Promise<void> {
    const task = store.getTask(taskId);
    if (!task || runningTasks.has(taskId)) return;
    const agent = store.getAgent(task.agentId);
    if (!agent) return;

    runningTasks.add(taskId);
    incPromptWaiter(task.agentId);
    const started = store.updateTask(taskId, { status: "running" });
    if (started) broadcast({ type: "task_updated", task: started });

    try {
      const output = await runtime.promptAndWait(task.agentId, {
        browserSession: "scheduled-" + taskId.slice(0,38),
        message: `[Task: ${task.title}]\n${task.prompt}`,
        source: "task",
      });
      const done = store.updateTask(taskId, {
        status: "done",
        result: output.slice(0, 4000),
      });
      if (done) {
        broadcast({ type: "task_updated", task: done });
        void pushToDevices(
          `${agent.name} finished "${task.title}"`,
          output,
          { agentId: agent.id, taskId: task.id },
          agentSenderMeta(agent.id),
          `agent:${agent.id}`
        );
      }
    } catch (err) {
      const failed = store.updateTask(taskId, {
        status: "failed",
        result: err instanceof Error ? err.message : String(err),
      });
      if (failed) broadcast({ type: "task_updated", task: failed });
    } finally {
      decPromptWaiter(task.agentId);
      runningTasks.delete(taskId);
    }
  }

  const piVersion = getPiVersion();

  const server = http.createServer(async (req, res) => {
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "access-control-allow-origin": "*",
        "access-control-allow-headers": "content-type, authorization",
        "access-control-allow-methods": "GET, POST, PATCH, PUT, DELETE, OPTIONS",
      });
      res.end();
      return;
    }

    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const pathname = url.pathname;
    const method = req.method || "GET";

    // Host-side inference proxy for Docker containers so real upstream API keys never enter containers.
    if (pathname.startsWith("/internal/v1/")) {
      const authHeader = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
      if (!safeSecretEqual(authHeader, `Bearer ${proxySecret}`)) {
        sendJson(res, 401, { error: "Invalid proxy credentials" });
        return;
      }
      const subpath = pathname.slice("/internal/v1".length);
      if (subpath.includes("..") || /%2e/i.test(subpath) || subpath.includes("\\")) {
        sendJson(res, 400, { error: "Invalid proxy path" });
        return;
      }
      const cfg = store.getInferenceConfig();
      const targetUrl = `${cfg.baseUrl.replace(/\/+$/, "")}${subpath}${url.search}`;
      try {
        const bodyChunks: Buffer[] = [];
        let proxyBytes = 0;
        if (method !== "GET" && method !== "HEAD") {
          for await (const chunk of req) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            proxyBytes += buf.length;
            if (proxyBytes > MAX_PROXY_BODY_BYTES) {
              sendJson(res, 413, { error: "Inference proxy request body too large" });
              return;
            }
            bodyChunks.push(buf);
          }
        }
        let outboundBody = bodyChunks.length > 0 ? Buffer.concat(bodyChunks) : undefined;
        // Pi emits mid-session added extension tools (e.g. bnk_manage_cron or newly created
        // self-extensions on a resumed session) as Kimi-style `{ role: "system", tools: [...] }`
        // messages. OpenAI-compatible / llama.cpp servers ignore message-level `tools`, so hoist
        // them into the top-level `tools` array.
        if (method === "POST" && pathname === "/internal/v1/chat/completions" && outboundBody) {
          try {
            const parsed = JSON.parse(outboundBody.toString("utf8")) as {
              messages?: Array<Record<string, unknown>>;
              tools?: Array<Record<string, unknown>>;
            };
            if (Array.isArray(parsed.messages)) {
              let hoisted = false;
              const topTools: Array<Record<string, unknown>> = Array.isArray(parsed.tools)
                ? [...parsed.tools]
                : [];
              const seen = new Set<string>(
                topTools
                  .map((t) =>
                    String((t.function as { name?: string } | undefined)?.name ?? t.name ?? "")
                  )
                  .filter(Boolean)
              );
              const nextMessages: Array<Record<string, unknown>> = [];
              for (const m of parsed.messages) {
                if (m && m.role === "system" && Array.isArray(m.tools)) {
                  hoisted = true;
                  for (const t of m.tools as Array<Record<string, unknown>>) {
                    const name = String(
                      (t?.function as { name?: string } | undefined)?.name ?? t?.name ?? ""
                    );
                    if (name && !seen.has(name)) {
                      seen.add(name);
                      topTools.push(t);
                    }
                  }
                  const hasContent =
                    (typeof m.content === "string" && m.content.length > 0) ||
                    (Array.isArray(m.content) && m.content.length > 0);
                  if (hasContent) {
                    const { tools: _dropped, ...rest } = m;
                    nextMessages.push(rest);
                  }
                } else {
                  nextMessages.push(m);
                }
              }
              if (hoisted) {
                parsed.messages = nextMessages;
                parsed.tools = topTools;
                outboundBody = Buffer.from(JSON.stringify(parsed), "utf8");
              }
            }
          } catch {
            // pass through non-JSON bodies unchanged
          }
        }
        const upstream = await fetch(targetUrl, {
          method,
          headers: {
            ...(req.headers["content-type"]
              ? { "content-type": String(req.headers["content-type"]) }
              : {}),
            ...(req.headers.accept ? { accept: String(req.headers.accept) } : {}),
            ...(cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {}),
          },
          body: outboundBody,
        });
        const respHeaders: Record<string, string> = {};
        const ct = upstream.headers.get("content-type");
        if (ct) respHeaders["content-type"] = ct;
        const cc = upstream.headers.get("cache-control");
        if (cc) respHeaders["cache-control"] = cc;
        res.writeHead(upstream.status, respHeaders);
        if (upstream.body) {
          Readable.fromWeb(upstream.body as unknown as WebReadableStream).pipe(res);
        } else {
          res.end();
        }
      } catch (err) {
        sendJson(res, 502, {
          error: `Inference proxy error: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
      return;
    }

    if (pathname === "/api/health" && method === "GET") {
      // Unauthenticated probes (e.g. mobile LAN/Tailscale reachability checks) receive only a minimal liveness payload
      // when server auth is enabled so hostnames, IPs, and model endpoints aren't disclosed without credentials.
      if (authToken && !isAuthorized(req, url)) {
        sendJson(res, 200, {
          ok: true,
          service: "bnk-agentd",
          authRequired: true,
        });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        service: "bnk-agentd",
        hostname: os.hostname(),
        piVersion,
        docker: dockerInfo,
        activityError,
        pushRelayConfigured:Boolean(pushRelayUrl),
        defaultRuntime,
        authRequired: Boolean(authToken),
        addresses: getNetworkAddresses(),
        port: actualPort,
        inference: {
          ...buildPublicInferenceWithSync(),
          ...(lastInferenceSync.reachable === undefined ? { status: "unchecked" } : {}),
        },
        counts: {
          agents: store.listAgents().length,
          crons: store.listCrons().length,
          tasks: store.listTasks().length,
        },
      });
      return;
    }

    const auth = resolveAuth(req, url);
    if (!auth.ok) {
      sendJson(res, 401, { error: "Unauthorized" });
      return;
    }
    if (auth.role === "agent" && !isAllowedForAgent(auth.agentId, method, pathname, url)) {
      sendJson(res, 403, { error: "Forbidden for scoped agent token" });
      return;
    }

    try {
      if(auth.role==="admin" && method==="GET"){
        const awaiting = new Set<string>();
        if(pathname==="/api/activity"){
          for(const pending of pendingCredRequests.values())awaiting.add(pending.request.agentId);
          for(const agent of store.listAgents())if(getPendingUiForAgent(agent.id).length)awaiting.add(agent.id);
        }
        const result=operations.query(url,store,awaiting);
        if(result) return sendJson(res,200,result);
      }
      if(auth.role==="admin" && method==="POST" && pathname==="/api/preferences")
        return sendJson(res,200,operations.update(await readJsonBody(req),store));
      if (pathname === "/api/server/browser-upgrades" && (method === "GET" || method === "POST")) {
        if (auth.role !== "admin" || !authToken) {
          return sendJson(res, 403, { error: "Browser upgrades require configured admin authentication" });
        }
        const body = method === "POST" ? await readJsonBody(req) : null;
        if (body && typeof body.automatic === "boolean") {
          await upgrades.setAutomatic(body.automatic);
        } else if (body && typeof body.cancel === "string") {
          upgrades.cancel(body.cancel);
        }
        const rows = await upgrades.list(store.listAgents());
        if (body && typeof body.automatic !== "boolean" && typeof body.cancel !== "string") {
          if (readUpdateStatus()?.running) return sendJson(res, 409, { error: "Server update in progress" });
          const targets = body.targets;
          if (!Array.isArray(targets) || !targets.length) throw Error("Choose agents to upgrade");
          // Only schedule the exact agents and image versions confirmed on the device.
          const selected = targets.map(item => {
            const row = rows.find(r => r.id === item?.id && r.target === item?.target);
            if (!row || !row.eligible || store.getAgent(row.id)?.runtime !== "docker") {
              throw Error("Available upgrades changed. Refresh and try again.");
            }
            return row;
          });
          upgrades.scheduleAll(selected);
          for (const row of selected) {
            row.status = "waiting";
            row.eligible = false;
            delete row.error;
          }
        }
        return sendJson(res, body ? 202 : 200, { rows, automatic: upgrades.automatic });
      }
      // --- VM Server Self-Update (admin only) ---
      if (pathname === "/api/server/update/status" && method === "GET") {
        sendJson(res, 200, {
          status: readUpdateStatus(),
          logTail: readUpdateLogTail(),
        });
        return;
      }

      if (pathname === "/api/server/update" && method === "POST") {
        const body = await readJsonBody(req);
        try {
          const status = startServerUpdate({
            rebuildContainers: body.rebuildContainers === true,
            rebuildImage: body.rebuildImage === true,
          });
          sendJson(res, 202, { started: true, status });
        } catch (err) {
          const code = (err as Error & { statusCode?: number }).statusCode || 500;
          sendJson(res, code, { error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      // --- Shared User Profile ("About Me" synced to all agents) ---
      if (pathname === "/api/profile" && method === "GET") {
        sendJson(res, 200, { profile: store.getUserProfile() });
        return;
      }

      if (pathname === "/api/profile" && (method === "PUT" || method === "PATCH")) {
        const body = await readJsonBody(req);
        const profile = store.updateUserProfile({
          ...(typeof body.name === "string" ? { name: body.name } : {}),
          ...(typeof body.location === "string" ? { location: body.location } : {}),
          ...(typeof body.timezone === "string" ? { timezone: body.timezone } : {}),
          ...(typeof body.notes === "string" ? { notes: body.notes } : {}),
        });
        const allAgents = store.listAgents();
        for (const a of allAgents) {
          await runtime.reloadAgent(a.id, runtime.isStreaming(a.id)).catch(() => {});
        }
        sendJson(res, 200, { profile, syncedAgents: allAgents.length });
        return;
      }

      // --- Web Search Config (admin only) & Search Proxy (admin + scoped agents) ---
      if (pathname === "/api/config/search" && method === "GET") {
        sendJson(res, 200, { search: store.getPublicSearchConfig() });
        return;
      }

      if (pathname === "/api/config/search" && (method === "PUT" || method === "PATCH")) {
        const body = await readJsonBody(req);
        try {
          const search = store.updateSearchConfig({
            ...(typeof body.provider === "string"
              ? { provider: body.provider.trim().toLowerCase() as WebSearchProvider }
              : {}),
            ...(typeof body.searxngUrl === "string" ? { searxngUrl: body.searxngUrl } : {}),
            ...(typeof body.braveApiKey === "string" ? { braveApiKey: body.braveApiKey } : {}),
            ...(typeof body.tavilyApiKey === "string" ? { tavilyApiKey: body.tavilyApiKey } : {}),
            ...(body.clearBraveApiKey === true ? { clearBraveApiKey: true } : {}),
            ...(body.clearTavilyApiKey === true ? { clearTavilyApiKey: true } : {}),
          });
          sendJson(res, 200, { search });
        } catch (err) {
          sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      if (pathname === "/api/web/search" && method === "POST") {
        if (auth.role === "agent" && store.getAgent(auth.agentId)?.networkIsolated) {
          sendJson(res, 403, {
            error: "Web search is disabled because full network isolation is enabled on this agent.",
          });
          return;
        }
        const body = await readJsonBody(req);
        const query = typeof body.query === "string" ? body.query.trim() : "";
        if (!query) {
          sendJson(res, 400, { error: "query is required" });
          return;
        }
        try {
          const result = await executeWebSearch(store.getSearchConfig(), {
            query,
            maxResults: typeof body.maxResults === "number" ? body.maxResults : undefined,
            categories: typeof body.categories === "string" ? body.categories.trim() : undefined,
            timeRange: typeof body.timeRange === "string" ? body.timeRange.trim() : undefined,
          });
          sendJson(res, 200, result);
        } catch (err) {
          sendJson(res, 502, {
            error: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }

      // --- Inference Config & Models ---
      if (pathname === "/api/config/inference" && method === "GET") {
        sendJson(res, 200, { inference: buildPublicInferenceWithSync() });
        return;
      }

      if (pathname === "/api/config/inference" && (method === "PUT" || method === "PATCH")) {
        const body = await readJsonBody(req);
        const patch: Partial<InferenceConfig> & { contextWindow?: number; maxTokens?: number } = {};
        if (typeof body.provider === "string" && body.provider.trim()) patch.provider = body.provider.trim();
        if (typeof body.baseUrl === "string" && body.baseUrl.trim()) patch.baseUrl = body.baseUrl.trim();
        if (
          body.api === "openai-completions" ||
          body.api === "openai-responses" ||
          body.api === "anthropic-messages"
        ) {
          patch.api = body.api;
        }
        if (typeof body.apiKey === "string") patch.apiKey = body.apiKey.trim();
        if (typeof body.defaultModel === "string" && body.defaultModel.trim()) {
          patch.defaultModel = body.defaultModel.trim();
        }
        if (typeof body.defaultThinkingLevel === "string" && body.defaultThinkingLevel.trim()) {
          const lvl = body.defaultThinkingLevel.trim() as ThinkingLevel;
          if (!VALID_THINKING_LEVELS.has(lvl)) {
            sendJson(res, 400, { error: `Invalid defaultThinkingLevel: "${body.defaultThinkingLevel}"` });
            return;
          }
          patch.defaultThinkingLevel = lvl;
        }
        if (typeof body.contextWindow === "number" && Number.isFinite(body.contextWindow) && body.contextWindow >= 4096) {
          patch.contextWindow = Math.round(body.contextWindow);
        }
        if (typeof body.maxTokens === "number" && Number.isFinite(body.maxTokens) && body.maxTokens >= 256) {
          patch.maxTokens = Math.round(body.maxTokens);
        }
        if (Array.isArray(body.models)) {
          patch.models = body.models as InferenceConfig["models"];
        }
        const prevCfg = store.getInferenceConfig();
        const prevAgents = new Map(
          store.listAgents().map((a) => [a.id, { model: a.model, thinkingLevel: a.thinkingLevel }])
        );
        store.updateInferenceConfig(patch);
        const endpointChanged =
          (patch.baseUrl !== undefined && patch.baseUrl !== prevCfg.baseUrl) ||
          Boolean(patch.apiKey) ||
          (patch.api !== undefined && patch.api !== prevCfg.api) ||
          (patch.provider !== undefined && patch.provider !== prevCfg.provider);
        if (endpointChanged) cached = undefined;
        // If no explicit contextWindow override was provided, auto-adopt live models & context from the API.
        if (!patch.contextWindow) {
          const disc = await discoverRemoteModels(true);
          lastInferenceSync = {
            reachable: disc.reachable,
            liveModels: disc.liveModels,
            error: disc.error,
            lastSyncedAt: disc.reachable ? new Date().toISOString() : lastInferenceSync.lastSyncedAt,
          };
          if (disc.reachable && disc.liveModelDetails.length > 0) {
            store.syncDiscoveredModels(disc.liveModelDetails);
          }
        }
        if (endpointChanged) {
          await runtime.stopAll();
        } else {
          await Promise.all(
            store
              .listAgents()
              .map((a) => runtime.stopAgent(a.id, false, { deferIfBusy: true }).catch(() => {}))
          );
        }
        broadcastMigratedAgents(prevAgents);
        broadcastInferenceUpdated();
        sendJson(res, 200, { inference: buildPublicInferenceWithSync() });
        return;
      }

      if (pathname === "/api/models/sync" && method === "POST") {
        const discovery = await discoverRemoteModels(true);
        if (!discovery.reachable) {
          lastInferenceSync = {
            reachable: false,
            liveModels: [],
            error: discovery.error || "Inference endpoint unreachable",
            lastSyncedAt: lastInferenceSync.lastSyncedAt,
          };
          broadcastInferenceUpdated([]);
          sendJson(res, 502, { error: discovery.error || "Inference endpoint unreachable" });
          return;
        }
        if (discovery.liveModelDetails.length === 0) {
          sendJson(res, 400, { error: "No live models returned by /v1/models" });
          return;
        }
        const prevAgents = new Map(
          store.listAgents().map((a) => [a.id, { model: a.model, thinkingLevel: a.thinkingLevel }])
        );
        store.syncDiscoveredModels(discovery.liveModelDetails);
        lastInferenceSync = {
          reachable: true,
          liveModels: discovery.liveModels,
          error: undefined,
          lastSyncedAt: new Date().toISOString(),
        };
        await Promise.all(
          store
            .listAgents()
            .map((a) => runtime.stopAgent(a.id, false, { deferIfBusy: true }).catch(() => {}))
        );
        broadcastMigratedAgents(prevAgents);
        broadcastInferenceUpdated(discovery.liveModels);
        const cfg = store.getInferenceConfig();
        sendJson(res, 200, {
          synced: true,
          inference: buildPublicInferenceWithSync(),
          models: cfg.models.map((m) => ({
            id: m.id,
            qualified: `${cfg.provider}/${m.id}`,
            live: discovery.liveModels.includes(m.id),
          })),
        });
        return;
      }

      const modelDelMatch = pathname.match(/^\/api\/models\/(.+)$/);
      if (modelDelMatch && method === "DELETE") {
        const modelId = decodeURIComponent(modelDelMatch[1]);
        const prevAgents = new Map(
          store.listAgents().map((a) => [a.id, { model: a.model, thinkingLevel: a.thinkingLevel }])
        );
        store.removeConfiguredModel(modelId);
        await Promise.all(
          store
            .listAgents()
            .map((a) => runtime.stopAgent(a.id, false, { deferIfBusy: true }).catch(() => {}))
        );
        broadcastMigratedAgents(prevAgents);
        broadcastInferenceUpdated();
        sendJson(res, 200, {
          deleted: true,
          inference: buildPublicInferenceWithSync(),
        });
        return;
      }

      if (pathname === "/api/models" && method === "GET") {
        const cfg = store.getInferenceConfig();
        const discovery = await discoverRemoteModels();
        lastInferenceSync = {
          reachable: discovery.reachable,
          liveModels: discovery.liveModels,
          error: discovery.error,
          lastSyncedAt: discovery.reachable ? new Date().toISOString() : lastInferenceSync.lastSyncedAt,
        };
        const configuredIds = cfg.models.map((m) => m.id);
        const merged = Array.from(new Set([...discovery.liveModels, ...configuredIds]));
        sendJson(res, 200, {
          provider: cfg.provider,
          baseUrl: cfg.baseUrl,
          reachable: discovery.reachable,
          error: discovery.error,
          models: merged.map((id) => ({
            id,
            qualified: `${cfg.provider}/${id}`,
            live: discovery.liveModels.includes(id),
          })),
        });
        return;
      }

      // --- Agents ---
      if (pathname === "/api/agents" && method === "GET") {
        const agents = store.listAgents().map((a) => ({
          ...a,
          isStreaming: runtime.isStreaming(a.id),
          statusText: runtime.getStatusText(a.id),
          context: runtime.getContextStats(a.id),
          containerState: a.runtime === "docker" ? getContainerState(a.id) : undefined,
        }));
        sendJson(res, 200, { agents });
        return;
      }

      if (pathname === "/api/skills" && method === "GET") {
        sendJson(res, 200, { skills: store.listAvailableSkills() });
        return;
      }

      if (pathname === "/api/agents" && method === "POST") {
        const body = await readJsonBody(req);
        const name = typeof body.name === "string" ? body.name.trim() : "";
        if (!name) {
          sendJson(res, 400, { error: "Agent name is required" });
          return;
        }
        const requestedRuntime: AgentRuntimeMode | undefined =
          body.runtime === "docker" || body.runtime === "host" ? body.runtime : undefined;
        if (requestedRuntime === "host" && store.defaultRuntime === "docker") {
          sendJson(res, 400, { error: "Host VM runtime is disabled; agents must run in Docker containers." });
          return;
        }
        const effectiveRuntime = requestedRuntime || store.defaultRuntime;
        if (body.networkIsolated === true && effectiveRuntime !== "docker") {
          sendJson(res, 400, { error: "Full network isolation requires Docker container runtime." });
          return;
        }
        const disabledSkills = Array.isArray(body.disabledSkills)
          ? body.disabledSkills.filter((s): s is string => typeof s === "string")
          : undefined;
        const orchestrateExcludedAgentIds = Array.isArray(body.orchestrateExcludedAgentIds)
          ? body.orchestrateExcludedAgentIds.filter((s): s is string => typeof s === "string")
          : undefined;
        const agent = store.createAgent({
          name,
          description: typeof body.description === "string" ? body.description : undefined,
          symbol: typeof body.symbol === "string" ? body.symbol : undefined,
          color: typeof body.color === "string" ? body.color : undefined,
          systemPrompt: typeof body.systemPrompt === "string" ? body.systemPrompt : undefined,
          model: typeof body.model === "string" ? body.model : undefined,
          thinkingLevel:
            typeof body.thinkingLevel === "string" ? (body.thinkingLevel as ThinkingLevel) : undefined,
          tools: typeof body.tools === "string" ? body.tools : undefined,
          runtime: requestedRuntime,
          networkIsolated: body.networkIsolated === true,
          canOrchestrate: body.canOrchestrate === true,
          canManageAgents: body.canOrchestrate === true && body.canManageAgents === true,
          orchestrateExcludedAgentIds,
          disabledSkills,
        });
        runtime.syncWakeHelpers(agent.id);
        broadcast({ type: "agent_updated", agent });
        sendJson(res, 201, { agent });
        return;
      }

      const uploadMatch = pathname.match(/^\/api\/agents\/([^/]+)\/uploads\/([^/]+)$/);
      if (uploadMatch && method === "GET") {
        const agentId = decodeURIComponent(uploadMatch[1]);
        const fileName = decodeURIComponent(uploadMatch[2]);
        const filePath = store.getUploadPath(agentId, fileName);
        if (!filePath) {
          sendJson(res, 404, { error: "Upload not found" });
          return;
        }
        const ext = path.extname(fileName).toLowerCase();
        const mime =
          ext === ".png"
            ? "image/png"
            : ext === ".webp"
            ? "image/webp"
            : ext === ".gif"
            ? "image/gif"
            : "image/jpeg";
        const buf = fs.readFileSync(filePath);
        res.writeHead(200, {
          "content-type": mime,
          "content-length": String(buf.length),
          "x-content-type-options": "nosniff",
          "cache-control": "private, max-age=31536000, immutable",
          "access-control-allow-origin": "*",
        });
        res.end(buf);
        return;
      }

      const outboxGetMatch = pathname.match(/^\/api\/agents\/([^/]+)\/files\/([^/]+)$/);
      if (outboxGetMatch && method === "GET") {
        const agentId = decodeURIComponent(outboxGetMatch[1]);
        const fileName = decodeURIComponent(outboxGetMatch[2]);
        if (!store.getAgent(agentId)) {
          sendJson(res, 404, { error: "Agent not found" });
          return;
        }
        const info = store.getOutboxFile(agentId, fileName);
        if (!info) {
          sendJson(res, 404, { error: "File not found" });
          return;
        }
        const rawDownloadName = (url.searchParams.get("name") || fileName).trim();
        const safeDownloadName =
          path
            .basename(rawDownloadName.replace(/\\/g, "/"))
            .replace(/[\x00-\x1f\x7f"<>|:*?\\/]/g, "_")
            .replace(/^\.+/, "")
            .slice(0, 120) || fileName;
        const asciiFallback = safeDownloadName.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_") || "file";
        const forceDownload = url.searchParams.get("download") === "1";
        const disposition =
          info.isSafeRasterImage && !forceDownload ? "inline" : "attachment";
        res.writeHead(200, {
          "content-type": info.mimeType,
          "content-length": String(info.size),
          "content-disposition": `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(safeDownloadName)}`,
          "x-content-type-options": "nosniff",
          "content-security-policy": "default-src 'none'; sandbox",
          "cache-control": "private, max-age=31536000, immutable",
        });
        const stream = fs.createReadStream(info.fullPath);
        stream.on("error", () => {
          if (!res.headersSent) {
            sendJson(res, 500, { error: "Failed to read file" });
          } else {
            res.destroy();
          }
        });
        stream.pipe(res);
        return;
      }

      const outboxSendMatch = pathname.match(/^\/api\/agents\/([^/]+)\/files\/send$/);
      if (outboxSendMatch && method === "POST") {
        const agentId = decodeURIComponent(outboxSendMatch[1]);
        const agent = store.getAgent(agentId);
        if (!agent) {
          sendJson(res, 404, { error: "Agent not found" });
          return;
        }
        const body = await readJsonBody(req);
        const rawPath = typeof body.path === "string" ? body.path.trim() : "";
        if (!rawPath) {
          sendJson(res, 400, { error: "path is required" });
          return;
        }
        const caption = typeof body.caption === "string" ? body.caption.trim().slice(0, 2000) : "";
        const filename = typeof body.filename === "string" ? body.filename.trim() : undefined;
        const groupId = typeof body.groupId === "string" ? body.groupId.trim() : "";

        if (groupId) {
          const grp = store.getGroup(groupId);
          if (!grp) {
            sendJson(res, 404, { error: "Group not found" });
            return;
          }
          if (!grp.memberIds.includes(agentId)) {
            sendJson(res, 403, { error: "Agent is not a member of that group" });
            return;
          }
        }

        let staged: ReturnType<typeof store.stageOutboxFile>;
        try {
          staged = store.stageOutboxFile(agentId, rawPath, { filename });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const status = msg.startsWith("File not found") ? 404 : msg.startsWith("Access denied") ? 403 : 400;
          sendJson(res, status, { error: msg });
          return;
        }

        const images = staged.isSafeRasterImage
          ? [{ type: "image" as const, mimeType: staged.mimeType, url: staged.url }]
          : undefined;
        const files = staged.isSafeRasterImage
          ? undefined
          : [
              {
                name: staged.name,
                mimeType: staged.mimeType,
                size: staged.size,
                url: staged.url,
              },
            ];

        if (groupId) {
          const groupMsg = {
            id: crypto.randomUUID(),
            role: "assistant" as const,
            agentId: agent.id,
            agentName: agent.name,
            agentColor: agent.color,
            text: caption,
            images,
            files,
            timestamp: Date.now(),
          };
          store.appendGroupMessage(groupId, groupMsg);
          broadcast({ type: "group_message_created", groupId, message: groupMsg });
          const updatedGroup = store.getGroup(groupId);
          if (updatedGroup) broadcast({ type: "group_updated", group: updatedGroup });
          sendJson(res, 201, { ok: true, file: staged, messageId: groupMsg.id, groupId });
          return;
        }

        const msg = store.appendMessage(agentId, {
          id: crypto.randomUUID(),
          role: "assistant",
          text: caption,
          images,
          files,
          timestamp: Date.now(),
          source: "chat",
        });
        broadcast({ type: "message_created", agentId, message: msg });
        const updatedAgent = store.getAgent(agentId);
        if (updatedAgent) broadcast({ type: "agent_updated", agent: updatedAgent });
        sendJson(res, 201, { ok: true, file: staged, messageId: msg.id });
        return;
      }

      // --- Agent SQLite Brain endpoints ---
      const brainStateKeyMatch = pathname.match(/^\/api\/agents\/([^/]+)\/brain\/state\/([^/]+)$/);
      if (brainStateKeyMatch && method === "DELETE") {
        const agentId = decodeURIComponent(brainStateKeyMatch[1]);
        const key = decodeURIComponent(brainStateKeyMatch[2]);
        if (!store.getAgent(agentId)) {
          sendJson(res, 404, { error: "Agent not found" });
          return;
        }
        const brainDb = store.getAgentPaths(agentId).brainDb;
        const deleted = deleteWorkingStateByKey(brainDb, key);
        sendJson(res, 200, { deleted, key });
        return;
      }

      const brainMatch = pathname.match(/^\/api\/agents\/([^/]+)\/brain\/(stats|query|write|state)$/);
      if (brainMatch) {
        const agentId = decodeURIComponent(brainMatch[1]);
        const op = brainMatch[2];
        if (!store.getAgent(agentId)) {
          sendJson(res, 404, { error: "Agent not found" });
          return;
        }
        const brainDb = store.getAgentPaths(agentId).brainDb;

        if (op === "state" && method === "GET") {
          const includeDone = url.searchParams.get("all") === "1";
          const states = listWorkingState(brainDb, { includeDone, limit: includeDone ? 25 : 10 });
          let summary = renderActiveWorkingState(brainDb);

          // Pre-compaction nudge: warn ~16K tokens (or >=85%) before Pi's auto-compaction threshold
          // so the bot checkpoints active multi-step progress before history summarizes.
          let compactionNudge = false;
          const ctxStats = runtime.getContextStats(agentId);
          if (
            ctxStats &&
            typeof ctxStats.tokens === "number" &&
            typeof ctxStats.contextWindow === "number" &&
            ctxStats.contextWindow > 0
          ) {
            let reserveTokens = 32768;
            try {
              const settingsPath = path.join(store.getAgentPaths(agentId).agentDir, "settings.json");
              if (fs.existsSync(settingsPath)) {
                const parsed = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as {
                  compaction?: { enabled?: boolean; reserveTokens?: number };
                };
                if (parsed.compaction?.enabled === false) reserveTokens = -1;
                else if (typeof parsed.compaction?.reserveTokens === "number") {
                  reserveTokens = parsed.compaction.reserveTokens;
                }
              }
            } catch {
              // keep default
            }
            if (reserveTokens >= 0) {
              const compactAt = Math.max(1, ctxStats.contextWindow - reserveTokens);
              const nudgeAt = Math.min(Math.max(0, compactAt - 16_384), Math.round(compactAt * 0.85));
              if (ctxStats.tokens >= nudgeAt) {
                compactionNudge = true;
                const pct = Math.round((ctxStats.tokens / ctxStats.contextWindow) * 100);
                const remK = Math.max(0, Math.round((compactAt - ctxStats.tokens) / 1000));
                const notice =
                  `## Context Notice (auto-compaction approaching)\n` +
                  `Context is at ${pct}% (${Math.round(ctxStats.tokens / 1000)}k/${Math.round(ctxStats.contextWindow / 1000)}k tokens, ~${remK}k before auto-compaction). ` +
                  `If you are mid-task, checkpoint your progress and exact nextStep via \`bnk_brain_write(action="state", key="...", ...)\` now so nothing is lost when history compacts.`;
                summary = summary ? `${summary}\n\n${notice}` : notice;
              }
            }
          }

          sendJson(res, 200, { states, summary, compactionNudge, count: states.length });
          return;
        }
        if (op === "stats" && method === "GET") {
          sendJson(res, 200, { stats: getBrainStats(brainDb), schema: BRAIN_SCHEMA_SUMMARY });
          return;
        }
        if (op === "query" && method === "POST") {
          const body = await readJsonBody(req);
          const mode = typeof body.mode === "string" ? body.mode : "fts";
          if (mode === "schema") {
            sendJson(res, 200, { schema: BRAIN_SCHEMA_SUMMARY });
            return;
          }
          if (mode === "stats") {
            sendJson(res, 200, { stats: getBrainStats(brainDb) });
            return;
          }
          if (mode === "state") {
            const includeDone =
              body.query === "all" || body.includeDone === true || body.table === "all";
            const limit = typeof body.limit === "number" ? body.limit : includeDone ? 20 : 10;
            const states = listWorkingState(brainDb, { includeDone, limit });
            sendJson(res, 200, { states, count: states.length });
            return;
          }
          if (mode === "sql") {
            const sql = typeof body.query === "string" ? body.query : "";
            const limit = typeof body.limit === "number" ? body.limit : 50;
            const rows = runReadOnlyBrainSql(brainDb, sql, limit);
            sendJson(res, 200, { rows, count: rows.length });
            return;
          }
          const query = typeof body.query === "string" ? body.query : "";
          const table = typeof body.table === "string" ? body.table : undefined;
          const limit = typeof body.limit === "number" ? body.limit : 10;
          const hits = searchBrainFts(brainDb, query, { limit, table });
          sendJson(res, 200, { hits, count: hits.length });
          return;
        }
        if (op === "write" && method === "POST") {
          const body = await readJsonBody(req);
          const action = typeof body.action === "string" ? body.action : "";
          if (action === "memory") {
            const content = typeof body.content === "string" ? body.content : "";
            if (!content.trim()) {
              sendJson(res, 400, { error: "content is required" });
              return;
            }
            const out = upsertMemory(brainDb, {
              category: typeof body.category === "string" ? body.category : "fact",
              topic: typeof body.topic === "string" ? body.topic : "",
              content,
              confidence: typeof body.confidence === "number" ? body.confidence : 1.0,
            });
            sendJson(res, 200, out);
            return;
          }
          if (action === "lesson") {
            const triggerPattern = typeof body.triggerPattern === "string" ? body.triggerPattern : "";
            const takeaway = typeof body.takeaway === "string" ? body.takeaway : "";
            if (!triggerPattern.trim() || !takeaway.trim()) {
              sendJson(res, 400, { error: "triggerPattern and takeaway are required" });
              return;
            }
            const out = recordLesson(brainDb, {
              domain: typeof body.domain === "string" ? body.domain : "general",
              triggerPattern,
              mistakeOrContext: typeof body.mistakeOrContext === "string" ? body.mistakeOrContext : "",
              takeaway,
              skillRef: typeof body.skillRef === "string" ? body.skillRef : "",
            });
            sendJson(res, 200, out);
            return;
          }
          if (action === "episode") {
            const title = typeof body.title === "string" ? body.title : "";
            const summary = typeof body.summary === "string" ? body.summary : "";
            if (!title.trim() || !summary.trim()) {
              sendJson(res, 400, { error: "title and summary are required" });
              return;
            }
            const out = recordEpisode(brainDb, {
              title,
              summary,
              outcome: typeof body.outcome === "string" ? body.outcome : "done",
              tags: typeof body.tags === "string" ? body.tags : "",
            });
            sendJson(res, 200, out);
            return;
          }
          if (action === "entity") {
            const name = typeof body.name === "string" ? body.name : "";
            if (!name.trim()) {
              sendJson(res, 400, { error: "name is required" });
              return;
            }
            const out = upsertEntity(brainDb, {
              kind: typeof body.kind === "string" ? body.kind : "service",
              name,
              attributes:
                body.attributes && typeof body.attributes === "object"
                  ? (body.attributes as Record<string, unknown>)
                  : undefined,
              notes: typeof body.notes === "string" ? body.notes : "",
            });
            sendJson(res, 200, out);
            return;
          }
          if (action === "state") {
            const key = typeof body.key === "string" ? body.key : "";
            const title = typeof body.title === "string" ? body.title : undefined;
            if (!key.trim() && !title?.trim()) {
              sendJson(res, 400, { error: "key or title is required" });
              return;
            }
            const out = upsertWorkingState(brainDb, {
              key,
              title,
              status: typeof body.status === "string" ? body.status : undefined,
              goal: typeof body.goal === "string" ? body.goal : undefined,
              progress: typeof body.progress === "string" ? body.progress : undefined,
              nextStep: typeof body.nextStep === "string" ? body.nextStep : undefined,
              blockers: typeof body.blockers === "string" ? body.blockers : undefined,
              artifacts: Array.isArray(body.artifacts) ? body.artifacts.map(String) : undefined,
            });
            sendJson(res, 200, out);
            return;
          }
          if (action === "delete") {
            const table = typeof body.table === "string" ? body.table : "";
            if (table === "working_state" && typeof body.key === "string" && body.key.trim()) {
              const deleted = deleteWorkingStateByKey(brainDb, body.key);
              sendJson(res, 200, { deleted });
              return;
            }
            const rowId = typeof body.rowId === "number" ? body.rowId : -1;
            const deleted = deleteBrainRow(brainDb, table, rowId);
            sendJson(res, 200, { deleted });
            return;
          }
          sendJson(res, 400, { error: "Unsupported brain write action" });
          return;
        }
      }

      // --- Agent Encrypted Credential Vault endpoints (zero secrets in chat) ---
      const credRevealMatch = pathname.match(
        /^\/api\/agents\/([^/]+)\/credentials\/([^/]+)\/reveal$/
      );
      if (credRevealMatch && method === "GET") {
        // Strictly admin-only (blocked for scoped agent tokens by isAllowedForAgent)
        const agentId = decodeURIComponent(credRevealMatch[1]);
        const key = decodeURIComponent(credRevealMatch[2]);
        if (!store.getAgent(agentId)) {
          sendJson(res, 404, { error: "Agent not found" });
          return;
        }
        let revealed;
        try {
          revealed = vault.getCredential(agentId, key);
        } catch {
          revealed = null;
        }
        if (!revealed) {
          sendJson(res, 404, { error: "Credential not found" });
          return;
        }
        res.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store, no-cache, must-revalidate",
          pragma: "no-cache",
          "access-control-allow-origin": "*",
        });
        res.end(JSON.stringify({ credential: revealed }));
        return;
      }

      const credSubMatch = pathname.match(
        /^\/api\/agents\/([^/]+)\/credentials(?:\/([^/]+))?$/
      );
      if (credSubMatch) {
        const agentId = decodeURIComponent(credSubMatch[1]);
        const subOp = credSubMatch[2] ? decodeURIComponent(credSubMatch[2]) : undefined;
        if (!store.getAgent(agentId)) {
          sendJson(res, 404, { error: "Agent not found" });
          return;
        }

        if (!subOp && method === "GET") {
          const pending = [...pendingCredRequests.values()]
            .filter((p) => p.request.agentId === agentId)
            .map((p) => p.request);
          sendJson(res, 200, {
            credentials: vault.listMetadata(agentId),
            pendingRequests: pending,
          });
          return;
        }

        if (!subOp && method === "POST") {
          const body = await readJsonBody(req);
          const key = typeof body.key === "string" ? body.key : "";
          const fields =
            body.fields && typeof body.fields === "object"
              ? (body.fields as Record<string, string>)
              : {};
          const meta = vault.setCredential(agentId, {
            key,
            label: typeof body.label === "string" ? body.label : undefined,
            service: typeof body.service === "string" ? body.service : undefined,
            fields,
          });
          sendJson(res, 201, { credential: meta });
          return;
        }

        if (subOp === "generate" && method === "POST") {
          const body = await readJsonBody(req);
          try {
            const generated = vault.generateCredential(agentId, {
              key: typeof body.key === "string" ? body.key : "",
              label: typeof body.label === "string" ? body.label : "",
              service: typeof body.service === "string" ? body.service : "",
              email: typeof body.email === "string" ? body.email : undefined,
              username: typeof body.username === "string" ? body.username : undefined,
              length: typeof body.length === "number" ? body.length : undefined,
              includeSymbols: typeof body.includeSymbols === "boolean" ? body.includeSymbols : undefined,
              extraFields:
                body.extraFields && typeof body.extraFields === "object" && !Array.isArray(body.extraFields)
                  ? (body.extraFields as Record<string, string>)
                  : undefined,
            });
            sendJson(res, 201, { credential: generated });
          } catch (err) {
            const code = (err as Error & { statusCode?: number }).statusCode || 400;
            sendJson(res, code, { error: err instanceof Error ? err.message : String(err) });
          }
          return;
        }

        if (subOp === "request" && method === "POST") {
          const body = await readJsonBody(req);
          const key = typeof body.key === "string" ? body.key.trim() : "";
          if (!key) {
            sendJson(res, 400, { error: "key is required" });
            return;
          }
          const seconds = body.timeoutSeconds === undefined ? 300 : body.timeoutSeconds;
          if (typeof seconds !== "number" || !Number.isInteger(seconds) || seconds < 1 || seconds > 300) {
            sendJson(res, 400, { error: "timeoutSeconds must be a whole number from 1 to 300" });
            return;
          }
          const hasPush = store.getPushTokens().length > 0;
          if (clients.size === 0 && !hasPush) {
            sendJson(res, 200, {
              cancelled: true,
              reason: "No mobile client connected and no push token registered to complete secure credential prompt.",
            });
            return;
          }
          const rawFields = Array.isArray(body.fields)
            ? (body.fields as CredentialFieldSpec[])
            : [{ name: "token", label: "Token / Secret", secret: true }];
          const label = typeof body.label === "string" && body.label.trim() ? body.label.trim() : key;
          const oneTime =
            typeof body.oneTime === "boolean"
              ? body.oneTime
              : looksLikeOneTimeRequest(key, label, rawFields);
          const request: PendingCredentialRequest = {
            expiresAt: Date.now() + seconds * 1000,
            id: crypto.randomUUID(),
            agentId,
            key,
            label,
            service: typeof body.service === "string" && body.service.trim() ? body.service.trim() : undefined,
            reason: typeof body.reason === "string" && body.reason.trim() ? body.reason.trim() : undefined,
            ...(oneTime ? { oneTime: true } : {}),
            fields: rawFields.map((f) => ({
              name: String(f.name || "value"),
              label: String(f.label || f.name || "Value"),
              secret: f.secret !== false,
              placeholder: typeof f.placeholder === "string" ? f.placeholder : undefined,
            })),
            createdAt: new Date().toISOString(),
          };
          const outcome = await new Promise<{ cancelled: boolean; timedOut?: boolean; credential?: CredentialMeta }>(
            (resolve) => {
              const timer = setTimeout(() => {
                pendingCredRequests.delete(request.id);
                broadcast({ type: "credential_resolved", agentId, requestId: request.id });
                resolve({ cancelled: true, timedOut: true });
              }, seconds * 1000);
              timer.unref();
              pendingCredRequests.set(request.id, { request, resolve, timer });
              res.once("close", () => {
                if (!pendingCredRequests.delete(request.id)) return;
                clearTimeout(timer);
                broadcast({ type: "credential_resolved", agentId, requestId: request.id });
                resolve({ cancelled: true });
              });
              broadcast({ type: "credential_request", request });
              // Always push credential alerts (foreground iOS handler suppresses redundant banners
              // while unlocked phones / zombie WS sockets still receive the alert reliably).
              const ag = store.getAgent(agentId);
              void pushToDevices(
                oneTime
                  ? `${ag?.name || "BNKBot"} needs a one-time code`
                  : `${ag?.name || "BNKBot"} needs a credential`,
                oneTime
                  ? `Tap to enter "${request.label}" (temporary — not saved to vault).`
                  : `Tap to securely enter "${request.label}" in your encrypted vault.`,
                { agentId, requestId: request.id, type: "credential_request" },
                agentSenderMeta(agentId),
                `agent:${agentId}`
              );
            }
          );
          sendJson(res, 200, outcome);
          return;
        }

        if (subOp === "respond" && method === "POST") {
          const body = await readJsonBody(req);
          const requestId = typeof body.requestId === "string" ? body.requestId : "";
          const waiter = pendingCredRequests.get(requestId);
          if (!waiter || waiter.request.agentId !== agentId) {
            sendJson(res, 404, { error: "Credential request not found or expired" });
            return;
          }
          clearTimeout(waiter.timer);
          pendingCredRequests.delete(requestId);
          broadcast({ type: "credential_resolved", agentId, requestId });

          if (Date.now() >= (waiter.request.expiresAt ?? Infinity)) {
            waiter.resolve({cancelled:true, timedOut:true});
            sendJson(res, 404, {error:"Credential request expired"});
            return;
          }
          if (body.cancelled) {
            waiter.resolve({ cancelled: true });
            sendJson(res, 200, { ok: true, cancelled: true });
            return;
          }

          const fields =
            body.fields && typeof body.fields === "object"
              ? (body.fields as Record<string, string>)
              : {};
          const meta = waiter.request.oneTime
            ? vault.setEphemeralCredential(agentId, {
                key: waiter.request.key,
                label: waiter.request.label,
                service: waiter.request.service,
                fields,
              })
            : vault.setCredential(agentId, {
                key: waiter.request.key,
                label: waiter.request.label,
                service: waiter.request.service,
                fields,
              });
          waiter.resolve({ cancelled: false, credential: meta });
          sendJson(res, 200, { ok: true, credential: meta });
          return;
        }

        if (subOp === "browser-fill" && method === "POST") {
          const body = await readJsonBody(req);
          const key = typeof body.key === "string" ? body.key.trim() : "";
          const rawSteps = Array.isArray(body.steps) ? body.steps : [];
          const session = typeof body.session === "string" ? body.session.trim() : "";
          const timeoutMs =
            typeof body.timeoutMs === "number"
              ? Math.max(2000, Math.min(60_000, body.timeoutMs))
              : 30_000;

          if (!key || rawSteps.length === 0) {
            sendJson(res, 400, { error: "key and a non-empty steps array are required" });
            return;
          }
          if (rawSteps.length > 10) {
            sendJson(res, 400, { error: "browser-fill supports at most 10 steps per call" });
            return;
          }
          if (session && !/^[a-zA-Z0-9._-]{1,48}$/.test(session)) {
            sendJson(res, 400, { error: "Invalid session name" });
            return;
          }

          const resolved = vault.resolveForExec(agentId, [key], { allowBrowserOnly: true });
          if (resolved.missing.length > 0) {
            sendJson(res, 404, {
              error: `Stored credential "${key}" not found. Check bnk_credentials(action="list") first.`,
            });
            return;
          }
          const normalizedKey = key.trim().toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 48);
          const upperKey = normalizedKey.toUpperCase();
          const domainsVar = `CRED_${upperKey}_ALLOWED_DOMAINS`;

          // Validate all steps before executing any
          const parsedSteps: Array<{
            target: string;
            field: string;
            envVar: string;
            submit: boolean;
            fast: boolean;
            append: boolean;
          }> = [];
          for (let i = 0; i < rawSteps.length; i++) {
            const st = rawSteps[i] as Record<string, unknown>;
            const target = typeof st?.target === "string" ? st.target.trim() : "";
            const rawField = typeof st?.field === "string" ? st.field.trim().toLowerCase() : "";
            if (!target || target.startsWith("-") || /[\r\n\0]/.test(target)) {
              sendJson(res, 400, { error: `Step ${i + 1}: invalid target "${target}"` });
              return;
            }
            if (!rawField || !/^[a-z0-9_]+$/.test(rawField)) {
              sendJson(res, 400, { error: `Step ${i + 1}: invalid field name "${rawField}"` });
              return;
            }
            const envVar = `CRED_${upperKey}_${rawField.toUpperCase()}`;
            if (resolved.envVars[envVar] === undefined) {
              const avail = Object.keys(resolved.envVars)
                .filter((k) => k.startsWith(`CRED_${upperKey}_`) && k !== domainsVar)
                .map((k) => k.slice(`CRED_${upperKey}_`.length).toLowerCase());
              sendJson(res, 400, {
                error: `Step ${i + 1}: field "${rawField}" not found in credential "${normalizedKey}" (available: ${avail.join(", ")})`,
              });
              return;
            }
            parsedSteps.push({
              target,
              field: rawField,
              envVar,
              submit: st.submit === true,
              fast: st.fast === true,
              append: st.append === true,
            });
          }

          const results: Array<{ step: number; target: string; field: string; ok: boolean; output: string }> = [];
          let lastOutput = "";
          let allOk = true;

          const lease=crypto.randomUUID();
          for (let i = 0; i < parsedSteps.length; i++) {
            const st = parsedSteps[i];
            const isLast = i === parsedSteps.length - 1;
            const args = ["type", st.target, "--env", st.envVar];
            if (st.submit) args.push("--submit");
            if (st.fast) args.push("--fast");
            if (st.append) args.push("--append");
            if (!isLast) args.push("--no-snapshot");
            if (session) args.push("--session", session);

            // Inject ONLY this single field + the domain-lock allowlist directly into bnk-browse (no shell, no scripts)
            const stepEnv: Record<string, string> = {
              BNK_BROWSER_LEASE:lease, BNK_BROWSER_FIRST:i===0?"1":"0",BNK_BROWSER_LAST:isLast?"1":"0",
              BNK_BROWSER_DEADLINE:String(Date.now()+timeoutMs-500),
              [st.envVar]: resolved.envVars[st.envVar],
              ...(resolved.envVars[domainsVar] ? { [domainsVar]: resolved.envVars[domainsVar] } : {}),
            };
            const execRes = await runtime.execBinaryWithEnv(agentId, bnkBrowseBin, args, stepEnv, timeoutMs);
            const combinedOut = redactSecrets(
              [execRes.stdout, execRes.stderr].filter(Boolean).join("\n").trim(),
              resolved.secretValues
            );
            lastOutput = combinedOut;
            const ok = execRes.exitCode === 0;
            results.push({ step: i + 1, target: st.target, field: st.field, ok, output: combinedOut });
            if (!ok) {
              allOk = false;
              break;
            }
          }

          if (allOk && resolved.ephemeralKeys.length > 0) {
            for (const ek of resolved.ephemeralKeys) vault.consumeEphemeral(agentId, ek);
          }

          sendJson(res, allOk ? 200 : 403, {
            ok: allOk,
            key: normalizedKey,
            ...(resolved.ephemeralKeys.length > 0 ? { consumedOneTime: allOk } : {}),
            results,
            lastOutput,
          });
          return;
        }

        if (subOp === "run" && method === "POST") {
          const body = await readJsonBody(req);
          const keys = Array.isArray(body.keys) ? body.keys.map(String) : [];
          const command = typeof body.command === "string" ? body.command : "";
          const timeoutMs =
            typeof body.timeoutMs === "number"
              ? Math.max(1000, Math.min(180_000, body.timeoutMs))
              : 60_000;
          if (!command.trim() || keys.length === 0) {
            sendJson(res, 400, { error: "keys and command are required" });
            return;
          }
          const resolved = vault.resolveForExec(agentId, keys);
          if (resolved.missing.length > 0) {
            sendJson(res, 404, {
              error: `Stored credential(s) not found: ${resolved.missing.join(", ")}. Request them via bnk_credentials(action="request") first.`,
            });
            return;
          }
          if (resolved.blockedBrowserOnly.length > 0) {
            const detail = resolved.blockedBrowserOnly
              .map((b) => `${b.key} (${b.allowedDomains.join(", ") || "browser-only"})`)
              .join(", ");
            sendJson(res, 403, {
              error: `Refused: ${detail} is a domain-locked browser login and CANNOT be injected into shell commands or scripts. Use bnk_credentials(action="browser_fill", key=..., steps=[...]) instead so domain verification is strictly enforced.`,
            });
            return;
          }
          if (resolved.hasDomainLocked && /\bbnk-browse\s+run\b|launchStealthContext/i.test(command)) {
            sendJson(res, 403, {
              error: `Refused: domain-locked credentials cannot be passed into custom browser scripts. Use bnk_credentials(action="browser_fill", key=..., steps=[...]) instead.`,
            });
            return;
          }
          const execRes = await runtime.execWithEnv(agentId, command, resolved.envVars, timeoutMs);
          if (execRes.exitCode === 0 && resolved.ephemeralKeys.length > 0) {
            for (const ek of resolved.ephemeralKeys) vault.consumeEphemeral(agentId, ek);
          }
          sendJson(res, 200, {
            exitCode: execRes.exitCode,
            ...(resolved.ephemeralKeys.length > 0 ? { consumedOneTime: execRes.exitCode === 0 } : {}),
            stdout: redactSecrets(execRes.stdout, resolved.secretValues),
            stderr: redactSecrets(execRes.stderr, resolved.secretValues),
          });
          return;
        }

        if (subOp && method === "DELETE") {
          const deleted = vault.deleteCredential(agentId, subOp);
          sendJson(res, deleted ? 200 : 404, { deleted });
          return;
        }
      }

      const orchestrateMatch = pathname.match(
        /^\/api\/agents\/([^/]+)\/orchestrate\/(agents|delegate|groups|manage)$/
      );
      if (orchestrateMatch) {
        const callerId = decodeURIComponent(orchestrateMatch[1]);
        const op = orchestrateMatch[2];
        const caller = store.getAgent(callerId);
        if (!caller) {
          sendJson(res, 404, { error: "Agent not found" });
          return;
        }
        if (!caller.canOrchestrate) {
          sendJson(res, 403, { error: "Orchestration is not enabled on this agent." });
          return;
        }
        if (runtime.isInDelegatedTurn(callerId) || groupRuntime.isAgentInDelegatedRun(callerId)) {
          sendJson(res, 403, {
            error: "Recursive delegation is blocked: an agent fulfilling a delegated turn cannot orchestrate other agents.",
          });
          return;
        }

        const eligible = store.getDelegateEligibleAgents(callerId);
        const eligibleById = new Map(eligible.map((a) => [a.id, a]));
        const resolveTarget = (rawRef: string): { agent?: typeof eligible[number]; error?: string; status?: number } => {
          const ref = rawRef.trim();
          if (!ref) return { error: "Target agentId is required.", status: 400 };
          if (ref === callerId || ref.replace(/^@/, "").toLowerCase() === caller.name.toLowerCase()) {
            return { error: "An agent cannot delegate to itself.", status: 400 };
          }
          const byId = eligibleById.get(ref);
          if (byId) return { agent: byId };
          const cleanName = ref.replace(/^@/, "").toLowerCase();
          const nameMatches = eligible.filter((a) => a.name.toLowerCase() === cleanName);
          if (nameMatches.length === 1) return { agent: nameMatches[0] };
          if (nameMatches.length > 1) {
            return { error: `Ambiguous agent name "${ref}". Pass the exact agent id.`, status: 400 };
          }
          const existing = store
            .listAgents()
            .find((a) => a.id === ref || a.name.toLowerCase() === cleanName);
          if (existing) {
            if (
              caller.runtime === "docker" &&
              caller.networkIsolated &&
              !(existing.runtime === "docker" && existing.networkIsolated)
            ) {
              return {
                error: `Blocked: network-isolated agent "${caller.name}" cannot delegate to non-isolated agent "${existing.name}".`,
                status: 403,
              };
            }
            return {
              error: `Agent "${existing.name}" is excluded from "${caller.name}"'s delegate list.`,
              status: 403,
            };
          }
          return { error: `Unknown target agent "${ref}".`, status: 404 };
        };

        if (op === "agents" && method === "GET") {
          sendJson(res, 200, {
            agents: eligible.map((a) => ({
              id: a.id,
              name: a.name,
              description: a.description,
              model: a.model,
              runtime: a.runtime,
              networkIsolated: Boolean(a.networkIsolated),
              isStreaming: runtime.isStreaming(a.id),
            })),
          });
          return;
        }

        if (op === "delegate" && method === "POST") {
          const body = await readJsonBody(req);
          const rawTasks: Array<{ agentId: string; message: string }> = Array.isArray(body.tasks)
            ? body.tasks
                .filter((t): t is Record<string, unknown> => Boolean(t && typeof t === "object"))
                .map((t) => ({
                  agentId: typeof t.agentId === "string" ? t.agentId.trim() : "",
                  message: typeof t.message === "string" ? t.message.trim() : "",
                }))
            : typeof body.agentId === "string" || typeof body.message === "string"
            ? [
                {
                  agentId: typeof body.agentId === "string" ? body.agentId.trim() : "",
                  message: typeof body.message === "string" ? body.message.trim() : "",
                },
              ]
            : [];

          if (rawTasks.length === 0) {
            sendJson(res, 400, { error: "Provide agentId + message, or a non-empty tasks array." });
            return;
          }
          if (rawTasks.length > MAX_CONCURRENT_DELEGATIONS) {
            sendJson(res, 400, {
              error: `At most ${MAX_CONCURRENT_DELEGATIONS} delegated tasks may be dispatched at once.`,
            });
            return;
          }

          const resolvedTasks: Array<{ target: typeof eligible[number]; message: string }> = [];
          const seenTargets = new Set<string>();
          for (const t of rawTasks) {
            if (!t.message) {
              sendJson(res, 400, { error: "Delegated task message cannot be empty." });
              return;
            }
            if (t.message.length > MAX_DELEGATE_MESSAGE_CHARS) {
              sendJson(res, 400, {
                error: `Delegated message exceeds ${MAX_DELEGATE_MESSAGE_CHARS} characters.`,
              });
              return;
            }
            const r = resolveTarget(t.agentId);
            if (!r.agent) {
              sendJson(res, r.status || 400, { error: r.error || "Invalid target agent." });
              return;
            }
            if (seenTargets.has(r.agent.id)) {
              sendJson(res, 400, {
                error: `Duplicate target agent "${r.agent.name}" in the same parallel delegation batch.`,
              });
              return;
            }
            seenTargets.add(r.agent.id);
            resolvedTasks.push({ target: r.agent, message: t.message });
          }

          const inFlight = activeDelegationCounts.get(callerId) || 0;
          if (inFlight + resolvedTasks.length > MAX_CONCURRENT_DELEGATIONS) {
            sendJson(res, 429, {
              error: `Too many concurrent delegations (${inFlight} already running; limit is ${MAX_CONCURRENT_DELEGATIONS}).`,
            });
            return;
          }

          const wait = body.wait !== false;
          const timeoutSec =
            typeof body.timeoutSeconds === "number" && Number.isFinite(body.timeoutSeconds)
              ? Math.max(15, Math.min(600, Math.round(body.timeoutSeconds)))
              : 180;
          const timeoutMs = timeoutSec * 1000;

          if (!wait) {
            const results = resolvedTasks.map(({ target, message }) => {
              const dmId = Store.canonicalBotDmId(caller.id, target.id);
              activeDelegationCounts.set(callerId, (activeDelegationCounts.get(callerId) || 0) + 1);
              incPromptWaiter(target.id);
              void runtime
                .runDelegatedDmTurn({
                  fromAgent: caller,
                  targetAgent: target,
                  message,
                  timeoutMs,
                })
                .catch(() => {})
                .finally(() => {
                  decPromptWaiter(target.id);
                  const cur = (activeDelegationCounts.get(callerId) || 1) - 1;
                  if (cur <= 0) activeDelegationCounts.delete(callerId);
                  else activeDelegationCounts.set(callerId, cur);
                });
              return { agentId: target.id, agentName: target.name, dmId, status: "queued" };
            });
            sendJson(res, 202, { results });
            return;
          }

          const results = await Promise.all(
            resolvedTasks.map(async ({ target, message }) => {
              const dmId = Store.canonicalBotDmId(caller.id, target.id);
              activeDelegationCounts.set(callerId, (activeDelegationCounts.get(callerId) || 0) + 1);
              incPromptWaiter(target.id);
              try {
                const { reply } = await runtime.runDelegatedDmTurn({
                  fromAgent: caller,
                  targetAgent: target,
                  message,
                  timeoutMs,
                });
                return { agentId: target.id, agentName: target.name, dmId, status: "ok", reply };
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                return {
                  agentId: target.id,
                  agentName: target.name,
                  dmId,
                  status: /timed out/i.test(msg) ? "timeout" : "error",
                  error: msg,
                };
              } finally {
                decPromptWaiter(target.id);
                const cur = (activeDelegationCounts.get(callerId) || 1) - 1;
                if (cur <= 0) activeDelegationCounts.delete(callerId);
                else activeDelegationCounts.set(callerId, cur);
              }
            })
          );
          sendJson(res, 200, { results });
          return;
        }

        if (op === "groups" && method === "POST") {
          const body = await readJsonBody(req);
          const action = typeof body.action === "string" ? body.action.trim() : "";

          const isGroupAllowedForCaller = (
            grp: ReturnType<typeof store.getGroup>
          ): { ok: boolean; status?: number; error?: string } => {
            if (!grp || !grp.memberIds.includes(callerId)) {
              return { ok: false, status: 404, error: "Group not found or not accessible." };
            }
            for (const mid of grp.memberIds) {
              if (mid === callerId) continue;
              if (!eligibleById.has(mid)) {
                return {
                  ok: false,
                  status: 403,
                  error: `Group contains agent "${mid}" which is not eligible for "${caller.name}" to orchestrate.`,
                };
              }
            }
            return { ok: true };
          };

          if (action === "list") {
            const groups = store
              .listGroups()
              .filter((g) => isGroupAllowedForCaller(g).ok)
              .map((g) => ({
                id: g.id,
                name: g.name,
                description: g.description,
                memberIds: g.memberIds,
                isRunning: groupRuntime.getStatus(g.id).isRunning,
                lastMessagePreview: g.lastMessagePreview,
                lastActivityAt: g.lastActivityAt,
              }));
            sendJson(res, 200, { groups });
            return;
          }

          if (action === "create") {
            const name = typeof body.name === "string" ? body.name.trim() : "";
            if (!name) {
              sendJson(res, 400, { error: "Group name is required." });
              return;
            }
            const rawMembers = Array.isArray(body.memberIds)
              ? body.memberIds.filter((s): s is string => typeof s === "string")
              : [];
            if (rawMembers.length === 0) {
              sendJson(res, 400, { error: "At least one other memberId is required to create a group." });
              return;
            }

            // Rate-limit group creation so a runaway loop can't spam the user's Groups tab.
            const nowMs = Date.now();
            const recent = (orchestratedGroupCreations.get(callerId) || []).filter(
              (ts) => nowMs - ts < 3_600_000
            );
            if (recent.length >= MAX_GROUPS_PER_HOUR) {
              sendJson(res, 429, {
                error: `Group creation limit reached (${MAX_GROUPS_PER_HOUR}/hour). Reuse an existing group.`,
              });
              return;
            }

            const memberIdSet = new Set<string>([callerId]);
            for (const ref of rawMembers) {
              const r = resolveTarget(ref);
              if (!r.agent) {
                sendJson(res, r.status || 400, { error: r.error || "Invalid group member." });
                return;
              }
              memberIdSet.add(r.agent.id);
            }
            if (memberIdSet.size < 2) {
              sendJson(res, 400, { error: "Group must include at least one other eligible agent." });
              return;
            }
            if (memberIdSet.size > 10) {
              sendJson(res, 400, { error: "Orchestrated groups support at most 10 members." });
              return;
            }

            const initialMsg = typeof body.message === "string" ? body.message.trim() : "";
            if (initialMsg.length > MAX_DELEGATE_MESSAGE_CHARS) {
              sendJson(res, 400, {
                error: `Initial message exceeds ${MAX_DELEGATE_MESSAGE_CHARS} characters.`,
              });
              return;
            }

            recent.push(nowMs);
            orchestratedGroupCreations.set(callerId, recent);

            const group = store.createGroup({
              name: name.slice(0, 80),
              description:
                typeof body.description === "string" ? body.description.trim().slice(0, 300) : undefined,
              color: caller.color,
              memberIds: [...memberIdSet],
            });
            for (const mid of group.memberIds) {
              const member = store.getAgent(mid);
              if (member?.runtime === "docker") {
                await runtime.stopAgent(mid, false, { deferIfBusy: true });
              }
            }
            broadcast({ type: "group_updated", group });

            if (!initialMsg) {
              sendJson(res, 201, { group });
              return;
            }

            const inFlight = activeDelegationCounts.get(callerId) || 0;
            if (inFlight >= MAX_CONCURRENT_DELEGATIONS) {
              sendJson(res, 429, {
                error: `Too many concurrent orchestrations (${inFlight} already running; limit is ${MAX_CONCURRENT_DELEGATIONS}).`,
              });
              return;
            }

            const wait = body.wait !== false;
            const timeoutSec =
              typeof body.timeoutSeconds === "number" && Number.isFinite(body.timeoutSeconds)
                ? Math.max(15, Math.min(600, Math.round(body.timeoutSeconds)))
                : 240;
            activeDelegationCounts.set(callerId, inFlight + 1);
            try {
              const result = await groupRuntime.sendFromAgent(group.id, caller, {
                message: initialMsg,
                wait,
                timeoutMs: timeoutSec * 1000,
              });
              sendJson(res, 201, {
                group: store.getGroup(group.id) || group,
                postedMessage: result.postedMessage,
                queuedAgentIds: result.queuedAgentIds,
                timedOut: result.timedOut,
                replies: result.replies.map((m) => ({
                  agentId: m.agentId,
                  agentName: m.agentName,
                  text: m.text,
                  error: m.error,
                  timestamp: m.timestamp,
                })),
              });
            } finally {
              const cur = (activeDelegationCounts.get(callerId) || 1) - 1;
              if (cur <= 0) activeDelegationCounts.delete(callerId);
              else activeDelegationCounts.set(callerId, cur);
            }
            return;
          }

          if (action === "send") {
            const groupId = typeof body.groupId === "string" ? body.groupId.trim() : "";
            const message = typeof body.message === "string" ? body.message.trim() : "";
            if (!groupId || !message) {
              sendJson(res, 400, { error: "groupId and message are required." });
              return;
            }
            if (message.length > MAX_DELEGATE_MESSAGE_CHARS) {
              sendJson(res, 400, { error: `Message exceeds ${MAX_DELEGATE_MESSAGE_CHARS} characters.` });
              return;
            }
            const grp = store.getGroup(groupId);
            const check = isGroupAllowedForCaller(grp);
            if (!check.ok) {
              sendJson(res, check.status || 403, { error: check.error });
              return;
            }
            const inFlight = activeDelegationCounts.get(callerId) || 0;
            if (inFlight >= MAX_CONCURRENT_DELEGATIONS) {
              sendJson(res, 429, {
                error: `Too many concurrent orchestrations (${inFlight} already running; limit is ${MAX_CONCURRENT_DELEGATIONS}).`,
              });
              return;
            }
            const wait = body.wait !== false;
            const timeoutSec =
              typeof body.timeoutSeconds === "number" && Number.isFinite(body.timeoutSeconds)
                ? Math.max(15, Math.min(600, Math.round(body.timeoutSeconds)))
                : 240;
            activeDelegationCounts.set(callerId, inFlight + 1);
            try {
              const result = await groupRuntime.sendFromAgent(groupId, caller, {
                message,
                wait,
                timeoutMs: timeoutSec * 1000,
              });
              sendJson(res, 200, {
                groupId,
                postedMessage: result.postedMessage,
                queuedAgentIds: result.queuedAgentIds,
                timedOut: result.timedOut,
                replies: result.replies.map((m) => ({
                  agentId: m.agentId,
                  agentName: m.agentName,
                  text: m.text,
                  error: m.error,
                  timestamp: m.timestamp,
                })),
              });
            } finally {
              const cur = (activeDelegationCounts.get(callerId) || 1) - 1;
              if (cur <= 0) activeDelegationCounts.delete(callerId);
              else activeDelegationCounts.set(callerId, cur);
            }
            return;
          }

          if (action === "read") {
            const groupId = typeof body.groupId === "string" ? body.groupId.trim() : "";
            if (!groupId) {
              sendJson(res, 400, { error: "groupId is required." });
              return;
            }
            const grp = store.getGroup(groupId);
            const check = isGroupAllowedForCaller(grp);
            if (!check.ok) {
              sendJson(res, check.status || 403, { error: check.error });
              return;
            }
            const limit =
              typeof body.limit === "number" && Number.isFinite(body.limit)
                ? Math.max(1, Math.min(30, Math.round(body.limit)))
                : 15;
            const msgs = store.getGroupMessages(groupId).slice(-limit);
            sendJson(res, 200, {
              groupId,
              isRunning: groupRuntime.getStatus(groupId).isRunning,
              messages: msgs.map((m) => ({
                role: m.role,
                agentId: m.agentId,
                agentName: m.agentName,
                text: m.text,
                error: m.error,
                timestamp: m.timestamp,
              })),
            });
            return;
          }

          sendJson(res, 400, { error: `Unknown group orchestration action: "${action}"` });
          return;
        }

        if (op === "manage" && method === "POST") {
          if (!caller.canManageAgents) {
            sendJson(res, 403, {
              error: "Agent creation/deletion is not enabled on this orchestrator.",
            });
            return;
          }
          const body = await readJsonBody(req);
          const action = typeof body.action === "string" ? body.action.trim() : "";

          if (action === "create") {
            const name =
              typeof body.name === "string"
                ? body.name.replace(/[\r\n]+/g, " ").trim().slice(0, 80)
                : "";
            if (!name) {
              sendJson(res, 400, { error: "Agent name is required." });
              return;
            }
            if (body.runtime !== undefined && body.runtime !== "docker") {
              sendJson(res, 403, {
                error: "Orchestrators can only create Docker container agents (never host agents).",
              });
              return;
            }
            if (body.canOrchestrate === true || body.canManageAgents === true) {
              sendJson(res, 403, {
                error: "Orchestrators can never create another orchestrator agent.",
              });
              return;
            }
            const callerIsolated = caller.runtime === "docker" && Boolean(caller.networkIsolated);
            if (callerIsolated && body.networkIsolated === false) {
              sendJson(res, 403, {
                error: "A network-isolated orchestrator can only create network-isolated Docker agents.",
              });
              return;
            }
            if (store.listAgents().length >= MAX_TOTAL_AGENTS) {
              sendJson(res, 429, {
                error: `Maximum agent limit (${MAX_TOTAL_AGENTS}) reached. Ask the admin to remove unused agents first.`,
              });
              return;
            }
            const nowMs = Date.now();
            const recent = (orchestratedAgentCreations.get(callerId) || []).filter(
              (ts) => nowMs - ts < 3_600_000
            );
            if (recent.length >= MAX_AGENTS_CREATED_PER_HOUR) {
              sendJson(res, 429, {
                error: `Agent creation rate limit reached (${MAX_AGENTS_CREATED_PER_HOUR}/hour).`,
              });
              return;
            }
            const rawThinking = typeof body.thinkingLevel === "string" ? body.thinkingLevel.trim() : "";
            const thinkingLevel: ThinkingLevel | undefined = rawThinking
              ? VALID_THINKING_LEVELS.has(rawThinking as ThinkingLevel)
                ? (rawThinking as ThinkingLevel)
                : undefined
              : undefined;
            if (rawThinking && !thinkingLevel) {
              sendJson(res, 400, { error: `Invalid thinkingLevel: "${rawThinking}".` });
              return;
            }
            const requestedModel = typeof body.model === "string" ? body.model.trim() : "";
            if (requestedModel) {
              const cfg = store.getInferenceConfig();
              const allowedModels = new Set(cfg.models.map((m) => `${cfg.provider}/${m.id}`));
              allowedModels.add(`${cfg.provider}/${cfg.defaultModel}`);
              if (!allowedModels.has(requestedModel)) {
                sendJson(res, 400, { error: `Unknown or unconfigured model "${requestedModel}".` });
                return;
              }
            }
            const rawColor = typeof body.color === "string" ? body.color.trim() : "";
            const color = /^#[0-9a-fA-F]{6}$/.test(rawColor) ? rawColor : undefined;
            const disabledSkills = Array.isArray(body.disabledSkills)
              ? body.disabledSkills.filter((s): s is string => typeof s === "string")
              : undefined;

            recent.push(nowMs);
            orchestratedAgentCreations.set(callerId, recent);

            // Hard-enforced invariants: Docker-only, never orchestrator, inherits isolation if caller is isolated.
            const created = store.createAgent({
              name,
              description:
                typeof body.description === "string" ? body.description.trim().slice(0, 240) : undefined,
              systemPrompt:
                typeof body.systemPrompt === "string" ? body.systemPrompt.trim().slice(0, 8000) : undefined,
              color,
              model: requestedModel || undefined,
              thinkingLevel,
              runtime: "docker",
              networkIsolated: callerIsolated ? true : body.networkIsolated === true,
              canOrchestrate: false,
              canManageAgents: false,
              createdByAgentId: caller.id,
              disabledSkills,
            });
            runtime.syncWakeHelpers(created.id);
            broadcast({ type: "agent_updated", agent: created });
            sendJson(res, 201, { agent: created });
            return;
          }

          if (action === "delete") {
            const rawRef = typeof body.agentId === "string" ? body.agentId.trim() : "";
            const r = resolveTarget(rawRef);
            if (!r.agent) {
              sendJson(res, r.status || 400, { error: r.error || "Invalid target agent." });
              return;
            }
            const target = r.agent;
            if (target.runtime !== "docker") {
              sendJson(res, 403, { error: "Orchestrators cannot delete host-runtime agents." });
              return;
            }
            if (target.canOrchestrate) {
              sendJson(res, 403, { error: "Orchestrators cannot delete another orchestrator agent." });
              return;
            }
            if (runtime.isRebuilding(target.id) || upgrades.active(target.id)) {
              sendJson(res, 409, { error: "Target agent container is currently upgrading. Try again shortly." });
              return;
            }
            if (
              [...pendingServerUi.values()].some(
                (p) => p.request.agentId === callerId || p.targetAgentId === target.id
              )
            ) {
              sendJson(res, 409, {
                error: "A delete confirmation is already waiting for the admin. Wait for it to resolve first.",
              });
              return;
            }

            const reason =
              typeof body.reason === "string" && body.reason.trim()
                ? body.reason.trim().slice(0, 300)
                : "No reason provided.";
            const timeoutSec = 120;
            const request: PendingUiRequest = {
              id: `del_${crypto.randomUUID()}`,
              agentId: callerId,
              method: "confirm",
              title: `Delete agent "${target.name}"?`,
              message: `@${caller.name} wants to permanently delete "${target.name}" (container, workspace, brain, and crons).\n\nReason: ${reason}`,
              timeout: timeoutSec * 1000,
              expiresAt: Date.now() + timeoutSec * 1000,
            };

            broadcast({ type: "extension_ui_request", agentId: callerId, request });

            const outcome = await new Promise<{ confirmed?: boolean; cancelled?: boolean; timedOut?: boolean }>(
              (resolve) => {
                const timer = setTimeout(() => {
                  if (!pendingServerUi.delete(request.id)) return;
                  broadcast({ type: "extension_ui_resolved", agentId: callerId, requestId: request.id });
                  resolve({ cancelled: true, timedOut: true });
                }, timeoutSec * 1000);
                timer.unref();
                pendingServerUi.set(request.id, { request, targetAgentId: target.id, timer, resolve });
                res.once("close", () => {
                  if (!pendingServerUi.delete(request.id)) return;
                  clearTimeout(timer);
                  broadcast({ type: "extension_ui_resolved", agentId: callerId, requestId: request.id });
                  resolve({ cancelled: true });
                });
              }
            );

            if (!outcome.confirmed) {
              sendJson(res, 200, {
                deleted: false,
                cancelled: true,
                timedOut: Boolean(outcome.timedOut),
                agentId: target.id,
                name: target.name,
                reason: outcome.timedOut ? "Admin confirmation timed out." : "Admin declined deletion.",
              });
              return;
            }

            // Re-verify caller permissions and target eligibility after the admin confirmation window (TOCTOU guard).
            const liveCaller = store.getAgent(callerId);
            if (!liveCaller || !liveCaller.canOrchestrate || !liveCaller.canManageAgents) {
              sendJson(res, 403, {
                error: "Orchestrator agent-management permission was revoked before deletion completed.",
              });
              return;
            }
            const liveTarget = store.getAgent(target.id);
            if (!liveTarget) {
              sendJson(res, 200, { deleted: true, agentId: target.id, name: target.name });
              return;
            }
            if (liveTarget.runtime !== "docker" || liveTarget.canOrchestrate) {
              sendJson(res, 403, {
                error: "Target agent is no longer an eligible Docker worker and cannot be deleted.",
              });
              return;
            }
            if (!store.getDelegateEligibleAgents(callerId).some((a) => a.id === liveTarget.id)) {
              sendJson(res, 403, {
                error: "Target agent is no longer eligible for this orchestrator.",
              });
              return;
            }
            if (runtime.isRebuilding(target.id) || upgrades.active(target.id)) {
              sendJson(res, 409, { error: "Agent container started upgrading before deletion completed." });
              return;
            }
            await deleteAgentFully(target.id);
            sendJson(res, 200, { deleted: true, agentId: target.id, name: target.name });
            return;
          }

          sendJson(res, 400, { error: `Unknown agent management action: "${action}"` });
          return;
        }
      }

      const agentMatch = pathname.match(/^\/api\/agents\/([^/]+)(?:\/([^/]+))?$/);
      if (agentMatch) {
        const agentId = decodeURIComponent(agentMatch[1]);
        const sub = agentMatch[2];
        const agent = store.getAgent(agentId);
        if (!agent) {
          sendJson(res, 404, { error: "Agent not found" });
          return;
        }

        if(sub==="browser" && method==="POST"){
          if(auth.role!=="admin"||!authToken){sendJson(res,403,{error:"Browser supervision requires configured admin authentication"});return;}
          if(agent.runtime!=="docker")throw Error("Browser supervision requires a Docker agent");
          const input=await readJsonBody(req) as unknown as BrowserControl;
          const upgradeFields = () => ({
            upgradePending: upgrades.pending(agentId),
            upgradeWait: upgrades.waitReason(agentId),
            upgradeStatus: upgrades.status(agentId),
            upgradeError: upgrades.error(agentId),
          });
          if (upgrades.active(agentId) || runtime.isRebuilding(agentId)) {
            if (input.action === "status") {
              const compatibility = await browserCompatibility(agentId);
              sendJson(res, 200, { compatibility, ...upgradeFields(), upgradeStatus: "upgrading" });
              return;
            }
            throw Error("Agent container is currently upgrading. Try again shortly.");
          }
          if(input.action==="upgrade"||input.action==="cancel_upgrade"){
            const compatibility=await browserCompatibility(agentId);
            if(input.action==="upgrade"){
              if(!compatibility.imageReady || compatibility.state !== "running" ||
                  (!compatibility.outdated && upgrades.status(agentId) !== "failed")) {
                throw Error("No compatible upgrade available");
              }
              upgrades.schedule(agentId,compatibility.target);
            }else upgrades.cancel(agentId);
            sendJson(res,200,{compatibility,...upgradeFields()});return;
          }
          const report=await browserControl(agentId,input);
          sendJson(res,200,{...report,...upgradeFields()});
          return;
        }
        if (!sub && method === "GET") {
          sendJson(res, 200, {
            agent: {
              ...agent,
              isStreaming: runtime.isStreaming(agentId),
              statusText: runtime.getStatusText(agentId),
              containerState: agent.runtime === "docker" ? getContainerState(agentId) : undefined,
              pendingUi: getPendingUiForAgent(agentId),
            },
          });
          return;
        }

        if (!sub && method === "PATCH") {
          const body = await readJsonBody(req);
          if (typeof body.name === "string" && !body.name.trim()) {
            sendJson(res, 400, { error: "Agent name cannot be empty" });
            return;
          }
          const prevRuntime = agent.runtime;
          const prevNetworkIsolated = Boolean(agent.networkIsolated);
          const prevCanOrchestrate = Boolean(agent.canOrchestrate);
          const prevCanManageAgents = Boolean(agent.canManageAgents);
          const nextRuntime: AgentRuntimeMode | undefined =
            body.runtime === "docker" || body.runtime === "host" ? body.runtime : undefined;
          if (nextRuntime === "host" && store.defaultRuntime === "docker") {
            sendJson(res, 400, { error: "Host VM runtime is disabled; agents must run in Docker containers." });
            return;
          }
          const effectiveRuntime = nextRuntime ?? prevRuntime;
          if (body.networkIsolated === true && effectiveRuntime !== "docker") {
            sendJson(res, 400, { error: "Full network isolation requires Docker container runtime." });
            return;
          }
          const nextDisabledSkills = Array.isArray(body.disabledSkills)
            ? body.disabledSkills.filter((s): s is string => typeof s === "string")
            : undefined;
          const nextExcludedAgents = Array.isArray(body.orchestrateExcludedAgentIds)
            ? body.orchestrateExcludedAgentIds.filter((s): s is string => typeof s === "string")
            : undefined;
          const updated = store.updateAgent(agentId, {
            ...(typeof body.name === "string" ? { name: body.name.trim() } : {}),
            ...(typeof body.description === "string" ? { description: body.description.trim() } : {}),
            ...(typeof body.symbol === "string" ? { symbol: body.symbol } : {}),
            ...(typeof body.color === "string" ? { color: body.color } : {}),
            ...(typeof body.systemPrompt === "string" ? { systemPrompt: body.systemPrompt } : {}),
            ...(typeof body.model === "string" ? { model: body.model } : {}),
            ...(typeof body.thinkingLevel === "string"
              ? { thinkingLevel: body.thinkingLevel as ThinkingLevel }
              : {}),
            ...(typeof body.tools === "string" ? { tools: body.tools } : {}),
            ...(nextRuntime ? { runtime: nextRuntime } : {}),
            ...(typeof body.networkIsolated === "boolean"
              ? { networkIsolated: body.networkIsolated }
              : {}),
            ...(typeof body.canOrchestrate === "boolean"
              ? { canOrchestrate: body.canOrchestrate }
              : {}),
            ...(typeof body.canManageAgents === "boolean"
              ? { canManageAgents: body.canManageAgents }
              : {}),
            ...(nextExcludedAgents !== undefined
              ? { orchestrateExcludedAgentIds: nextExcludedAgents }
              : {}),
            ...(nextDisabledSkills !== undefined ? { disabledSkills: nextDisabledSkills } : {}),
          });
          if (updated) {
            const runtimeChanged = Boolean(nextRuntime && nextRuntime !== prevRuntime);
            const networkChanged = Boolean(updated.networkIsolated) !== prevNetworkIsolated;
            const orchestrateChanged =
              Boolean(updated.canOrchestrate) !== prevCanOrchestrate ||
              Boolean(updated.canManageAgents) !== prevCanManageAgents;
            if (runtimeChanged) {
              await runtime.stopAgent(agentId, prevRuntime === "docker");
              runtime.syncWakeHelpers(agentId);
            } else if (networkChanged && updated.runtime === "docker") {
              const swap = setContainerNetworkIsolation(agentId, Boolean(updated.networkIsolated));
              if (swap.needsRecreate) {
                const wasRunning = getContainerState(agentId) === "running";
                await runtime.stopAgent(agentId, true);
                runtime.syncWakeHelpers(agentId);
                if (wasRunning) {
                  await runtime.restartContainer(agentId);
                }
              } else {
                runtime.syncWakeHelpers(agentId);
                await runtime.reloadAgent(agentId, false);
              }
            } else {
              const needsReload =
                typeof body.name === "string" ||
                typeof body.description === "string" ||
                typeof body.systemPrompt === "string" ||
                typeof body.tools === "string" ||
                orchestrateChanged ||
                nextDisabledSkills !== undefined;
              if (needsReload) {
                await runtime.reloadAgent(agentId, runtime.isStreaming(agentId));
              } else {
                if (typeof body.model === "string") {
                  await runtime.setModel(agentId, body.model).catch(() => runtime.reloadAgent(agentId, runtime.isStreaming(agentId)));
                }
                if (typeof body.thinkingLevel === "string") {
                  await runtime
                    .setThinkingLevel(agentId, body.thinkingLevel as ThinkingLevel)
                    .catch(() => {});
                }
              }
            }
            broadcast({ type: "agent_updated", agent: updated });
          }
          sendJson(res, 200, {
            agent: updated
              ? {
                  ...updated,
                  containerState:
                    updated.runtime === "docker" ? getContainerState(agentId) : undefined,
                }
              : updated,
          });
          return;
        }

        if (!sub && method === "DELETE") {
          if (runtime.isRebuilding(agentId) || upgrades.active(agentId)) {
            sendJson(res, 409, { error: "Agent container is currently upgrading. Wait for it to finish." });
            return;
          }
          await deleteAgentFully(agentId);
          sendJson(res, 200, { deleted: true });
          return;
        }

        if (sub === "messages" && method === "GET") {
          const pendingCredentials = [...pendingCredRequests.values()]
            .filter((p) => p.request.agentId === agentId)
            .map((p) => p.request);
          sendJson(res, 200, {
            ...messagePage(store.getMessages(agentId), url.searchParams),
            isStreaming: runtime.isStreaming(agentId),
            pendingUi: getPendingUiForAgent(agentId),
            pendingCredentials,
            context: runtime.getContextStats(agentId),
          });
          return;
        }

        if (sub === "compact" && method === "POST") {
          const context = await runtime.compact(agentId);
          sendJson(res, 200, { compacted: true, context });
          return;
        }

        if (sub === "prompt" && method === "POST") {
          const body = await readJsonBody(req);
          const message = typeof body.message === "string" ? body.message : "";
          const images = Array.isArray(body.images) ? (body.images as ImageAttachment[]) : undefined;
          const files = Array.isArray(body.files) ? (body.files as FileAttachment[]) : undefined;
          const hasImages = Boolean(images && images.length > 0);
          const hasFiles = Boolean(files && files.length > 0);
          if (!message.trim() && !hasImages && !hasFiles) {
            sendJson(res, 400, { error: "Message, image, or file is required" });
            return;
          }
          const streamingBehavior =
            body.streamingBehavior === "followUp" ? "followUp" : "steer";
          const defaultPrompt =
            hasFiles && !hasImages
              ? "Please inspect the attached file(s)."
              : "Describe the attached image.";
          const result = await runtime.prompt(agentId, {
            message: message.trim() || defaultPrompt,
            images,
            files,
            streamingBehavior,
          });
          sendJson(res, 202, result);
          return;
        }

        if (sub === "abort" && method === "POST") {
          await runtime.abort(agentId);
          sendJson(res, 200, { aborted: true });
          return;
        }

        if (sub === "reset" && method === "POST") {
          await runtime.newSession(agentId);
          sendJson(res, 200, { reset: true });
          return;
        }

        if (sub === "reload" && method === "POST") {
          const deferred = url.searchParams.get("deferred") === "1";
          await runtime.reloadAgent(agentId, deferred);
          sendJson(res, 200, { reloaded: true, deferred });
          return;
        }

        if (sub === "restart" && method === "POST") {
          await runtime.restartContainer(agentId);
          sendJson(res, 200, {
            restarted: true,
            containerState: getContainerState(agentId),
          });
          return;
        }

        if (sub === "rebuild" && method === "POST") {
          await runtime.rebuildContainer(agentId);
          upgrades.clearJob(agentId);
          sendJson(res, 200, {
            rebuilt: true,
            containerState: getContainerState(agentId),
          });
          return;
        }

        if (sub === "ui-response" && method === "POST") {
          const body = await readJsonBody(req);
          const id = typeof body.id === "string" ? body.id : "";
          const ok = respondUiForAgent(agentId, {
            id,
            value: typeof body.value === "string" ? body.value : undefined,
            confirmed: typeof body.confirmed === "boolean" ? body.confirmed : undefined,
            cancelled: typeof body.cancelled === "boolean" ? body.cancelled : undefined,
          });
          sendJson(res, ok ? 200 : 404, { ok });
          return;
        }

        if (sub === "packages" && method === "GET") {
          sendJson(res, 200, {
            packages: store.listAgentPackages(agentId),
            builtInExtensions: store.inspectAgentWorkspace(agentId).builtInExtensions,
          });
          return;
        }

        if (sub === "packages" && method === "POST") {
          const body = await readJsonBody(req);
          const source = typeof body.source === "string" ? body.source.trim() : "";
          if (!source || !/^[A-Za-z0-9@._:/+-]+$/.test(source)) {
            sendJson(res, 400, {
              error:
                "Valid Pi package source is required (e.g. npm:@scope/pkg, git:github.com/org/repo, or https://...).",
            });
            return;
          }
          const piDir = agent.runtime === "docker" ? "/pi-agent" : store.getAgentPaths(agentId).agentDir;
          const resExec = await runtime.execWithEnv(
            agentId,
            `pi install "${source}"`,
            { PI_CODING_AGENT_DIR: piDir },
            120_000
          );
          if (resExec.exitCode !== 0) {
            sendJson(res, 400, {
              error: (resExec.stderr || resExec.stdout || `pi install exited ${resExec.exitCode}`).trim(),
            });
            return;
          }
          await runtime.reloadAgent(agentId, runtime.isStreaming(agentId));
          sendJson(res, 200, {
            installed: true,
            source,
            output: (resExec.stdout || resExec.stderr).trim(),
            packages: store.listAgentPackages(agentId),
          });
          return;
        }

        if (sub === "packages" && method === "DELETE") {
          const source = (url.searchParams.get("source") || "").trim();
          if (!source || !/^[A-Za-z0-9@._:/+-]+$/.test(source)) {
            sendJson(res, 400, { error: "Valid ?source=... query parameter is required." });
            return;
          }
          const piDir = agent.runtime === "docker" ? "/pi-agent" : store.getAgentPaths(agentId).agentDir;
          const resExec = await runtime.execWithEnv(
            agentId,
            `pi remove "${source}"`,
            { PI_CODING_AGENT_DIR: piDir },
            60_000
          );
          if (resExec.exitCode !== 0) {
            sendJson(res, 400, {
              error: (resExec.stderr || resExec.stdout || `pi remove exited ${resExec.exitCode}`).trim(),
            });
            return;
          }
          await runtime.reloadAgent(agentId, runtime.isStreaming(agentId));
          sendJson(res, 200, {
            removed: true,
            source,
            output: (resExec.stdout || resExec.stderr).trim(),
            packages: store.listAgentPackages(agentId),
          });
          return;
        }

        if (sub === "extensions" && method === "PATCH") {
          const body = await readJsonBody(req);
          const extId = typeof body.id === "string" ? body.id.trim() : "";
          const enabled = typeof body.enabled === "boolean" ? body.enabled : undefined;
          if (!extId || enabled === undefined) {
            sendJson(res, 400, { error: "id (string) and enabled (boolean) are required." });
            return;
          }
          const updated = store.setBuiltInExtensionEnabled(agentId, extId, enabled);
          await runtime.reloadAgent(agentId, runtime.isStreaming(agentId));
          if (updated) broadcast({ type: "agent_updated", agent: updated });
          sendJson(res, 200, {
            builtInExtensions: store.inspectAgentWorkspace(agentId).builtInExtensions,
          });
          return;
        }

        if (sub === "skills" && method === "PATCH") {
          const body = await readJsonBody(req);
          const skillName = typeof body.name === "string" ? body.name.trim() : "";
          const enabled = typeof body.enabled === "boolean" ? body.enabled : undefined;
          if (!skillName || enabled === undefined) {
            sendJson(res, 400, { error: "name (string) and enabled (boolean) are required." });
            return;
          }
          const updated = store.setSkillEnabled(agentId, skillName, enabled);
          await runtime.reloadAgent(agentId, runtime.isStreaming(agentId));
          if (updated) broadcast({ type: "agent_updated", agent: updated });
          const ws = store.inspectAgentWorkspace(agentId);
          sendJson(res, 200, {
            skills: ws.skills,
            skillDetails: ws.skillDetails,
          });
          return;
        }

        if (sub === "wake" && method === "POST") {
          const body = await readJsonBody(req);
          const rawMessage =
            typeof body.message === "string"
              ? body.message.trim()
              : typeof body.prompt === "string"
              ? body.prompt.trim()
              : "";
          if (!rawMessage) {
            sendJson(res, 400, { error: "message is required" });
            return;
          }
          const message = rawMessage.slice(0, 8192);
          const label =
            typeof body.label === "string" && body.label.trim()
              ? body.label.trim().slice(0, 60)
              : "Automation";
          const rawCooldown =
            typeof body.cooldownSec === "number" && Number.isFinite(body.cooldownSec)
              ? body.cooldownSec
              : 15;
          const cooldownSec = Math.max(0, Math.min(3600, Math.floor(rawCooldown)));
          const ifBusy = body.ifBusy === "skip" ? "skip" : "queue";

          const cooldownKey = `${agentId}:${label.toLowerCase()}`;
          const now = Date.now();
          const lastFired = wakeCooldowns.get(cooldownKey) || 0;
          if (cooldownSec > 0 && now - lastFired < cooldownSec * 1000) {
            const retryAfterSec = Math.max(1, Math.ceil((cooldownSec * 1000 - (now - lastFired)) / 1000));
            sendJson(res, 429, {
              accepted: false,
              error: `Wake cooldown active for "${label}"`,
              retryAfterSec,
              label,
            });
            return;
          }

          if (ifBusy === "skip" && runtime.isStreaming(agentId)) {
            sendJson(res, 200, {
              accepted: false,
              skipped: true,
              reason: "busy",
              label,
            });
            return;
          }

          wakeCooldowns.set(cooldownKey, now);
          const wakePrompt = `[Automation: ${label}]\n${message}`;
          incPromptWaiter(agentId);
          void runtime
            .promptAndWait(agentId, {
              browserSession: "scheduled-wake-" + crypto.createHash("sha256").update(label).digest("hex").slice(0,16),
              message: wakePrompt,
              source: "wake",
            })
            .then((output) => {
              const trimmed = output.trim();
              if (!trimmed) return; // Silent false-alarm review: no chat clutter, no push notification.
              const latestAgent = store.getAgent(agentId) || agent;
              void pushToDevices(
                `${latestAgent.name} · ${label}`,
                trimmed,
                { agentId, type: "agent_wake" },
                agentSenderMeta(agentId),
                `agent:${agentId}`
              );
            })
            .catch(() => {
              // Errors during agent turns are already surfaced in chat by PiRuntimeManager.
            })
            .finally(() => {
              decPromptWaiter(agentId);
            });

          sendJson(res, 202, {
            accepted: true,
            queued: true,
            label,
          });
          return;
        }

        if (sub === "notify" && method === "POST") {
          const body = await readJsonBody(req);
          const message = typeof body.body === "string" ? body.body.trim() : typeof body.message === "string" ? body.message.trim() : "";
          const rawTitle = typeof body.title === "string" ? body.title.trim() : "";
          const groupId = typeof body.groupId === "string" ? body.groupId.trim() : "";
          if (!message) {
            sendJson(res, 400, { error: "body is required" });
            return;
          }
          const tokens = store.getPushTokens();
          if (groupId) {
            const grp = store.getGroup(groupId);
            if (!grp) {
              sendJson(res, 404, { error: "Group not found" });
              return;
            }
            if (!grp.memberIds.includes(agentId)) {
              sendJson(res, 403, { error: "Agent is not a member of that group" });
              return;
            }
            const title = rawTitle || grp.name;
            await pushToDevices(
              title,
              `${agent.name}: ${message}`,
              { groupId, type: "group_reply" },
              groupSenderMeta(groupId, agentId),
              `group:${groupId}`
            );
            broadcast({ type: "extension_notify", agentId, message: `${title}: ${agent.name}: ${message}`, notifyType: "info" });
            sendJson(res, 200, { sent: true, deviceCount: tokens.length, groupId });
            return;
          }
          const title = rawTitle || agent.name;
          await pushToDevices(
            title,
            message,
            { agentId, type: "agent_notify" },
            agentSenderMeta(agentId),
            `agent:${agentId}`
          );
          broadcast({ type: "extension_notify", agentId, message: `${title}: ${message}`, notifyType: "info" });
          sendJson(res, 200, { sent: true, deviceCount: tokens.length });
          return;
        }

        if (sub === "workspace" && method === "GET") {
          sendJson(res, 200, {
            ...store.inspectAgentWorkspace(agentId),
            credentials: vault.listMetadata(agentId),
            context: runtime.getContextStats(agentId),
            crons: store.listCrons(agentId),
            tasks: store.listTasks(agentId),
          });
          return;
        }

        if (sub === "resources" && method === "GET") {
          const fresh = url.searchParams.get("fresh") === "1";
          const container =
            agent.runtime === "docker" ? await getContainerResources(agentId, { fresh }) : null;
          sendJson(res, 200, {
            runtime: agent.runtime,
            container,
          });
          return;
        }

        if (sub === "crontab" && method === "PATCH") {
          if (auth.role !== "admin" || agent.runtime !== "docker") {
            sendJson(res, 403, { error: "Container schedules require an administrator and Docker agent." });
            return;
          }
          const { id, enabled } = await readJsonBody(req);
          if (typeof id !== "string" || typeof enabled !== "boolean") {
            sendJson(res, 400, { error: "Schedule id and enabled flag required." });
            return;
          }
          const entry = store.readContainerCrontab(agentId).find((row) => row.id === id);
          if (!entry) {
            sendJson(res, 409, { error: "Schedule changed. Refresh and try again." });
            return;
          }
          if (entry.enabled !== enabled) {
            const result = await runtime.execWithEnv(agentId, toggleScript(entry), {}, 15000);
            if (result.exitCode !== 0) {
              sendJson(res, result.exitCode === 42 ? 409 : 502, {
                error: result.exitCode === 42 ? "Schedule changed. Refresh and try again."
                  : "Could not verify container schedule. Refresh to check its state.",
              });
              return;
            }
          }
          const updated = store.readContainerCrontab(agentId).find((row) => row.id === id);
          if (updated?.enabled !== enabled) {
            sendJson(res, 409, { error: "Schedule changed. Refresh and try again." });
            return;
          }
          sendJson(res, 200, { job: publicSchedule(updated) });
          return;
        }

        if (sub === "crontab" && method === "DELETE") {
          const rawLine = url.searchParams.get("line");
          if (rawLine) {
            const paths = store.getAgentPaths(agentId);
            const file = path.join(paths.agentDir, "crontab.txt");
            const cur = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
            const kept = cur
              .split(/\r?\n/)
              .filter((l) => l.trim() !== rawLine.trim())
              .join("\n")
              .trim();
            if (kept) {
              fs.writeFileSync(file, kept + "\n", "utf8");
              await runtime.execWithEnv(agentId, "crontab /pi-agent/crontab.txt", {}, 15_000).catch(() => {});
            } else {
              fs.rmSync(file, { force: true });
              await runtime.execWithEnv(agentId, "crontab -r 2>/dev/null || true", {}, 15_000).catch(() => {});
            }
          } else {
            fs.rmSync(path.join(store.getAgentPaths(agentId).agentDir, "crontab.txt"), { force: true });
            await runtime.execWithEnv(agentId, "crontab -r 2>/dev/null || true", {}, 15_000).catch(() => {});
          }
          sendJson(res, 200, { containerCrontab: store.readContainerCrontab(agentId) });
          return;
        }
      }

      if (/^\/api\/(crons|tasks)(?:\/|$)/.test(pathname)) {
        await jobsApi(req,res,url,auth,store,broadcast,executeCronJob,executeTask);
        return;
      }

      // --- Apple Shortcuts / Action Button Prompt Endpoint ---
      if (pathname === "/api/shortcut/prompt" && method === "POST") {
        const body = await readJsonBody(req);
        const message = typeof body.message === "string" ? body.message.trim() : "";
        if (!message) {
          sendJson(res, 400, { error: "message is required" });
          return;
        }
        const query = typeof body.agent === "string" ? body.agent.trim().toLowerCase() : "";
        const allAgents = store.listAgents();
        const names=allAgents.filter(a=>a.name.toLowerCase()===query);
        const target=query ? allAgents.find(a=>a.id.toLowerCase()===query) ?? (names.length===1 ? names[0] : undefined) : allAgents[0];
        if (!target) {
          sendJson(res, 404, { error: "No agent available" });
          return;
        }
        if (body.wait === true) {
          const reply = await runtime.promptAndWait(target.id, {
            message,
            source: "task",
          });
          sendJson(res, 200, {
            ok: true,
            agentId: target.id,
            agentName: target.name,
            reply,
          });
          return;
        }
        await runtime.prompt(target.id, {
          message,
        });
        sendJson(res, 202, {
          ok: true,
          agentId: target.id,
          agentName: target.name,
          queued: true,
        });
        return;
      }

      // --- Group Chats ---
      if (pathname === "/api/groups" && method === "GET") {
        const groups = store.listGroups().map((g) => ({
          ...g,
          ...groupRuntime.getStatus(g.id),
        }));
        sendJson(res, 200, { groups });
        return;
      }

      // --- Bot-to-Bot DMs (admin visibility for delegated peer conversations) ---
      if (pathname === "/api/bot-dms" && method === "GET") {
        const dms = store.listBotDms().map((dm) => ({
          ...dm,
          context: store.getBotDmContextStats(dm.id) ?? dm.context,
          ...runtime.getBotDmStatus(dm.id),
        }));
        sendJson(res, 200, { dms });
        return;
      }

      const botDmMatch = pathname.match(/^\/api\/bot-dms\/([^/]+)(?:\/(.+))?$/);
      if (botDmMatch) {
        const dmId = decodeURIComponent(botDmMatch[1]);
        const sub = botDmMatch[2];
        const dm = store.getBotDm(dmId);
        if (!dm) {
          sendJson(res, 404, { error: `Bot DM not found: ${dmId}` });
          return;
        }
        if (sub === "messages" && method === "GET") {
          const context = store.getBotDmContextStats(dmId) ?? dm.context;
          sendJson(res, 200, {
            dm: { ...dm, context, ...runtime.getBotDmStatus(dmId) },
            messages: store.getBotDmMessages(dmId),
            context,
            ...runtime.getBotDmStatus(dmId),
          });
          return;
        }
        if (sub === "compact" && method === "POST") {
          const result = await runtime.compactBotDm(dmId);
          sendJson(res, 200, { ok: result.errors.length === 0, ...result });
          return;
        }
        if (sub === "clear" && method === "POST") {
          runtime.abortBotDm(dmId);
          const cleared = store.clearBotDmMessages(dmId);
          if (cleared) broadcast({ type: "bot_dm_updated", dm: cleared });
          sendJson(res, 200, { cleared: true, dm: cleared });
          return;
        }
        if (!sub && method === "DELETE") {
          runtime.abortBotDm(dmId);
          store.deleteBotDm(dmId);
          broadcast({ type: "bot_dm_deleted", dmId });
          sendJson(res, 200, { deleted: true });
          return;
        }
      }

      if (pathname === "/api/groups" && method === "POST") {
        const body = await readJsonBody(req);
        const name = typeof body.name === "string" ? body.name.trim() : "";
        const memberIds = Array.isArray(body.memberIds)
          ? body.memberIds.filter((x): x is string => typeof x === "string")
          : [];
        if (!name) {
          sendJson(res, 400, { error: "name is required" });
          return;
        }
        if (memberIds.length === 0) {
          sendJson(res, 400, { error: "Select at least one agent" });
          return;
        }
        const group = store.createGroup({
          name,
          description: typeof body.description === "string" ? body.description : undefined,
          color: typeof body.color === "string" ? body.color : undefined,
          memberIds,
        });
        for (const aid of group.memberIds) {
          void runtime.stopAgent(aid, true, { deferIfBusy: true }).catch(() => {});
        }
        broadcast({ type: "group_updated", group });
        sendJson(res, 201, { group });
        return;
      }

      const groupMatch = pathname.match(/^\/api\/groups\/([^/]+)(?:\/(.+))?$/);
      if (groupMatch) {
        const groupId = decodeURIComponent(groupMatch[1]);
        const sub = groupMatch[2];
        const group = store.getGroup(groupId);

        if (!group) {
          sendJson(res, 404, { error: `Group not found: ${groupId}` });
          return;
        }

        if (!sub && method === "GET") {
          sendJson(res, 200, { group: { ...group, ...groupRuntime.getStatus(groupId) } });
          return;
        }

        if (!sub && method === "PATCH") {
          const prevMemberIds = [...group.memberIds];
          const body = await readJsonBody(req);
          const nextMemberIds = Array.isArray(body.memberIds)
            ? body.memberIds.filter((x): x is string => typeof x === "string")
            : undefined;
          if (nextMemberIds) {
            const touched = new Set([...prevMemberIds, ...nextMemberIds]);
            for (const aid of touched) {
              if (prevMemberIds.includes(aid) === nextMemberIds.includes(aid)) continue;
              if (runtime.isRebuilding(aid) || upgrades.active(aid)) {
                sendJson(res, 409, { error: "A group member container is currently upgrading. Try again shortly." });
                return;
              }
            }
          }
          const updated = store.updateGroup(groupId, {
            name: typeof body.name === "string" ? body.name : undefined,
            description: typeof body.description === "string" ? body.description : undefined,
            color: typeof body.color === "string" ? body.color : undefined,
            memberIds: nextMemberIds,
          });
          if (!updated) {
            sendJson(res, 404, { error: `Group not found: ${groupId}` });
            return;
          }
          // If membership changed, stop affected agents so Docker updates their /groups/<id> volume mounts.
          const changedMembers = new Set<string>();
          for (const id of prevMemberIds) {
            if (!updated.memberIds.includes(id)) changedMembers.add(id);
          }
          for (const id of updated.memberIds) {
            if (!prevMemberIds.includes(id)) changedMembers.add(id);
          }
          for (const aid of changedMembers) {
            void runtime.stopAgent(aid, true, { deferIfBusy: true }).catch(() => {});
          }
          broadcast({ type: "group_updated", group: updated });
          sendJson(res, 200, { group: updated });
          return;
        }

        if (!sub && method === "DELETE") {
          if (group.memberIds.some((aid) => runtime.isRebuilding(aid) || upgrades.active(aid))) {
            sendJson(res, 409, { error: "A group member container is currently upgrading. Try again shortly." });
            return;
          }
          const prevMemberIds = [...group.memberIds];
          groupRuntime.abort(groupId);
          store.deleteGroup(groupId);
          // Detach/remove member containers first so Docker releases its mount ref before volume deletion.
          await Promise.all(prevMemberIds.map((aid) => runtime.stopAgent(aid, true).catch(() => {})));
          removeGroupVolume(groupId);
          broadcast({ type: "group_deleted", groupId });
          sendJson(res, 200, { deleted: true });
          return;
        }

        if (sub === "info" && method === "GET") {
          const brainPath = store.getGroupBrainPath(groupId);
          sendJson(res, 200, {
            group: { ...group, ...groupRuntime.getStatus(groupId) },
            whiteboard: store.getGroupWhiteboard(groupId),
            brainStats: getBrainStats(brainPath),
            volumeName: getGroupVolumeName(groupId),
            sharedDir: `/groups/${groupId}`,
          });
          return;
        }

        if (sub === "whiteboard" && method === "PUT") {
          const body = await readJsonBody(req);
          const content = typeof body.content === "string" ? body.content : "";
          const saved = store.setGroupWhiteboard(groupId, content);
          sendJson(res, 200, { whiteboard: saved });
          return;
        }

        if (sub === "brain/query" && method === "POST") {
          const body = await readJsonBody(req);
          const mode = typeof body.mode === "string" ? body.mode : "fts";
          const brainPath = store.getGroupBrainPath(groupId);
          if (mode === "schema") {
            sendJson(res, 200, { schema: BRAIN_SCHEMA_SUMMARY });
            return;
          }
          if (mode === "stats") {
            sendJson(res, 200, { stats: getBrainStats(brainPath) });
            return;
          }
          if (mode === "state") {
            const includeDone = body.query === "all" || body.includeDone === true;
            const limit = typeof body.limit === "number" ? body.limit : includeDone ? 20 : 10;
            const states = listWorkingState(brainPath, { includeDone, limit });
            sendJson(res, 200, { states, count: states.length });
            return;
          }
          if (mode === "sql") {
            const sql = typeof body.query === "string" ? body.query : "";
            const limit = typeof body.limit === "number" ? body.limit : 50;
            sendJson(res, 200, { rows: runReadOnlyBrainSql(brainPath, sql, limit) });
            return;
          }
          const query = typeof body.query === "string" ? body.query : "";
          const table = typeof body.table === "string" ? body.table : undefined;
          const limit = typeof body.limit === "number" ? body.limit : 10;
          sendJson(res, 200, { hits: searchBrainFts(brainPath, query, { table, limit }) });
          return;
        }

        if (sub === "brain/write" && method === "POST") {
          const body = await readJsonBody(req);
          const action = typeof body.action === "string" ? body.action : "memory";
          const brainPath = store.getGroupBrainPath(groupId);
          if (action === "lesson") {
            const id = recordLesson(brainPath, {
              domain: typeof body.domain === "string" ? body.domain : "group",
              triggerPattern: typeof body.triggerPattern === "string" ? body.triggerPattern : "group",
              mistakeOrContext: typeof body.mistakeOrContext === "string" ? body.mistakeOrContext : "",
              takeaway: typeof body.takeaway === "string" ? body.takeaway : String(body.content || ""),
              skillRef: typeof body.skillRef === "string" ? body.skillRef : undefined,
            });
            sendJson(res, 200, { ok: true, id });
            return;
          }
          if (action === "episode") {
            const id = recordEpisode(brainPath, {
              title: typeof body.title === "string" ? body.title : "Group episode",
              userPrompt: typeof body.userPrompt === "string" ? body.userPrompt : "",
              summary: typeof body.summary === "string" ? body.summary : String(body.content || ""),
              outcome: typeof body.outcome === "string" ? body.outcome : "done",
              tags: typeof body.tags === "string" ? body.tags : "group",
            });
            sendJson(res, 200, { ok: true, id });
            return;
          }
          if (action === "entity") {
            const id = upsertEntity(brainPath, {
              kind: typeof body.kind === "string" ? body.kind : "item",
              name: typeof body.name === "string" ? body.name : String(body.topic || "item"),
              attributes:
                body.attributes && typeof body.attributes === "object"
                  ? (body.attributes as Record<string, unknown>)
                  : undefined,
              notes: typeof body.notes === "string" ? body.notes : String(body.content || ""),
            });
            sendJson(res, 200, { ok: true, id });
            return;
          }
          if (action === "state") {
            const out = upsertWorkingState(brainPath, {
              key: typeof body.key === "string" ? body.key : "",
              title: typeof body.title === "string" ? body.title : undefined,
              status: typeof body.status === "string" ? body.status : undefined,
              goal: typeof body.goal === "string" ? body.goal : undefined,
              progress: typeof body.progress === "string" ? body.progress : undefined,
              nextStep: typeof body.nextStep === "string" ? body.nextStep : undefined,
              blockers: typeof body.blockers === "string" ? body.blockers : undefined,
              artifacts: Array.isArray(body.artifacts) ? body.artifacts.map(String) : undefined,
            });
            sendJson(res, 200, { ok: true, ...out });
            return;
          }
          if (action === "delete") {
            const table = typeof body.table === "string" ? body.table : "memories";
            const rowId = typeof body.rowId === "number" ? body.rowId : 0;
            const deleted = deleteBrainRow(brainPath, table, rowId);
            sendJson(res, 200, { ok: true, deleted });
            return;
          }
          const id = upsertMemory(brainPath, {
            category: typeof body.category === "string" ? body.category : "decision",
            topic: typeof body.topic === "string" ? body.topic : "group",
            content: typeof body.content === "string" ? body.content : "",
          });
          sendJson(res, 200, { ok: true, id });
          return;
        }

        if (sub === "compact" && method === "POST") {
          if (group.memberIds.some((aid) => runtime.isRebuilding(aid) || upgrades.active(aid))) {
            sendJson(res, 409, { error: "A group member container is currently upgrading. Try again shortly." });
            return;
          }
          const result = await groupRuntime.compactGroup(groupId);
          sendJson(res, 200, { ok: true, ...result });
          return;
        }

        if (sub === "messages" && method === "GET") {
          sendJson(res, 200, {
            group,
            ...messagePage(store.getGroupMessages(groupId), url.searchParams),
            ...groupRuntime.getStatus(groupId),
          });
          return;
        }

        if (sub === "prompt" && method === "POST") {
          if (group.memberIds.some((aid) => runtime.isRebuilding(aid) || upgrades.active(aid))) {
            sendJson(res, 409, { error: "A group member container is currently upgrading. Try again shortly." });
            return;
          }
          const body = await readJsonBody(req);
          const message = typeof body.message === "string" ? body.message.trim() : "";
          const images = Array.isArray(body.images) ? (body.images as ImageAttachment[]) : undefined;
          const files = Array.isArray(body.files) ? (body.files as FileAttachment[]) : undefined;
          if (!message && (!images || images.length === 0) && (!files || files.length === 0)) {
            sendJson(res, 400, { error: "message is required" });
            return;
          }
          const result = groupRuntime.sendPrompt(groupId, { message, images, files });
          sendJson(res, 202, { ok: true, ...result });
          return;
        }

        if (sub === "abort" && method === "POST") {
          groupRuntime.abort(groupId);
          sendJson(res, 200, { aborted: true });
          return;
        }

        if (sub === "reset" && method === "POST") {
          groupRuntime.abort(groupId);
          store.clearGroupMessages(groupId);
          for (const memberId of group.memberIds) {
            store.purgePiSessionFiles(memberId, `group-${groupId}-${memberId}`);
          }
          const refreshed = store.getGroup(groupId);
          if (refreshed) broadcast({ type: "group_updated", group: refreshed });
          sendJson(res, 200, { reset: true });
          return;
        }
      }

      // --- Push Tokens ---
      if (pathname === "/api/push-tokens" && method === "GET") {
        sendJson(res, 200, {
          count: store.getPushTokens().length,
          relayConfigured: Boolean(pushRelayUrl),
        });
        return;
      }

      if (pathname === "/api/push-tokens" && method === "POST") {
        const body = await readJsonBody(req);
        if (typeof body.token === "string") {
          store.addPushToken(body.token);
        }
        sendJson(res, 200, {
          registered: true,
          count: store.getPushTokens().length,
          relayConfigured: Boolean(pushRelayUrl),
        });
        return;
      }

      if (pathname === "/api/push-tokens/test" && method === "POST") {
        const tokens = store.getPushTokens();
        if (tokens.length === 0) {
          sendJson(res, 400, { error: "No iOS push token registered yet. Tap Enable in Settings first." });
          return;
        }
        const firstAgent = store.listAgents()[0];
        const result = await pushToDevices(
          firstAgent?.name || "BNKBot",
          "Push notifications via your APNs relay are working!",
          { type: "test", ...(firstAgent ? { agentId: firstAgent.id } : {}) },
          firstAgent ? { name: firstAgent.name, color: firstAgent.color || "#0A84FF" } : undefined,
          firstAgent ? `agent:${firstAgent.id}` : undefined
        );
        if (result.delivered === 0 && result.lastError) {
          sendJson(res, 502, {
            sent: false,
            error: result.lastError,
            deviceCount: tokens.length,
            relayConfigured: Boolean(pushRelayUrl),
          });
          return;
        }
        sendJson(res, 200, {
          sent: true,
          delivered: result.delivered,
          deviceCount: tokens.length,
          relayConfigured: Boolean(pushRelayUrl),
        });
        return;
      }

      sendJson(res, 404, { error: `Not found: ${method} ${pathname}` });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      sendJson(res, 400, { error: message });
    }
  });

  const wss = new WebSocketServer({ noServer: true });

  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    if (url.pathname !== "/ws" || !isAuthorized(req, url)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });

  wss.on("connection", (ws) => {
    clients.add(ws);
    ws.on("close", () => clients.delete(ws));
    ws.on("error", () => clients.delete(ws));
    // Replay any in-flight UI or credential prompts so a phone waking from a push notification
    // immediately sees the prompt on reconnect.
    for (const agent of store.listAgents()) {
      for (const req of getPendingUiForAgent(agent.id)) {
        if (ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify({ type: "extension_ui_request", agentId: agent.id, request: req }));
        }
      }
    }
    for (const pending of pendingCredRequests.values()) {
      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify({ type: "credential_request", request: pending.request }));
      }
    }
    ws.on("message", async (raw) => {
      try {
        const msg = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
        if (msg.type === "ping") {
          ws.send(JSON.stringify({ type: "pong", ts: Date.now() }));
        } else if (msg.type === "ui_response" && typeof msg.agentId === "string" && typeof msg.id === "string") {
          respondUiForAgent(msg.agentId, {
            id: msg.id,
            value: typeof msg.value === "string" ? msg.value : undefined,
            confirmed: typeof msg.confirmed === "boolean" ? msg.confirmed : undefined,
            cancelled: typeof msg.cancelled === "boolean" ? msg.cancelled : undefined,
          });
        }
      } catch {
        // ignore malformed client frames
      }
    });
  });

  // Cron scheduler: checks once per minute aligned to minute boundaries.
  let cronTimer: NodeJS.Timeout | null = null;
  let modelSyncTimer: NodeJS.Timeout | null = null;
  let lastTickMinute = "";

  const runCronTick = (now: Date = new Date()): Promise<void>[] => {
    const key = String(Math.floor(now.getTime()/60000));
    if (key === lastTickMinute) return [];
    lastTickMinute = key;

    const effectiveTz = detectHostTimezone({ preferred: store.getUserProfile().timezone });
    const triggered: Promise<void>[] = [];
    for (const cron of store.listCrons()) {
      if (!cron.enabled) continue;
      try {
        if (matchesCron(cron.schedule, now, effectiveTz)) {
          triggered.push(executeCronJob(cron.id));
        }
      } catch {
        // invalid expression already prevented on write
      }
    }
    return triggered;
  };

  return {
    store,
    runtime,
    server,
    runCronTick,
    syncModelsNow: () => syncInferenceFromApi(),
    async start(): Promise<{ port: number; host: string }> {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.off("error", reject);
          const addr = server.address();
          if (addr && typeof addr === "object") {
            actualPort = addr.port;
          }
          resolve();
        });
      });

      runtime.syncWakeHelpers();
      upgradeTimer=setInterval(()=>{
        if (!authToken || (!upgrades.automatic && !upgrades.hasPending()) || readUpdateStatus()?.running) return;
        if (upgrades.automatic && Date.now() >= nextDiscovery) {
          nextDiscovery = Date.now() + 60_000;
          void upgrades.discover(store.listAgents()).catch(() => console.warn("Cannot check for new browser images"));
        }
        if (!upgrades.hasPending()) return;
        void upgrades.tick(
          id => {
            if (readUpdateStatus()?.running) return "VM maintenance is running.";
            if (runtime.isRebuilding(id)) return "Container is currently rebuilding.";
            if (activePromptWaiters.has(id)) return "A scheduled task or wake prompt is running.";
            if (getPendingUiForAgent(id).length ||
                [...pendingServerUi.values()].some(p => p.targetAgentId === id) ||
                [...pendingCredRequests.values()].some(p => p.request.agentId === id)) return "Agent is waiting for input.";
            if (runtime.getContextStats(id)?.compacting) return "Agent is compacting its context.";
            if (runtime.isStreaming(id) || runtime.isInDelegatedTurn(id)) return "Agent is responding.";
            if (store.getAgentGroupIds(id).some(g => groupRuntime.getStatus(g).isRunning)) return "A group chat is active.";
          },
          (id, image) => runtime.rebuildContainer(id, image)
        ).catch(() => console.error("Could not check pending browser upgrades"));
      },15000);
      upgradeTimer.unref();

      if (opts.enableCronLoop !== false) {
        cronTimer = setInterval(runCronTick, 15_000);
        // Auto-sync live models, context windows, and reachability on startup and periodically.
        void syncInferenceFromApi();
        if (modelSyncIntervalMs > 0) {
          modelSyncTimer = setInterval(() => {
            void syncInferenceFromApi();
          }, modelSyncIntervalMs);
          modelSyncTimer.unref();
        }
      }
      return { port: actualPort, host };
    },
    async close(): Promise<void> {
      clearInterval(upgradeTimer);upgrades.clear();
      if (modelSyncTimer) {
        clearInterval(modelSyncTimer);
        modelSyncTimer = null;
      }
      for (const waiter of pendingCredRequests.values()) {
        clearTimeout(waiter.timer);
        waiter.resolve({ cancelled: true });
      }
      pendingCredRequests.clear();
      for (const waiter of pendingServerUi.values()) {
        clearTimeout(waiter.timer);
        waiter.resolve({ cancelled: true });
      }
      pendingServerUi.clear();
      if (cronTimer) {
        clearInterval(cronTimer);
        cronTimer = null;
      }
      for (const ws of clients) ws.close();
      clients.clear();
      wss.close();
      groupRuntime.shutdownAll();
      await runtime.stopAll();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      operations.db.close();
    },
  };
}

// Direct CLI entry point
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const app = createBnkServer();
  const { port, host } = await app.start();
  const addrs = getNetworkAddresses();
  const inf = app.store.getPublicInferenceConfig();
  console.log(`bnk-agentd listening on http://${host}:${port}`);
  if (addrs.lan.length) console.log(`  LAN:       http://${addrs.lan[0]}:${port}`);
  if (addrs.tailscale.length) console.log(`  Tailscale: http://${addrs.tailscale[0]}:${port}`);
  console.log(`  Inference: ${inf.baseUrl} (${inf.provider}/${inf.defaultModel})`);

  const shutdown = async () => {
    console.log("\nShutting down bnk-agentd...");
    await app.close();
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}
