import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { getContainerName } from "./docker.ts";

const run = promisify(execFile);

// The manifest lives on the VM outside all agent-writable mounts.
export function agentPackages(root: string) {
  const file = path.join(root, "apt-packages.txt");
  if (!fs.existsSync(file)) return [];
  const names = fs.readFileSync(file, "utf8").replace(/#.*/g, "").split(/\s+/).filter(Boolean);
  if (names.length > 100 || names.some(name => !/^[a-z0-9][a-z0-9+.-]{0,99}$/.test(name))) {
    throw Error("Check apt-packages.txt before upgrading. Use up to 100 Debian package names.");
  }
  return [...new Set(names)];
}

export async function restorePackages(id: string, names: string[]) {
  if (!names.length) return;
  const args = ["exec", "-e", "DEBIAN_FRONTEND=noninteractive", getContainerName(id), "apt-get", "-qq"];
  try {
    await run("docker", [...args, "update"], { timeout: 120_000 });
    await run("docker", [...args, "install", "--no-remove", "--no-install-recommends", "-y", ...names],
      { timeout: 300_000 });
  } catch (err) {
    const detail = err && typeof err === "object" && "stderr" in err && typeof err.stderr === "string" && err.stderr.trim()
      ? err.stderr.trim().split("\n").slice(-5).join(" | ")
      : err instanceof Error ? err.message : String(err);
    console.error(`[agent-packages] Failed restoring packages for ${id}: ${detail}`);
    throw Error("Container rebuilt, but package restore failed. Check apt-packages.txt and the VM network.");
  }
}
