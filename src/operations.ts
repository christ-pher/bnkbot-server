import type { OperationsApi, Run } from "./contract.ts";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import type { ServerEvent } from "./types.ts";
import type { Store } from "./store.ts";
import { computeNextRun } from "./cron.ts";
import { detectHostTimezone } from "./docker.ts";
import { openBrain } from "./brain.ts";

export class Operations {
  db: DatabaseSync;
  constructor(file: string) {
    this.db = new DatabaseSync(file);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY, thread TEXT, agentId TEXT, model TEXT,
        source TEXT, started INTEGER, finished INTEGER, status TEXT, tokens INTEGER DEFAULT 0, tools TEXT DEFAULT '[]', error TEXT);
      CREATE INDEX IF NOT EXISTS run_thread ON runs(thread,status);
      CREATE INDEX IF NOT EXISTS recent_runs ON runs(started);
      CREATE TABLE IF NOT EXISTS muted(agentId TEXT PRIMARY KEY);
      UPDATE runs SET status='interrupted',finished=MAX(started, unixepoch()*1000) WHERE finished IS NULL;
    `);
  }
  queue(id: string, agentId: string, source: string, store: Store) {
    this.db
      .prepare(
        "INSERT INTO runs(id,thread,agentId,model,source,started,status) VALUES(?,?,?,?,?,?,'queued')",
      )
      .run(id, "agent:" + agentId, agentId, store.getAgent(agentId)?.model ?? "", source, Date.now());
  }

  finishQueued(id: string, failed: boolean) {
    this.db
      .prepare("UPDATE runs SET status=?,finished=? WHERE id=? AND status='queued'")
      .run(failed ? "failed" : "completed", Date.now(), id);
  }

  observe(e: ServerEvent, store: Store) {
    const group = "groupId" in e && e.groupId;
    const agent = "agentId" in e ? e.agentId : e.type === "group_status" ? e.activeAgentId : undefined;
    const thread = group ? "group:" + group : "agent:" + agent;
    const finish = (status: string, error: string | null = null) =>
      this.db
        .prepare("UPDATE runs SET status=?,finished=?,error=? WHERE thread=? AND status='running'")
        .run(status, Date.now(), error, thread);
    if (
      (e.type === "agent_status" && e.isStreaming && e.source) ||
      (e.type === "group_status" && e.isRunning && agent)
    ) {
      finish("interrupted");
      if (e.type === "agent_status" && e.source !== "chat") {
        const promoted = this.db
          .prepare(
            "UPDATE runs SET status='running',started=? WHERE id=(SELECT id FROM runs WHERE thread=? AND source=? AND status='queued' ORDER BY rowid LIMIT 1)",
          )
          .run(Date.now(), thread, e.source!);
        if (promoted.changes) return;
      }
      this.db
        .prepare(
          "INSERT INTO runs(id,thread,agentId,model,source,started,status) VALUES(?,?,?,?,?,?,'running')",
        )
        .run(
          randomUUID(),
          thread,
          agent!,
          store.getAgent(agent!)?.model ?? "",
          e.type === "group_status" ? "group" : e.source!,
          Date.now(),
        );
    } else if (e.type === "run_settled")
      finish(
        e.aborted ? "interrupted" : e.failed ? "failed" : "completed",
        e.failed ? "Agent reported an error" : null,
      );
    else if (e.type === "group_turn_done" && e.settled) finish(e.failed ? "failed" : "completed");
    else if (e.type === "group_status" && !e.isRunning) finish("interrupted");
    else if (e.type === "tool_start" || e.type === "group_tool_start")
      this.recordTool(thread, e.toolCall.name);
    else if (e.type === "agent_deleted" || e.type === "group_deleted") {
      this.db.prepare("DELETE FROM runs WHERE thread=? OR agentId=?").run(thread, agent ?? "");
    }
  }
  recordTool(thread: string, name: string) {
    this.db
      .prepare("UPDATE runs SET tools=json_insert(tools,'$[#]',?) WHERE thread=? AND status='running'")
      .run(name, thread);
  }
  usage(thread: string, tokens: number) {
    if (Number.isSafeInteger(tokens) && tokens > 0)
      this.db
        .prepare("UPDATE runs SET tokens=tokens+? WHERE thread=? AND status='running'")
        .run(tokens, thread);
  }
  muted(id: string) {
    return !!this.db.prepare("SELECT 1 FROM muted WHERE agentId=?").get(id);
  }
  update(body: Record<string, unknown>, store: Store) {
    const agent = store.getAgent(String(body.agentId));
    if (!agent) throw new Error("Unknown agent");
    if (typeof body.muted === "boolean") {
      this.db
        .prepare(body.muted ? "INSERT OR IGNORE INTO muted VALUES(?)" : "DELETE FROM muted WHERE agentId=?")
        .run(agent.id);
    } else {
      const db = openBrain(store.getAgentPaths(agent.id).brainDb);
      const field = body.field;
      if ((field !== "pinned" && field !== "archived") || typeof body.value !== "boolean")
        throw new Error("Invalid preference");
      if (
        !db
          .prepare("UPDATE memories SET " + field + "=? WHERE id=?")
          .run(Number(body.value), Number(body.id)).changes
      )
        throw new Error("Memory missing");
    }
    return { ok: true };
  }
  query(
    url: URL,
    store: Store,
    awaiting = new Set<string>(),
  ): OperationsApi[keyof OperationsApi] | undefined {
    const q = url.searchParams;
    switch (url.pathname) {
      case "/api/activity":
        return {
          runs: this.db
            .prepare("SELECT * FROM runs ORDER BY started DESC,rowid DESC LIMIT 200")
            .all()
            .map(
              (r) =>
                ({
                  ...r,
                  status:
                    r.status === "running" && awaiting.has(String(r.agentId)) && r.source !== "group"
                      ? "awaiting input"
                      : r.status,
                  tools: JSON.parse(String(r.tools)),
                }) as Run,
            ),
          muted: this.db
            .prepare("SELECT agentId FROM muted")
            .all()
            .map((r) => String(r.agentId)),
        };
      case "/api/schedule-preview": {
        const timezone = detectHostTimezone({ preferred: store.getUserProfile().timezone });
        const times: string[] = [];
        for (let i = 0; i < 3; i++) {
          const next = computeNextRun(
            q.get("schedule") ?? "",
            i ? new Date(times[i - 1]) : new Date(),
            timezone,
          );
          if (!next) break;
          times.push(next);
        }
        return { times, timezone };
      }
      case "/api/conversations": {
        const term = q.get("q")?.trim().toLowerCase();
        const id = q.get("id");
        const hits = [];
        for (const [kind, items] of [
          ["agent", store.listAgents()],
          ["group", store.listGroups()],
        ] as const) {
          for (const item of items) {
            if (id && (item.id !== id || q.get("kind") !== kind)) continue;
            if (!id && !term) continue;
            const messages =
              kind === "agent" ? store.getMessages(item.id) : store.getGroupMessages(item.id);
            for (const m of messages)
              if (!term || m.text.toLowerCase().includes(term))
                hits.push({
                  kind,
                  id: item.id,
                  name: item.name,
                  messageId: m.id,
                  text: id
                    ? m.text
                    : m.text.slice(
                        Math.max(0, m.text.toLowerCase().indexOf(term!) - 80),
                        m.text.toLowerCase().indexOf(term!) + 220,
                      ),
                  role: m.role,
                  timestamp: m.timestamp,
                });
          }
        }
        hits.sort((a, b) => b.timestamp - a.timestamp);
        return { hits: id ? hits.reverse() : hits.slice(0, 100) };
      }
      case "/api/memories": {
        const agent = store.getAgent(q.get("agent") || "");
        if (!agent) throw new Error("Unknown agent");
        const db = openBrain(store.getAgentPaths(agent.id).brainDb);
        return {
          memories: db
            .prepare(
              "SELECT *, count(*) OVER (PARTITION BY lower(trim(content))) AS duplicates FROM memories ORDER BY pinned DESC, updated_at DESC",
            )
            .all() as unknown as OperationsApi["memories"]["memories"],
        };
      }
    }
  }
}
