import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const source = readFileSync(new URL("../src/contract.ts", import.meta.url), "utf8");
const target = join(process.argv[2], "src/contract.ts");
if (process.argv.includes("--write")) writeFileSync(target, source);
if (readFileSync(target, "utf8") !== source)
  throw new Error("Contract mismatch. Run with --write and review mobile changes.");
const marker = "export type ServerEvent =";
const server = readFileSync(new URL("../src/types.ts", import.meta.url), "utf8");
const mobilePath = join(process.argv[2], "src/types.ts");
const mobile = readFileSync(mobilePath, "utf8");
const events =
  /export type ServerEvent =[\s\S]*?\| \{ type: "error"; agentId\?: string; message: string \};/;
const definition = server.match(events)?.[0];
if (!definition || !mobile.includes(marker) || !events.test(mobile))
  throw new Error("Could not locate ServerEvent definition");
if (process.argv.includes("--write")) writeFileSync(mobilePath, mobile.replace(events, definition));
else if (!mobile.includes(definition))
  throw new Error("ServerEvent drift. Run with --write and review mobile changes.");
