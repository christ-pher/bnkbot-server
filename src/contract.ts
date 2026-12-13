// Source of truth for the operations API. Synced to mobile by scripts/contracts.mjs.
export interface Run {
  id: string;
  thread: string;
  agentId: string;
  model: string;
  source: string;
  started: number;
  finished: number | null;
  status: "queued" | "awaiting input" | "running" | "completed" | "failed" | "interrupted";
  tools: string[];
  tokens: number;
  error: string | null;
}
export interface Hit {
  kind: "agent" | "group";
  id: string;
  name: string;
  messageId: string;
  text: string;
  role: string;
  timestamp: number;
}
export interface Memory {
  id: number;
  topic: string;
  content: string;
  source: string;
  last_used: number;
  duplicates: number;
  pinned: number;
  archived: number;
}
export interface OperationsApi {
  activity: { runs: Run[]; muted: string[] };
  conversations: { hits: Hit[] };
  memories: { memories: Memory[] };
  "schedule-preview": { times: string[]; timezone: string };
}

export interface BrowserControl {
  action:
    | "status"
    | "preview"
    | "pause"
    | "release"
    | "takeover"
    | "scroll"
    | "tab_switch"
    | "tab_close"
    | "session_close"
    | "cancel"
    | "upgrade"
    | "cancel_upgrade";
  session?: string;
  id?: string;
  view?: string;
  x?: number;
  y?: number;
  index?: number;
  up?: boolean;
}
export interface BrowserReport {
  compatibility: {
    state: string;
    protocol: number;
    expected: number;
    outdated: boolean;
    imageReady: boolean;
    image: string;
    target: string;
  };
  upgradePending?: boolean;
  upgradeWait?: string;
  upgradeStatus?: BrowserUpgradeRow["status"];
  upgradeError?: string;
  paused?: boolean;
  sensitive?: boolean;
  browser?: string;
  stealth?: { engine: string; headless: boolean; channel: string };
  sessions?: Record<string, { current: number; tabs: string[]; paused: boolean }>;
  downloads?: { file?: string; size?: number; id: string; status: string }[];
  history?: { id: string; action: string; status: string; created: number; position: number }[];
  image?: string;
  view?: string;
  width?: number;
  height?: number;
}

export interface BrowserUpgradeRow {
  id: string;
  name: string;
  target: string;
  eligible: boolean;
  wait?: string;
  status: "available" | "waiting" | "browserBusy" | "upgrading" | "updated" | "failed" | "current" | "unavailable" | "missing" | "stopped";
  error?: string;
}

export interface BrowserUpgradeReport {
  automatic: boolean;
  rows: BrowserUpgradeRow[];
}
export type BrowserUpgradeChange =
  | { automatic: boolean }
  | { targets: { id: string; target: string }[] }
  | { cancel: string };
