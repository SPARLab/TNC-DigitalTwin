import { describe, expect, it } from 'vitest';
import {
  addPreserveCalendarDays,
  preserveDayEndExclusiveUtcMs,
  preserveDayStartUtcMs,
  preserveYmd,
  toArcGisUtcTimestampLiteral,
  todayYmdPreserve,
} from './dendraPreserveCalendar';

describe('dendra preserve calendar', () => {
  it('maps a UTC evening instant onto the previous preserve calendar day', () => {
    // 2026-12-31 02:30 UTC is 2026-12-30 18:30 PST.
    expect(preserveYmd(Date.parse('2026-12-31T02:30:00.000Z'))).toBe('2026-12-30');
  });

  it('converts a PST preserve day into UTC bounds', () => {
    expect(preserveDayStartUtcMs('2026-12-31')).toBe(Date.parse('2026-12-31T08:00:00.000Z'));
    expect(preserveDayEndExclusiveUtcMs('2026-12-31')).toBe(Date.parse('2027-01-01T08:00:00.000Z'));
    expect(toArcGisUtcTimestampLiteral(preserveDayStartUtcMs('2026-12-31')!)).toBe('2026-12-31 08:00:00');
  });

  it('converts a PDT preserve day into UTC bounds', () => {
    expect(preserveDayStartUtcMs('2026-07-15')).toBe(Date.parse('2026-07-15T07:00:00.000Z'));
    expect(preserveDayEndExclusiveUtcMs('2026-07-15')).toBe(Date.parse('2026-07-16T07:00:00.000Z'));
  });

  it('keeps preserve midnight on the spring-forward day', () => {
    expect(preserveDayStartUtcMs('2026-03-08')).toBe(Date.parse('2026-03-08T08:00:00.000Z'));
    expect(preserveDayEndExclusiveUtcMs('2026-03-08')).toBe(Date.parse('2026-03-09T07:00:00.000Z'));
  });

  it('shifts calendar dates without using 24-hour arithmetic', () => {
    expect(addPreserveCalendarDays('2026-03-08', 1)).toBe('2026-03-09');
    expect(addPreserveCalendarDays('2026-12-31', 1)).toBe('2027-01-01');
  });

  it('reports today from the preserve clock', () => {
    expect(todayYmdPreserve(Date.parse('2026-12-31T07:30:00.000Z'))).toBe('2026-12-30');
    expect(todayYmdPreserve(Date.parse('2026-12-31T08:00:00.000Z'))).toBe('2026-12-31');
  });
});
