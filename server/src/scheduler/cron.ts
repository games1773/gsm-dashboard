import { httpError } from '../util.ts';

export interface ParsedCron {
  expr: string;
  minute: Set<number>;
  hour: Set<number>;
  dayOfMonth: Set<number>;
  month: Set<number>;
  dayOfWeek: Set<number>;
  domWildcard: boolean;
  dowWildcard: boolean;
}

const FIELD_DEFS = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day of month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12 },
  { name: 'day of week', min: 0, max: 7 },
];

function parseField(field: string, min: number, max: number, name: string): Set<number> {
  const values = new Set<number>();
  const pieces = field.split(',');
  if (pieces.length === 0 || pieces.some((piece) => piece === '')) {
    throw httpError(400, `Cron ${name} field is empty`, 'invalid_cron');
  }
  for (const piece of pieces) {
    const slash = piece.indexOf('/');
    const rangePart = slash >= 0 ? piece.slice(0, slash) : piece;
    const stepPart = slash >= 0 ? piece.slice(slash + 1) : '';
    let step = 1;
    if (slash >= 0) {
      if (!/^\d+$/.test(stepPart)) {
        throw httpError(400, `Cron ${name} has an invalid step`, 'invalid_cron');
      }
      step = Number(stepPart);
      if (step < 1 || step > max) throw httpError(400, `Cron ${name} step is out of range`, 'invalid_cron');
    }

    let start: number;
    let end: number;
    if (rangePart === '*') {
      start = min;
      end = max;
    } else if (/^\d+$/.test(rangePart)) {
      start = Number(rangePart);
      end = slash >= 0 ? max : start;
    } else {
      const match = /^(\d+)-(\d+)$/.exec(rangePart);
      if (!match) throw httpError(400, `Cron ${name} value "${rangePart}" is invalid`, 'invalid_cron');
      start = Number(match[1]);
      end = Number(match[2]);
    }
    if (start < min || end > max || start > end) {
      throw httpError(400, `Cron ${name} must be between ${min} and ${max}`, 'invalid_cron');
    }
    for (let value = start; value <= end; value += step) values.add(value);
  }
  if (values.size === 0) throw httpError(400, `Cron ${name} has no values`, 'invalid_cron');
  return values;
}

export function parseCron(expression: string): ParsedCron {
  const expr = String(expression ?? '').trim().replace(/\s+/g, ' ');
  if (!expr) throw httpError(400, 'Cron expression is required', 'invalid_cron');
  const parts = expr.split(' ');
  if (parts.length !== 5) {
    throw httpError(400, 'Cron must have 5 fields: minute hour day-of-month month day-of-week', 'invalid_cron');
  }
  const [minuteField, hourField, domField, monthField, dowField] = parts as [
    string,
    string,
    string,
    string,
    string,
  ];
  const minute = parseField(minuteField, 0, 59, 'minute');
  const hour = parseField(hourField, 0, 23, 'hour');
  const dayOfMonth = parseField(domField, 1, 31, 'day of month');
  const month = parseField(monthField, 1, 12, 'month');
  const dayOfWeekRaw = parseField(dowField, 0, 7, 'day of week');
  const dayOfWeek = new Set<number>();
  for (const value of dayOfWeekRaw) dayOfWeek.add(value === 7 ? 0 : value);

  return {
    expr,
    minute,
    hour,
    dayOfMonth,
    month,
    dayOfWeek,
    domWildcard: domField === '*',
    dowWildcard: dowField === '*',
  };
}

export function cronMatches(parsed: ParsedCron, date: Date): boolean {
  if (!parsed.minute.has(date.getMinutes())) return false;
  if (!parsed.hour.has(date.getHours())) return false;
  if (!parsed.month.has(date.getMonth() + 1)) return false;
  const dom = parsed.dayOfMonth.has(date.getDate());
  const dow = parsed.dayOfWeek.has(date.getDay());
  if (parsed.domWildcard && parsed.dowWildcard) return true;
  if (parsed.domWildcard) return dow;
  if (parsed.dowWildcard) return dom;
  // Standard cron semantics: either day field can match.
  return dom || dow;
}

export function nextCronTime(expression: string | ParsedCron, from = new Date()): Date {
  const parsed = typeof expression === 'string' ? parseCron(expression) : expression;
  const cursor = new Date(from.getTime());
  cursor.setSeconds(0, 0);
  cursor.setMinutes(cursor.getMinutes() + 1);
  const maxMinutes = 366 * 24 * 60;
  for (let index = 0; index < maxMinutes; index += 1) {
    if (cronMatches(parsed, cursor)) return new Date(cursor.getTime());
    cursor.setMinutes(cursor.getMinutes() + 1);
  }
  throw httpError(400, 'Cron expression does not match any time in the next year', 'invalid_cron');
}
