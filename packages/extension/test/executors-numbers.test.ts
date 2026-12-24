import type { ToolCall } from '@openvizpilot/shared';
import { afterEach, describe, expect, it } from 'vitest';
import type { Dashboard } from '../src/tableau/api';
import { parseTolerantDate } from '../src/tools/executors/helpers';
import { MAX_TOOL_RESULT_CHARS, executeToolCall } from '../src/tools/registry';

/**
 * Rechenrichtigkeit der Auswertungs-Tools gegen frei definierte Zeilen. Werte
 * haben die Form, die die ausgelieferte Tableau-Laufzeit in `value` liefert:
 * Zahlen als number, NULL als '%null%', date/date-time als String.
 */
function run(
  name: string,
  args: Record<string, unknown>,
  columns: Array<[string, string]>,
  rows: unknown[][],
): Promise<string> {
  const data = rows.map((row) => row.map((value) => ({ value, formattedValue: String(value) })));
  const cols = columns.map(([fieldName, dataType], index) => ({ fieldName, dataType, index }));
  const table = { columns: cols, data, totalRowCount: rows.length };
  const dashboard = {
    name: 'Fake',
    worksheets: [
      {
        name: 'W',
        async getSummaryDataReaderAsync() {
          return {
            pageCount: 1,
            totalRowCount: rows.length,
            getPageAsync: async () => table,
            releaseAsync: async () => {},
          };
        },
        getSelectedMarksAsync: async () => ({ data: [table] }),
      },
    ],
  } as unknown as Dashboard;
  const call: ToolCall = {
    id: 'c',
    type: 'function',
    function: { name, arguments: JSON.stringify({ worksheet: 'W', ...args }) },
  };
  return executeToolCall(call, dashboard);
}

const JAN = { from: '2024-01-01', to: '2024-02-01' };
const FEB = { from: '2024-02-01', to: '2024-03-01' };
const DATE_M: Array<[string, string]> = [['D', 'date'], ['M', 'float']];
const compare = (args: Record<string, unknown>, rows: unknown[][], columns = DATE_M) =>
  run('compare_periods', { dateColumn: 'D', measure: 'M', periodA: JAN, periodB: FEB, ...args }, columns, rows);

describe('compare_periods: Zeitzonen', () => {
  const originalTz = process.env.TZ;
  afterEach(() => {
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
  });

  const months = [
    ['2024-01-01 00:00:00', 100],
    ['2024-02-01 00:00:00', 200],
    ['2024-03-01 00:00:00', 300],
  ];

  it.each([
    ['UTC', 0],
    ['Europe/Berlin', -60],
    ['America/New_York', 300],
  ])('assigns date-time values to the right month in %s', async (tz, offset) => {
    process.env.TZ = tz;
    // Absicherung, dass die Umstellung im Testprozess wirklich greift.
    expect(new Date(2024, 0, 1).getTimezoneOffset()).toBe(offset);

    const dateTime: Array<[string, string]> = [['D', 'date-time'], ['M', 'float']];
    const result = await compare({}, months, dateTime);
    expect(result).toContain('**Periode A** (2024-01-01 bis 2024-02-01, exklusiv): sum(M) = 100\n');
    expect(result).toContain('**Periode B** (2024-02-01 bis 2024-03-01, exklusiv): sum(M) = 200\n');

    // Periodengrenzen mit Uhrzeit, aber ohne Zeitzone: dieselbe Regel.
    const timed = await compare(
      {
        periodA: { from: '2024-01-01T00:00:00', to: '2024-02-01 00:00' },
        periodB: { from: '2024-02-01T00:00:00.000', to: '2024-03-01T00:00:00Z' },
      },
      months.map(([d, m]) => [String(d).slice(0, 10), m]),
    );
    expect(timed).toContain('sum(M) = 100\n');
    expect(timed).toContain('sum(M) = 200\n');
  });

  it('keeps an explicit offset and rejects special values', () => {
    process.env.TZ = 'Europe/Berlin';
    expect(parseTolerantDate('2024-01-01T00:00:00+01:00')?.toISOString()).toBe('2023-12-31T23:00:00.000Z');
    expect(parseTolerantDate('%null%')).toBeNull();
    expect(parseTolerantDate('2024-13-01 00:00:00')).toBeNull();
  });
});

describe('compare_periods: Überlappung und leere Perioden', () => {
  it('counts shared rows in both overlapping periods, in totals and groups', async () => {
    const result = await compare(
      { periodB: { from: '2024-01-01', to: '2024-04-01' }, groupBy: 'G' },
      [['2024-01-15', 100, 'x'], ['2024-02-15', 200, 'x'], ['2024-03-15', 300, 'x']],
      [...DATE_M, ['G', 'string']],
    );
    expect(result).toContain('sum(M) = 100\n');
    expect(result).toContain('sum(M) = 600\n');
    expect(result).toContain('**Differenz**: 500 (500.0 %)');
    expect(result).toContain('| x | 100 | 600 | 500 |');
  });

  it.each(['sum', 'avg'])('reports an empty period as missing instead of a drop to 0 (%s)', async (agg) => {
    const result = await compare({ agg }, [['2024-01-15', 50]]);
    expect(result).toContain(`${agg}(M) = 50\n`);
    expect(result).toContain(`${agg}(M) = keine Zahlenwerte`);
    expect(result).toContain('nicht berechenbar — keine Zahlenwerte in Periode B');
    expect(result).not.toContain('100.0 %');
  });

  it('keeps a dropped-out group visible but does not present it as 0', async () => {
    const result = await compare(
      { groupBy: 'G' },
      [
        ['2024-01-15', 500, 'weg'],
        ['2024-01-15', 10, 'bleibt'],
        ['2024-02-15', 20, 'bleibt'],
        ['2024-02-15', '%null%', 'leer'],
      ],
      [...DATE_M, ['G', 'string']],
    );
    expect(result).toContain('| weg | 500 | keine Zahlenwerte | n/a |');
    expect(result).toContain('| leer | keine Zahlenwerte | keine Zahlenwerte | n/a |');
    expect(result.indexOf('| weg |')).toBeLessThan(result.indexOf('| bleibt |'));
    expect(result.indexOf('| bleibt |')).toBeLessThan(result.indexOf('| leer |'));
  });
});

describe('ungerundetes Rechnen', () => {
  it('compares small averages without rounding them to 0 first', async () => {
    const result = await compare({ agg: 'avg' }, [['2024-01-15', 0.0034], ['2024-02-15', 0.0049]]);
    expect(result).toContain('avg(M) = 0.0034\n');
    expect(result).toContain('avg(M) = 0.0049\n');
    expect(result).toContain('**Differenz**: 0.0015 (44.1 %)');
  });

  it('sorts small averages by their real value and prints them', async () => {
    const columns: Array<[string, string]> = [['G', 'string'], ['M', 'float']];
    const rows = [['klein', 0.0034], ['gross', 0.0049]];
    const aggregated = await run(
      'aggregate_summary_data',
      { groupBy: ['G'], measures: [{ column: 'M', agg: 'avg' }] },
      columns,
      rows,
    );
    expect(aggregated).toContain('| gross | 0.0049 |\n| klein | 0.0034 |');
    const breakdown = await run('breakdown_by', { dimension: 'G', measure: 'M', agg: 'avg' }, columns, rows);
    expect(breakdown).toContain('| gross | 0.0049 |\n| klein | 0.0034 |');
  });

  it('drops floating point noise but keeps the digits of large sums', async () => {
    const result = await compare({}, [
      ['2024-01-15', 0.1],
      ['2024-01-15', 0.2],
      ['2024-02-15', 0.3],
    ]);
    expect(result).toContain('sum(M) = 0.3\n');
    expect(result).toContain('**Differenz**: 0 (0.0 %)');

    const large = await compare({}, [['2024-01-15', 12345678901.55], ['2024-02-15', 98765432109]]);
    expect(large).toContain('sum(M) = 12345678901.55\n');
    expect(large).toContain('sum(M) = 98765432109\n');
  });
});

describe('Gruppen ohne Zahlenwerte', () => {
  const columns: Array<[string, string]> = [['G', 'string'], ['M', 'float']];
  const rows = [['X', '%null%'], ['Y', -5], ['Z', -10]];

  it('aggregate_summary_data lists them last as missing', async () => {
    const result = await run(
      'aggregate_summary_data',
      {
        groupBy: ['G'],
        measures: [
          { column: 'M', agg: 'max' },
          { column: 'M', agg: 'avg' },
          { column: 'M', agg: 'count' },
        ],
      },
      columns,
      rows,
    );
    expect(result).toContain('| Y | -5 | -5 | 1 |\n| Z | -10 | -10 | 1 |\n| X | keine Zahlenwerte | keine Zahlenwerte | 1 |');
  });

  it('aggregate_summary_data does not turn max over a date column into 0', async () => {
    const result = await run(
      'aggregate_summary_data',
      { groupBy: ['G'], measures: [{ column: 'D', agg: 'max' }] },
      [['G', 'string'], ['D', 'date']],
      [['Nord', '2024-01-15'], ['Süd', '2024-02-15']],
    );
    expect(result).toContain('| Nord | keine Zahlenwerte |');
    expect(result).toContain('| Süd | keine Zahlenwerte |');
  });

  it('breakdown_by lists them last without a share', async () => {
    const result = await run('breakdown_by', { dimension: 'G', measure: 'M' }, columns, rows);
    expect(result).toContain('| Z | -10 | 66.7 % |\n| X | keine Zahlenwerte | – |');
    const allEmpty = await run('breakdown_by', { dimension: 'G', measure: 'M' }, columns, [['X', '%null%']]);
    expect(allEmpty).toContain('| X | keine Zahlenwerte | – |');
    expect(allEmpty).not.toContain('Top-3');
  });
});

describe('breakdown_by mit avg', () => {
  it('averages the collapsed rest over its source rows and reports no shares', async () => {
    const rows = [
      ['a', 100],
      ['b', 90],
      ['c', 10],
      ['c', 10],
      ['c', 10],
      ['d', 2],
      ['e', '%null%'],
    ];
    const result = await run(
      'breakdown_by',
      { dimension: 'G', measure: 'M', agg: 'avg', maxGroups: 2 },
      [['G', 'string'], ['M', 'float']],
      rows,
    );
    // (10 + 10 + 10 + 2) / 4 = 8 — weder die Summe (12) noch das Mittel der Mittelwerte (6).
    expect(result).toContain('| Übrige (3) | 8 |\n');
    expect(result).not.toContain('Anteil');
    expect(result).not.toContain('Top-3');
    expect(result).not.toContain('%');
  });
});

describe('gekürzte Tool-Ergebnisse', () => {
  const wide = 'x'.repeat(40);
  const rows = Array.from({ length: 2000 }, (_, i) => [`${wide}${i}`, 1_000_000 + i]);
  const columns: Array<[string, string]> = [['G', 'string'], ['M', 'float']];

  /** Letzte Tabellenzeile vor dem Kürzungshinweis muss vollständig sein. */
  function expectWholeRows(result: string): void {
    const table = result.slice(0, result.indexOf('\n\n_[Ausgabe gekürzt'));
    expect(table.length).toBeLessThanOrEqual(MAX_TOOL_RESULT_CHARS);
    expect(table.split('\n').at(-1)).toMatch(/^\| x+\d+ \| \d{7} \|$/);
  }

  it('get_worksheet_summary_data keeps row counts and missing columns', async () => {
    const result = await run('get_worksheet_summary_data', { maxRows: 1000, columns: ['G', 'M', 'Fehlt'] }, columns, rows);
    expect(result).toContain('Ausgabe gekürzt');
    expect(result).toContain('Zeige 1000 von 2000 Zeilen.');
    expect(result).toContain('Nicht gefundene Spalten: Fehlt.');
    expectWholeRows(result);
    // Gezeigte und als fehlend gemeldete Zeilen ergeben zusammen die angekündigten 1000.
    const visible = result.split('\n').filter((l) => l.startsWith('| x')).length;
    expect(result).toContain(`${1000 - visible} Zeile(n) am Ende fehlen`);
  });

  it('get_selected_marks keeps the row counts', async () => {
    const result = await run('get_selected_marks', { maxRows: 1000 }, columns, rows);
    expect(result).toContain('Ausgabe gekürzt');
    expect(result).toContain('Zeige 1000 von 2000 selektierten Zeilen.');
    expectWholeRows(result);
  });

  it('aggregate_summary_data keeps the source row limit warning', async () => {
    const many = Array.from({ length: 50_001 }, (_, i) => [`${wide.repeat(4)}${i % 2000}`, 1_000_000]);
    const result = await run(
      'aggregate_summary_data',
      { groupBy: ['G'], measures: [{ column: 'M', agg: 'max' }], maxRows: 200 },
      columns,
      many,
    );
    expect(result).toContain('Ausgabe gekürzt');
    expect(result).toContain('2000 Gruppen aus 50000 Zeilen.');
    expect(result).toContain('Es wurden nur die ersten 50000 Quellzeilen berücksichtigt');
    expect(result).toContain('Zeige 200 von 2000 Gruppen.');
    expectWholeRows(result);
  });
});
