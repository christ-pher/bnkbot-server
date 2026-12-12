import { randomUUID } from "node:crypto";

// A deadline covers both waiting and execution. Never advance while an old action can
// still touch its page. Entries contain no arguments, output, URLs or credentials.
export class CommandQueue {
  entries = new Map();
  pending = [];
  running = false;
  constructor(run, interrupt, onIdle) {
    this.run = run;
    this.interrupt = interrupt;
    this.onIdle = onIdle;
  }
  describe(entry) {
    const { id, action, session, status, created, started, finished, completedSteps } = entry;
    return {
      id,
      action,
      session,
      status,
      created,
      started,
      finished,
      completedSteps,
      position: this.pending.indexOf(entry) + 1,
    };
  }
  history(session) {
    return [...this.entries.values()]
      .filter((e) => e.session === session)
      .slice(-50)
      .reverse()
      .map((e) => this.describe(e));
  }
  async submit(req) {
    const [action, arg] = req.pos || req.argv;
    if (["status", "session_list"].includes(action)) return this.run(req);
    const session = req.session || "default";
    const key = session + "\n" + (req.commandId || randomUUID());
    if (["history", "result", "cancel"].includes(action)) {
      const entry = this.entries.get(session + "\n" + arg);
      if (action !== "history" && !entry) return { ok: false, error: "Unknown or expired command" };
      if (action === "cancel" && !entry.finished) entry.cancel();
      const data = action === "history" ? { history: this.history(session) } : this.describe(entry);
      return { ok: true, data, text: JSON.stringify(data) };
    }
    const seen = this.entries.get(key);
    if (seen)
      return {
        ok: false,
        error: "Duplicate command suppressed. Inspect result before proceeding.",
        data: this.describe(seen),
      };
    if (this.pending.length >= 32) return { ok: false, error: "Browser queue is full" };
    const entry = { session, id: key.split("\n")[1], action, created: Date.now(), status: "queued" };
    if (action !== "preview") this.entries.set(key, entry);
    while (this.entries.size > 256) {
      const oldest = [...this.entries].find(([, e]) => e.finished);
      if (!oldest) break;
      this.entries.delete(oldest[0]);
    }
    const deadline = Math.min(Date.now() + 90000, req.deadline || Date.now() + 90000);
    let interrupted;
    const reply = new Promise((resolve) => {
      const finish = (result) => {
        clearTimeout(entry.timer);
        entry.finished = Date.now();
        entry.status = result.data?.outcome || (result.ok ? "completed" : "failed");
        entry.completedSteps = result.data?.completedSteps;
        entry.execute = entry.cancel = entry.timer = undefined;
        resolve({
          ...result,
          commandId: entry.id,
          data: { ...result.data, commandId: entry.id, outcome: entry.status },
        });
      };
      entry.cancel = () => {
        if (entry.status === "queued") {
          const index = this.pending.indexOf(entry);
          if (index >= 0) this.pending.splice(index, 1);
          finish({ ok: false, error: "Cancelled before execution", data: { outcome: "cancelled" } });
        } else if (entry.status === "running") {
          entry.status = "uncertain";
          interrupted = Promise.resolve(this.interrupt(session)).catch(() => {});
          resolve({
            ok: false,
            commandId: entry.id,
            error: "Interrupted. Verify page state before retrying.",
            data: { outcome: "uncertain", commandId: entry.id },
          });
        }
      };
      entry.timer = setTimeout(
        entry.cancel,
        Math.min(90000, Math.max(1, (req.deadline || Date.now() + 90000) - Date.now())),
      );
      entry.execute = async () => {
        if (Date.now() >= deadline) return entry.cancel();
        entry.status = "running";
        entry.started = Date.now();
        let result;
        try {
          result = await this.run(req);
        } catch {
          result = { ok: false, error: "Browser action failed" };
        }
        if (interrupted) await interrupted;
        if (entry.status === "uncertain")
          result = { ok: false, error: "Interrupted", data: { outcome: "uncertain" } };
        finish(result);
      };
      this.pending.push(entry);
    });
    void this.drain();
    return reply;
  }
  async drain() {
    if (this.running) return;
    this.running = true;
    try {
      while (this.pending.length) await this.pending.shift().execute();
    } finally {
      this.running = false;
      this.onIdle();
    }
  }
}
