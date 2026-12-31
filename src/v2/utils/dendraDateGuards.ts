// ============================================================================
// Shared date helpers for Dendra chart pickers (no future dates; start ≤ end).
// "Today" is the Dangermond Preserve calendar day, not the browser timezone.
// ============================================================================

import { todayYmdPreserve } from './dendraPreserveCalendar';

export { todayYmdPreserve };

/** Clamp a YYYY-MM-DD string so it never exceeds the preserve's today. */
export function clampDateToToday(value: string, today = todayYmdPreserve()): string {
  if (!value) return value;
  return value > today ? today : value;
}

export function isStartAfterEnd(startDate: string, endDate: string): boolean {
  return Boolean(startDate && endDate && startDate > endDate);
}

export const START_AFTER_END_MESSAGE = 'Start date must be on or before end date.';
