// parseQuery(params, set, model) -> QueryPlan, following FileMaker Server 21's OData URL rules (evidence/oracle/fms21):
// names are bare simple identifiers (case-insensitive) or "double-quoted" exactly; system query options are
// case-insensitive and may omit the $ prefix (OData 4.01); errors use FMS codes and messages. Intentional differences
// (docs/compatibility.md section 9): unknown, duplicate or unsupported options are refused explicitly (FMS ignores them).
// Grammar lineage: Tabularius filterSql/orderBy/selected/expansions (engine 907e8f9, MIT), emitting a typed AST.
import { findProp, type EntitySet, type Model, type NavProp, type Prop } from '../odata/metadata.ts';
import { fms, nameOf, RESERVED_BARE } from '../odata/fms.ts';
import { ODataError } from '../odata/errors.ts';
import { canonicalDecimal } from '../native/values.ts';
import type { Expansion, Expr, Kind, OrderTerm, QueryPlan } from './ast.ts';

export interface Limits {
  maxFilterChars: number;
  maxTokens: number;
  maxDepth: number;
  maxTop: number;
}
export const DEFAULT_LIMITS: Limits = { maxFilterChars: 8192, maxTokens: 2000, maxDepth: 32, maxTop: 100_000 };

const SYSTEM_OPTIONS = ['filter', 'select', 'orderby', 'top', 'skip', 'count', 'expand', 'skiptoken', 'format'];
const KIND: Record<string, Kind> = { text: 'string', number: 'number', date: 'date', time: 'time', timestamp: 'timestamp' };
const kindOf = (p: Prop): Kind => KIND[p.type] ?? 'string';
const refuse = (status: number, message: string) => new ODataError(status, status === 501 ? '-1003' : '-1002', message);

export function tokens(text: string): string[] {
  return text.match(/'(?:[^']|'')*'?|"[^"]*"?|\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:\d{2})?|\d{4}-\d{2}-\d{2}|\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?[mMdD]?|[\p{L}_][\p{L}\p{N}_.]*|[(),/:]|\S/gu) ?? [];
}

type Option = 'filter' | 'select' | 'orderby';
/** Resolve a name token to a property, ROWID or ROWMODID, with FMS's error for each option. */
function resolve(set: EntitySet, token: string, option: Option): Prop | 'rowid' | 'rowmodid' {
  const n = nameOf(token);
  if (!n) throw fms.syntax(token);
  if (!n.quoted && option !== 'select' && RESERVED_BARE.has(n.name.toLowerCase())) throw fms.parse(n.name);
  if (/^rowid$/i.test(n.name)) {
    if (option === 'filter') throw fms.filterField('ROWID');
    return 'rowid';
  }
  if (/^rowmodid$/i.test(n.name)) {
    if (option === 'filter') throw fms.filterField('ROWMODID');
    return 'rowmodid';
  }
  const p = findProp(set.props, n.name, n.quoted);
  if (p) return p;
  if (set.deniedProps && findProp(set.deniedProps, n.name, n.quoted)) {
    throw fms.forbidden();
  }
  const u = findProp(set.unsupported, n.name, n.quoted) ?? findProp(set.streams, n.name, n.quoted);
  if (u) throw new ODataError(501, '3', `${u.name} is not served (${'reason' in u ? u.reason : 'container-field'})`);
  throw option === 'filter' ? fms.filterField(n.name) : fms.selectField(n.name);
}

export function parseFilter(text: string, set: EntitySet, model: Model, limits: Limits): Expr {
  if (!text.trim()) throw fms.syntax('');
  if (text.length > limits.maxFilterChars) throw new ODataError(400, '-1002', `$filter is too long (max ${limits.maxFilterChars} characters)`);
  const t = tokens(text);
  if (t.length > limits.maxTokens) throw new ODataError(400, '-1002', `$filter has too many tokens (max ${limits.maxTokens})`);
  // FMS fails any filter containing a boolean literal with 8310, before resolving names or types (r0/S1-03 rows 107-110).
  if (t.some((x) => /^(true|false)$/i.test(x))) throw fms.formatting();
  let i = 0;
  let depth = 0;
  const peek = () => t[i];
  const next = () => t[i++];
  const word = (w: string) => peek()?.toLowerCase() === w;
  const rest = () => t.slice(i).join(' ');
  const expect = (x: string) => {
    if (next() !== x) throw fms.syntax(t[i - 1] ?? rest());
  };
  const nested = <T>(fn: () => T): T => {
    if (++depth > limits.maxDepth) throw new ODataError(400, '-1002', `$filter nests more than ${limits.maxDepth} levels`);
    const r = fn();
    depth--;
    return r;
  };
  const kindOfExpr = (e: Expr): Kind => ('kind' in e ? e.kind : 'bool');
  const compatible = (a: Expr, b: Expr) => {
    const ka = kindOfExpr(a);
    const kb = kindOfExpr(b);
    if (ka === 'null' || kb === 'null' || ka === kb) return;
    if ((ka === 'date' || ka === 'timestamp') && (kb === 'date' || kb === 'timestamp')) return;
    throw fms.incompatible();
  };
  const or = (): Expr => {
    let a = and();
    while (word('or')) {
      next();
      a = { k: 'or', a, b: and() };
    }
    return a;
  };
  const and = (): Expr => {
    let a = not();
    while (word('and')) {
      next();
      a = { k: 'and', a, b: not() };
    }
    return a;
  };
  const not = (): Expr => {
    if (word('not')) {
      next();
      return { k: 'not', a: nested(not) };
    }
    return compare();
  };
  const compare = (): Expr => {
    const a = additive();
    const op = peek()?.toLowerCase();
    if (op === 'eq' || op === 'ne' || op === 'gt' || op === 'ge' || op === 'lt' || op === 'le') {
      next();
      if (peek() === undefined) throw fms.syntax(op);
      if (peek() === "''") throw fms.parse(` ${op} ''`);
      const b = additive();
      compatible(a, b);
      return { k: 'cmp', op, a, b };
    }
    if (op === 'in') {
      next();
      expect('(');
      const list: Expr[] = [];
      do {
        const x = additive();
        compatible(a, x);
        list.push(x);
      } while (peek() === ',' && next());
      expect(')');
      return { k: 'in', a, list };
    }
    if (op === 'has') throw fms.formatting();
    return a;
  };
  const ARITH = new Set(['add', 'sub', 'mul', 'div', 'mod']);
  const additive = (): Expr => {
    let a = primary();
    while (peek() && ARITH.has(peek()!.toLowerCase())) {
      const op = next()!.toLowerCase() as 'add' | 'sub' | 'mul' | 'div' | 'mod';
      const b = primary();
      if (kindOfExpr(a) !== 'number' && kindOfExpr(a) !== 'null') throw fms.incompatible();
      if (kindOfExpr(b) !== 'number' && kindOfExpr(b) !== 'null') throw fms.incompatible();
      a = { k: 'arith', op, a, b, kind: 'number' };
    }
    return a;
  };
  const FUNCS: Record<string, { args: number[]; kind: Kind }> = {
    contains: { args: [2], kind: 'bool' }, startswith: { args: [2], kind: 'bool' }, endswith: { args: [2], kind: 'bool' },
    tolower: { args: [1], kind: 'string' }, toupper: { args: [1], kind: 'string' }, trim: { args: [1], kind: 'string' },
    length: { args: [1], kind: 'number' }, indexof: { args: [2], kind: 'number' }, concat: { args: [2], kind: 'string' },
    substring: { args: [2, 3], kind: 'string' },
    year: { args: [1], kind: 'number' }, month: { args: [1], kind: 'number' }, day: { args: [1], kind: 'number' },
    hour: { args: [1], kind: 'number' }, minute: { args: [1], kind: 'number' }, second: { args: [1], kind: 'number' },
    fractionalseconds: { args: [1], kind: 'number' },
    round: { args: [1], kind: 'number' }, floor: { args: [1], kind: 'number' }, ceiling: { args: [1], kind: 'number' },
    now: { args: [0], kind: 'timestamp' }, mindatetime: { args: [0], kind: 'timestamp' }, maxdatetime: { args: [0], kind: 'timestamp' },
    date: { args: [1], kind: 'date' }, time: { args: [1], kind: 'time' }, totaloffsetminutes: { args: [1], kind: 'number' },
  };
  const call = (name: string): Expr => {
    expect('(');
    if (name === 'cast') {
      const a = nested(or);
      expect(',');
      let type = next() ?? '';
      if (type.startsWith("'")) type = type.slice(1, -1);
      expect(')');
      const target: Record<string, Kind> = { 'edm.string': 'string', 'edm.decimal': 'number', 'edm.int32': 'number', 'edm.int64': 'number', 'edm.double': 'number', 'edm.date': 'date' };
      const kind = target[type.toLowerCase()];
      if (!kind) throw fms.formatting();
      return { k: 'call', fn: 'cast', args: [a, { k: 'lit', kind: 'string', v: kind }], kind };
    }
    const spec = FUNCS[name];
    const args: Expr[] = [];
    nested(() => {
      if (peek() !== ')') {
        do {
          if (peek() === "''") throw fms.parse(rest());
          args.push(or());
        } while (peek() === ',' && next());
      }
    });
    expect(')');
    if (!spec) throw fms.formatting();
    if (!spec.args.includes(args.length)) throw fms.formatting();
    return { k: 'call', fn: name, args, kind: spec.kind };
  };
  const navOf = (name: string, quoted: boolean): NavProp | undefined => {
    const hit = set.nav.find((n) => n.name === name) ?? (quoted ? undefined : set.nav.find((n) => n.name.toLowerCase() === name.toLowerCase()));
    if (hit) return hit;
    const denied = set.deniedNav?.find((n) => n.name === name) ?? (quoted ? undefined : set.deniedNav?.find((n) => n.name.toLowerCase() === name.toLowerCase()));
    if (denied) throw fms.forbidden();
    return undefined;
  };
  const primary = (): Expr => {
    const tok = next();
    if (tok === undefined) throw fms.syntax(t[t.length - 1] ?? '');
    if (tok === '(') {
      const e = nested(or);
      expect(')');
      return e;
    }
    if (tok.startsWith("'")) {
      if (tok.length < 2 || !tok.endsWith("'")) throw fms.syntax(tok);
      if (tok === "''") throw fms.parse(` eq ''`);
      return { k: 'lit', kind: 'string', v: tok.slice(1, -1).replace(/''/g, "'") };
    }
    if (/^\d{4}-\d{2}-\d{2}T/.test(tok)) {
      const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(Z|[+-]\d{2}:\d{2})?$/.exec(tok);
      if (!m) throw fms.syntax(tok);
      return { k: 'lit', kind: 'timestamp', v: `${m[1]}T${m[2].length === 5 ? m[2] + ':00' : m[2]}` };
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(tok)) return { k: 'lit', kind: 'date', v: tok };
    if (/^\d{2}:\d{2}/.test(tok)) return { k: 'lit', kind: 'time', v: tok.length === 5 ? tok + ':00' : tok };
    if (/^-?\d/.test(tok)) {
      if (/[eE]/.test(tok)) throw fms.parse(tok);
      const v = canonicalDecimal(tok.replace(/[mMdD]$/, ''));
      if (v === undefined) throw fms.syntax(tok);
      // FMS's parser rejects decimal literals longer than 15 significant digits.
      if (v.replace(/[-.]/g, '').replace(/^0+/, '').length > 15) throw fms.parse(tok);
      return { k: 'lit', kind: 'number', v };
    }
    if (tok === '-') throw fms.syntax(peek() ?? '-');
    const quoted = tok.startsWith('"');
    if (!quoted && !/^[\p{L}_]/u.test(tok)) throw fms.syntax(tok);
    if (!quoted) {
      const w = tok.toLowerCase();
      if (w === 'null') return { k: 'lit', kind: 'null', v: null };
      if (peek() === '(') return call(w);
    }
    if (peek() === '/') {
      const n = nameOf(tok);
      const nav = n ? navOf(n.name, n.quoted) : undefined;
      if (nav && /^(any|all)$/i.test(t[i + 1] ?? '') && t[i + 2] === '(') {
        const all = t[i + 1].toLowerCase() === 'all';
        i += 3;
        if (peek() === ')') {
          next();
          return { k: 'lambda', all, nav, kind: 'bool' };
        }
        const v = next()!;
        expect(':');
        const target = model.sets.find((s) => s.name === nav.target)!;
        const inner: string[] = [];
        for (let open = 1; i < t.length; i++) {
          if (t[i] === '(') open++;
          else if (t[i] === ')' && --open === 0) break;
          if (t[i].toLowerCase() === v.toLowerCase() && t[i + 1] === '/') { i++; continue; }
          inner.push(t[i]);
        }
        expect(')');
        const pred = parseFilter(inner.join(' '), target, model, limits);
        return { k: 'lambda', all, nav, pred, kind: 'bool' };
      }
      throw fms.navPathFilter(nav?.target ?? n?.name ?? tok);
    }
    const r = resolve(set, tok, 'filter');
    if (r === 'rowid' || r === 'rowmodid') throw fms.filterField(r.toUpperCase());
    return { k: 'prop', prop: r, kind: kindOf(r) };
  };

  const e = or();
  if (i < t.length) throw fms.syntax(t[i]);
  return e;
}

export function parseOrderBy(text: string, set: EntitySet): OrderTerm[] {
  const parts = splitTop(text, ',');
  if (parts.length > 32) throw new ODataError(400, '-1002', '$orderby: at most 32 sort terms');
  return parts.map((part) => {
    const m = /^\s*("[^"]*"|[^\s"]+)(?:\s+(asc|desc))?\s*$/i.exec(part);
    if (!m) throw fms.syntax(part.trim());
    const r = resolve(set, m[1], 'orderby');
    const desc = /^desc$/i.test(m[2] ?? '');
    if (r === 'rowid') return { desc };
    if (r === 'rowmodid') return { rowmodid: true, desc } as OrderTerm;
    return { prop: r, desc };
  });
}

export function parseSelect(text: string | null, set: EntitySet): { props: Prop[]; rowid: boolean; rowmodid: boolean; selected: boolean } {
  if (text === null || text.trim() === '*') return { props: set.props, rowid: false, rowmodid: false, selected: false };
  if (!text.trim()) throw fms.syntax('');
  const props: Prop[] = [];
  let rowid = false;
  let rowmodid = false;
  for (const raw of splitTop(text, ',')) {
    const r = resolve(set, raw.trim(), 'select');
    if (r === 'rowid') rowid = true;
    else if (r === 'rowmodid') rowmodid = true;
    else if (!props.includes(r)) props.push(r);
  }
  return { props, rowid, rowmodid, selected: true };
}

/** Splits at `sep` outside parentheses and quotes. */
function splitTop(text: string, sep: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  let quote: string | undefined;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === quote) quote = undefined;
    } else if (c === "'" || c === '"') quote = c;
    else if (c === '(') depth++;
    else if (c === ')') {
      if (--depth < 0) throw fms.syntax(text.slice(i));
    } else if (c === sep && depth === 0) {
      out.push(text.slice(start, i));
      start = i + 1;
    }
  }
  if (depth || quote) throw fms.syntax(text.slice(start));
  out.push(text.slice(start));
  return out.map((x) => x.trim()).filter(Boolean);
}

function whole(option: string, v: string, max: number): number {
  if (!/^\d+$/.test(v.trim())) throw fms.nonNegative(option);
  const n = Number(v.trim());
  if (!Number.isSafeInteger(n) || n > max) throw fms.nonNegative(option);
  return n;
}

function parseExpand(text: string, set: EntitySet, model: Model, limits: Limits, level: number, outerNext: string): Expansion[] {
  if (level > 3) throw fms.parse(outerNext);
  const out: Expansion[] = [];
  for (const item of splitTop(text, ',')) {
    const m = /^([^()]+?)\s*(?:\(([\s\S]*)\))?$/.exec(item);
    if (!m) throw fms.syntax(item);
    if (m[1] === '*') throw fms.noNav('');
    const n = nameOf(m[1]);
    if (!n) throw fms.syntax(m[1]);
    const nav = set.nav.find((x) => x.name === n.name) ?? (n.quoted ? undefined : set.nav.find((x) => x.name.toLowerCase() === n.name.toLowerCase()));
    if (!nav) {
      const denied = set.deniedNav?.find((x) => x.name === n.name) ?? (n.quoted ? undefined : set.deniedNav?.find((x) => x.name.toLowerCase() === n.name.toLowerCase()));
      if (denied) throw fms.forbidden();
      throw fms.noNav(n.name);
    }
    const target = model.sets.find((s) => s.name === nav.target)!;
    const opts = new Map<string, string>();
    for (const opt of m[2] ? splitTop(m[2], ';') : []) {
      const eq = opt.indexOf('=');
      if (eq < 0) throw fms.parse(outerNext);
      const key = normaliseOption(opt.slice(0, eq).trim());
      // FMS's URL parser accepts only $select, $filter, $orderby and $expand inside $expand.
      if (key === '$levels') continue; // ignored by FMS as well
      if (!['$select', '$filter', '$orderby', '$expand'].includes(key)) throw fms.parse(outerNext);
      if (opts.has(key)) throw fms.parse(outerNext);
      opts.set(key, opt.slice(eq + 1));
    }
    out.push({ nav, plan: plan(opts, target, model, limits, level + 1, outerNext), options: opts });
  }
  return out;
}

function plan(opts: Map<string, string>, set: EntitySet, model: Model, limits: Limits, level: number, outerNext = ''): QueryPlan {
  const sel = parseSelect(opts.has('$select') ? opts.get('$select')! : null, set);
  return {
    filter: opts.has('$filter') ? parseFilter(opts.get('$filter')!, set, model, limits) : undefined,
    orderby: opts.has('$orderby') ? parseOrderBy(opts.get('$orderby')!, set) : [],
    select: sel.props,
    rowid: sel.rowid,
    rowmodid: sel.rowmodid,
    selected: sel.selected,
    top: opts.has('$top') ? whole('$top', opts.get('$top')!, limits.maxTop) : undefined,
    skip: opts.has('$skip') ? whole('$skip', opts.get('$skip')!, Number.MAX_SAFE_INTEGER) : 0,
    count: false,
    expand: opts.has('$expand') ? parseExpand(opts.get('$expand')!, set, model, limits, level, outerNext) : [],
  };
}

/** "$TOP" -> "$top", "top" -> "$top" (OData 4.01 case-insensitive, optional $); other names unchanged. */
function normaliseOption(raw: string): string {
  const k = raw.toLowerCase();
  if (k.startsWith('$')) return k;
  return SYSTEM_OPTIONS.includes(k) ? `$${k}` : raw;
}

/** Validate every query option of a collection/entity request and build its plan. */
export function parseQuery(params: URLSearchParams, set: EntitySet, model: Model, limits: Limits = DEFAULT_LIMITS, entity = false): QueryPlan {
  const opts = new Map<string, string>();
  const order: string[] = [];
  for (const [rawKey, value] of params) {
    const key = normaliseOption(rawKey);
    if (key === '$search') throw fms.notSupported('$search');
    if (key === '$compute') throw fms.syntax(/\s(add|sub|mul|div)\s/i.exec(value)?.[0] ?? value);
    if (['$apply', '$levels', '$index', '$schemaversion', '$crossjoin', '$batch', '$id', '$deltatoken'].includes(key)) throw refuse(501, `System Query Option ${key} not supported`);
    if (!key.startsWith('$') || !SYSTEM_OPTIONS.includes(key.slice(1))) throw refuse(400, `Unrecognized query option ${rawKey}`);
    if (opts.has(key)) throw refuse(400, `Query option ${key} is given more than once`);
    opts.set(key, value);
    order.push(key);
  }
  if (opts.has('$format') && !/^(json|application\/json(;.*)?)$/i.test(opts.get('$format')!)) throw refuse(501, 'System Query Option $format supports json only');
  if (entity) {
    for (const k of ['$filter', '$orderby', '$top', '$skip', '$count', '$skiptoken']) if (opts.has(k)) throw fms.singleRecord();
  }
  // The token after $expand's value in the URL, for FMS-style parse-failure positions.
  const after = (k: string) => {
    const idx = order.indexOf(k);
    const nk = order[idx + 1];
    return nk ? (opts.get(nk) ?? '').split(/[\s,]/)[0] : '';
  };
  const p = plan(opts, set, model, limits, 1, after('$expand'));
  if (opts.has('$count')) {
    const c = opts.get('$count')!.toLowerCase();
    if (c !== 'true' && c !== 'false') throw fms.syntax(opts.get('$count')!);
    p.count = c === 'true';
  }
  if (opts.has('$skiptoken')) {
    const m = /^([0-9a-f]{12})-(\d+)$/.exec(opts.get('$skiptoken')!);
    if (!m) throw refuse(400, '$skiptoken is not a continuation this server issued');
    p.continuation = { generation: m[1], offset: Number(m[2]) };
  }
  return p;
}
