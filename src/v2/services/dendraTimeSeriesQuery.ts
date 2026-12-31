// ============================================================================
// Dendra time-series query helpers — preserve-calendar windows and ArcGIS
// timestamp predicates for the Data table `timestamp_utc` column.
// ============================================================================

import {
  addPreserveCalendarDays,
  preserveDayEndExclusiveUtcMs,
  preserveDayStartUtcMs,
  preserveYmd,
  toArcGisUtcTimestampLiteral,
} from '../utils/dendraPreserveCalendar';

export interface DendraTimeSeriesQueryOptions {
  startDate?: string;
  endDate?: string;
}

export interface TimeSeriesDateWindow {
  startDate: string;
  endDate: string;
}

export interface TimeSeriesExtent {
  minTs: number;
  maxTs: number;
}

/** Progressive load plan: recent window first, then one older backfill fetch. */
export interface ProgressiveTimeSeriesPlan {
  window: TimeSeriesDateWindow | null;
  initial: TimeSeriesDateWindow | null;
  backfill: TimeSeriesDateWindow | null;
}

export const DEFAULT_INITIAL_RENDER_DAYS = 30;

/** Inclusive preserve-calendar window for a Dendra time-series query. */
export function buildTimeSeriesWhere(
  stationId: number,
  field: string,
  options?: DendraTimeSeriesQueryOptions,
): string {
  const whereParts = [`station_id=${stationId}`, `${field} IS NOT NULL`];
  const startMs = options?.startDate ? preserveDayStartUtcMs(options.startDate) : null;
  const endExclusiveMs = options?.endDate ? preserveDayEndExclusiveUtcMs(options.endDate) : null;
  if (startMs != null) {
    whereParts.push(`timestamp_utc >= timestamp '${toArcGisUtcTimestampLiteral(startMs)}'`);
  }
  if (endExclusiveMs != null) {
    whereParts.push(`timestamp_utc < timestamp '${toArcGisUtcTimestampLiteral(endExclusiveMs)}'`);
  }
  return whereParts.join(' AND ');
}

/**
 * Clamp the requested preserve-calendar range to actual data, then split into a
 * recent paint window plus a single older backfill.
 */
export function planTimeSeriesWindowsFromExtent(
  requested: TimeSeriesDateWindow,
  extent: TimeSeriesExtent | null,
  initialDays = DEFAULT_INITIAL_RENDER_DAYS,
): ProgressiveTimeSeriesPlan {
  const empty: ProgressiveTimeSeriesPlan = { window: null, initial: null, backfill: null };
  if (!extent) return empty;

  const userStart = preserveDayStartUtcMs(requested.startDate);
  const userEnd = preserveDayStartUtcMs(requested.endDate);
  if (userStart == null || userEnd == null || userEnd < userStart) return empty;

  const extentStart = preserveYmd(extent.minTs);
  const extentEnd = preserveYmd(extent.maxTs);
  const startDate = requested.startDate > extentStart ? requested.startDate : extentStart;
  const endDate = requested.endDate < extentEnd ? requested.endDate : extentEnd;
  if (startDate > endDate) return empty;

  const initialCandidate = addPreserveCalendarDays(endDate, -(initialDays - 1));
  if (!initialCandidate) return empty;
  const initialStartDate = initialCandidate > startDate ? initialCandidate : startDate;
  const initial: TimeSeriesDateWindow = {
    startDate: initialStartDate,
    endDate,
  };
  const backfillEnd = addPreserveCalendarDays(initialStartDate, -1);
  const backfill: TimeSeriesDateWindow | null = initialStartDate > startDate && backfillEnd
    ? {
      startDate,
      endDate: backfillEnd,
    }
    : null;

  return {
    window: { startDate, endDate },
    initial,
    backfill,
  };
}
