/**
 * Lightweight, zero-dependency 5-field cron expression parser and next-run calculator.
 * Format: `minute hour day-of-month month day-of-week` (UTC/local Date matching local wall clock).
 * Supports `*`, `* /n`, `a`, `a-b`, `a-b/n`, comma lists, Sunday as 0 or 7,
 * and standard macros (`@hourly`, `@daily`, `@weekly`, `@monthly`).
 */

const MACROS: Readonly<Record<string, string>> = {
  "@hourly": "0 * * * *",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@weekly": "0 0 * * 0",
  "@monthly": "0 0 1 * *",
};

export interface ParsedCron {
  readonly expr: string;
  readonly minutes: ReadonlySet<number>;
  readonly hours: ReadonlySet<number>;
  readonly daysOfMonth: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  readonly daysOfWeek: ReadonlySet<number>;
  readonly domWildcard: boolean;
  readonly dowWildcard: boolean;
}

function parseUint(raw: string, label: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid cron integer '${raw}' in ${label}`);
  }
  return Number.parseInt(raw, 10);
}

function parseField(
  raw: string,
  min: number,
  max: number,
  normalize?: (v: number) => number,
): Set<number> {
  const out = new Set<number>();
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) throw new Error(`Empty cron segment in '${raw}'`);
    const pieces = trimmed.split("/");
    if (pieces.length > 2) {
      throw new Error(`Invalid cron step syntax '${trimmed}'`);
    }
    const [rangePart, stepStr] = pieces as [string, string | undefined];
    const step = stepStr !== undefined ? parseUint(stepStr.trim(), `'${trimmed}'`) : 1;
    if (!Number.isInteger(step) || step <= 0) {
      throw new Error(`Invalid cron step '${stepStr}' in '${trimmed}'`);
    }

    let start: number;
    let end: number;
    if (rangePart === "*") {
      start = min;
      end = max;
    } else if (rangePart.includes("-")) {
      const bounds = rangePart.split("-");
      if (bounds.length !== 2) throw new Error(`Invalid cron range '${rangePart}'`);
      start = parseUint(bounds[0]!.trim(), `'${rangePart}'`);
      end = parseUint(bounds[1]!.trim(), `'${rangePart}'`);
      if (start < min || end > max || start > end) {
        throw new Error(`Cron range '${rangePart}' out of bounds (${min}..${max})`);
      }
    } else {
      const val = parseUint(rangePart.trim(), `'${trimmed}'`);
      if (val < min || val > max) {
        throw new Error(`Cron value '${rangePart}' out of bounds (${min}..${max})`);
      }
      start = val;
      end = stepStr !== undefined ? max : val;
    }

    for (let v = start; v <= end; v += step) {
      out.add(normalize ? normalize(v) : v);
    }
  }
  if (out.size === 0) {
    throw new Error(`Cron field '${raw}' matched no values`);
  }
  return out;
}

export function parseCronExpression(rawExpr: string): ParsedCron {
  const trimmed = rawExpr.trim();
  const expanded = MACROS[trimmed.toLowerCase()] ?? trimmed;
  const parts = expanded.split(/\s+/);
  if (parts.length !== 5) {
    throw new Error(`Cron expression must have 5 fields (min hour dom month dow): '${rawExpr}'`);
  }

  const [minF, hourF, domF, monthF, dowF] = parts as [string, string, string, string, string];
  return {
    expr: trimmed,
    minutes: parseField(minF, 0, 59),
    hours: parseField(hourF, 0, 23),
    daysOfMonth: parseField(domF, 1, 31),
    months: parseField(monthF, 1, 12),
    daysOfWeek: parseField(dowF, 0, 7, (v) => (v === 7 ? 0 : v)),
    domWildcard: domF === "*",
    dowWildcard: dowF === "*",
  };
}

/**
 * Computes the next Date strictly after `after` matching `expr`.
 * Standard cron semantics: when both DOM and DOW are restricted (non-`*`), either matching suffices.
 */
export function nextCronTime(expr: string, after: Date = new Date()): Date {
  const parsed = parseCronExpression(expr);
  const d = new Date(after.getTime());
  d.setSeconds(0, 0);
  d.setMinutes(d.getMinutes() + 1);

  const maxDate = new Date(after.getTime());
  maxDate.setFullYear(maxDate.getFullYear() + 5);

  while (d <= maxDate) {
    const month = d.getMonth() + 1;
    if (!parsed.months.has(month)) {
      d.setMonth(d.getMonth() + 1, 1);
      d.setHours(0, 0, 0, 0);
      continue;
    }

    const domMatch = parsed.daysOfMonth.has(d.getDate());
    const dowMatch = parsed.daysOfWeek.has(d.getDay());
    const dayMatches =
      parsed.domWildcard && parsed.dowWildcard
        ? true
        : parsed.domWildcard
          ? dowMatch
          : parsed.dowWildcard
            ? domMatch
            : domMatch || dowMatch;

    if (!dayMatches) {
      d.setDate(d.getDate() + 1);
      d.setHours(0, 0, 0, 0);
      continue;
    }

    if (!parsed.hours.has(d.getHours())) {
      d.setHours(d.getHours() + 1, 0, 0, 0);
      continue;
    }

    if (!parsed.minutes.has(d.getMinutes())) {
      d.setMinutes(d.getMinutes() + 1, 0, 0);
      continue;
    }

    return d;
  }

  throw new Error(`No matching cron run found within 5 years for '${expr}'`);
}
