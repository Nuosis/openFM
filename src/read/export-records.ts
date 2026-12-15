// Export Records as CSV or TSV. The caller passes only columns and values the account may view (permission checks
// and value formatting happen before this module). Output: CRLF line endings, a header row of column labels, fields
// quoted RFC 4180 style when they contain the delimiter, a quote, CR or LF, and a UTF-8 BOM unless disabled.
// Spreadsheet formula injection: a cell starting with = + - @ TAB or CR is prefixed with ' unless it is a plain
// signed number such as -42 or -3.14.
import { invalid, limit } from './errors.ts';

export type ExportFormat = 'csv' | 'tsv';
export interface ExportColumn {
  readonly id: string;
  readonly label: string;
}

export const MAX_EXPORT_ROWS = 50_000;
export const MAX_EXPORT_COLS = 200;

const PLAIN_SIGNED_NUMBER = /^[-+]?(\d+(\.\d*)?|\.\d+)([eE][-+]?\d+)?$/;
const FORMULA_START = /^[=+\-@\t\r]/;

/** Neutralize a cell a spreadsheet would read as a formula. */
export function neutralizeFormula(s: string): string {
  if (!FORMULA_START.test(s)) return s;
  if (PLAIN_SIGNED_NUMBER.test(s)) return s;
  return `'${s}`;
}

function cell(v: string | null | undefined, delimiter: string): string {
  const s = neutralizeFormula(v ?? '');
  return s.includes(delimiter) || /["\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function formatExportTable(opts: {
  format: ExportFormat;
  columns: readonly ExportColumn[];
  rows: readonly Readonly<Record<string, string | null | undefined>>[];
  includeBom?: boolean;
}): Buffer {
  const { format, columns, rows } = opts;
  if (format !== 'csv' && format !== 'tsv') throw invalid('export format must be csv or tsv');
  if (!columns.length) throw invalid('export needs at least one column');
  if (columns.length > MAX_EXPORT_COLS) throw invalid(`export is limited to ${MAX_EXPORT_COLS} columns`);
  if (rows.length > MAX_EXPORT_ROWS) throw limit(`export is limited to ${MAX_EXPORT_ROWS} records; narrow the found set`);
  const d = format === 'csv' ? ',' : '\t';
  const lines: string[] = [columns.map((c) => cell(c.label, d)).join(d)];
  for (const row of rows) {
    lines.push(columns.map((c) => cell(Object.prototype.hasOwnProperty.call(row, c.id) ? row[c.id] : undefined, d)).join(d));
  }
  const text = `${lines.join('\r\n')}\r\n`;
  return Buffer.from(opts.includeBom === false ? text : `﻿${text}`, 'utf8');
}

/** Filename stem safe for a quoted Content-Disposition value (ASCII letters, digits, space, . _ -). */
export function sanitizeExportFilename(base: string): string {
  const s = String(base ?? '').normalize('NFKD').replace(/[^A-Za-z0-9 ._-]+/g, '_').replace(/^[.\s_]+|[.\s]+$/g, '').slice(0, 100);
  return s || 'export';
}

export function exportResponseHeaders(filenameBase: string, format: ExportFormat, byteLength: number): Record<string, string> {
  const ext = format === 'tsv' ? 'tsv' : 'csv';
  return {
    'Content-Type': format === 'tsv' ? 'text/tab-separated-values; charset=utf-8' : 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="${sanitizeExportFilename(filenameBase)}.${ext}"`,
    'Content-Length': String(byteLength),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };
}
