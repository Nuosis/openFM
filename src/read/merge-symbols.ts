// Wave U2D: FileMaker layout merge symbols and merge variables in layout text (`<<...>>`, and the `{{...}}` spelling
// FileMaker itself writes for named symbols). Pure: no snapshot, no I/O. Ordinary merge fields (`<<Field>>`,
// `<<TO::Field>>`) are never symbols; they stay with src/native/layouts.ts mergeTokens().
//
// Formatting (declared, FileMaker locale parity NOT ASSESSED): counts are plain integers; dates M/D/YYYY, times
// h:mm:ss AM/PM and timestamps "M/D/YYYY h:mm:ss AM/PM", read from the frozen ISO evaluation time in UTC (no client
// time zone is known, as for Get ( CurrentDate ) in src/calc/evaluate.ts). Anything unset resolves to ''.

export type MergeSymbolKind =
  | 'variable' // <<$$name>> or <<$name>>
  | 'record-number' // <<@@>> or <<RecordNumber>>
  | 'found-count' // <<FoundCount>>
  | 'total-record-count' // <<TotalRecordCount>>
  | 'page-number' // <<##>> or <<PageNumber>>
  | 'current-date' // <<//>> or <<CurrentDate>>
  | 'current-time' // <<::>> or <<CurrentTime>>
  | 'current-timestamp' // <<CurrentTimestamp>>
  | 'account-name' // <<AccountName>>
  | 'privilege-set-name' // <<PrivilegeSetName>>
  | 'layout-name' // <<LayoutName>>
  | 'file-name' // <<FileName>>
  | 'host-name' // <<HostName>>
  | 'user-name'; // <<UserName>> or <<||>>

export interface MergeSymbolToken {
  readonly token: string;
  readonly kind: MergeSymbolKind;
  /** Present when kind === 'variable' (lowercased, includes $ or $$ prefix). */
  readonly variableName?: string;
  /** Optional 1-based repetition for <<$$var[2]>>. */
  readonly repetition?: number;
}

export interface MergeSymbolContext {
  recordNumber?: number;
  foundCount?: number;
  totalRecordCount?: number;
  pageNumber?: number;
  evaluationTime?: string; // ISO timestamp
  accountName?: string;
  privilegeSetName?: string;
  layoutName?: string;
  fileName?: string;
  /** <<HostName>>; '' when absent. */
  hostName?: string;
  /** <<UserName>> / <<||>>; '' when absent. */
  userName?: string;
  /**
   * Variable values keyed by name with its `$` / `$$` prefix, matched case-insensitively. Repetition n > 1 of a
   * variable is keyed `name[n]`; repetition 1 is `name` (or `name[1]`).
   */
  globalVariables?: Readonly<Record<string, string>>;
}

const SHORTHAND: ReadonlyMap<string, MergeSymbolKind> = new Map([
  ['@@', 'record-number'],
  ['##', 'page-number'],
  ['//', 'current-date'],
  ['::', 'current-time'],
  ['||', 'user-name'],
]);

const NAMED: ReadonlyMap<string, MergeSymbolKind> = new Map([
  ['recordnumber', 'record-number'],
  ['foundcount', 'found-count'],
  ['totalrecordcount', 'total-record-count'],
  ['pagenumber', 'page-number'],
  ['currentdate', 'current-date'],
  ['currenttime', 'current-time'],
  ['currenttimestamp', 'current-timestamp'],
  ['accountname', 'account-name'],
  ['privilegesetname', 'privilege-set-name'],
  ['layoutname', 'layout-name'],
  ['filename', 'file-name'],
  ['hostname', 'host-name'],
  ['username', 'user-name'],
]);

const VARIABLE = /^(\$\$?[^\s$\[\]<>{}:]+)(?:\[\s*(\d{1,6})\s*\])?$/;
const TOKEN = /<<([^<>]{1,400})>>|\{\{([^{}]{1,400})\}\}/g;

function classify(token: string, inner: string, braces: boolean): MergeSymbolToken | undefined {
  const t = inner.trim();
  if (!braces) {
    const s = SHORTHAND.get(t);
    if (s) return { token, kind: s };
    const v = VARIABLE.exec(t);
    if (v) {
      const rep = v[2] !== undefined ? Number(v[2]) : undefined;
      if (rep !== undefined && rep < 1) return undefined;
      return { token, kind: 'variable', variableName: v[1].toLowerCase(), ...(rep !== undefined ? { repetition: rep } : {}) };
    }
  }
  const n = NAMED.get(t.toLowerCase());
  return n ? { token, kind: n } : undefined;
}

/**
 * The inner text of a `<<...>>` token (without the brackets) names a merge symbol or merge variable, so it is NOT a
 * merge field. Note: a field literally named like a symbol (e.g. a field `FileName`) is then read as the symbol.
 */
export function isMergeSymbolToken(inner: string): boolean {
  return classify(`<<${inner}>>`, inner, false) !== undefined;
}

/** Every merge symbol / merge variable in `text`, in order. Ordinary merge fields are not returned. */
export function parseMergeSymbols(text: string): MergeSymbolToken[] {
  const out: MergeSymbolToken[] = [];
  for (const m of text.matchAll(TOKEN)) {
    const sym = m[1] !== undefined ? classify(m[0], m[1], false) : classify(m[0], m[2], true);
    if (sym) out.push(sym);
  }
  return out;
}

const pad = (n: number) => String(n).padStart(2, '0');

function clock(iso: string | undefined): { date: string; time: string } | undefined {
  const m = iso && /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/.exec(iso);
  if (!m) return undefined;
  // An ISO time with an offset is normalized to UTC; a bare local form is read as written.
  let [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number);
  if (/(Z|[+-]\d{2}:?\d{2})$/.test(iso!)) {
    const t = new Date(iso!);
    if (!Number.isNaN(t.getTime())) {
      [y, mo, d, h, mi, s] = [t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate(), t.getUTCHours(), t.getUTCMinutes(), t.getUTCSeconds()];
    }
  }
  return { date: `${mo}/${d}/${y}`, time: `${((h + 11) % 12) + 1}:${pad(mi)}:${pad(s)} ${h < 12 ? 'AM' : 'PM'}` };
}

const count = (n: number | undefined) => (n !== undefined && Number.isFinite(n) ? String(Math.trunc(n)) : '');

function variableValue(vars: Readonly<Record<string, string>> | undefined, name: string, rep: number | undefined): string {
  if (!vars) return '';
  const keys = rep !== undefined && rep > 1 ? [`${name}[${rep}]`] : [name, `${name}[1]`];
  for (const k of keys) if (Object.hasOwn(vars, k)) return vars[k] ?? '';
  for (const [k, v] of Object.entries(vars)) {
    const lk = k.toLowerCase().replace(/\[\s*(\d+)\s*\]$/, '[$1]');
    if (keys.includes(lk)) return v ?? '';
  }
  return '';
}

function valueOf(sym: MergeSymbolToken, ctx: MergeSymbolContext): string {
  switch (sym.kind) {
    case 'variable': return variableValue(ctx.globalVariables, sym.variableName!, sym.repetition);
    case 'record-number': return count(ctx.recordNumber);
    case 'found-count': return count(ctx.foundCount);
    case 'total-record-count': return count(ctx.totalRecordCount);
    case 'page-number': return count(ctx.pageNumber);
    case 'current-date': return clock(ctx.evaluationTime)?.date ?? '';
    case 'current-time': return clock(ctx.evaluationTime)?.time ?? '';
    case 'current-timestamp': {
      const c = clock(ctx.evaluationTime);
      return c ? `${c.date} ${c.time}` : '';
    }
    case 'account-name': return ctx.accountName ?? '';
    case 'privilege-set-name': return ctx.privilegeSetName ?? '';
    case 'layout-name': return ctx.layoutName ?? '';
    case 'file-name': return ctx.fileName ?? '';
    case 'host-name': return ctx.hostName ?? '';
    case 'user-name': return ctx.userName ?? '';
  }
}

/** Replaces every merge symbol / merge variable in `text` with its value ('' when unset); other text is unchanged. */
export function resolveMergeSymbols(text: string, ctx: MergeSymbolContext): string {
  return text.replace(TOKEN, (whole: string, angle: string | undefined, brace: string | undefined) => {
    const sym = angle !== undefined ? classify(whole, angle, false) : classify(whole, brace!, true);
    return sym ? valueOf(sym, ctx) : whole;
  });
}
