import { publicSchedule } from "./container-cron.ts";
import type { IncomingMessage, ServerResponse } from "node:http";
import { readJsonBody, sendJson } from "./http.ts";
import type { Store } from "./store.ts";
import type { ServerEvent } from "./types.ts";

export async function jobsApi(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  auth: { role: "agent"; agentId: string } | { role: "admin" },
  store: Store,
  broadcast: (e: ServerEvent) => void,
  executeCronJob: (id: string) => Promise<void>,
  executeTask: (id: string) => Promise<void>,
) {
  const { pathname } = url;
  const method = req.method;
  // --- Crons ---
  if (pathname === "/api/crons" && method === "GET") {
    const agentId = auth.role === "agent" ? auth.agentId : url.searchParams.get("agentId") || undefined;
    const containerCrons = auth.role === "admin" && url.searchParams.get("includeContainer") === "1"
      ? store.listAgents()
      .filter((a) => a.runtime === "docker" && (!agentId || a.id === agentId))
      .flatMap((a) => store.readContainerCrontab(a.id).map(publicSchedule)) : undefined;
    sendJson(res, 200, { crons: store.listCrons(agentId), containerCrons });
    return;
  }

  if (pathname === "/api/crons" && method === "POST") {
    const body = await readJsonBody(req);
    const agentId = typeof body.agentId === "string" ? body.agentId : "";
    if (auth.role === "agent" && agentId !== auth.agentId) {
      sendJson(res, 403, { error: "Scoped agent token can only create crons for itself" });
      return;
    }
    const name = typeof body.name === "string" ? body.name.trim() : "";
    const schedule = typeof body.schedule === "string" ? body.schedule.trim() : "";
    const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
    const groupId = typeof body.groupId === "string" ? body.groupId.trim() : "";
    if (!agentId || !store.getAgent(agentId)) {
      sendJson(res, 400, { error: "Valid agentId is required" });
      return;
    }
    if (!name || !schedule || !prompt) {
      sendJson(res, 400, { error: "name, schedule, and prompt are required" });
      return;
    }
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
    const cron = store.createCron({
      agentId,
      ...(groupId ? { groupId } : {}),
      name,
      schedule,
      prompt,
      enabled: typeof body.enabled === "boolean" ? body.enabled : true,
    });
    broadcast({ type: "cron_updated", cron });
    sendJson(res, 201, { cron });
    return;
  }

  const cronMatch = pathname.match(/^\/api\/crons\/([^/]+)(?:\/([^/]+))?$/);
  if (cronMatch) {
    const cronId = decodeURIComponent(cronMatch[1]);
    const sub = cronMatch[2];
    if (!store.getCron(cronId)) {
      sendJson(res, 404, { error: "Cron job not found" });
      return;
    }
    if (!sub && method === "PATCH") {
      const body = await readJsonBody(req);
      const cron = store.updateCron(cronId, {
        ...(typeof body.name === "string" ? { name: body.name } : {}),
        ...(typeof body.schedule === "string" ? { schedule: body.schedule } : {}),
        ...(typeof body.prompt === "string" ? { prompt: body.prompt } : {}),
        ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
        ...(typeof body.agentId === "string" && auth.role === "admin" ? { agentId: body.agentId } : {}),
      });
      if (cron) broadcast({ type: "cron_updated", cron });
      sendJson(res, 200, { cron });
      return;
    }
    if (!sub && method === "DELETE") {
      store.deleteCron(cronId);
      broadcast({ type: "cron_deleted", cronId });
      sendJson(res, 200, { deleted: true });
      return;
    }
    if (sub === "run" && method === "POST") {
      void executeCronJob(cronId);
      sendJson(res, 202, { started: true });
      return;
    }
  }

  // --- Tasks ---
  if (pathname === "/api/tasks" && method === "GET") {
    const agentId = auth.role === "agent" ? auth.agentId : url.searchParams.get("agentId") || undefined;
    sendJson(res, 200, { tasks: store.listTasks(agentId) });
    return;
  }

  if (pathname === "/api/tasks" && method === "POST") {
    const body = await readJsonBody(req);
    const agentId = typeof body.agentId === "string" ? body.agentId : "";
    if (auth.role === "agent" && agentId !== auth.agentId) {
      sendJson(res, 403, { error: "Scoped agent token can only create tasks for itself" });
      return;
    }
    const title = typeof body.title === "string" ? body.title.trim() : "";
    const prompt = typeof body.prompt === "string" ? body.prompt.trim() : title;
    if (!agentId || !store.getAgent(agentId)) {
      sendJson(res, 400, { error: "Valid agentId is required" });
      return;
    }
    if (!title) {
      sendJson(res, 400, { error: "Task title is required" });
      return;
    }
    const task = store.createTask({ agentId, title, prompt });
    broadcast({ type: "task_updated", task });
    if (body.runNow === true) {
      void executeTask(task.id);
    }
    sendJson(res, 201, { task });
    return;
  }

  const taskMatch = pathname.match(/^\/api\/tasks\/([^/]+)(?:\/([^/]+))?$/);
  if (taskMatch) {
    const taskId = decodeURIComponent(taskMatch[1]);
    const sub = taskMatch[2];
    if (!store.getTask(taskId)) {
      sendJson(res, 404, { error: "Task not found" });
      return;
    }
    if (!sub && method === "PATCH") {
      const body = await readJsonBody(req);
      const task = store.updateTask(taskId, {
        ...(typeof body.title === "string" ? { title: body.title } : {}),
        ...(typeof body.prompt === "string" ? { prompt: body.prompt } : {}),
        ...(body.status === "pending" ||
        body.status === "running" ||
        body.status === "done" ||
        body.status === "failed"
          ? { status: body.status }
          : {}),
        ...(typeof body.result === "string" ? { result: body.result } : {}),
      });
      if (task) broadcast({ type: "task_updated", task });
      sendJson(res, 200, { task });
      return;
    }
    if (!sub && method === "DELETE") {
      store.deleteTask(taskId);
      broadcast({ type: "task_deleted", taskId });
      sendJson(res, 200, { deleted: true });
      return;
    }
    if (sub === "run" && method === "POST") {
      void executeTask(taskId);
      sendJson(res, 202, { started: true });
      return;
    }
  }

  sendJson(res, 404, { error: "Unknown job operation" });
}
