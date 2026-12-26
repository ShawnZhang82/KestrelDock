/**
 * P35 — Zero-dependency standard 5-field cron expression parser & next-fire calculator.
 *
 * Syntax: `<minute> <hour> <dayOfMonth> <month> <dayOfWeek>`
 * Also supports aliases: `@hourly`, `@daily`, `@midnight`, `@weekly`, `@monthly`.
 * Fail-closed: rejects invalid field counts, out-of-range values, invalid steps, or unknown timezones.
 */

export interface ParsedCronExpression {
  raw: string;
  normalized: string;
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  domWildcard: boolean;
  dowWildcard: boolean;
}

const CRON_ALIASES: Record<string, string> = {
  '@hourly': '0 * * * *',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@weekly': '0 0 * * 0',
  '@monthly': '0 0 1 * *',
};

function parseCronField(
  field: string,
  min: number,
  max: number,
  label: string,
  normalizeSevenToZero = false,
): { values: Set<number>; wildcard: boolean } {
  const trimmed = field.trim();
  if (!trimmed) {
    throw new Error(`Invalid cron ${label}: empty field`);
  }
  const wildcard = trimmed === '*';
  const values = new Set<number>();
  const parts = trimmed.split(',');
  for (const partRaw of parts) {
    const part = partRaw.trim();
    if (!part) {
      throw new Error(`Invalid cron ${label}: empty list element in '${field}'`);
    }
    const stepSplit = part.split('/');
    if (stepSplit.length > 2) {
      throw new Error(`Invalid cron ${label}: malformed step '${part}'`);
    }
    const rangePart = stepSplit[0]!;
    let step = 1;
    if (stepSplit.length === 2) {
      const stepStr = stepSplit[1]!;
      if (!/^\d+$/.test(stepStr)) {
        throw new Error(`Invalid cron ${label}: non-numeric step '${stepStr}'`);
      }
      step = Number(stepStr);
      if (!Number.isSafeInteger(step) || step < 1 || step > max - min + 1) {
        throw new Error(`Invalid cron ${label}: step ${step} out of range`);
      }
    }

    let start: number;
    let end: number;
    if (rangePart === '*') {
      start = min;
      end = max;
    } else if (rangePart.includes('-')) {
      const bounds = rangePart.split('-');
      if (bounds.length !== 2 || !/^\d+$/.test(bounds[0]!) || !/^\d+$/.test(bounds[1]!)) {
        throw new Error(`Invalid cron ${label}: malformed range '${rangePart}'`);
      }
      start = Number(bounds[0]);
      end = Number(bounds[1]);
      if (start < min || end > max || start > end) {
        throw new Error(`Invalid cron ${label}: range '${rangePart}' outside ${min}-${max}`);
      }
    } else {
      if (!/^\d+$/.test(rangePart)) {
        throw new Error(`Invalid cron ${label}: invalid token '${rangePart}'`);
      }
      const single = Number(rangePart);
      if (single < min || single > max) {
        throw new Error(`Invalid cron ${label}: value ${single} outside ${min}-${max}`);
      }
      start = single;
      end = stepSplit.length === 2 ? max : single;
    }

    for (let v = start; v <= end; v += step) {
      values.add(normalizeSevenToZero && v === 7 ? 0 : v);
    }
  }

  if (values.size === 0) {
    throw new Error(`Invalid cron ${label}: no matching values`);
  }
  return { values, wildcard };
}

export function assertValidTimezone(timezone: string): string {
  const tz = timezone.trim() || 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(new Date(0));
  } catch {
    throw new Error(`Invalid IANA timezone: '${tz}'`);
  }
  return tz;
}

export function parseCronExpression(expr: string): ParsedCronExpression {
  const raw = String(expr ?? '').trim();
  if (!raw) {
    throw new Error('Cron expression must be non-empty');
  }
  const normalized = CRON_ALIASES[raw.toLowerCase()] ?? raw.replace(/\s+/g, ' ');
  const fields = normalized.split(' ');
  if (fields.length !== 5) {
    throw new Error(
      `Cron expression must have exactly 5 fields (minute hour dayOfMonth month dayOfWeek), got ${fields.length}: '${raw}'`,
    );
  }
  const minutes = parseCronField(fields[0]!, 0, 59, 'minute');
  const hours = parseCronField(fields[1]!, 0, 23, 'hour');
  const daysOfMonth = parseCronField(fields[2]!, 1, 31, 'dayOfMonth');
  const months = parseCronField(fields[3]!, 1, 12, 'month');
  const daysOfWeek = parseCronField(fields[4]!, 0, 7, 'dayOfWeek', true);

  return {
    raw,
    normalized,
    minutes: minutes.values,
    hours: hours.values,
    daysOfMonth: daysOfMonth.values,
    months: months.values,
    daysOfWeek: daysOfWeek.values,
    domWildcard: daysOfMonth.wildcard,
    dowWildcard: daysOfWeek.wildcard,
  };
}

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  dayOfWeek: number;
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

function getZonedParts(date: Date, formatter: Intl.DateTimeFormat): ZonedParts {
  const parts = formatter.formatToParts(date);
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let dayOfWeek = 0;
  for (const part of parts) {
    switch (part.type) {
      case 'year':
        year = Number(part.value);
        break;
      case 'month':
        month = Number(part.value);
        break;
      case 'day':
        day = Number(part.value);
        break;
      case 'hour':
        hour = Number(part.value) % 24;
        break;
      case 'minute':
        minute = Number(part.value);
        break;
      case 'weekday':
        dayOfWeek = WEEKDAY_MAP[part.value] ?? 0;
        break;
    }
  }
  return { year, month, day, hour, minute, dayOfWeek };
}

function matchesDay(parsed: ParsedCronExpression, dom: number, dow: number): boolean {
  const domMatch = parsed.daysOfMonth.has(dom);
  const dowMatch = parsed.daysOfWeek.has(dow);
  if (parsed.domWildcard && parsed.dowWildcard) return true;
  if (parsed.domWildcard) return dowMatch;
  if (parsed.dowWildcard) return domMatch;
  // Standard Vixie cron semantics: when both DOM and DOW are restricted, either matches.
  return domMatch || dowMatch;
}

/**
 * Computes the next strictly-future execution timestamp matching the 5-field cron expression.
 * Jumps over non-matching hours/days cleanly so sparse schedules resolve rapidly.
 */
export function computeNextCronDate(
  expr: string | ParsedCronExpression,
  fromDate: Date = new Date(),
  timezone = 'UTC',
): Date {
  const parsed = typeof expr === 'string' ? parseCronExpression(expr) : expr;
  const tz = assertValidTimezone(timezone);
  const isUtc = tz.toUpperCase() === 'UTC' || tz === 'Etc/UTC';

  // Start at the next whole minute strictly after fromDate.
  let cursorMs = Math.floor(fromDate.getTime() / 60_000) * 60_000 + 60_000;
  const maxCursorMs = cursorMs + 4 * 366 * 24 * 60 * 60 * 1000;

  const formatter = isUtc
    ? null
    : new Intl.DateTimeFormat('en-US', {
        timeZone: tz,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        weekday: 'short',
        hourCycle: 'h23',
      });

  let iterations = 0;
  const MAX_ITERATIONS = 500_000;
  while (cursorMs <= maxCursorMs && iterations < MAX_ITERATIONS) {
    iterations++;
    const d = new Date(cursorMs);
    const p: ZonedParts = formatter
      ? getZonedParts(d, formatter)
      : {
          year: d.getUTCFullYear(),
          month: d.getUTCMonth() + 1,
          day: d.getUTCDate(),
          hour: d.getUTCHours(),
          minute: d.getUTCMinutes(),
          dayOfWeek: d.getUTCDay(),
        };

    if (!parsed.months.has(p.month)) {
      // Advance by ~1 day (or remaining hours of the day)
      const skipHours = Math.max(1, 24 - p.hour);
      cursorMs += (skipHours * 60 - p.minute) * 60_000;
      continue;
    }

    if (!matchesDay(parsed, p.day, p.dayOfWeek)) {
      // Jump to start of next day (safe across DST shifts by advancing at least 1h)
      const remainingMinutes = Math.max(60, (24 - p.hour) * 60 - p.minute - 60);
      cursorMs += remainingMinutes * 60_000;
      // Align cleanly if still same day
      const probe = new Date(cursorMs);
      const pp = formatter
        ? getZonedParts(probe, formatter)
        : {
            year: probe.getUTCFullYear(),
            month: probe.getUTCMonth() + 1,
            day: probe.getUTCDate(),
            hour: probe.getUTCHours(),
            minute: probe.getUTCMinutes(),
            dayOfWeek: probe.getUTCDay(),
          };
      if (pp.day === p.day && pp.month === p.month) {
        cursorMs += 60 * 60_000;
      }
      continue;
    }

    if (!parsed.hours.has(p.hour)) {
      const minutesToNextHour = Math.max(1, 60 - p.minute);
      cursorMs += minutesToNextHour * 60_000;
      continue;
    }

    if (!parsed.minutes.has(p.minute)) {
      cursorMs += 60_000;
      continue;
    }

    return d;
  }

  throw new Error(
    `No matching cron occurrence found within 4 years for expression '${parsed.raw}' (timezone '${tz}')`,
  );
}

export function validateCronExpression(
  expr: string,
  timezone = 'UTC',
  fromDate: Date = new Date(),
): { valid: boolean; error?: string; nextRunAt?: string } {
  try {
    const next = computeNextCronDate(expr, fromDate, timezone);
    return { valid: true, nextRunAt: next.toISOString() };
  } catch (err) {
    return {
      valid: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
