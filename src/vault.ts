import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export interface StoredCredential {
  key: string;
  label: string;
  service?: string;
  fields: Record<string, string>;
  browserOnly?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CredentialMeta {
  key: string;
  label: string;
  service?: string;
  fields: string[];
  browserOnly?: boolean;
  oneTime?: boolean;
  createdAt: string;
  updatedAt: string;
}

/**
 * Returns true if this credential is a browser website login that must NEVER be exposed
 * to arbitrary shell commands or scripts (must use host-enforced browser_fill instead).
 * - Explicitly flagged `browserOnly: true` (always set on host-generated account creds)
 * - Or any domain-locked credential containing a `password` field (unless admin explicitly set `browserOnly: false`).
 */
export function isBrowserOnlyCredential(cred: StoredCredential): boolean {
  if (cred.browserOnly === true) return true;
  if (cred.browserOnly === false) return false;
  const hasDomain = extractAllowedDomains(cred.service).length > 0;
  const hasPassword = Object.keys(cred.fields || {}).some((f) => f === "password");
  return hasDomain && hasPassword;
}

interface EncryptedEnvelope {
  v: 1;
  iv: string;
  tag: string;
  ct: string;
}

function normalizeCredKey(raw: string): string {
  const key = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
  if (!key) throw new Error("Credential key must contain letters or numbers");
  return key;
}

/**
 * Extracts normalized hostnames/IPs from a credential's `service` field
 * (e.g. "https://www.bestbuy.com/login, signin.bestbuy.com" -> ["bestbuy.com", "signin.bestbuy.com"]).
 */
export function extractAllowedDomains(service?: string): string[] {
  if (!service || !service.trim()) return [];
  const out = new Set<string>();
  for (const rawPart of service.split(/[\s,;]+/)) {
    const part = rawPart.trim();
    if (!part) continue;
    let host = "";
    try {
      const parsed = new URL(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(part) ? part : `https://${part}`);
      host = parsed.hostname.toLowerCase();
    } catch {
      continue;
    }
    host = host.replace(/^\[|\]$/g, "").replace(/\.+$/, "");
    if (host.startsWith("www.") && host.split(".").length >= 3) {
      host = host.slice(4);
    }
    // Require a valid IPv4/IPv6 literal or a domain with a dot (or localhost)
    if (
      host &&
      (host === "localhost" ||
        /^\d{1,3}(\.\d{1,3}){3}$/.test(host) ||
        host.includes(":") ||
        /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host))
    ) {
      out.add(host);
    }
  }
  return [...out];
}

export function generateStrongPassword(length = 24, includeSymbols = true): string {
  const len = Math.max(16, Math.min(40, Math.floor(length || 24)));
  const lower = "abcdefghijklmnopqrstuvwxyz";
  const upper = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  const digits = "0123456789";
  const symbols = "!@#%^&*-_=+";
  const pools = includeSymbols ? [lower, upper, digits, symbols] : [lower, upper, digits];
  const all = pools.join("");

  const chars: string[] = [];
  for (const pool of pools) {
    chars.push(pool[crypto.randomInt(pool.length)]);
  }
  while (chars.length < len) {
    chars.push(all[crypto.randomInt(all.length)]);
  }
  // Unbiased Fisher-Yates shuffle using CSPRNG
  for (let i = chars.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    const tmp = chars[i];
    chars[i] = chars[j];
    chars[j] = tmp;
  }
  return chars.join("");
}

export function looksLikeOneTimeRequest(
  key: string,
  label: string,
  fields: Array<{ name?: string; label?: string }>
): boolean {
  const fieldNames = fields.map((f) => String(f.name || "").toLowerCase());
  // Never auto-classify reusable logins / API keys / TOTP seeds as one-time codes
  if (fieldNames.some((n) => /(password|passwd|api_?key|secret_?key|private_?key|totp_?secret|recovery)/i.test(n))) {
    return false;
  }
  const haystack = [key, label, ...fields.map((f) => `${f.name || ""} ${f.label || ""}`)].join(" ");
  if (/totp[\s_-]?secret|recovery[\s_-]?code|backup[\s_-]?code/i.test(haystack)) return false;
  return /(?:^|[\s_-])(otp|2fa|mfa|one[\s_-]?time|verification[\s_-]?code|verify[\s_-]?code|security[\s_-]?code|email[\s_-]?code|sms[\s_-]?code|auth[\s_-]?code|confirmation[\s_-]?code|passcode)(?:$|[\s_-])/i.test(
    haystack
  );
}

export class CredentialVault {
  readonly dataDir: string;
  private readonly masterKey: Buffer;
  private readonly ephemeral = new Map<string, StoredCredential & { expiresAt: number }>();

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    fs.mkdirSync(dataDir, { recursive: true });
    this.masterKey = this.loadOrCreateMasterKey();
  }

  private loadOrCreateMasterKey(): Buffer {
    const keyPath = path.join(this.dataDir, ".vault.key");
    if (fs.existsSync(keyPath)) {
      const hex = fs.readFileSync(keyPath, "utf8").trim();
      const buf = Buffer.from(hex, "hex");
      if (buf.length === 32) return buf;
    }
    const fresh = crypto.randomBytes(32);
    const tmp = `${keyPath}.${crypto.randomUUID()}.tmp`;
    fs.writeFileSync(tmp, fresh.toString("hex") + "\n", { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, keyPath);
    try {
      fs.chmodSync(keyPath, 0o600);
    } catch {
      // ignore on platforms without chmod
    }
    return fresh;
  }

  private vaultPath(agentId: string): string {
    return path.join(this.dataDir, "agents", agentId, "vault.enc");
  }

  private loadAll(agentId: string): StoredCredential[] {
    const filePath = this.vaultPath(agentId);
    if (!fs.existsSync(filePath)) return [];
    const env = JSON.parse(fs.readFileSync(filePath, "utf8")) as EncryptedEnvelope;
    const decipher = crypto.createDecipheriv(
      "aes-256-gcm",
      this.masterKey,
      Buffer.from(env.iv, "base64")
    );
    decipher.setAuthTag(Buffer.from(env.tag, "base64"));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(env.ct, "base64")),
      decipher.final(),
    ]).toString("utf8");
    const parsed = JSON.parse(plain) as StoredCredential[];
    return Array.isArray(parsed) ? parsed : [];
  }

  private saveAll(agentId: string, list: StoredCredential[]): void {
    const filePath = this.vaultPath(agentId);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", this.masterKey, iv);
    const ct = Buffer.concat([
      cipher.update(JSON.stringify(list), "utf8"),
      cipher.final(),
    ]);
    const tag = cipher.getAuthTag();
    const env: EncryptedEnvelope = {
      v: 1,
      iv: iv.toString("base64"),
      tag: tag.toString("base64"),
      ct: ct.toString("base64"),
    };
    const tmp = `${filePath}.${crypto.randomUUID()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(env) + "\n", { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, filePath);
  }

  listMetadata(agentId: string): CredentialMeta[] {
    return this.loadAll(agentId).map((c) => ({
      key: c.key,
      label: c.label,
      service: c.service,
      fields: Object.keys(c.fields),
      browserOnly: isBrowserOnlyCredential(c),
      createdAt: c.createdAt,
      updatedAt: c.updatedAt,
    }));
  }

  setCredential(
    agentId: string,
    input: {
      key: string;
      label?: string;
      service?: string;
      fields: Record<string, string>;
    }
  ): CredentialMeta {
    const key = normalizeCredKey(input.key);
    const cleanedFields: Record<string, string> = {};
    for (const [k, v] of Object.entries(input.fields || {})) {
      const fk = k.trim().toLowerCase().replace(/[^a-z0-9_]+/g, "_");
      if (fk && typeof v === "string" && v.length > 0) {
        cleanedFields[fk] = v;
      }
    }
    if (Object.keys(cleanedFields).length === 0) {
      throw new Error("At least one non-empty credential field is required");
    }

    const list = this.loadAll(agentId);
    const now = new Date().toISOString();
    const idx = list.findIndex((c) => c.key === key);
    const next: StoredCredential = {
      key,
      label: (input.label || key).trim(),
      service: input.service?.trim() || undefined,
      fields: cleanedFields,
      createdAt: idx >= 0 ? list[idx].createdAt : now,
      updatedAt: now,
    };
    if (idx >= 0) list[idx] = next;
    else list.push(next);
    this.saveAll(agentId, list);

    return {
      key: next.key,
      label: next.label,
      service: next.service,
      fields: Object.keys(next.fields),
      createdAt: next.createdAt,
      updatedAt: next.updatedAt,
    };
  }

  private ephemeralId(agentId: string, key: string): string {
    return `${agentId}:${key}`;
  }

  private purgeExpiredEphemeral(): void {
    const now = Date.now();
    for (const [id, entry] of this.ephemeral.entries()) {
      if (entry.expiresAt <= now) {
        this.ephemeral.delete(id);
      }
    }
  }

  /**
   * Store a single-use / one-time code strictly in host RAM with a short TTL.
   * Never persisted to vault.enc and never listed in the user's Credential Store.
   */
  setEphemeralCredential(
    agentId: string,
    input: {
      key: string;
      label?: string;
      service?: string;
      fields: Record<string, string>;
      ttlMs?: number;
    }
  ): CredentialMeta & { oneTime: true; expiresAt: string } {
    this.purgeExpiredEphemeral();
    const key = normalizeCredKey(input.key);
    const cleanedFields: Record<string, string> = {};
    for (const [k, v] of Object.entries(input.fields || {})) {
      const fk = k.trim().toLowerCase().replace(/[^a-z0-9_]+/g, "_");
      if (fk && typeof v === "string" && v.length > 0) {
        cleanedFields[fk] = v;
      }
    }
    if (Object.keys(cleanedFields).length === 0) {
      throw new Error("At least one non-empty code field is required");
    }

    const nowMs = Date.now();
    const ttlMs = Math.max(30_000, Math.min(15 * 60_000, input.ttlMs ?? 10 * 60_000));
    const now = new Date(nowMs).toISOString();
    const expiresAtMs = nowMs + ttlMs;
    const entry: StoredCredential & { expiresAt: number } = {
      key,
      label: (input.label || key).trim(),
      service: input.service?.trim() || undefined,
      fields: cleanedFields,
      createdAt: now,
      updatedAt: now,
      expiresAt: expiresAtMs,
    };
    this.ephemeral.set(this.ephemeralId(agentId, key), entry);
    return {
      key: entry.key,
      label: entry.label,
      service: entry.service,
      fields: Object.keys(entry.fields),
      oneTime: true,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
  }

  consumeEphemeral(agentId: string, rawKey: string): boolean {
    try {
      const key = normalizeCredKey(rawKey);
      return this.ephemeral.delete(this.ephemeralId(agentId, key));
    } catch {
      return false;
    }
  }

  deleteCredential(agentId: string, rawKey: string): boolean {
    const key = normalizeCredKey(rawKey);
    const deletedEphemeral = this.ephemeral.delete(this.ephemeralId(agentId, key));
    const list = this.loadAll(agentId);
    const next = list.filter((c) => c.key !== key);
    if (next.length === list.length) return deletedEphemeral;
    this.saveAll(agentId, next);
    return true;
  }

  getCredential(
    agentId: string,
    rawKey: string
  ): (StoredCredential & { allowedDomains: string[] }) | null {
    const key = normalizeCredKey(rawKey);
    const found = this.loadAll(agentId).find((c) => c.key === key);
    if (!found) return null;
    return {
      ...found,
      fields: { ...found.fields },
      allowedDomains: extractAllowedDomains(found.service),
    };
  }

  /**
   * Host-side credential generation for agent account signups:
   * - Generates a CSPRNG password strictly on the host VM (never returned to the LLM).
   * - Requires a valid domain (`service`) so browser auto-typing is always domain-locked.
   * - Requires `email` and/or `username`.
   * - Refuses to overwrite an existing key (throws with statusCode 409).
   */
  generateCredential(
    agentId: string,
    input: {
      key: string;
      label: string;
      service: string;
      email?: string;
      username?: string;
      length?: number;
      includeSymbols?: boolean;
      extraFields?: Record<string, string>;
    }
  ): CredentialMeta & { allowedDomains: string[]; envVars: string[] } {
    const MAX_CREDENTIALS_PER_AGENT = 100;
    const key = normalizeCredKey(input.key);
    const label = String(input.label || "").trim().slice(0, 80);
    if (label.length < 2) {
      throw new Error("label is required (e.g. 'Greenhouse Job Account')");
    }

    const service = String(input.service || "").trim().slice(0, 200);
    const allowedDomains = extractAllowedDomains(service);
    if (allowedDomains.length === 0) {
      throw new Error(
        "service must include a valid website domain (e.g. 'greenhouse.io' or 'https://jobs.lever.co') so the password is domain-locked"
      );
    }

    const email = typeof input.email === "string" ? input.email.trim().slice(0, 160) : "";
    const username = typeof input.username === "string" ? input.username.trim().slice(0, 160) : "";
    if (!email && !username) {
      throw new Error("email or username is required");
    }
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new Error("email must be a valid email address");
    }

    const list = this.loadAll(agentId);
    if (list.some((c) => c.key === key)) {
      const err = new Error(
        `Credential "${key}" already exists. Agents cannot overwrite existing vault entries — pick a new key or ask the user to update it.`
      );
      (err as Error & { statusCode?: number }).statusCode = 409;
      throw err;
    }
    if (list.length >= MAX_CREDENTIALS_PER_AGENT) {
      throw new Error(`Vault limit reached (${MAX_CREDENTIALS_PER_AGENT} credentials per agent)`);
    }

    const fields: Record<string, string> = {};
    if (email) fields.email = email;
    if (username && username !== email) fields.username = username;

    if (input.extraFields && typeof input.extraFields === "object") {
      let added = 0;
      for (const [rawK, rawV] of Object.entries(input.extraFields)) {
        if (added >= 5) break;
        const fk = rawK.trim().toLowerCase().replace(/[^a-z0-9_]+/g, "_").slice(0, 32);
        if (!fk || fk === "password" || fk === "email" || fk === "username") continue;
        if (typeof rawV === "string" && rawV.trim()) {
          fields[fk] = rawV.trim().slice(0, 200);
          added++;
        }
      }
    }

    fields.password = generateStrongPassword(
      input.length ?? 24,
      input.includeSymbols !== false
    );

    const now = new Date().toISOString();
    const next: StoredCredential = {
      key,
      label,
      service,
      fields,
      browserOnly: true,
      createdAt: now,
      updatedAt: now,
    };
    list.push(next);
    this.saveAll(agentId, list);

    const upperKey = key.toUpperCase();
    const envVars = Object.keys(fields).map((f) => `CRED_${upperKey}_${f.toUpperCase()}`);
    return {
      key: next.key,
      label: next.label,
      service: next.service,
      fields: Object.keys(next.fields),
      browserOnly: true,
      allowedDomains,
      envVars,
      createdAt: next.createdAt,
      updatedAt: next.updatedAt,
    };
  }

  /**
   * Resolves requested credential keys into ephemeral process env vars (for a single
   * exec call) plus the list of secret strings to redact from stdout/stderr.
   */
  resolveForExec(
    agentId: string,
    keys: string[],
    opts?: { allowBrowserOnly?: boolean }
  ): {
    envVars: Record<string, string>;
    secretValues: string[];
    missing: string[];
    blockedBrowserOnly: Array<{ key: string; allowedDomains: string[] }>;
    hasDomainLocked: boolean;
    ephemeralKeys: string[];
  } {
    this.purgeExpiredEphemeral();
    const list = this.loadAll(agentId);
    const byKey = new Map(list.map((c) => [c.key, c]));
    const envVars: Record<string, string> = {};
    const secretValues: string[] = [];
    const missing: string[] = [];
    const blockedBrowserOnly: Array<{ key: string; allowedDomains: string[] }> = [];
    const ephemeralKeys: string[] = [];
    let hasDomainLocked = false;

    for (const raw of keys) {
      let k: string;
      try {
        k = normalizeCredKey(raw);
      } catch {
        missing.push(raw);
        continue;
      }
      const ephem = this.ephemeral.get(this.ephemeralId(agentId, k));
      const cred = ephem || byKey.get(k);
      if (!cred) {
        missing.push(k);
        continue;
      }
      if (ephem) ephemeralKeys.push(k);
      const allowedDomains = extractAllowedDomains(cred.service);
      if (allowedDomains.length > 0) hasDomainLocked = true;
      if (!ephem && !opts?.allowBrowserOnly && isBrowserOnlyCredential(cred)) {
        blockedBrowserOnly.push({ key: k, allowedDomains });
        continue;
      }
      const upperKey = k.toUpperCase();
      const entries = Object.entries(cred.fields);
      for (const [fieldName, val] of entries) {
        const upperField = fieldName.toUpperCase();
        envVars[`CRED_${upperKey}_${upperField}`] = val;
        if (val.length >= 4) secretValues.push(val);
      }
      if (entries.length === 1) {
        envVars[`CRED_${upperKey}`] = entries[0][1];
      }
      if (allowedDomains.length > 0) {
        envVars[`CRED_${upperKey}_ALLOWED_DOMAINS`] = allowedDomains.join(",");
      }
    }

    return { envVars, secretValues, missing, blockedBrowserOnly, hasDomainLocked, ephemeralKeys };
  }
}

export function redactSecrets(text: string, secretValues: string[]): string {
  if (!text || secretValues.length === 0) return text;
  let out = text;
  // Sort longest first so partial substrings don't mask longer secrets
  const unique = [...new Set(secretValues.filter((s) => s.length >= 4))].sort(
    (a, b) => b.length - a.length
  );
  for (const secret of unique) {
    const uri = encodeURIComponent(secret);
    const variants = [secret, uri];
    const formUri = uri.replace(/%20/g, "+");
    if (formUri !== uri) variants.push(formUri);
    const jsonEsc = JSON.stringify(secret).slice(1, -1);
    if (jsonEsc !== secret) variants.push(jsonEsc);
    if (secret.length >= 8) {
      variants.push(Buffer.from(secret, "utf8").toString("base64"));
    }
    for (const v of variants) {
      if (v && out.includes(v)) {
        out = out.split(v).join("[REDACTED]");
      }
    }
  }
  return out;
}
