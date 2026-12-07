import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface BrainStats {
  memories: number;
  lessons: number;
  episodes: number;
  entities: number;
  dbSizeBytes: number;
}

export interface BrainSearchHit {
  source_table: string;
  row_id: number;
  title: string;
  body: string;
  tags: string;
  rank: number;
}

const SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;

CREATE TABLE IF NOT EXISTS memories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  category TEXT NOT NULL DEFAULT 'fact',
  topic TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL,
  confidence REAL NOT NULL DEFAULT 1.0,
  source TEXT NOT NULL DEFAULT 'agent',
  recall_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS lessons (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  domain TEXT NOT NULL DEFAULT 'general',
  trigger_pattern TEXT NOT NULL,
  mistake_or_context TEXT NOT NULL DEFAULT '',
  takeaway TEXT NOT NULL,
  skill_ref TEXT NOT NULL DEFAULT '',
  applied_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS episodes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  user_prompt TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL,
  outcome TEXT NOT NULL DEFAULT 'done',
  tags TEXT NOT NULL DEFAULT '',
  tools_used TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS entities (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL DEFAULT 'service',
  name TEXT NOT NULL,
  attributes_json TEXT NOT NULL DEFAULT '{}',
  notes TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  UNIQUE(kind, name)
);

CREATE VIRTUAL TABLE IF NOT EXISTS brain_fts USING fts5(
  source_table UNINDEXED,
  row_id UNINDEXED,
  title,
  body,
  tags,
  tokenize='porter unicode61'
);
`;

export const BRAIN_SCHEMA_SUMMARY = `Tables in SQLite brain.db (/pi-agent/brain.db):
- memories(id, category [preference|fact|infra|rule|project], topic, content, confidence, source, recall_count, created_at, updated_at)
- lessons(id, domain, trigger_pattern, mistake_or_context, takeaway, skill_ref, applied_count, created_at, updated_at)
- episodes(id, title, user_prompt, summary, outcome [done|error|partial], tags, tools_used, created_at)
- entities(id, kind [server|repo|service|url|person|credential_ref], name, attributes_json, notes, updated_at)
- brain_fts(source_table, row_id, title, body, tags) -- FTS5 BM25 full-text index across all 4 tables`;

const dbCache = new Map<string, DatabaseSync>();

export function openBrain(dbPath: string): DatabaseSync {
  const existing = dbCache.get(dbPath);
  if (existing && fs.existsSync(dbPath)) {
    return existing;
  }
  if (existing) {
    try {
      existing.close();
    } catch {
      // ignore
    }
    dbCache.delete(dbPath);
  }
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(SCHEMA_SQL);
  dbCache.set(dbPath, db);
  return db;
}

export function closeBrain(dbPath: string): void {
  const existing = dbCache.get(dbPath);
  if (!existing) return;
  try {
    existing.close();
  } catch {
    // ignore
  }
  dbCache.delete(dbPath);
}

function syncFtsRow(
  db: DatabaseSync,
  sourceTable: string,
  rowId: number,
  title: string,
  body: string,
  tags: string
): void {
  db.prepare("DELETE FROM brain_fts WHERE source_table = ? AND row_id = ?").run(sourceTable, rowId);
  db.prepare(
    "INSERT INTO brain_fts (source_table, row_id, title, body, tags) VALUES (?, ?, ?, ?, ?)"
  ).run(sourceTable, rowId, title, body, tags);
}

function buildFtsQuery(raw: string): string {
  const tokens = raw
    .trim()
    .replace(/["'*^(){}[\]:;]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 2)
    .slice(0, 12);
  if (tokens.length === 0) return "";
  // Prefix match each token with OR fallback for high recall + BM25 ranking
  return tokens.map((t) => `"${t}"*`).join(" OR ");
}

export function searchBrainFts(
  dbPath: string,
  query: string,
  opts: { limit?: number; table?: string } = {}
): BrainSearchHit[] {
  const db = openBrain(dbPath);
  const fts = buildFtsQuery(query);
  if (!fts) return [];
  const limit = Math.max(1, Math.min(50, opts.limit ?? 10));

  let rows: BrainSearchHit[];
  if (opts.table) {
    rows = db
      .prepare(
        `SELECT source_table, row_id, title, body, tags, bm25(brain_fts) AS rank
         FROM brain_fts
         WHERE brain_fts MATCH ? AND source_table = ?
         ORDER BY rank
         LIMIT ?`
      )
      .all(fts, opts.table, limit) as unknown as BrainSearchHit[];
  } else {
    rows = db
      .prepare(
        `SELECT source_table, row_id, title, body, tags, bm25(brain_fts) AS rank
         FROM brain_fts
         WHERE brain_fts MATCH ?
         ORDER BY rank
         LIMIT ?`
      )
      .all(fts, limit) as unknown as BrainSearchHit[];
  }

  // Increment recall_count on matched memories for frequency tracking
  const bumpMem = db.prepare("UPDATE memories SET recall_count = recall_count + 1 WHERE id = ?");
  const bumpLesson = db.prepare("UPDATE lessons SET applied_count = applied_count + 1 WHERE id = ?");
  for (const r of rows) {
    if (r.source_table === "memories") bumpMem.run(r.row_id);
    else if (r.source_table === "lessons") bumpLesson.run(r.row_id);
  }
  return rows;
}

export function runReadOnlyBrainSql(
  dbPath: string,
  sql: string,
  limit = 50
): Array<Record<string, unknown>> {
  const trimmed = sql.trim().replace(/;+\s*$/, "");
  if (!trimmed) throw new Error("SQL query is empty");
  if (trimmed.includes(";") || trimmed.includes("--") || trimmed.includes("/*")) {
    throw new Error("Only a single read-only SELECT statement without SQL comments is allowed");
  }
  if (!/^(SELECT|WITH|PRAGMA\s+table_info)\b/i.test(trimmed)) {
    throw new Error("Only read-only SELECT / WITH / PRAGMA table_info queries are allowed");
  }
  if (
    /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|ATTACH|DETACH|VACUUM|REINDEX|REPLACE|LOAD_EXTENSION)\b/i.test(
      trimmed
    )
  ) {
    throw new Error("Write/DDL statements are not permitted in bnk_brain_query; use bnk_brain_write");
  }
  const db = openBrain(dbPath);
  db.exec("PRAGMA query_only = ON");
  try {
    const rows = db.prepare(trimmed).all() as Array<Record<string, unknown>>;
    return rows.slice(0, Math.max(1, Math.min(200, limit)));
  } finally {
    db.exec("PRAGMA query_only = OFF");
  }
}

export function upsertMemory(
  dbPath: string,
  input: {
    category?: string;
    topic?: string;
    content: string;
    confidence?: number;
    source?: string;
  }
): { id: number; updated: boolean } {
  const db = openBrain(dbPath);
  const now = new Date().toISOString();
  const category = (input.category || "fact").trim().toLowerCase();
  const topic = (input.topic || "").trim();
  const content = input.content.trim();
  const confidence = typeof input.confidence === "number" ? input.confidence : 1.0;
  const source = (input.source || "agent").trim();

  const existing = db
    .prepare("SELECT id FROM memories WHERE category = ? AND topic = ? AND content = ? LIMIT 1")
    .get(category, topic, content) as { id: number } | undefined;

  if (existing) {
    db.prepare("UPDATE memories SET confidence = ?, updated_at = ? WHERE id = ?").run(
      confidence,
      now,
      existing.id
    );
    syncFtsRow(db, "memories", existing.id, topic || category, content, `${category} ${topic}`);
    return { id: existing.id, updated: true };
  }

  const res = db
    .prepare(
      `INSERT INTO memories (category, topic, content, confidence, source, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(category, topic, content, confidence, source, now, now);
  const id = Number(res.lastInsertRowid);
  syncFtsRow(db, "memories", id, topic || category, content, `${category} ${topic}`);
  return { id, updated: false };
}

export function recordLesson(
  dbPath: string,
  input: {
    domain?: string;
    triggerPattern: string;
    mistakeOrContext?: string;
    takeaway: string;
    skillRef?: string;
  }
): { id: number } {
  const db = openBrain(dbPath);
  const now = new Date().toISOString();
  const domain = (input.domain || "general").trim().toLowerCase();
  const triggerPattern = input.triggerPattern.trim();
  const mistakeOrContext = (input.mistakeOrContext || "").trim();
  const takeaway = input.takeaway.trim();
  const skillRef = (input.skillRef || "").trim();

  const res = db
    .prepare(
      `INSERT INTO lessons (domain, trigger_pattern, mistake_or_context, takeaway, skill_ref, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(domain, triggerPattern, mistakeOrContext, takeaway, skillRef, now, now);
  const id = Number(res.lastInsertRowid);
  syncFtsRow(
    db,
    "lessons",
    id,
    `${domain}: ${triggerPattern}`,
    `${mistakeOrContext ? `Context: ${mistakeOrContext}\n` : ""}Takeaway: ${takeaway}`,
    `${domain} ${skillRef}`
  );
  return { id };
}

export function recordEpisode(
  dbPath: string,
  input: {
    title: string;
    userPrompt?: string;
    summary: string;
    outcome?: string;
    tags?: string;
    toolsUsed?: string[];
  }
): { id: number } {
  const db = openBrain(dbPath);
  const now = new Date().toISOString();
  const title = input.title.trim().slice(0, 140);
  const userPrompt = (input.userPrompt || "").trim().slice(0, 600);
  const summary = input.summary.trim().slice(0, 1600);
  const outcome = (input.outcome || "done").trim();
  const tags = (input.tags || "").trim();
  const toolsUsed = (input.toolsUsed || []).join(",");

  const res = db
    .prepare(
      `INSERT INTO episodes (title, user_prompt, summary, outcome, tags, tools_used, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(title, userPrompt, summary, outcome, tags, toolsUsed, now);
  const id = Number(res.lastInsertRowid);
  syncFtsRow(
    db,
    "episodes",
    id,
    title,
    `${userPrompt ? `User: ${userPrompt}\n` : ""}${summary}`,
    `${tags} ${toolsUsed} ${outcome}`
  );
  return { id };
}

export function upsertEntity(
  dbPath: string,
  input: {
    kind?: string;
    name: string;
    attributes?: Record<string, unknown>;
    notes?: string;
  }
): { id: number; updated: boolean } {
  const db = openBrain(dbPath);
  const now = new Date().toISOString();
  const kind = (input.kind || "service").trim().toLowerCase();
  const name = input.name.trim();
  const notes = (input.notes || "").trim();

  const existing = db
    .prepare("SELECT id, attributes_json, notes FROM entities WHERE kind = ? AND name = ? LIMIT 1")
    .get(kind, name) as { id: number; attributes_json: string; notes: string } | undefined;

  if (existing) {
    let prevAttrs: Record<string, unknown> = {};
    try {
      prevAttrs = JSON.parse(existing.attributes_json || "{}") as Record<string, unknown>;
    } catch {
      prevAttrs = {};
    }
    const mergedAttrs = { ...prevAttrs, ...(input.attributes || {}) };
    const mergedNotes = notes || existing.notes;
    const attrJson = JSON.stringify(mergedAttrs);
    db.prepare("UPDATE entities SET attributes_json = ?, notes = ?, updated_at = ? WHERE id = ?").run(
      attrJson,
      mergedNotes,
      now,
      existing.id
    );
    syncFtsRow(db, "entities", existing.id, `${kind}: ${name}`, `${mergedNotes}\n${attrJson}`, kind);
    return { id: existing.id, updated: true };
  }

  const attrJson = JSON.stringify(input.attributes || {});
  const res = db
    .prepare(
      `INSERT INTO entities (kind, name, attributes_json, notes, updated_at)
       VALUES (?, ?, ?, ?, ?)`
    )
    .run(kind, name, attrJson, notes, now);
  const id = Number(res.lastInsertRowid);
  syncFtsRow(db, "entities", id, `${kind}: ${name}`, `${notes}\n${attrJson}`, kind);
  return { id, updated: false };
}

export function deleteBrainRow(dbPath: string, table: string, id: number): boolean {
  if (!["memories", "lessons", "episodes", "entities"].includes(table)) {
    throw new Error(`Invalid table: ${table}`);
  }
  const db = openBrain(dbPath);
  const res = db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(id);
  db.prepare("DELETE FROM brain_fts WHERE source_table = ? AND row_id = ?").run(table, id);
  return Number(res.changes) > 0;
}

export function getBrainStats(dbPath: string): BrainStats {
  const db = openBrain(dbPath);
  const count = (tbl: string) =>
    Number((db.prepare(`SELECT COUNT(*) AS c FROM ${tbl}`).get() as { c: number } | undefined)?.c ?? 0);
  let dbSizeBytes = 0;
  try {
    dbSizeBytes = fs.statSync(dbPath).size;
  } catch {
    dbSizeBytes = 0;
  }
  return {
    memories: count("memories"),
    lessons: count("lessons"),
    episodes: count("episodes"),
    entities: count("entities"),
    dbSizeBytes,
  };
}
