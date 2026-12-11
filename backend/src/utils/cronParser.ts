interface CronFields {
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
}

function parseField(field: string, min: number, max: number, allowSevenAsZero = false): Set<number> {
  const values = new Set<number>();
  const segments = field.split(',');

  for (const rawSegment of segments) {
    const seg = rawSegment.trim();
    if (!seg) throw new Error(`Empty cron segment in "${field}"`);

    const stepParts = seg.split('/');
    if (stepParts.length > 2) throw new Error(`Invalid cron step "${seg}"`);

    const rangePart = stepParts[0];
    const step = stepParts.length === 2 ? Number(stepParts[1]) : 1;
    if (!Number.isInteger(step) || step <= 0) {
      throw new Error(`Invalid cron step value "${stepParts[1]}"`);
    }

    let start = min;
    let end = max;

    if (rangePart === '*') {
      start = min;
      end = max;
    } else if (rangePart.includes('-')) {
      const [aStr, bStr] = rangePart.split('-');
      const a = Number(aStr);
      const b = Number(bStr);
      if (!Number.isInteger(a) || !Number.isInteger(b) || a < min || b > max || a > b) {
        throw new Error(`Invalid cron range "${rangePart}"`);
      }
      start = a;
      end = b;
    } else {
      const val = Number(rangePart);
      if (!Number.isInteger(val) || val < min || val > max) {
        throw new Error(`Invalid cron value "${rangePart}"`);
      }
      start = val;
      end = stepParts.length === 2 ? max : val;
    }

    for (let v = start; v <= end; v += step) {
      if (allowSevenAsZero && v === 7) {
        values.add(0);
      } else {
        values.add(v);
      }
    }
  }

  return values;
}

export function parseCronExpression(expr: string): CronFields {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) {
    throw new Error(`Cron expression must have 5 fields (got ${parts.length}): "${expr}"`);
  }
  return {
    minutes: parseField(parts[0], 0, 59),
    hours: parseField(parts[1], 0, 23),
    daysOfMonth: parseField(parts[2], 1, 31),
    months: parseField(parts[3], 1, 12),
    daysOfWeek: parseField(parts[4], 0, 7, true),
  };
}

export function isValidCronExpression(expr: string): boolean {
  try {
    parseCronExpression(expr);
    return true;
  } catch {
    return false;
  }
}

export function matchesCron(expr: string, date: Date): boolean {
  const fields = parseCronExpression(expr);
  return (
    fields.minutes.has(date.getMinutes()) &&
    fields.hours.has(date.getHours()) &&
    fields.daysOfMonth.has(date.getDate()) &&
    fields.months.has(date.getMonth() + 1) &&
    fields.daysOfWeek.has(date.getDay())
  );
}

export function getNextRunDates(expr: string, count = 5, from: Date = new Date()): Date[] {
  const fields = parseCronExpression(expr);
  const results: Date[] = [];
  const cursor = new Date(from.getTime());
  cursor.setSeconds(0, 0);
  cursor.setMinutes(cursor.getMinutes() + 1);

  const maxIterations = 60 * 24 * 366; // up to 1 year ahead
  for (let i = 0; i < maxIterations && results.length < count; i++) {
    if (
      fields.minutes.has(cursor.getMinutes()) &&
      fields.hours.has(cursor.getHours()) &&
      fields.daysOfMonth.has(cursor.getDate()) &&
      fields.months.has(cursor.getMonth() + 1) &&
      fields.daysOfWeek.has(cursor.getDay())
    ) {
      results.push(new Date(cursor.getTime()));
    }
    cursor.setMinutes(cursor.getMinutes() + 1);
  }
  return results;
}
