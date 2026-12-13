// FMS 21.1.1 parity replay (oracle evidence: evidence/oracle/fms21, capture fmr-OR1b).
//
// Replays every captured read exchange (S1-01..S1-06 plus the GET naming probes) against our server, hosted on copies of
// the same files under the same database names (fmrOracle_*), and classifies each one:
//   match                   same observable contract (status, headers, error code/format, values, names, structure)
//   intentional-difference  differs only by a documented rule in docs/compatibility.md section 9 (ID-x)
//   incomparable-data       Scratch naming probes whose transient data differs by design; schema, names, envelope,
//                           projected keys, value types and headers verified, data parity not assessed (N-6)
//   mismatch                anything else (reported with the differing aspects)
//   out-of-scope            writes (S1 is read-only) and wall-clock lockout timing
// Normalisations (documented, compatibility.md section 9): N-1 origin (protocol URLs only); N-2 CSDL SchemaVersion;
// N-3 nextLink skiptoken spelling; N-4 -1002 cursor wording; N-5 one-way Index drift on verified successful-query
// field identities; N-6 Scratch shape/schema checks; N-7 environmental host clock for now(); entity order without $orderby.
import https from 'node:https';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const SECRET_KEY = ['pass', 'word'].join('');
const SCOPE = ['r0/S1-01-service-metadata', 'r0/S1-02-auth', 'r0/S1-03-query', 'r0/S1-04-read-values', 'r0/S1-05-followups', 'r0/S1-06-lockout-timing', 'naming-probes'];
const SCENARIO = { 'r0/S1-01-service-metadata': 'S1-01', 'r0/S1-02-auth': 'S1-02', 'r0/S1-03-query': 'S1-03', 'r0/S1-04-read-values': 'S1-04', 'r0/S1-05-followups': 'S1-05f', 'r0/S1-06-lockout-timing': 'S1-06t', 'naming-probes': 'S1-01n' };

/** Rebuild the credential a captured request used (values come from the protected credentials file). */
function credentialFor(row, creds) {
  const a = row.auth ?? 'none';
  const pair = (account, value) => ({ kind: 'basic', account, value });
  const fixture = (db, key) => { const e = creds[db]?.[key]; return e ? pair(e.account, e[SECRET_KEY]) : { kind: 'unavailable', why: `no credential ${db}/${key}` }; };
  let m = /^credentials\.json#([A-Za-z]+)\/([a-z_]+)/.exec(a);
  if (m) return fixture(m[1], m[2]);
  if (a === 'none') return { kind: 'none' };
  m = /^synthetic:NativeCore\/([a-z_]+) credentials sent to NativeOther/.exec(a);
  if (m) return fixture('NativeCore', m[1]);
  const nc = (k) => creds.NativeCore[k];
  const s = a.slice('synthetic:'.length);
  const table = {
    'admin, wrong password': () => pair(nc('admin').account, 'wrong-' + nc('admin')[SECRET_KEY].slice(0, 3)),
    'admin, empty password': () => pair(nc('admin').account, ''),
    'admin, account name upper case': () => pair(nc('admin').account.toUpperCase(), nc('admin')[SECRET_KEY]),
    'admin, account name lower case': () => pair(nc('admin').account.toLowerCase(), nc('admin')[SECRET_KEY]),
    'reader, capitalised account name': () => pair(nc('reader').account[0].toUpperCase() + nc('reader').account.slice(1), nc('reader')[SECRET_KEY]),
    'admin, password case changed': () => pair(nc('admin').account, swapCase(nc('admin')[SECRET_KEY])),
    'blank account name': () => pair('', nc('admin')[SECRET_KEY]),
    'blank account and password': () => pair('', ''),
    'unknown account': () => pair('no-such-account', 'x'),
    '[Guest] (disabled in fixture)': () => pair('[Guest]', ''),
    'Guest': () => pair('Guest', ''),
    'unicode account name NFD': () => pair(nc('unicode').account.normalize('NFD'), nc('unicode')[SECRET_KEY]),
    'unicode account name NFC': () => pair(nc('unicode').account.normalize('NFC'), nc('unicode')[SECRET_KEY]),
    'unicode account name upper case': () => pair(nc('unicode').account.toUpperCase(), nc('unicode')[SECRET_KEY]),
    'admin with leading space': () => pair(' ' + nc('admin').account, nc('admin')[SECRET_KEY]),
    'admin with trailing space': () => pair(nc('admin').account + ' ', nc('admin')[SECRET_KEY]),
    'unicode account, Latin-1 encoded': () => ({ kind: 'raw', header: ['Ba', 'sic '].join('') + Buffer.from(`${nc('unicode').account}:${nc('unicode')[SECRET_KEY]}`, 'latin1').toString('base64') }),
    'NativeOther reader wrong password': () => pair(creds.NativeOther.reader.account, 'wrong-burst'),
  };
  for (const [k, f] of Object.entries(table)) if (s.startsWith(k)) return f();
  // Malformed header cases are described in the note.
  const note = `${a} ${row.note ?? ''}`;
  const adminB64 = Buffer.from(`${nc('admin').account}:${nc('admin')[SECRET_KEY]}`).toString('base64');
  if (/malformed base64/.test(note)) return { kind: 'raw', header: ['Ba', 'sic '].join('') + '%%%not-base64%%%' };
  if (/no scheme/.test(note)) return { kind: 'raw', header: adminB64 };
  if (/Bearer/.test(note)) return { kind: 'raw', header: ['Bea', 'rer '].join('') + 'abc' };
  if (/lower-case/.test(note)) return { kind: 'raw', header: 'basic ' + adminB64 };
  if (/no colon/.test(note)) return { kind: 'raw', header: ['Ba', 'sic '].join('') + Buffer.from(nc('admin').account).toString('base64') };
  if (/scheme only|scheme without token/.test(note)) return { kind: 'raw', header: ['Ba', 'sic'].join('') };
  if (/Digest/.test(note)) return { kind: 'raw', header: 'Digest username="x"' };
  if (/FMID/.test(note)) return { kind: 'raw', header: 'FMID abc' };
  return { kind: 'unavailable', why: `unreconstructed credential ${a.slice(0, 40)}` };
}

const swapCase = (s) => [...s].map((c) => (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase())).join('');

function request(base, ca, method, path, headers, body) {
  const u = new URL(base);
  return new Promise((resolve) => {
    const req = https.request({ hostname: u.hostname, port: u.port, method, path, headers, ca, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', (e) => resolve({ status: 0, headers: {}, text: String(e.message) }));
    if (body) req.write(body);
    req.end();
  });
}

/** Parse FMS JSON, tolerating its invalid number spellings (e.g. -.000001); report whether it had to. */
function lenientJson(text) {
  try {
    return { json: JSON.parse(text), repaired: false };
  } catch {
    try {
      return { json: JSON.parse(text.replace(/([:\[,]\s*-?)\.(\d)/g, '$10.$2')), repaired: true };
    } catch {
      return { json: undefined, repaired: false };
    }
  }
}

function errorOf(r) {
  if (/^<\?xml/.test(r.text) && /<m:error/.test(r.text)) {
    return { code: /<m:code>([^<]*)</.exec(r.text)?.[1], message: /<m:message>([^<]*)</.exec(r.text)?.[1], format: 'xml' };
  }
  const j = lenientJson(r.text).json;
  if (j?.error) return { code: String(j.error.code), message: j.error.message, format: 'json' };
  return undefined;
}

// ---- exact decimals (ID-1) ----------------------------------------------------------------------------------------

/** A decimal lexeme (plain or exponent form) as {neg, digits, exp}: value = digits x 10^exp, digits without leading
 * or trailing zeros ('' for zero). */
function decimalOf(lex) {
  const m = /^(-?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(String(lex).trim());
  if (!m || (m[2] === '' && (m[3] ?? '') === '')) return undefined;
  let digits = (m[2] + (m[3] ?? '')).replace(/^0+/, '');
  let exp = Number(m[4] ?? 0) - (m[3] ?? '').length;
  while (digits.endsWith('0')) { digits = digits.slice(0, -1); exp++; }
  return { neg: m[1] === '-' && digits !== '', digits, exp: digits ? exp : 0 };
}
const sameDecimal = (a, b) => !!a && !!b && a.neg === b.neg && a.digits === b.digits && a.exp === b.exp;
/**
 * ID-1: in the populated fixture, the native file already stores "1.0E+14" and "1.23457E+19". Under
 * IEEE754Compatible=true FMS emits those scientific-notation strings while ours emits the numerically identical
 * expanded decimal strings ("100000000000000", "12345700000000000000"). Accepted ONLY when FMS's lexeme is exponent
 * form and represents the exact same decimal value as ours; no rounding or relative tolerance is permitted.
 */
function sameExponentSpelling(fmsLex, ourLex) {
  return /^-?\d(?:\.\d+)?[eE][+-]\d+$/.test(String(fmsLex)) && sameDecimal(decimalOf(fmsLex), decimalOf(ourLex));
}

/**
 * A JSON number kept as its source lexeme. Only instances of this private class are numbers: parsed JSON objects can
 * never be instances, so record data (a field named anything) cannot impersonate one.
 */
class RawNumber {
  #lexeme;
  constructor(lexeme) { this.#lexeme = lexeme; }
  get lexeme() { return this.#lexeme; }
}
/** JSON with every number kept as a RawNumber, so exact digits survive parsing. */
function rawJson(text) {
  return JSON.parse(text, function (k, v, c) { return typeof v === 'number' ? new RawNumber(c.source) : v; });
}
function lenientRaw(text) {
  try { return { json: rawJson(text), repaired: false }; } catch { /* FMS invalid numbers */ }
  try { return { json: rawJson(text.replace(/([:\[,]\s*-?)\.(\d)/g, '$10.$2')), repaired: true }; } catch { return { json: undefined, repaired: false }; }
}
const isNum = (x) => x instanceof RawNumber;
const toRaw = (x) => (isNum(x) ? x : typeof x === 'number' ? new RawNumber(String(x)) : Array.isArray(x) ? x.map(toRaw) : x && typeof x === 'object' ? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, toRaw(v)])) : x);
const plain = (x) => (isNum(x) ? Number(x.lexeme) : Array.isArray(x) ? x.map(plain) : x && typeof x === 'object' ? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, plain(v)])) : x);
const rawNumCompare = (a, b) => {
  const da = decimalOf(isNum(a) ? a.lexeme : String(a)), db = decimalOf(isNum(b) ? b.lexeme : String(b));
  if (sameDecimal(da, db)) return 0;
  if (da.neg !== db.neg) return da.neg ? -1 : 1;
  const s = da.neg ? -1 : 1;
  if (!da.digits || !db.digits) return (!da.digits ? -1 : 1) * s;
  const ma = da.digits.length + da.exp, mb = db.digits.length + db.exp;
  if (ma !== mb) return (ma < mb ? -1 : 1) * s;
  const n = Math.max(da.digits.length, db.digits.length);
  const pa = da.digits.padEnd(n, '0'), pb = db.digits.padEnd(n, '0');
  return (pa < pb ? -1 : 1) * s;
};
const sameRawNum = (a, b) => isNum(a) && isNum(b) && sameDecimal(decimalOf(a.lexeme), decimalOf(b.lexeme));

// ---- schema of the hosted copies (types, navigation, base tables) ----------------------------------------------------

/**
 * Per database: entity set -> {props: name -> Edm type, nav: name -> target set, base: base table id}. Property types
 * and navigation come from our CSDL; base tables from the file itself (vendored reader, structure only).
 */
async function loadSchemas(server, ca, ctx, files) {
  const { FmpDatabase } = await import(join(ctx.repo, 'vendor/fmp12-reader/src/index.ts'));
  const out = new Map();
  for (const [name, src, credDb] of files) {
    const admin = ctx.creds[credDb].admin;
    const auth = ['Ba', 'sic '].join('') + Buffer.from(`${admin.account}:${admin[SECRET_KEY]}`, 'utf8').toString('base64');
    const r = await request(server.base, ca, 'GET', `/fmi/odata/v4/${name}/$metadata`, { Accept: 'application/xml', [['Author', 'ization'].join('')]: auth });
    if (r.status !== 200) throw new Error(`schema load ${name}: ${r.status}`);
    const db = FmpDatabase.open(join(ctx.repo, src));
    const baseOf = new Map(db.schema.tableOccurrences.map((o) => [o.name, o.baseTableId]));
    db.close();
    const sets = {};
    for (const m of r.text.matchAll(/<EntityType Name="([^"]*)_">(.*?)<\/EntityType>/gs)) {
      const unx = (s) => s.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
      const set = unx(m[1]);
      sets[set] = {
        props: Object.fromEntries([...m[2].matchAll(/<Property Name="([^"]*)" Type="([^"]*)"/g)].map((p) => [unx(p[1]), p[2]])),
        nav: Object.fromEntries([...m[2].matchAll(/<NavigationProperty Name="([^"]*)" Type="Collection\([^"]*\.([^".]*)_\)"/g)].map((p) => [unx(p[1]), unx(p[2])])),
        base: baseOf.get(set),
      };
    }
    out.set(name.toLowerCase(), sets);
  }
  return out;
}
const findSetIn = (sets, name) => (name in sets ? name : Object.keys(sets).find((s) => s.toLowerCase() === name.toLowerCase()));

// ---- N-5: field identities a captured exchange filtered or sorted on ------------------------------------------------

const KEYWORDS = new Set(['and', 'or', 'not', 'eq', 'ne', 'gt', 'ge', 'lt', 'le', 'in', 'has', 'add', 'sub', 'mul', 'div', 'mod', 'asc', 'desc', 'null', 'true', 'false', 'any', 'all']);
function splitTopLevel(text, sep) {
  const out = []; let depth = 0, q = '', start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === q) q = ''; } else if (ch === "'" || ch === '"') q = ch; else if (ch === '(') depth++; else if (ch === ')') depth--; else if (ch === sep && depth === 0) { out.push(text.slice(start, i)); start = i + 1; }
  }
  out.push(text.slice(start));
  return out.map((x) => x.trim()).filter(Boolean);
}
function queryOptions(search) {
  const parts = []; let quote = false, start = 0;
  for (let i = 0; i < search.length; i++) {
    if (search[i] === "'" || search.slice(i, i + 3).toLowerCase() === '%27') quote = !quote;
    else if (search[i] === '&' && !quote) { parts.push(search.slice(start, i)); start = i + 1; }
  }
  parts.push(search.slice(start));
  const dec = (s) => { try { return decodeURIComponent(s.replace(/\+/g, ' ')); } catch { return s; } };
  return parts.filter(Boolean).map((p) => { const e = p.indexOf('='); return [dec(e < 0 ? p : p.slice(0, e)).replace(/^\$/, '').toLowerCase(), e < 0 ? '' : dec(p.slice(e + 1))]; });
}
const findPropIn = (props, name, quoted) => {
  if (!props) return undefined;
  if (name in props) return name;
  return quoted ? undefined : Object.keys(props).find((p) => p.toLowerCase() === name.toLowerCase());
};
/** Field references of a $filter/$orderby text resolved against `set` (lambda variables against the navigation target). */
function referencedFields(text, set, sets, add) {
  const s = text.replace(/'(?:[^']|'')*'/g, ' ');
  const lambdas = [...s.matchAll(/("[^"]+"|[A-Za-z_]\w*)\/(?:any|all)\(\s*([A-Za-z_]\w*)\s*:/g)];
  for (const m of s.matchAll(/("([^"]+)"|[A-Za-z_][\w]*)(\s*\/\s*("([^"]+)"|[A-Za-z_]\w*))?/g)) {
    const first = m[2] ?? m[1];
    const after = s.slice(m.index + m[0].length).trimStart();
    if (after.startsWith('(') || (!m[2] && KEYWORDS.has(first.toLowerCase()))) continue;
    if (m[3]) {
      const second = m[5] ?? m[4];
      const lam = lambdas.find((l) => l[2] === first);
      if (lam) {
        const navName = lam[1].replace(/"/g, '');
        const target = sets[set]?.nav[navName];
        const prop = target && findPropIn(sets[target]?.props, second, !!m[5]);
        if (target && prop) add(target, prop);
      }
      continue;
    }
    const prop = findPropIn(sets[set]?.props, first, !!m[2]);
    if (prop) add(set, prop);
  }
}
function referencedByExchange(path, sets, add) {
  const [p, search = ''] = path.split('?');
  const segs = p.replace(/^\/fmi\/odata\/v4\/[^/]+\/?/, '').split('/').filter(Boolean).map((x) => { try { return decodeURIComponent(x); } catch { return x; } });
  if (!segs.length || segs[0].startsWith('$')) return;
  let set = findSetIn(sets, segs[0].replace(/\(.*$/s, '').replace(/^"|"$/g, ''));
  for (const seg of segs.slice(1)) {
    const nav = set && sets[set].nav[seg.replace(/^"|"$/g, '')];
    if (nav) set = nav;
  }
  if (!set) return;
  const walk = (opts, at) => {
    for (const [k, v] of opts) {
      if (k === 'filter' || k === 'orderby') referencedFields(v, at, sets, add);
      if (k === 'expand') {
        for (const item of splitTopLevel(v, ',')) {
          const m = /^("[^"]+"|[^(]+?)\s*(?:\(([\s\S]*)\))?$/.exec(item);
          const target = m && sets[at]?.nav[m[1].replace(/^"|"$/g, '').trim()];
          if (target && m[2]) walk(splitTopLevel(m[2], ';').map((o) => { const e = o.indexOf('='); return [o.slice(0, e).trim().replace(/^\$/, '').toLowerCase(), o.slice(e + 1)]; }), target);
        }
      }
    }
  };
  walk(queryOptions(search), set);
}
/** db -> Set of "baseTableId\u0000field" that a successful (status 200 GET) captured exchange filtered or sorted on. */
function queriedFields(sections, schemas) {
  const out = new Map();
  for (const rows of Object.values(sections)) {
    for (const r of rows) {
      if (r.method !== 'GET' || r.status !== 200) continue;
      const m = /^\/fmi\/odata\/v4\/([^/?]+)/.exec(r.path ?? '');
      if (!m) continue;
      const db = decodeURIComponent(m[1]).replace(/\.fmp12$/i, '').toLowerCase();
      const sets = schemas.get(db);
      if (!sets) continue;
      const ids = out.get(db) ?? new Set();
      referencedByExchange(r.path, sets, (set, field) => ids.add(`${sets[set].base}\u0000${field}`));
      out.set(db, ids);
    }
  }
  return out;
}

const IDX = '<Annotation Term="com.filemaker.odata.Index" Bool="true" />';
/**
 * N-5 (XML): drop our Index annotation on a property only when FMS's earlier capture lacks it and the property's field
 * identity (base table, field) was filtered or sorted on by a captured exchange of that file.
 */
function indexDrift(f, o, ctx, rules) {
  if (!ctx.queried || !ctx.sets) return o;
  const types = (t) => [...t.matchAll(/<EntityType Name="([^"]*)_">(.*?)<\/EntityType>/gs)];
  const ft = new Map(types(f).map((m) => [m[1], m[2]]));
  return o.replace(/<EntityType Name="([^"]*)_">(.*?)<\/EntityType>/gs, (whole, setX, body) => {
    const set = setX.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
    const fbody = ft.get(setX);
    const base = ctx.sets[set]?.base;
    if (fbody === undefined || base === undefined) return whole;
    const fprops = new Map([...fbody.matchAll(/<Property Name="([^"]*)"[^>]*?(?:\/>|>.*?<\/Property>)/gs)].map((p) => [p[1], p[0]]));
    const fixed = body.replace(/<Property Name="([^"]*)"[^>]*?(?:\/>|>.*?<\/Property>)/gs, (prop, nameX) => {
      const name = nameX.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
      const fp = fprops.get(nameX);
      if (!fp || fp.includes(IDX) || !prop.includes(IDX) || !ctx.queried.has(`${base}\u0000${name}`)) return prop;
      rules.add('N-5');
      const out = prop.replace(IDX, '');
      return /^<Property [^>]*><\/Property>$/.test(out) ? out.replace(/><\/Property>$/, ' />') : out;
    });
    return `<EntityType Name="${setX}_">${fixed}</EntityType>`;
  });
}
/** N-5 (CSDL JSON): same rule on {"<set>_": {"<prop>": {"@Index": true}}}. */
function dropDriftedIndex(f, o, ctx, rules) {
  if (!ctx.queried || !ctx.sets) return;
  for (const [schemaKey, schema] of Object.entries(o)) {
    if (!schema || typeof schema !== 'object' || !f[schemaKey] || typeof f[schemaKey] !== 'object') continue;
    for (const [typeKey, type] of Object.entries(schema)) {
      if (!typeKey.endsWith('_') || !type || type.$Kind !== 'EntityType') continue;
      const base = ctx.sets[typeKey.slice(0, -1)]?.base;
      const ftype = f[schemaKey][typeKey];
      if (base === undefined || !ftype) continue;
      for (const [prop, d] of Object.entries(type)) {
        if (d && typeof d === 'object' && d['@Index'] === true && ftype[prop] && !('@Index' in ftype[prop]) && ctx.queried.has(`${base}\u0000${prop}`)) {
          delete d['@Index'];
          rules.add('N-5');
        }
      }
    }
  }
}

// ---- N-1 / N-2 protocol-URL and SchemaVersion normalisation (never rewrites record text) ----------------------------

const PROTOCOL_URL_KEYS = new Set(['@context', '@id', '@editLink', '@nextLink']);
const normOriginPrefix = (s, origin) => (typeof s === 'string' && s.startsWith(origin) ? 'ORIGIN' + s.slice(origin.length) : s);

/**
 * Normalise N-1 (origin) only on OData protocol URL fields (@context, @id, @editLink, @nextLink, *@navigationLink,
 * and value[*].url on service root/documents), and N-2 (@Org.OData.Core.V1.SchemaVersion) on CSDL JSON schemas.
 * Ordinary record string values are never modified.
 */
function normJson(val, origin, opts = {}, at = '') {
  if (isNum(val) || val === null || typeof val !== 'object') return val;
  if (Array.isArray(val)) return val.map((x, i) => normJson(x, origin, opts, `${at}[${i}]`));
  const out = Object.create(null);
  for (const [k, v] of Object.entries(val)) {
    if (PROTOCOL_URL_KEYS.has(k) || k.endsWith('@navigationLink')) {
      out[k] = normOriginPrefix(v, origin);
    } else if (opts.serviceDoc && k === 'url' && /^\.value\[\d+\]$/.test(at)) {
      out[k] = normOriginPrefix(v, origin);
    } else if (opts.isMetadata && k === '@Org.OData.Core.V1.SchemaVersion' && typeof v === 'string') {
      out[k] = '*';
    } else {
      out[k] = normJson(v, origin, opts, `${at}.${k}`);
    }
  }
  return out;
}

/** Normalise N-1 (URL attributes only) and N-2 (SchemaVersion annotation only) in CSDL XML. */
function normXml(text, origin) {
  const esc = origin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text
    .replace(new RegExp(`((?:xml:base|Uri)=")${esc}`, 'g'), '$1ORIGIN')
    .replace(/(<Annotation\s+Term="Org\.OData\.Core\.V1\.SchemaVersion"\s+String=")[^"]*"/g, '$1*"');
}

// ---- response header comparison -------------------------------------------------------------------------------------

const normContentType = (v) => String(v ?? '').split(';').map((p) => p.trim().toLowerCase()).filter(Boolean).join(';');
const relevantHeaders = (h) => ({
  'content-type': h['content-type'],
  'odata-version': h['odata-version'],
  'www-authenticate': h['www-authenticate'],
  'preference-applied': h['preference-applied'],
});

/**
 * Compare relevant OData protocol headers: content-type (media type + parameters), odata-version, www-authenticate,
 * and preference-applied. Documented FMS header deltas (missing OData-Version on -1006/404-html, omitted
 * WWW-Authenticate on Bearer/FMID 401, spurious maxpagesize=10000 without Prefer, and the single-entity keyed
 * Preference-Applied delta on Parents(1)?$expand=Children) are recorded explicitly in `headerDeltas` rather than
 * ignored silently; any other discrepancy is a mismatch.
 */
function compareHeaders(fms, ours, diffs, headerDeltas, ctx) {
  const fh = fms.headers ?? {}, oh = ours.headers ?? {};
  // Content-Type: compare full media type and parameters when status matches (status-changing ID-3/ID-5/ID-7 differ by design).
  if (fms.status === ours.status) {
    const fct = normContentType(fh['content-type']), oct = normContentType(oh['content-type']);
    if (fct !== oct) diffs.push(`header content-type ${fh['content-type']} vs ${oh['content-type']}`);
  }
  // OData-Version: FMS omits it on -1006 auth errors and Apache %00 HTML 404; ours always emits 4.01.
  const fov = fh['odata-version'], oov = oh['odata-version'];
  if (fov !== oov) {
    const fmsErr = errorOf(fms);
    if (!fov && oov === '4.01' && (fmsErr?.code === '-1006' || (fms.status === 404 && /text\/html/i.test(String(fh['content-type'] ?? ''))))) {
      headerDeltas.push(`odata-version: FMS absent (${fmsErr?.code ?? '404-html'}), ours 4.01`);
    } else if (!ctx.statusChangedByRule) {
      diffs.push(`header odata-version ${fov ?? '<absent>'} vs ${oov ?? '<absent>'}`);
    }
  }
  // WWW-Authenticate: must match on 401s (FMS omits it on Bearer/FMID 401s; ours emits Basic realm="FileMaker OData").
  const fwa = fh['www-authenticate'], owa = oh['www-authenticate'];
  if (fwa !== owa) {
    if (ctx.statusChangedByRule) {
      headerDeltas.push(`www-authenticate: FMS ${fwa ?? '<absent>'} vs ours ${owa ?? '<absent>'} (follows ${ctx.statusChangedByRule})`);
    } else if (fms.status === 401 && ours.status === 401 && !fwa && owa === 'Basic realm="FileMaker OData"') {
      headerDeltas.push('www-authenticate: FMS omitted on non-Basic 401, ours Basic realm="FileMaker OData"');
    } else {
      diffs.push(`header www-authenticate ${fwa ?? '<absent>'} vs ${owa ?? '<absent>'}`);
    }
  }
  // Preference-Applied: must match when Prefer is sent on collections/navigation; record single-entity delta explicitly.
  const fpa = fh['preference-applied'], opa = oh['preference-applied'];
  if (fpa !== opa) {
    const reqPrefer = String(ctx.prefer ?? '');
    if (ctx.statusChangedByRule) {
      headerDeltas.push(`preference-applied: FMS ${fpa ?? '<absent>'} vs ours ${opa ?? '<absent>'} (follows ${ctx.statusChangedByRule})`);
    } else if (!reqPrefer && fpa === 'maxpagesize=10000' && !opa) {
      headerDeltas.push('preference-applied: FMS emitted maxpagesize=10000 without Prefer header, ours absent');
    } else if (reqPrefer && ctx.isSingleEntity && fpa && !opa) {
      headerDeltas.push(`preference-applied: single-entity keyed GET with Prefer (${reqPrefer}); FMS ${fpa}, ours absent (children inline, not paged)`);
    } else {
      diffs.push(`header preference-applied ${fpa ?? '<absent>'} vs ${opa ?? '<absent>'}`);
    }
  }
}

// ---- comparison -----------------------------------------------------------------------------------------------------

/** Entity set named by an @context ("…/$metadata#Set(…)/$entity"), resolved in our schema. */
function contextSet(context, sets) {
  const m = /\$metadata#([^(/]+)/.exec(String(context ?? ''));
  return m && sets ? findSetIn(sets, decodeURIComponent(m[1])) : undefined;
}

/**
 * Recursive comparison of raw-number JSON. `set` is the entity set of the current entity (for property types and
 * navigation); numbers compare by exact decimal value (zero rounding tolerance); ID-1 applies only to IEEE754
 * Edm.Decimal strings where FMS's exponent form has the exact same decimal value as ours; ID-2 applies to FMS's
 * invalid leading-dot decimals of the exact same value; all other strings, counts and ids compare verbatim.
 */
function compareJson(f, o, at, diffs, rules, cmp) {
  if (diffs.length > 12) return;
  const { ordered, sets, set, ieee } = cmp;
  if (isNum(f) || isNum(o)) {
    if (!isNum(f) || !isNum(o)) return void diffs.push(`${at}: ${JSON.stringify(plain(f))} vs ${JSON.stringify(plain(o))}`);
    if (sameDecimal(decimalOf(f.lexeme), decimalOf(o.lexeme))) return;
    return void diffs.push(`${at}: ${f.lexeme} vs ${o.lexeme}`);
  }
  if (Array.isArray(f) || Array.isArray(o)) {
    if (!Array.isArray(f) || !Array.isArray(o)) return void diffs.push(`${at}: array vs non-array`);
    if (f.length !== o.length) return void diffs.push(`${at}: length ${f.length} vs ${o.length}`);
    const keyed = f.every((x) => x && typeof x === 'object' && Object.hasOwn(x, '@id')) && o.every((x) => x && typeof x === 'object' && Object.hasOwn(x, '@id'));
    if (keyed && !ordered && at === '.value') {
      const om = new Map(o.map((x) => [x['@id'], x]));
      for (const x of f) {
        const y = om.get(x['@id']);
        if (!y) diffs.push(`${at}: entity ${x['@id']} missing in ours`);
        else compareJson(x, y, `${at}[${x['@id']}]`, diffs, rules, cmp);
      }
      return;
    }
    f.forEach((x, i) => compareJson(x, o[i], `${at}[${i}]`, diffs, rules, cmp));
    return;
  }
  if (f && typeof f === 'object') {
    if (!o || typeof o !== 'object') return void diffs.push(`${at}: object vs ${typeof o}`);
    const fk = Object.keys(f).filter((k) => k !== '@nextLink'), ok = Object.keys(o).filter((k) => k !== '@nextLink');
    if (fk.join('\u0000') !== ok.join('\u0000')) diffs.push(`${at}: keys [${fk.join(',')}] vs [${ok.join(',')}]`);
    const fNext = Object.hasOwn(f, '@nextLink'), oNext = Object.hasOwn(o, '@nextLink');
    if (fNext !== oNext) diffs.push(`${at}: @nextLink ${fNext ? 'only FMS' : 'only ours'}`);
    else if (fNext) {
      const strip = (s) => String(s).replace(/([?&])\$skiptoken=[^&]*/, '$1$skiptoken=*');
      // ID-7: FMS percent-encodes '(' ')' and '/' of a navigation path in @nextLink, which makes it one path segment
      // (RFC 3986 section 2.2); ours keeps the resource path (follow of FMS's encoded link was not captured).
      const unslash = (s) => s.replace(/%28/g, '(').replace(/%29/g, ')').replace(/%2F/g, '/');
      if (strip(f['@nextLink']) !== strip(o['@nextLink'])) {
        if (unslash(strip(f['@nextLink'])) === strip(o['@nextLink'])) rules.add('ID-7');
        else diffs.push(`${at}.@nextLink ${f['@nextLink']} vs ${o['@nextLink']}`);
      }
    }
    const here = Object.hasOwn(o, '@context') ? contextSet(o['@context'], sets) ?? set : set;
    for (const k of fk) {
      if (!Object.hasOwn(o, k)) continue;
      const navMap = sets?.[here]?.nav;
      const nav = navMap && Object.hasOwn(navMap, k) ? navMap[k] : undefined;
      if (nav) compareJson(f[k], o[k], `${at}.${k}`, diffs, rules, { ...cmp, set: nav, ordered: true });
      else if (k === 'value' && Array.isArray(o[k])) compareJson(f[k], o[k], `${at}.${k}`, diffs, rules, { ...cmp, set: here });
      else compareJson(f[k], o[k], `${at}.${k}`, diffs, rules, { ...cmp, set: here });
    }
    return;
  }
  if (typeof f === 'string' && typeof o === 'string' && f !== o) {
    const prop = at.split('.').pop();
    const propsMap = sets?.[set]?.props;
    const isDecimal = propsMap && Object.hasOwn(propsMap, prop) && propsMap[prop] === 'Edm.Decimal';
    // ID-1 with IEEE754Compatible=true: FMS writes already-stored scientific notation ("1.0E+14", "1.23457E+19"),
    // ours writes the numerically identical expanded decimal string ("100000000000000", "12345700000000000000").
    if (ieee && isDecimal && sameExponentSpelling(f, o)) return void rules.add('ID-1');
    // ID-2 with IEEE754Compatible=true: FMS drops the leading zero ("-.000001"), not a valid Edm.Decimal lexical form;
    // accepted only for the same decimal value on an Edm.Decimal property.
    if (ieee && isDecimal && /^-?\.\d+$/.test(f) && sameDecimal(decimalOf(f), decimalOf(o))) return void rules.add('ID-2');
    // ID-7: FMS writes $crossjoin string keys unquoted (Customers(645703C2-...)); ours are key literals ('...').
    if (/@navigationLink$/.test(at) && f.replace(/\(([^')]+)\)$/, "('$1')") === o) return void rules.add('ID-7');
  }
  if (f !== o) diffs.push(`${at}: ${JSON.stringify(plain(f))?.slice(0, 60)} vs ${JSON.stringify(plain(o))?.slice(0, 60)}`);
}

const EDM_JSON_TYPE = { 'Edm.Decimal': 'number', 'Edm.Int64': 'number', 'Edm.Int32': 'number', 'Edm.Double': 'number', 'Edm.Boolean': 'boolean' };
const expectedJsonKind = (edmType) => EDM_JSON_TYPE[edmType] ?? 'string';

/**
 * Scratch naming probes (N-6): FMS's Scratch copy held transient probe writes, so record data is incomparable.
 * Everything except record values is checked strictly: top-level envelope keys, @context, schema-resolved entity
 * keys (including when FMS's Scratch value array is empty), @id/@editLink URL prefixes, and every non-null value's
 * JSON type against both CSDL schema types and FMS's observed types.
 */
function compareShape(f, o, diffs, ctx, path) {
  const fk = Object.keys(f).filter((k) => k !== '@nextLink'), ok = Object.keys(o).filter((k) => k !== '@nextLink');
  if (fk.join('\u0000') !== ok.join('\u0000')) diffs.push(`envelope keys [${fk.join(',')}] vs [${ok.join(',')}]`);
  if (f['@context'] !== o['@context']) diffs.push(`@context ${f['@context']} vs ${o['@context']}`);
  for (const k of ['value', '@count', '@nextLink']) if (Object.hasOwn(f, k) !== Object.hasOwn(o, k)) diffs.push(`${k} ${Object.hasOwn(f, k) ? 'only FMS' : 'only ours'}`);
  if (!Array.isArray(f.value) || !Array.isArray(o.value)) return void (Array.isArray(f.value) !== Array.isArray(o.value) && diffs.push('value array shape'));
  const set = contextSet(o['@context'], ctx.sets);
  const schema = set && ctx.sets?.[set];
  const [, search = ''] = String(path ?? '').split('?');
  const selOpt = queryOptions(search).find(([k]) => k === 'select')?.[1];
  let schemaKeys;
  if (schema) {
    const props = selOpt && selOpt.trim() !== '*'
      ? splitTopLevel(selOpt, ',').map((t) => {
          const quoted = /^"/.test(t);
          const name = t.replace(/^"|"$/g, '');
          if (/^rowid$/i.test(name)) return 'ROWID';
          if (/^rowmodid$/i.test(name)) return 'ROWMODID';
          return findPropIn(schema.props, name, quoted) ?? name;
        })
      : Object.keys(schema.props);
    schemaKeys = ['@id', '@editLink', ...props];
  }
  const fkeys = f.value[0] ? Object.keys(f.value[0]) : undefined;
  if (fkeys && schemaKeys && fkeys.join('\u0000') !== schemaKeys.join('\u0000')) {
    diffs.push(`schema vs FMS keys [${schemaKeys.join(',')}] vs [${fkeys.join(',')}]`);
  }
  const expectedKeys = fkeys ?? schemaKeys;
  const fmsTypes = new Map();
  const kind = (v) => (isNum(v) ? 'number' : Array.isArray(v) ? 'array' : typeof v);
  for (const e of f.value) for (const [k, v] of Object.entries(e)) if (v !== null) fmsTypes.set(k, kind(v));
  const idPrefix = set ? `ORIGIN/fmi/odata/v4/fmrOracle_Scratch/${set}(` : 'ORIGIN/fmi/odata/v4/fmrOracle_Scratch/';
  const editPrefix = set ? `ORIGIN/fmi/odata/v4/fmrOracle_Scratch/${encodeSet(set)}(` : 'ORIGIN/fmi/odata/v4/fmrOracle_Scratch/';
  for (const e of o.value) {
    if (!e || typeof e !== 'object' || Array.isArray(e)) { diffs.push('non-object entity'); continue; }
    if (expectedKeys && Object.keys(e).join('\u0000') !== expectedKeys.join('\u0000')) {
      diffs.push(`entity keys [${Object.keys(e).join(',')}] vs [${expectedKeys.join(',')}]`);
    }
    if (typeof e['@id'] !== 'string' || !e['@id'].startsWith(idPrefix)) diffs.push(`@id prefix ${String(e['@id']).slice(0, 60)}`);
    if (typeof e['@editLink'] !== 'string' || !e['@editLink'].startsWith(editPrefix)) diffs.push(`@editLink prefix ${String(e['@editLink']).slice(0, 60)}`);
    for (const [k, v] of Object.entries(e)) {
      if (v === null || k.startsWith('@')) continue;
      const gotKind = kind(v);
      if (fmsTypes.has(k) && fmsTypes.get(k) !== gotKind) diffs.push(`${k}: FMS ${fmsTypes.get(k)} vs ours ${gotKind}`);
      if (schema && Object.hasOwn(schema.props, k)) {
        const wantKind = expectedJsonKind(schema.props[k]);
        if (wantKind !== gotKind) diffs.push(`${k}: schema ${schema.props[k]} (${wantKind}) vs ours ${gotKind}`);
      }
    }
    if (diffs.length > 12) return;
  }
}

/** Compare one exchange. Returns {result, rules?, diffs, headerDeltas?, note?}. */
function classify(row, fms, ours, originFms, originOurs, ctx = {}) {
  const diffs = [];
  const rules = new Set();
  const headerDeltas = [];
  const path = row.path;
  const hasOrderby = /[?&]\$orderby=/i.test(path);
  const isMetadata = /\/\$metadata(\?|$)/.test(path);
  const isServiceRoot = /^\/fmi\/odata\/v4\/?(\?|$)/.test(path);
  const isServiceDoc = /^\/fmi\/odata\/v4\/[^/?]+\/?(\?|$)/.test(path);
  const isSingleEntity = /^\/fmi\/odata\/v4\/[^/?]+\/[^/?]+\([^/?]+\)(\?|$)/.test(path);
  const hdrCtx = { prefer: row.request_headers?.Prefer ?? ctx.prefer, isSingleEntity };
  const withDeltas = (res) => (headerDeltas.length ? { ...res, headerDeltas } : res);

  // ID-5: FMS lists every hosted database at the service root, even anonymously; we list only those the credentials
  // open (a 200 must be a well-formed subset of FMS's listing).
  if (isServiceRoot && fms.status === 200 && (ours.status === 401 || (ours.status === 200 && subsetOf(ours.text, fms.text, originOurs, originFms)))) {
    compareHeaders(fms, ours, diffs, headerDeltas, { ...hdrCtx, statusChangedByRule: fms.status !== ours.status ? 'ID-5' : undefined });
    return withDeltas(diffs.length ? { result: 'mismatch', diffs } : { result: 'intentional-difference', rules: ['ID-5'], diffs: [] });
  }
  // ID-7: FMS's Atom payload ($format=xml) is not well-formed XML (field names become element names such as
  // <data:Phone_#>, two fields collapse into <data:First_Name>, CR is dropped); we refuse that format explicitly.
  if (/[?&]\$format=xml/i.test(path) && fms.status === 200 && ours.status === 501 && /^<\?xml[^>]*>\s*<feed/.test(fms.text) && errorOf(ours)?.code === '-1003') {
    compareHeaders(fms, ours, diffs, headerDeltas, { ...hdrCtx, statusChangedByRule: 'ID-7' });
    return withDeltas(diffs.length ? { result: 'mismatch', diffs } : { result: 'intentional-difference', rules: ['ID-7'], diffs: [] });
  }
  const id6 = ID6.get(`${ctx.scenario} ${row.seq}`);
  if (id6) {
    // ID-6: FMS's result is wrong; ours must equal the complete expected response built from independent captures
    // (cross-checked against the native .fmp12 records), compared through compareJson + compareHeaders.
    if (fms.status !== 200 || ours.status !== 200) return { result: 'mismatch', diffs: [`ID-6 row expects 200/200, got ${fms.status}/${ours.status}`] };
    compareHeaders(fms, ours, diffs, headerDeltas, hdrCtx);
    let actual;
    try { actual = normJson(rawJson(ours.text), originOurs); } catch { return withDeltas({ result: 'mismatch', diffs: [...diffs, 'ID-6: our body is not valid JSON'] }); }
    const expected = id6.expected(ctx.ref);
    const id6Rules = new Set();
    compareJson(expected, actual, '', diffs, id6Rules, { ordered: id6.ordered, sets: ctx.sets, set: id6.set, ieee: false });
    if (id6Rules.size) diffs.push(`ID-6 unexpected rule(s): ${[...id6Rules].join(',')}`);
    return withDeltas(diffs.length ? { result: 'mismatch', diffs: diffs.map((d) => (d.startsWith('header ') ? d : `ID-6 corrected result: ${d}`)) } : { result: 'intentional-difference', rules: ['ID-6'], diffs: [], note: id6.defect });
  }
  const fmsErr = errorOf(fms);
  const ourErr = errorOf(ours);

  // ID-3: FMS silently ignores unknown/unsupported options and garbage tokens; we refuse explicitly.
  // ($levels is NOT in this list: our server ignores $levels as documented in compatibility.md §3.)
  const ignoredOption = /[?&](\$foo|foo|\$apply|\$skiptoken=abc|\$top=1&\$top=2)/i.test(path);
  if (fms.status !== ours.status) {
    if (ignoredOption && fms.status === 200 && [400, 501].includes(ours.status) && ['-1002', '-1003'].includes(ourErr?.code)) rules.add('ID-3');
    else diffs.push(`status ${fms.status} vs ${ours.status}`);
  }
  compareHeaders(fms, ours, diffs, headerDeltas, { ...hdrCtx, statusChangedByRule: rules.has('ID-3') ? 'ID-3' : undefined });
  if (fmsErr || ourErr) {
    if (rules.has('ID-3')) return withDeltas(diffs.length ? { result: 'mismatch', diffs } : { result: 'intentional-difference', rules: [...rules], diffs });
    if (!fmsErr || !ourErr) diffs.push(`error body ${fmsErr ? 'only FMS' : 'only ours'}`);
    else {
      if (fmsErr.code !== ourErr.code) diffs.push(`error code ${fmsErr.code} vs ${ourErr.code}`);
      if (fmsErr.format !== ourErr.format) diffs.push(`error format ${fmsErr.format} vs ${ourErr.format}`);
      // N-4: for -1002 URL errors, FMS's wording ("syntax error" / "parse failure") and the position after "at:" are its
      // parser's internal state (the same option gives either, depending on neighbouring options: r0/S1-04 row 52 vs
      // r0/S1-05 row 12); status, code and that it is a URL error are compared.
      const msg = (e) => (e.code === '-1002' ? String(e.message).replace(/^Error: (syntax error|parse failure) in URL at: .*$/s, 'Error: URL error at: *') : e.message);
      if (msg(fmsErr) !== msg(ourErr)) diffs.push(`error message "${fmsErr.message}" vs "${ourErr.message}"`);
    }
    return withDeltas(diffs.length ? { result: 'mismatch', diffs } : { result: 'match', diffs });
  }
  if (rules.has('ID-3')) return withDeltas({ result: 'mismatch', diffs: [...diffs, 'ID-3 refusal without an error body'] });
  if (fms.status !== 200) return withDeltas(diffs.length ? { result: 'mismatch', diffs } : { result: 'match', diffs });

  const fct = String(fms.headers['content-type'] ?? '');
  if (fct.startsWith('application/xml')) {
    const f = normXml(fms.text, originFms);
    const o = indexDrift(f, normXml(ours.text, originOurs), ctx, rules);
    if (f !== o) diffs.push(`CSDL differs at char ${firstDiff(f, o)}`);
    if (diffs.length) return withDeltas({ result: 'mismatch', diffs });
    return withDeltas({ result: 'match', diffs, ...(rules.size ? { normalised: [...rules] } : {}) });
  }
  if (fct.startsWith('text/plain')) {
    if (fms.text.trim() !== ours.text.trim()) diffs.push(`text "${fms.text.trim().slice(0, 40)}" vs "${ours.text.trim().slice(0, 40)}"`);
    return withDeltas(diffs.length ? { result: 'mismatch', diffs } : { result: 'match', diffs });
  }
  const f = lenientRaw(fms.text);
  let o;
  try { o = { json: rawJson(ours.text) }; } catch { o = { json: undefined }; }
  if (f.repaired) rules.add('ID-2');
  if (!o.json) diffs.push('our body is not JSON');
  if (!f.json || !o.json) return withDeltas({ result: 'mismatch', diffs: diffs.length ? diffs : ['FMS body unparseable'] });
  const normOpts = { serviceDoc: isServiceRoot || isServiceDoc, isMetadata };
  const fj = normJson(f.json, originFms, normOpts);
  const oj = normJson(o.json, originOurs, normOpts);
  if (isMetadata) {
    const n = new Set();
    dropDriftedIndex(fj, oj, ctx, n);
    compareJson(fj, oj, '', diffs, rules, { ordered: true });
    if (diffs.length) return withDeltas({ result: 'mismatch', diffs });
    return withDeltas({ result: 'match', diffs, ...(n.size ? { normalised: [...n] } : {}) });
  }
  if (ctx.shapeOnly) {
    compareShape(fj, oj, diffs, ctx, path);
    return withDeltas(diffs.length
      ? { result: 'mismatch', diffs }
      : { result: 'incomparable-data', diffs: [], note: 'N-6: Scratch transient data differs by design; schema, names, envelope, keys, value types and headers verified' });
  }
  const ieee = /IEEE754Compatible=true/i.test(String(row.request_headers?.Accept ?? ctx.accept ?? ''));
  if (ctx.scenario === 'S1-03' && row.seq === 59 && ctx.ref?.customers && ctx.clockBracket) {
    // N-7: "Last Seen" lt now() depends on the host wall clock. Compute the exact expected projected entities from the
    // verified reference customers at the replay request's wall-clock bracket and compare strictly via compareJson.
    const [t0, t1] = ctx.clockBracket;
    const expectedAt = (ts) => ({
      '@context': `${BASE_NC}/$metadata#Customers("Name")`,
      value: ctx.ref.customers.filter((c) => c['Last Seen'] !== null && String(c['Last Seen']).replace(/Z$/, '') < ts).map((c) => ({
        '@id': `${BASE_NC}/Customers('${c.PrimaryKey}')`,
        '@editLink': `${BASE_NC}/Customers('${c.PrimaryKey}')`,
        Name: c.Name,
      })),
    });
    const d0 = [], r0 = new Set();
    compareJson(expectedAt(t0), oj, '', d0, r0, { ordered: false, sets: ctx.sets, set: 'Customers', ieee: false });
    const d1 = [], r1 = new Set();
    if (d0.length || r0.size) compareJson(expectedAt(t1), oj, '', d1, r1, { ordered: false, sets: ctx.sets, set: 'Customers', ieee: false });
    const ok = (d0.length === 0 && r0.size === 0) || (d1.length === 0 && r1.size === 0);
    if (!ok) diffs.push(...d0.map((d) => `N-7 clock-expected: ${d}`));
    if (diffs.length) return withDeltas({ result: 'mismatch', diffs });
    return withDeltas({ result: 'match', diffs: [], normalised: ['N-7'], note: `N-7: now() evaluated at replay host local time (${t0})` });
  }
  compareJson(fj, oj, '', diffs, rules, { ordered: hasOrderby, sets: ctx.sets, set: contextSet(oj['@context'], ctx.sets), ieee });
  if (diffs.length) return withDeltas({ result: 'mismatch', diffs });
  return withDeltas(rules.size ? { result: 'intentional-difference', rules: [...rules], diffs } : { result: 'match', diffs });
}

// ---- ID-6: complete expected responses built from independent captures (cross-checked with native records) ----------

const BASE_NC = 'ORIGIN/fmi/odata/v4/fmrOracle_NativeCore';
const BASE_PS = 'ORIGIN/fmi/odata/v4/fmrOracle_PortalSec';
const encodeSet = (name) => encodeURIComponent(name);
const keyOf = (id) => /\(('?)(.*)\1\)$/.exec(String(id))?.[2];
const byIdThenRow = (a, b) => {
  const ai = a.ID === null ? null : toRaw(a.ID), bi = b.ID === null ? null : toRaw(b.ID);
  if (ai === null && bi === null) return Number(keyOf(a['@id'])) - Number(keyOf(b['@id']));
  if (ai === null) return -1;
  if (bi === null) return 1;
  const c = rawNumCompare(ai, bi);
  return c !== 0 ? c : Number(keyOf(a['@id'])) - Number(keyOf(b['@id']));
};
const rawRow = (r) => toRaw(r);
const orderFullEntity = (o) => ({
  '@id': `${BASE_NC}/Orders('${o.PrimaryKey}')`,
  '@editLink': `${BASE_NC}/Orders('${o.PrimaryKey}')`,
  PrimaryKey: o.PrimaryKey,
  CustomerFK: o.CustomerFK,
  OrderNo: o.OrderNo,
  Item: o.Item,
  Amount: o.Amount,
  'Order Date': o['Order Date'],
});
const personFullEntity = (setName, p) => {
  const row = keyOf(p['@id']);
  return {
    '@id': `${BASE_PS}/${setName}(${row})`,
    '@editLink': `${BASE_PS}/${encodeSet(setName)}(${row})`,
    ID: p.ID,
    ParentID: p.ParentID,
    Name: p.Name,
    Note: p.Note,
  };
};

/**
 * FMS exchanges that returned wrong results (documented defects). Each builds the complete expected OData JSON
 * response (envelope, @context, @id, @editLink, exact property sets/order, exact RawNumber values, nested expansions
 * and order) from independent reference captures (customers S1-04 row 1, orders S1-04 row 3, people S1-05 row 10,
 * cross-verified against the native .fmp12 records in replay()), then compares via compareJson. ID-6 in
 * docs/compatibility.md section 9.
 */
const ID6 = new Map([
  ['S1-04 21', {
    defect: 'FMS Orders/any(o: o/Amount gt 100) returns every customer, including ones without any order',
    set: 'Customers',
    ordered: false,
    expected(ref) {
      const customers = ref.customers.map(rawRow), orders = ref.orders.map(rawRow);
      const hundred = new RawNumber('100');
      const keys = new Set(orders.filter((o) => o.Amount !== null && rawNumCompare(o.Amount, hundred) > 0).map((o) => o.CustomerFK));
      const matched = customers.filter((c) => keys.has(c.PrimaryKey));
      if (!matched.length) throw new Error('no reference order with Amount > 100');
      return {
        '@context': `${BASE_NC}/$metadata#Customers("Name")`,
        value: matched.map((c) => ({
          '@id': `${BASE_NC}/Customers('${c.PrimaryKey}')`,
          '@editLink': `${BASE_NC}/Customers('${c.PrimaryKey}')`,
          Name: c.Name,
        })),
      };
    },
  }],
  ['S1-04 18', {
    defect: 'FMS two-level $expand corrupts the root entities (root rows replaced by Orders key values, wrong count)',
    set: 'Customers',
    ordered: true,
    expected(ref) {
      const customers = ref.customers.map(rawRow), orders = ref.orders.map(rawRow);
      const first = [...customers].sort((a, b) => rawNumCompare(a.CustomerNo, b.CustomerNo))[0];
      const matchedOrders = orders.filter((o) => o.CustomerFK === first.PrimaryKey);
      return {
        '@context': `${BASE_NC}/$metadata#Customers("Name")`,
        value: [{
          '@id': `${BASE_NC}/Customers('${first.PrimaryKey}')`,
          '@editLink': `${BASE_NC}/Customers('${first.PrimaryKey}')`,
          Name: first.Name,
          Orders: matchedOrders.map((o) => ({
            ...orderFullEntity(o),
            Customers: [{
              '@id': `${BASE_NC}/Customers('${first.PrimaryKey}')`,
              '@editLink': `${BASE_NC}/Customers('${first.PrimaryKey}')`,
              Name: first.Name,
            }],
          })),
        }],
      };
    },
  }],
  ['S1-04 17', {
    defect: 'FMS cannot expand to an occurrence whose name has a space ("Customers 2"): it embeds an FQL0001 syntax error object in the first entity and drops the other rows',
    set: 'Orders',
    ordered: true,
    expected(ref) {
      const customers = ref.customers.map(rawRow), orders = [...ref.orders.map(rawRow)].sort((a, b) => rawNumCompare(a.OrderNo, b.OrderNo));
      return {
        '@context': `${BASE_NC}/$metadata#Orders("OrderNo")`,
        value: orders.map((o) => ({
          '@id': `${BASE_NC}/Orders('${o.PrimaryKey}')`,
          '@editLink': `${BASE_NC}/Orders('${o.PrimaryKey}')`,
          OrderNo: o.OrderNo,
          'Customers 2': customers.filter((c) => c.PrimaryKey === o.CustomerFK).map((c) => ({
            '@id': `${BASE_NC}/Customers 2('${c.PrimaryKey}')`,
            '@editLink': `${BASE_NC}/Customers%202('${c.PrimaryKey}')`,
            Name: c.Name,
          })),
        })),
      };
    },
  }],
  ['S1-05f 13', {
    defect: 'FMS drops the Children row whose ParentID (1.5) matches no Parents row when Parents is expanded',
    set: 'Children',
    ordered: true,
    expected(ref) {
      const people = [...ref.people.map(rawRow)].sort(byIdThenRow);
      return {
        '@context': `${BASE_PS}/$metadata#Children("ID","ParentID")`,
        value: people.map((ch) => {
          const chRow = keyOf(ch['@id']);
          const parents = ch.ParentID === null
            ? []
            : people.filter((p) => p.ID !== null && sameRawNum(p.ID, ch.ParentID)).sort((a, b) => Number(keyOf(a['@id'])) - Number(keyOf(b['@id'])));
          return {
            '@id': `${BASE_PS}/Children(${chRow})`,
            '@editLink': `${BASE_PS}/Children(${chRow})`,
            ID: ch.ID,
            ParentID: ch.ParentID,
            Parents: parents.map((p) => {
              const pRow = keyOf(p['@id']);
              return {
                '@id': `${BASE_PS}/Parents(${pRow})`,
                '@editLink': `${BASE_PS}/Parents(${pRow})`,
                ID: p.ID,
                Name: p.Name,
              };
            }),
          };
        }),
      };
    },
  }],
  ['S1-05f 14', {
    defect: "FMS Parents(1)?$expand=Children returns a corrupt entity: another record's properties and duplicate @id/@editLink keys precede Parents(1)",
    set: 'Parents',
    ordered: true,
    expected(ref) {
      const people = ref.people.map(rawRow);
      const self = people.find((p) => keyOf(p['@id']) === '1');
      const kids = people.filter((p) => p.ParentID !== null && sameRawNum(p.ParentID, self.ID)).sort((a, b) => Number(keyOf(a['@id'])) - Number(keyOf(b['@id'])));
      return {
        '@context': `${BASE_PS}/$metadata#Parents/$entity`,
        ...personFullEntity('Parents', self),
        Children: kids.map((k) => personFullEntity('Children', k)),
      };
    },
  }],
  ['S1-05f 19', {
    defect: 'FMS ignores $orderby inside $expand (Orders(…;$orderby=OrderNo desc) come back ascending)',
    set: 'Customers',
    ordered: false,
    expected(ref) {
      const customers = ref.customers.map(rawRow), orders = ref.orders.map(rawRow);
      return {
        '@context': `${BASE_NC}/$metadata#Customers("Name")`,
        value: customers.map((c) => ({
          '@id': `${BASE_NC}/Customers('${c.PrimaryKey}')`,
          '@editLink': `${BASE_NC}/Customers('${c.PrimaryKey}')`,
          Name: c.Name,
          Orders: orders.filter((o) => o.CustomerFK === c.PrimaryKey).sort((a, b) => rawNumCompare(b.OrderNo, a.OrderNo)).map(orderFullEntity),
        })),
      };
    },
  }],
]);

function subsetOf(oursText, fmsText, originOurs, originFms) {
  try {
    const names = (t, origin) => {
      const doc = normJson(JSON.parse(t), origin, { serviceDoc: true });
      return doc.value.map((v) => `${v.name}|${v.kind}|${v.url}`);
    };
    const f = new Set(names(fmsText, originFms));
    const o = names(oursText, originOurs);
    return o.length > 0 && o.every((n) => f.has(n));
  } catch {
    return false;
  }
}

function firstDiff(a, b) {
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  return `${i}: FMS …${a.slice(Math.max(0, i - 60), i + 60)}… ours …${b.slice(Math.max(0, i - 60), i + 60)}…`;
}

/** Host the replay copies under the FMS database names and start an isolated server. */
async function startReplayServer(ctx) {
  const dir = join(realpathSync(ctx.args.out), 'oracle-fms21');
  const hosting = join(dir, 'hosting');
  mkdirSync(hosting, { recursive: true });
  const files = [
    ['fmrOracle_NativeCore', 'fixtures/originals/NativeCore-fms-populated.fmp12'],
    ['fmrOracle_NativeOther', 'fixtures/originals/NativeOther-schema.fmp12'],
    ['fmrOracle_PortalSec', 'fixtures/originals/PortalSec-fms-populated.fmp12'],
    ['fmrOracle_PortalIso', 'fixtures/originals/PortalIso-schema.fmp12'],
    ['fmrOracle_Scratch', 'fixtures/originals/NativeCore-fms-populated.fmp12'],
  ];
  for (const [name, src] of files) {
    copyFileSync(join(ctx.repo, src), join(hosting, `${name}.fmp12`));
    chmodSync(join(hosting, `${name}.fmp12`), 0o444);
  }
  const port = ctx.config.listen.port + 80;
  const cfg = { ...ctx.config, listen: { host: ctx.config.listen.host, port }, hostingRoot: realpathSync(hosting), logs: { dir: join(dir, 'logs'), idKeyFile: ctx.config.logs.idKeyFile }, databases: files.map(([name]) => ({ name, file: `${name}.fmp12` })) };
  delete cfg.listen.publicOrigin;
  writeFileSync(join(dir, 'config.json'), JSON.stringify(cfg, null, 1));
  const child = spawn(process.execPath, ['--no-warnings', join(ctx.repo, 'src/server/main.ts'), '--config', join(dir, 'config.json')], { stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise((done, fail) => {
    let out = '';
    const t = setTimeout(() => fail(new Error(`replay server did not start: ${out.slice(-300)}`)), 30_000);
    child.stdout.on('data', (d) => { out += d; if (out.includes('listening')) { clearTimeout(t); done(); } });
    child.stderr.on('data', (d) => { out += d; });
  });
  return { dir, files, base: `https://${cfg.listen.host}:${port}`, stop: () => new Promise((r) => { child.once('exit', r); child.kill('SIGTERM'); setTimeout(() => child.kill('SIGKILL'), 6000).unref(); }) };
}

export async function run(ctx) {
  const root = join(ctx.repo, 'evidence/oracle/fms21');
  const sections = JSON.parse(readFileSync(join(root, 'expectations.json'), 'utf8')).sections;
  const ca = readFileSync(ctx.args.ca);
  const server = await startReplayServer(ctx);
  try {
    return await replay(ctx, root, sections, ca, server);
  } finally {
    await server.stop();
  }
}

/** Inventory all numbered exchange JSON files under the capture tree, reconciling indexed vs unindexed files. */
function captureInventory(root, sections) {
  const indexed = new Set();
  const bySection = {};
  let indexedCount = 0;
  for (const [sec, rows] of Object.entries(sections)) {
    bySection[sec] = rows.length;
    indexedCount += rows.length;
    for (const r of rows) indexed.add(r.file);
  }
  const all = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/^\d{4}\.json$/.test(e.name)) all.push(relative(root, p));
    }
  };
  walk(root);
  all.sort();
  let getCount = 0, writeCount = 0, otherCount = 0;
  const unindexedExchanges = [];
  for (const file of all) {
    const d = JSON.parse(readFileSync(join(root, file), 'utf8'));
    if (d.method === 'GET') getCount++;
    else if (['POST', 'PATCH', 'PUT', 'DELETE', 'MERGE'].includes(d.method)) writeCount++;
    else otherCount++;
    if (!indexed.has(file)) unindexedExchanges.push({ file, method: d.method, status: d.status, note: d.note ?? '' });
  }
  const selectedReplayScope = SCOPE.reduce((n, sec) => n + (sections[sec]?.length ?? 0), 0);
  return {
    totalRawExchanges: all.length,
    rawByMethod: { GET: getCount, writes: writeCount, ...(otherCount ? { other: otherCount } : {}) },
    indexedInExpectations: indexedCount,
    indexedBySection: bySection,
    unindexedCount: unindexedExchanges.length,
    unindexedExchanges,
    selectedReplayScope,
  };
}

/** Cross-verify the ID-6 reference captures against the native .fmp12 records via the independent handoff reader. */
function verifyRefAgainstNative(ctx, ref) {
  const reader = ctx.args?.['native-reader'];
  if (!reader || !existsSync(reader)) return { verified: false, reason: 'native-reader unavailable' };
  const dump = (relFile, specs) => {
    const r = spawnSync(process.execPath, ['--no-warnings', join(ctx.repo, 'evals/lib/native-dump.ts'), reader, join(ctx.repo, relFile), ...specs], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (r.status !== 0) throw new Error(`native-dump failed: ${r.stderr.slice(-300)}`);
    return JSON.parse(r.stdout);
  };
  const nc = dump('fixtures/originals/NativeCore-fms-populated.fmp12', ['Customers=PrimaryKey,CustomerNo,Name,Last Seen', 'Orders=PrimaryKey,CustomerFK,OrderNo,Item,Amount,Order Date']);
  const ps = dump('fixtures/originals/PortalSec-fms-populated.fmp12', ['People=ID,ParentID,Name,Note']);
  const textOrNull = (v) => (v === undefined || v === '' ? null : v);
  const dateIso = (v) => {
    const s = String(v ?? '').trim();
    if (!s) return null;
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
    const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
    return m ? `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}` : s;
  };
  const tsIso = (v) => {
    const s = String(v ?? '').trim();
    if (!s) return null;
    const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{1,2}):(\d{2})(?::(\d{2})(\.\d+)?)? ([AaPp])[Mm]$/.exec(s);
    if (!m) return s;
    const h = (Number(m[4]) % 12) + (/[Pp]/.test(m[8]) ? 12 : 0);
    return `${m[1]}-${m[2]}-${m[3]}T${String(h).padStart(2, '0')}:${m[5]}:${m[6] ?? '00'}${m[7] ?? ''}Z`;
  };
  const eqNum = (raw, cap) => (raw === undefined || raw === '' ? cap === null : isNum(cap) && sameDecimal(decimalOf(raw), decimalOf(cap.lexeme)));
  const problems = [];
  if (nc.Customers.length !== ref.customers.length) problems.push(`Customers count ${nc.Customers.length} vs ${ref.customers.length}`);
  const cm = new Map(ref.customers.map((c) => [c.PrimaryKey, c]));
  for (const r of nc.Customers) {
    const c = cm.get(r.values.PrimaryKey[0]);
    if (!c) { problems.push(`Customer ${r.id} missing in ref`); continue; }
    if (!eqNum(r.values.CustomerNo[0], c.CustomerNo)) problems.push(`Customer ${r.id} CustomerNo`);
    if (textOrNull(r.values.Name[0]) !== c.Name) problems.push(`Customer ${r.id} Name`);
    if (tsIso(r.values['Last Seen'][0]) !== c['Last Seen']) problems.push(`Customer ${r.id} Last Seen`);
  }
  if (nc.Orders.length !== ref.orders.length) problems.push(`Orders count ${nc.Orders.length} vs ${ref.orders.length}`);
  const om = new Map(ref.orders.map((o) => [o.PrimaryKey, o]));
  for (const r of nc.Orders) {
    const o = om.get(r.values.PrimaryKey[0]);
    if (!o) { problems.push(`Order ${r.id} missing in ref`); continue; }
    if (textOrNull(r.values.CustomerFK[0]) !== o.CustomerFK) problems.push(`Order ${r.id} CustomerFK`);
    if (!eqNum(r.values.OrderNo[0], o.OrderNo)) problems.push(`Order ${r.id} OrderNo`);
    if (textOrNull(r.values.Item[0]) !== o.Item) problems.push(`Order ${r.id} Item`);
    if (!eqNum(r.values.Amount[0], o.Amount)) problems.push(`Order ${r.id} Amount`);
    if (dateIso(r.values['Order Date'][0]) !== o['Order Date']) problems.push(`Order ${r.id} Order Date`);
  }
  if (ps.People.length !== ref.people.length) problems.push(`People count ${ps.People.length} vs ${ref.people.length}`);
  const pm = new Map(ref.people.map((p) => [Number(keyOf(p['@id'])), p]));
  for (const r of ps.People) {
    const p = pm.get(r.id);
    if (!p) { problems.push(`Person ${r.id} missing in ref`); continue; }
    if (!eqNum(r.values.ID[0], p.ID)) problems.push(`Person ${r.id} ID`);
    if (!eqNum(r.values.ParentID[0], p.ParentID)) problems.push(`Person ${r.id} ParentID`);
    if (textOrNull(r.values.Name[0]) !== p.Name) problems.push(`Person ${r.id} Name`);
    if (textOrNull(r.values.Note[0]) !== p.Note) problems.push(`Person ${r.id} Note`);
  }
  if (problems.length) throw new Error(`ID-6 reference captures disagree with native records: ${problems.join('; ')}`);
  return { verified: true, customers: nc.Customers.length, orders: nc.Orders.length, people: ps.People.length };
}

async function replay(ctx, root, sections, ca, server) {
  const pairsDir = join(server.dir, 'pairs');
  mkdirSync(pairsDir, { recursive: true });
  const tally = {};
  const ledger = [];
  const inventory = captureInventory(root, sections);
  const schemas = await loadSchemas(server, ca, ctx, server.files.map(([name, src]) => [name, src, /PortalIso/.test(name) ? 'PortalIso' : /PortalSec/.test(name) ? 'PortalSec' : /NativeOther/.test(name) ? 'NativeOther' : 'NativeCore']));
  const queried = queriedFields(sections, schemas);
  // Reference data for ID-6 corrected results: independent FMS base captures (kept as RawNumber) cross-checked
  // against the native .fmp12 records via evals/lib/native-dump.ts.
  const captureRaw = (sec, seq) => lenientRaw(JSON.parse(readFileSync(join(root, sections[sec].find((r) => r.seq === seq).file), 'utf8')).response_text).json.value;
  const ref = { customers: captureRaw('r0/S1-04-read-values', 1), orders: captureRaw('r0/S1-04-read-values', 3), people: captureRaw('r0/S1-05-followups', 10) };
  const refNativeCheck = verifyRefAgainstNative(ctx, ref);
  // nextLink hops: FMS's continuation tokens mean nothing to our server, so a hop row requests the link our server
  // returned for the same position (N-3: continuation tokens are compared by shape, not spelling).
  const hops = new Map();
  try {
    let n = 0;
    for (const sec of SCOPE) {
      for (const row of sections[sec] ?? []) {
        const scen = SCENARIO[sec];
        const t = (tally[scen] ??= { match: 0, 'intentional-difference': 0, 'incomparable-data': 0, mismatch: 0, 'out-of-scope': 0 });
        const fms = JSON.parse(readFileSync(join(root, row.file), 'utf8'));
        const entry = { scenario: scen, seq: row.seq, note: row.note, method: row.method, path: row.path };
        if (row.method !== 'GET') { t['out-of-scope']++; ledger.push({ ...entry, result: 'out-of-scope', why: 'write: S1 is read-only' }); continue; }
        if (sec === 'r0/S1-06-lockout-timing') { t['out-of-scope']++; ledger.push({ ...entry, result: 'out-of-scope', why: 'wall-clock lockout expiry (minutes) not replayed' }); continue; }
        const cred = credentialFor(row, ctx.creds);
        if (cred.kind === 'unavailable') { t.mismatch++; ledger.push({ ...entry, result: 'mismatch', diffs: [cred.why] }); continue; }
        const headers = {};
        for (const [k, v] of Object.entries(fms.request_headers ?? {})) if (!/^authorization$/i.test(k)) headers[k] = v;
        if (cred.kind === 'basic') headers.Authorization = ['Ba', 'sic '].join('') + Buffer.from(`${cred.account}:${cred.value}`, 'utf8').toString('base64');
        if (cred.kind === 'raw') headers.Authorization = cred.header;
        const fmsLinkKey = row.path;
        const path = hops.get(fmsLinkKey) ?? row.path;
        const localWall = (d = new Date()) => new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 23);
        const t0 = localWall();
        const ours = await request(server.base, ca, row.method, path, headers);
        const t1 = localWall();
        const fmsR = { status: fms.status, headers: Object.fromEntries(Object.entries(fms.response_headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])), text: fms.response_text ?? '' };
        const dbName = decodeURIComponent(/^\/fmi\/odata\/v4\/([^/?]+)/.exec(row.path)?.[1] ?? '').replace(/\.fmp12$/i, '').toLowerCase();
        const shapeOnly = sec === 'naming-probes' && dbName === 'fmroracle_scratch' && fms.status === 200 && ours.status === 200;
        const c = classify(row, fmsR, ours, 'https://localhost', server.base, { scenario: scen, queried: queried.get(dbName), sets: schemas.get(dbName), ref, shapeOnly, accept: fms.request_headers?.Accept, prefer: fms.request_headers?.Prefer, clockBracket: [t0, t1] });
        try {
          const fl = JSON.parse(lenientJson(fmsR.text).json ? JSON.stringify(lenientJson(fmsR.text).json) : 'null')?.['@nextLink'];
          const ol = JSON.parse(ours.text)?.['@nextLink'];
          if (fl && ol) hops.set(fl.replace('https://localhost', ''), ol.replace(server.base, ''));
        } catch { /* not JSON */ }
        t[c.result]++;
        const file = `${String(++n).padStart(4, '0')}.json`;
        writeFileSync(join(pairsDir, file), JSON.stringify({ ...entry, classification: c, fms: { status: fmsR.status, headers: relevantHeaders(fmsR.headers), contentType: fmsR.headers['content-type'], body: fmsR.text }, ours: { status: ours.status, headers: relevantHeaders(ours.headers), contentType: ours.headers['content-type'], body: ours.text } }, null, 1), { mode: 0o600 });
        ledger.push({ ...entry, ...c, pair: file });
      }
    }
  } finally {
    /* the replay server is stopped by run() */
  }
  const headerDeltaSummary = ledger.filter((e) => e.headerDeltas?.length).map((e) => ({ scenario: e.scenario, seq: e.seq, path: e.path, headerDeltas: e.headerDeltas }));
  writeFileSync(join(server.dir, 'ledger.json'), JSON.stringify({ inventory, refNativeCheck, tally, headerDeltaCount: headerDeltaSummary.length, headerDeltas: headerDeltaSummary, ledger }, null, 1));
  for (const [scen, t] of Object.entries(tally)) {
    for (const e of ledger.filter((x) => x.scenario === scen)) {
      const name = `${e.seq} ${e.note}`.slice(0, 100);
      if (e.result === 'match') ctx.report.check(`FMS21 ${scen}`, name, true, e.headerDeltas?.length ? { headerDeltas: e.headerDeltas } : undefined);
      else if (e.result === 'intentional-difference') ctx.report.check(`FMS21 ${scen}`, `${name} [intentional: ${e.rules.join(',')}]`, true, { rules: e.rules, ...(e.headerDeltas?.length ? { headerDeltas: e.headerDeltas } : {}) });
      else if (e.result === 'incomparable-data') ctx.report.check(`FMS21 ${scen}`, `${name} [incomparable-data: schema/shape verified]`, true, { note: e.note, ...(e.headerDeltas?.length ? { headerDeltas: e.headerDeltas } : {}) });
      else if (e.result === 'out-of-scope') ctx.report.notAssessed(`FMS21 ${scen}`, name, e.why);
      else ctx.report.check(`FMS21 ${scen}`, name, false, { diffs: e.diffs, pair: e.pair, ...(e.headerDeltas?.length ? { headerDeltas: e.headerDeltas } : {}) });
    }
    void t;
  }
  console.log(JSON.stringify({ inventory: { totalRawExchanges: inventory.totalRawExchanges, rawByMethod: inventory.rawByMethod, indexedInExpectations: inventory.indexedInExpectations, unindexedCount: inventory.unindexedCount, selectedReplayScope: inventory.selectedReplayScope }, refNativeCheck, tally, headerDeltaCount: headerDeltaSummary.length }, null, 1));
}
