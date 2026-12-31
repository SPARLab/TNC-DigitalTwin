import { describe, expect, it } from 'vitest';
import { applyChartFilter } from './chartDataTransforms';

describe('applyChartFilter preserve-day bounds', () => {
  it('keeps evening preserve readings on the selected end date', () => {
    const evening = Date.parse('2027-01-01T06:50:00.000Z'); // 2026-12-31 22:50 PST
    const nextMorning = Date.parse('2027-01-01T08:10:00.000Z'); // 2027-01-01 00:10 PST
    const filtered = applyChartFilter(
      [
        { timestamp: evening, value: 12 },
        { timestamp: nextMorning, value: 11 },
      ],
      { startDate: '2026-12-31', endDate: '2026-12-31', aggregation: 'hourly' },
    );

    expect(filtered).toHaveLength(1);
    expect(filtered[0]?.value).toBe(12);
  });
});
