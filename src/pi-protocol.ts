export function isSilentCronReply(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  const clean = trimmed.replace(/^[`"'*_\s]+|[`"'*_\s]+$/g, "");
  if (/^\[?(?:SILENT|NO_REPLY|HEARTBEAT_OK|PASS)\]?$/i.test(clean)) return true;
  // Also treat messages that narrate briefly and end with an explicit bracketed sentinel
  // (e.g. "Reviewed pending changes — below threshold.\n\n[SILENT]") or a standalone final
  // HEARTBEAT_OK / NO_REPLY line as silent, without false-matching normal English words.
  if (/(?:^|\s)\[(?:SILENT|NO_REPLY|HEARTBEAT_OK|PASS)\][.!?\s`"'*_]*$/i.test(trimmed)) return true;
  if (/(?:^|\n)\s*[`"'*_]*(?:HEARTBEAT_OK|NO_REPLY)[`"'*_]*[.!?]?\s*$/i.test(trimmed)) return true;
  return false;
}

export class LfLineSplitter {
  private buffer = "";

  push(chunk: string): string[] {
    this.buffer += chunk;
    const lines: string[] = [];
    let nl = this.buffer.indexOf("\n");
    while (nl !== -1) {
      let line = this.buffer.slice(0, nl);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (line.length > 0) lines.push(line);
      this.buffer = this.buffer.slice(nl + 1);
      nl = this.buffer.indexOf("\n");
    }
    return lines;
  }

  flush(): string[] {
    if (!this.buffer) return [];
    const rest = this.buffer.endsWith("\r") ? this.buffer.slice(0, -1) : this.buffer;
    this.buffer = "";
    return rest ? [rest] : [];
  }
}

export function extractTextBlocks(content: unknown): { text: string; thinking: string } {
  if (typeof content === "string") return { text: content, thinking: "" };
  if (!Array.isArray(content)) return { text: "", thinking: "" };
  const textParts: string[] = [];
  const thinkingParts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = block as Record<string, unknown>;
    if (b.type === "text" && typeof b.text === "string") {
      textParts.push(b.text);
    } else if (b.type === "thinking" && typeof b.thinking === "string") {
      thinkingParts.push(b.thinking);
    }
  }
  return { text: textParts.join(""), thinking: thinkingParts.join("") };
}

export function extractToolText(result: unknown): string {
  if (!result || typeof result !== "object") return "";
  const r = result as Record<string, unknown>;
  if (Array.isArray(r.content)) {
    return r.content
      .map((c) => {
        if (c && typeof c === "object" && (c as Record<string, unknown>).type === "text") {
          return String((c as Record<string, unknown>).text ?? "");
        }
        return "";
      })
      .filter(Boolean)
      .join("\n")
      .slice(0, 6000);
  }
  if (typeof r.text === "string") return r.text.slice(0, 6000);
  return "";
}
