interface ParsedCron {
  minute: Set<number>;
  hour: Set<number>;
  dayOfMonth: Set<number>;
  month: Set<number>;
  dayOfWeek: Set<number>;
  domWild: boolean;
  dowWild: boolean;
}

function parseField(field: string, min: number, max: number, wrapSeven = false): Set<number> {
  const out = new Set<number>();
  for (const part of field.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) throw new Error(`Empty cron segment in "${field}"`);
    const [rangePart, stepStr] = trimmed.split("/");
    const step = stepStr !== undefined ? Number.parseInt(stepStr, 10) : 1;
    if (!Number.isInteger(step) || step <= 0) {
      throw new Error(`Invalid cron step "${stepStr}" in "${field}"`);
    }

    let start = min;
    let end = max;
    if (rangePart !== "*") {
      const bounds = rangePart.split("-");
      if (bounds.length === 1) {
        start = Number.parseInt(bounds[0], 10);
        end = stepStr !== undefined ? max : start;
      } else if (bounds.length === 2) {
        start = Number.parseInt(bounds[0], 10);
        end = Number.parseInt(bounds[1], 10);
      } else {
        throw new Error(`Invalid cron range "${rangePart}"`);
      }
      if (!Number.isInteger(start) || !Number.isInteger(end)) {
        throw new Error(`Non-numeric cron value in "${rangePart}"`);
      }
      if (start < min || end > max || start > end) {
        throw new Error(`Cron value out of range [${min}-${max}] in "${rangePart}"`);
      }
    }

    for (let v = start; v <= end; v += step) {
      out.add(wrapSeven && v === 7 ? 0 : v);
    }
  }
  return out;
}

export function parseCron(expr: string): ParsedCron {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) {
    throw new Error(`Expected 5-field cron expression (min hour dom month dow), got "${expr}"`);
  }
  return {
    minute: parseField(parts[0], 0, 59),
    hour: parseField(parts[1], 0, 23),
    dayOfMonth: parseField(parts[2], 1, 31),
    month: parseField(parts[3], 1, 12),
    dayOfWeek: parseField(parts[4], 0, 7, true),
    domWild: parts[2].trim() === "*",
    dowWild: parts[4].trim() === "*",
  };
}

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

function datePartsInZone(date: Date, timeZone?: string): {
  minute: number;
  hour: number;
  day: number;
  month: number;
  dow: number;
} {
  if (!timeZone) {
    return {
      minute: date.getMinutes(),
      hour: date.getHours(),
      day: date.getDate(),
      month: date.getMonth() + 1,
      dow: date.getDay(),
    };
  }
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    weekday: "short",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
  }).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return {
    minute: Number.parseInt(get("minute"), 10),
    hour: Number.parseInt(get("hour"), 10) % 24,
    day: Number.parseInt(get("day"), 10),
    month: Number.parseInt(get("month"), 10),
    dow: WEEKDAY_MAP[get("weekday")] ?? date.getDay(),
  };
}

export function matchesCron(expr: string, date: Date, timeZone?: string): boolean {
  const c = parseCron(expr);
  const p = datePartsInZone(date, timeZone);
  if (!c.minute.has(p.minute)) return false;
  if (!c.hour.has(p.hour)) return false;
  if (!c.month.has(p.month)) return false;

  const domMatch = c.dayOfMonth.has(p.day);
  const dowMatch = c.dayOfWeek.has(p.dow);
  if (c.domWild && c.dowWild) return true;
  if (c.domWild) return dowMatch;
  if (c.dowWild) return domMatch;
  // Standard Vixie cron semantics: when both DOM and DOW are restricted, either matches.
  return domMatch || dowMatch;
}

export function computeNextRun(expr: string, from = new Date()): string | null {
  parseCron(expr);
  const cursor = new Date(from.getTime());
  cursor.setSeconds(0, 0);
  cursor.setMinutes(cursor.getMinutes() + 1);

  // Search up to 1 year of minutes (~525,600 iterations max, fast in practice).
  const limit = 366 * 24 * 60;
  for (let i = 0; i < limit; i++) {
    if (matchesCron(expr, cursor)) {
      return cursor.toISOString();
    }
    cursor.setMinutes(cursor.getMinutes() + 1);
  }
  return null;
}
