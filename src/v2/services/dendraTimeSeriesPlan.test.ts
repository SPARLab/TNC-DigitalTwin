import { describe, expect, it } from 'vitest';
import { buildTimeSeriesWhere, planTimeSeriesWindowsFromExtent } from './dendraTimeSeriesQuery';

describe('dendra time series where clause', () => {
  it('queries the full preserve day with ArcGIS timestamp literals', () => {
    expect(buildTimeSeriesWhere(67, 'air_temp_avg', {
      startDate: '2026-12-31',
      endDate: '2026-12-31',
    })).toBe(
      "station_id=67 AND air_temp_avg IS NOT NULL"
      + " AND timestamp_utc >= timestamp '2026-12-31 08:00:00'"
      + " AND timestamp_utc < timestamp '2027-01-01 08:00:00'",
    );
  });
});

describe('progressive time series window planning', () => {
  it('clamps a 10-year request onto sparse historical data', () => {
    const plan = planTimeSeriesWindowsFromExtent(
      { startDate: '2016-01-01', endDate: '2026-03-21' },
      {
        minTs: Date.parse('2010-05-01T00:00:00.000Z'),
        maxTs: Date.parse('2023-06-26T07:58:16.000Z'),
      },
    );
    expect(plan.window).toEqual({ startDate: '2016-01-01', endDate: '2023-06-26' });
    expect(plan.initial?.endDate).toBe('2023-06-26');
    expect(plan.backfill?.startDate).toBe('2016-01-01');
    expect(plan.backfill?.endDate).toBeTruthy();
  });

  it('skips fetches when extent is empty', () => {
    expect(planTimeSeriesWindowsFromExtent(
      { startDate: '2016-01-01', endDate: '2026-03-21' },
      null,
    )).toEqual({ window: null, initial: null, backfill: null });
  });

  it('omits backfill when clamped range fits in the initial window', () => {
    const plan = planTimeSeriesWindowsFromExtent(
      { startDate: '2023-06-01', endDate: '2023-06-20' },
      {
        minTs: Date.parse('2023-06-01T07:00:00.000Z'),
        maxTs: Date.parse('2023-06-21T06:59:59.000Z'),
      },
    );
    expect(plan.backfill).toBeNull();
    expect(plan.initial).toEqual({ startDate: '2023-06-01', endDate: '2023-06-20' });
  });

  it('clamps the end date to the preserve day of the last reading', () => {
    const plan = planTimeSeriesWindowsFromExtent(
      { startDate: '2023-06-01', endDate: '2023-06-20' },
      {
        minTs: Date.parse('2023-06-01T07:00:00.000Z'),
        maxTs: Date.parse('2023-06-20T00:00:00.000Z'),
      },
    );
    expect(plan.initial).toEqual({ startDate: '2023-06-01', endDate: '2023-06-19' });
  });
});
