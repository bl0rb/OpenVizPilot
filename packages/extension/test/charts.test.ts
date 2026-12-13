import { describe, expect, it } from 'vitest';
import { chartSeries } from '../src/ui/charts';

describe('Diagramme aus sichtbaren Antworttabellen', () => {
  it('uses a zero baseline and separates negative values', () => {
    expect(chartSeries([['A', '−2.5 %'], ['B', '4 %']])).toMatchObject({ min: -2.5, max: 4, trend: false });
    expect(chartSeries([['A', '5'], ['B', '4']])).toMatchObject({ min: 0, max: 5 });
  });
  it('only connects ordered time periods', () => {
    expect(chartSeries([['2026-01', '2'], ['2026-02', '3'], ['2026-03', '1']])?.trend).toBe(true);
    expect(chartSeries([['2026', '2'], ['2025', '3'], ['2024', '1']])?.trend).toBe(false);
  });
  it('keeps mixed units, totals, duplicate labels, oversized or ambiguous results as tables', () => {
    for (const cell of ['4 €', '1,234', 'NaN', 'Infinity', '<svg>', '']) {
      expect(chartSeries([['A', cell], ['B', '3']])).toBeUndefined();
    }
    for (const label of ['Total', 'Gesamt', 'B']) expect(chartSeries([[label, '1'], ['B', '2']])).toBeUndefined();
    expect(chartSeries(Array.from({ length: 25 }, (_, i) => [String(i), '1']))).toBeUndefined();
  });
});
