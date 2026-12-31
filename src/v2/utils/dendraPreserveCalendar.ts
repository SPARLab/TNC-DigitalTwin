// ============================================================================
// Dendra preserve calendar — catalog date pickers use the preserve's local day
// (America/Los_Angeles). timestamp_utc stays UTC; these helpers convert between
// YYYY-MM-DD preserve dates and UTC instants / ArcGIS timestamp literals.
// ============================================================================

export const DENDRA_PRESERVE_TIME_ZONE = 'America/Los_Angeles';

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;

interface ZonedDateTimeParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function readZonedParts(epochMs: number, timeZone: string): ZonedDateTimeParts {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(epochMs));

  const read = (type: Intl.DateTimeFormatPartTypes): number => {
    const value = parts.find((part) => part.type === type)?.value;
    return Number(value);
  };

  const hour = read('hour');
  return {
    year: read('year'),
    month: read('month'),
    day: read('day'),
    hour: hour === 24 ? 0 : hour,
    minute: read('minute'),
    second: read('second'),
  };
}

function parseYmd(ymd: string): { year: number; month: number; day: number } | null {
  if (!YMD_RE.test(ymd)) return null;
  const year = Number(ymd.slice(0, 4));
  const month = Number(ymd.slice(5, 7));
  const day = Number(ymd.slice(8, 10));
  if (!year || month < 1 || month > 12 || day < 1 || day > 31) return null;
  return { year, month, day };
}

function formatYmd(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** Preserve-local calendar date for a UTC instant. */
export function preserveYmd(epochMs: number): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: DENDRA_PRESERVE_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(epochMs));
}

/** Today's date as YYYY-MM-DD on the preserve calendar. */
export function todayYmdPreserve(nowMs = Date.now()): string {
  return preserveYmd(nowMs);
}

/** Shift a YYYY-MM-DD calendar date by whole days. Timezone-independent. */
export function addPreserveCalendarDays(ymd: string, days: number): string | null {
  const parsed = parseYmd(ymd);
  if (!parsed) return null;
  const shifted = new Date(Date.UTC(parsed.year, parsed.month - 1, parsed.day + days));
  return formatYmd(shifted.getUTCFullYear(), shifted.getUTCMonth() + 1, shifted.getUTCDate());
}

/**
 * UTC epoch ms for a preserve-local wall time on `ymd`.
 * Iteratively corrects a UTC guess until the zoned clock matches.
 */
export function preserveLocalDateTimeToUtcMs(
  ymd: string,
  hour = 0,
  minute = 0,
  second = 0,
): number | null {
  const parsed = parseYmd(ymd);
  if (!parsed) return null;

  const wantedAsUtc = Date.UTC(parsed.year, parsed.month - 1, parsed.day, hour, minute, second);
  let guess = wantedAsUtc;
  for (let i = 0; i < 4; i += 1) {
    const observed = readZonedParts(guess, DENDRA_PRESERVE_TIME_ZONE);
    const observedAsUtc = Date.UTC(
      observed.year,
      observed.month - 1,
      observed.day,
      observed.hour,
      observed.minute,
      observed.second,
    );
    const delta = wantedAsUtc - observedAsUtc;
    if (delta === 0) return guess;
    guess += delta;
  }
  return guess;
}

export function preserveDayStartUtcMs(ymd: string): number | null {
  return preserveLocalDateTimeToUtcMs(ymd, 0, 0, 0);
}

/** Exclusive end: midnight at the start of the next preserve day. */
export function preserveDayEndExclusiveUtcMs(ymd: string): number | null {
  const nextDay = addPreserveCalendarDays(ymd, 1);
  return nextDay ? preserveDayStartUtcMs(nextDay) : null;
}

export function preserveDayEndInclusiveUtcMs(ymd: string): number | null {
  const exclusive = preserveDayEndExclusiveUtcMs(ymd);
  return exclusive == null ? null : exclusive - 1;
}

/** ArcGIS timestamp literal in UTC: `YYYY-MM-DD HH:MM:SS`. */
export function toArcGisUtcTimestampLiteral(epochMs: number): string {
  return new Date(epochMs).toISOString().slice(0, 19).replace('T', ' ');
}

export function formatPreserveDate(
  epochMs: number,
  options: Intl.DateTimeFormatOptions = {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  },
): string {
  return new Date(epochMs).toLocaleDateString('en-US', {
    ...options,
    timeZone: DENDRA_PRESERVE_TIME_ZONE,
  });
}

export function formatPreserveDateTime(
  epochMs: number,
  options: Intl.DateTimeFormatOptions = {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  },
): string {
  return new Date(epochMs).toLocaleString('en-US', {
    ...options,
    timeZone: DENDRA_PRESERVE_TIME_ZONE,
  });
}

/** Weekday index on the preserve calendar: 0 = Monday … 6 = Sunday. */
export function preserveMondayBasedWeekday(epochMs: number): number {
  const weekday = new Intl.DateTimeFormat('en-US', {
    timeZone: DENDRA_PRESERVE_TIME_ZONE,
    weekday: 'short',
  }).format(new Date(epochMs));
  const order = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const index = order.indexOf(weekday);
  return index >= 0 ? index : 0;
}
