import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export interface StoredCredential {
  key: string;
  label: string;
  service?: string;
  fields: Record<string, string>;
  createdAt: string;
  updatedAt: string;
}

export interface CredentialMeta {
  key: string;
  label: string;
  service?: string;
  fields: string[];
  createdAt: string;
  updatedAt: string;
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

export class CredentialVault {
  readonly dataDir: string;
  private readonly masterKey: Buffer;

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

  deleteCredential(agentId: string, rawKey: string): boolean {
    const key = normalizeCredKey(rawKey);
    const list = this.loadAll(agentId);
    const next = list.filter((c) => c.key !== key);
    if (next.length === list.length) return false;
    this.saveAll(agentId, next);
    return true;
  }

  /**
   * Resolves requested credential keys into ephemeral process env vars (for a single
   * exec call) plus the list of secret strings to redact from stdout/stderr.
   */
  resolveForExec(
    agentId: string,
    keys: string[]
  ): { envVars: Record<string, string>; secretValues: string[]; missing: string[] } {
    const list = this.loadAll(agentId);
    const byKey = new Map(list.map((c) => [c.key, c]));
    const envVars: Record<string, string> = {};
    const secretValues: string[] = [];
    const missing: string[] = [];

    for (const raw of keys) {
      let k: string;
      try {
        k = normalizeCredKey(raw);
      } catch {
        missing.push(raw);
        continue;
      }
      const cred = byKey.get(k);
      if (!cred) {
        missing.push(k);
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
      const allowedDomains = extractAllowedDomains(cred.service);
      if (allowedDomains.length > 0) {
        envVars[`CRED_${upperKey}_ALLOWED_DOMAINS`] = allowedDomains.join(",");
      }
    }

    return { envVars, secretValues, missing };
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
