import type { Column, Dashboard, DataTable, DataTableReader, DataValue, Worksheet } from '../../tableau/api';

/** Findet ein Worksheet oder wirft einen selbstkorrigierenden Fehler mit den verfügbaren Namen. */
export function findWorksheet(dashboard: Dashboard, name: string): Worksheet {
  const ws = dashboard.worksheets.find((w) => w.name === name);
  if (ws) return ws;
  const available = dashboard.worksheets.map((w) => `"${w.name}"`).join(', ');
  throw new Error(`Worksheet "${name}" nicht gefunden. Verfügbare Worksheets: ${available}`);
}

export interface SummaryReadResult {
  headers: string[];
  /** Datentypen, positionsgleich zu headers. */
  columnTypes: string[];
  rows: string[][];
  totalRowCount: number;
  limited: boolean;
  /** Angeforderte, aber nicht vorhandene Spalten (Projektion). */
  missingColumns: string[];
}

/**
 * Liest die ersten maxRows Zeilen der Summary-Daten eines Worksheets.
 * Der Reader wird in JEDEM Pfad über releaseAsync freigegeben.
 */
export async function readSummaryRows(
  worksheet: Worksheet,
  maxRows: number,
  columns?: string[],
): Promise<SummaryReadResult> {
  let reader: DataTableReader | null = null;
  try {
    // ignoreSelection: bei aktiver Mark-Selektion würden die Summary-Daten
    // sonst nur die selektierten Zeilen enthalten (dafür gibt es das
    // separate Tool get_selected_marks).
    reader = await worksheet.getSummaryDataReaderAsync(maxRows, { ignoreSelection: true });
    if (reader.pageCount === 0) {
      return {
        headers: [],
        columnTypes: [],
        rows: [],
        totalRowCount: 0,
        limited: false,
        missingColumns: [],
      };
    }
    const page = await reader.getPageAsync(0);
    const projection = selectColumns(page, columns);
    const rows = page.data
      .slice(0, maxRows)
      .map((row) => projection.indices.map((i) => row[i]?.formattedValue ?? ''));
    return {
      headers: projection.headers,
      columnTypes: projection.types,
      rows,
      totalRowCount: reader.totalRowCount,
      limited: reader.totalRowCount > rows.length,
      missingColumns: projection.missing,
    };
  } finally {
    if (reader) {
      await reader.releaseAsync().catch(() => undefined);
    }
  }
}

function selectColumns(
  page: DataTable,
  columns?: string[],
): { headers: string[]; types: string[]; indices: number[]; missing: string[] } {
  if (!columns || columns.length === 0) {
    return {
      headers: page.columns.map((c) => c.fieldName),
      types: page.columns.map((c) => String(c.dataType)),
      indices: page.columns.map((c) => c.index),
      missing: [],
    };
  }
  const headers: string[] = [];
  const types: string[] = [];
  const indices: number[] = [];
  const missing: string[] = [];
  for (const wanted of columns) {
    const col = page.columns.find((c) => c.fieldName === wanted);
    if (col) {
      headers.push(col.fieldName);
      types.push(String(col.dataType));
      indices.push(col.index);
    } else {
      missing.push(wanted);
    }
  }
  if (headers.length === 0) {
    const available = page.columns.map((c) => `"${c.fieldName}"`).join(', ');
    throw new Error(`Keine der angeforderten Spalten gefunden. Verfügbare Spalten: ${available}`);
  }
  return { headers, types, indices, missing };
}

/** Rendert eine DataTable (z. B. selektierte Marks) als Markdown-Zeilenmaterial. */
export function tableToRows(table: DataTable, maxRows: number): { headers: string[]; rows: string[][] } {
  const headers = table.columns.map((c) => c.fieldName);
  const rows = table.data
    .slice(0, maxRows)
    .map((row) => table.columns.map((c) => row[c.index]?.formattedValue ?? ''));
  return { headers, rows };
}

/** Obergrenze für clientseitig verarbeitete Quellzeilen (Performance-Schutz bei Voll-Scans). */
export const MAX_AGGREGATE_SOURCE_ROWS = 50_000;

export interface AllSummaryPagesResult {
  columns: Column[];
  rows: DataValue[][];
  totalRowCount: number;
  /** true, wenn wegen MAX_AGGREGATE_SOURCE_ROWS nicht alle Quellzeilen gelesen wurden. */
  truncated: boolean;
}

/**
 * Liest ALLE Seiten der Summary-Daten eines Worksheets (nicht nur die erste),
 * damit clientseitige Aggregationen (aggregate_summary_data) über den
 * vollständigen gefilterten Datensatz laufen statt nur über eine Seite.
 * Der Reader wird in JEDEM Pfad über releaseAsync freigegeben.
 */
export async function readAllSummaryPages(
  worksheet: Worksheet,
  pageRowCount = 4000,
): Promise<AllSummaryPagesResult> {
  let reader: DataTableReader | null = null;
  try {
    // ignoreSelection: siehe readSummaryRows — Aggregationen sollen über die
    // volle (gefilterte) Summary-Ansicht laufen, nicht nur die Selektion.
    reader = await worksheet.getSummaryDataReaderAsync(pageRowCount, { ignoreSelection: true });
    if (reader.pageCount === 0) {
      return { columns: [], rows: [], totalRowCount: 0, truncated: false };
    }
    let columns: Column[] = [];
    const rows: DataValue[][] = [];
    let truncated = false;
    for (let i = 0; i < reader.pageCount; i++) {
      const page = await reader.getPageAsync(i);
      if (columns.length === 0) columns = page.columns;
      for (const row of page.data) {
        if (rows.length >= MAX_AGGREGATE_SOURCE_ROWS) {
          truncated = true;
          break;
        }
        rows.push(row);
      }
      if (truncated) break;
    }
    return { columns, rows, totalRowCount: reader.totalRowCount, truncated };
  } finally {
    if (reader) {
      await reader.releaseAsync().catch(() => undefined);
    }
  }
}

/**
 * Löst Feldnamen zu Spaltenindizes auf oder wirft einen selbstkorrigierenden
 * Fehler mit den verfügbaren Spalten (wie findWorksheet) — genutzt von
 * breakdown_by/compare_periods (Untersuchungsmodus, W3).
 */
export function resolveColumnIndices(worksheetName: string, columns: Column[], wanted: string[]): number[] {
  const indexOf = (name: string): number => columns.find((c) => c.fieldName === name)?.index ?? -1;
  const missing = new Set<string>();
  const indices = wanted.map((name) => {
    const idx = indexOf(name);
    if (idx === -1) missing.add(name);
    return idx;
  });
  if (missing.size > 0) {
    const available = columns.map((c) => `"${c.fieldName}"`).join(', ');
    const wantedText = [...missing].map((m) => `"${m}"`).join(', ');
    throw new Error(`Spalte(n) ${wantedText} nicht gefunden in "${worksheetName}". Verfügbare Spalten: ${available}`);
  }
  return indices;
}

const ZONELESS_DATE_TIME = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)$/;

/**
 * Datumsparsing für compare_periods (Untersuchungsmodus, W3): tolerant
 * gegenüber ISO-Strings, "YYYY-MM-DD" und Date-Objekten. Der reale
 * Tableau-Reader liefert in `value` Strings: "yyyy-mm-dd" für date,
 * "yyyy-mm-dd hh:mm:ss" (als UTC gemeint) für date-time. JavaScript liest
 * Datum-Uhrzeit ohne Zeitzone als Ortszeit, ein reines Datum aber als UTC —
 * darum gilt hier beides einheitlich als UTC, für Werte und Periodengrenzen.
 * null bei einem nicht interpretierbaren Wert.
 */
export function parseTolerantDate(input: unknown): Date | null {
  if (input instanceof Date) {
    return Number.isNaN(input.getTime()) ? null : input;
  }
  if (typeof input === 'number') {
    const d = new Date(input);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  if (typeof input === 'string' && input.trim() !== '') {
    const d = new Date(input.trim().replace(ZONELESS_DATE_TIME, '$1T$2Z'));
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

/**
 * Zahl für die Ausgabe: Gerechnet wird ungerundet, gekürzt erst hier. Kleine
 * Werte (Quoten als Brüche) behalten signifikante Stellen, große Summen ihre
 * Nachkommastellen; Gleitkomma-Artefakte wie 0.30000000000000004 fallen weg.
 * null = Gruppe/Periode ohne einen einzigen Zahlenwert (nicht dasselbe wie 0).
 */
export function formatNumber(value: number | null): string {
  if (value === null) return 'keine Zahlenwerte';
  return String(Number(Math.abs(value) >= 1 ? value.toFixed(6) : value.toPrecision(10)));
}

/** Absteigend; Gruppen ohne Zahlenwert ans Ende. */
export function compareDescNullsLast(a: number | null, b: number | null): number {
  if (a === null || b === null) return a === b ? 0 : a === null ? 1 : -1;
  return b - a;
}

/** Differenz b - a; reines Gleitkomma-Rauschen (0.1 + 0.2 gegen 0.3) zählt als 0. */
export function difference(a: number, b: number): number {
  const d = b - a;
  return Math.abs(d) <= 1e-12 * Math.max(Math.abs(a), Math.abs(b)) ? 0 : d;
}
