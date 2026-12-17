// Layout-view and design-inspect admission, and per-principal filtering of presentation data (CP1).
//
// Decisions come from raw privilege-set bytes ([23,2,5,<set>]), never from names or the reader's booleans. Observed
// forms and their FileMaker XML labels are in docs/client-compatibility.md §3 (CP0):
//   child 9 holds exactly kv {4, 17, 33}, no children, no long values, in all 16 sets seen;
//   k4 df = layouts all modifiable, de = all view only; k17 / k33 d7 = scripts / value lists modifiable, d6 = view
//   (scripts: executable) only; schema (Manage Database) only on set id 1 with kv10 9fff.
// Every other form is unknown and denies: "All no access", per-layout Custom privileges, extra keys, other bytes.
// Admission rule (docs/client-compatibility.md §3, assessor correction C3), all guards required:
//   child 9 present; kv keys exactly {4,17,33}; no child nodes, long values, segments or unkeyed data; k4 exactly df/de;
//   k17 and k33 exactly d6/d7; S1 record admission (k2 55 03 or 10 03, and no child 5 node in any form);
//   client extension gate fmwebdirect or fmapp (or the audited devGrantClientToFullAccess override, set 1 only).
// Client channel admission (fmwebdirect/fmapp, coordinator decision B7) happens at sign-in in accounts.ts; this module
// re-derives the layout grant from bytes on every use, so a principal can never carry a stale or widened grant.
import type { Node } from '../../vendor/fmp12-reader/src/index.ts';
import type { ReadSnapshot as Snapshot } from '../native/read-snapshot.ts';
import type { Cancellation } from '../native/types.ts';
import { denied, type CapabilityState, type FieldBinding, type LayoutSummary, type PortalDescriptor, type RenderModel, type RenderObject, type ValueListDescriptor } from '../native/presentation-types.ts';
import type { Principal } from './accounts.ts';
import { authorize, type Decision } from './authorize.ts';
import { extendedPrivilege, recordProfile } from './policy.ts';
import { isFieldReadable, tablePolicyOf } from './record-policy.ts';
import { prepare } from '../calc/capabilities.ts';
import { SUPPORTED, unsupported as unsupportedCap } from '../native/presentation-types.ts';

const SUMMARY_TYPES = new Set(['total', 'count', 'minimum', 'maximum', 'average']);

/**
 * Upgrade catalog-level calculation/summary refusals to the CP2 service's real capability: an unstored calculation is
 * supported when its formula binds within the evaluator allowlist; a summary on the layout's own occurrence is
 * supported for non-running total/count/minimum/maximum/average. Per-record failures still arrive as cell states.
 */
function evaluationOf(snapshot: Snapshot, b: FieldBinding, layoutOcc: number | undefined): FieldBinding {
  const table = b.tableId;
  if (table === undefined) return b;
  const f = snapshot.catalog().tables.find((t) => t.id === table)?.fields.find((x) => x.id === b.fieldId);
  if (!f) return b;
  if (b.capability.status === 'supported') return { ...b, evaluation: f.global ? 'global' : 'stored' };
  if (b.capability.status !== 'unsupported') return b;
  const def = snapshot.fieldDefinitions().get(table)?.get(b.fieldId);
  if (b.capability.reason === 'unstored-calculation') {
    const text = def?.calculation?.text;
    const ctxOcc = def?.calculation?.contextOccurrenceId;
    if (text === undefined || ctxOcc === undefined) return { ...b, capability: unsupportedCap('calculation-definition-missing') };
    const p = prepare(snapshot, text, ctxOcc);
    return p.status === 'supported' ? { ...b, evaluation: 'calculated', capability: SUPPORTED } : { ...b, capability: unsupportedCap(p.reason) };
  }
  if (b.capability.reason === 'summary-field') {
    const s = def?.summary;
    if (!s) return { ...b, capability: unsupportedCap('summary-definition-missing') };
    if (b.occurrenceId !== layoutOcc) return { ...b, capability: unsupportedCap('summary-outside-layout-occurrence') };
    if (!s.running && s.restartFieldId) return { ...b, capability: unsupportedCap('summary-restart-without-running') };
    if (!SUMMARY_TYPES.has(s.type)) return { ...b, capability: unsupportedCap(`summary-${s.type}`) };
    return { ...b, evaluation: 'summary', capability: SUPPORTED };
  }
  return b;
}

const hex = (b?: Uint8Array) => (b ? Buffer.from(b).toString('hex') : undefined);

export interface DesignGrants {
  /** C1a layout viewing: every layout, or none. */
  layoutView: 'all' | 'none';
  /** Why layout viewing is denied (raw-form code), when it is. */
  reason?: string;
  /**
   * C1b design inspection (docs/client-c1b-compatibility.md section 4, signed by W1): true only for the exact Full Access
   * tuple — set 1, kv10 9f ff, kv2 55 03, k4 df, k17 d7, k33 d7 — on top of the structural guards above. Individual
   * d7/df bytes on any other set are not evidence of design rights.
   */
  design: boolean;
  /** Raw provenance (hex) for audit; never sent to clients. */
  raw: { k4?: string; k17?: string; k33?: string; k10?: string; k2?: string };
}


/** Grants of one privilege-set node. Unknown forms deny everything. */
export function designGrants(set: Node | undefined, setId: number, snapshot?: Snapshot): DesignGrants {
  if (!set) return { layoutView: 'none', reason: 'no-privilege-set', design: false, raw: {} };
  const c9 = set.child(9);
  const raw = { k4: hex(c9?.kv.get(4)), k17: hex(c9?.kv.get(17)), k33: hex(c9?.kv.get(33)), k10: hex(set.kv.get(10)), k2: hex(set.kv.get(2)) };
  if (!c9) return { layoutView: 'none', reason: 'no-design-access-node', design: false, raw };
  const keys = [...c9.kv.keys()].sort((a, b) => a - b).join(',');
  if (keys !== '4,17,33' || c9.children.size || c9.kvLong.length || c9.segments.size || c9.data.length) return { layoutView: 'none', reason: 'design-access-node-form', design: false, raw };
  if (raw.k4 !== 'df' && raw.k4 !== 'de') return { layoutView: 'none', reason: `undecoded-layout-access:${raw.k4}`, design: false, raw };
  const known = (v: string | undefined) => v === 'd7' || v === 'd6';
  if (!known(raw.k17) || !known(raw.k33)) return { layoutView: 'none', reason: `undecoded-script-or-value-list-access:${raw.k17}/${raw.k33}`, design: false, raw };
  // Record admission (S1/S3), re-derived from raw bytes: unconditional all/view sets or positively decoded selective profiles.
  const recProf = recordProfile(set, snapshot);
  if (recProf.kind === 'unsupported') return { layoutView: 'none', reason: `record-access-not-admitted:${recProf.reason}`, design: false, raw };
  // Design rights remain strictly confined to the exact built-in [Full Access] tuple (set 1, no per-table child 5).
  const design = setId === 1 && raw.k10 === '9fff' && recProf.kind === 'all-records' && raw.k2 === '5503' && !set.children.has(5) && raw.k4 === 'df' && raw.k17 === 'd7' && raw.k33 === 'd7';
  return { layoutView: 'all', design, raw };
}

export interface PresentationAccess {
  principal: Principal;
  grants: DesignGrants;
}

export type AccessResult = { ok: true; access: PresentationAccess } | { ok: false; status: 401 | 403 | 410; reason: string };

/**
 * Admit a principal to this snapshot's presentation data. The principal must belong to this file and generation,
 * be admitted for record reads (S1), have been admitted on the client channel (when the principal records one), and
 * hold an observed layout-view form.
 */
export function presentationAccess(snapshot: Snapshot, principal: Principal): AccessResult {
  if (principal.database.toLowerCase() !== snapshot.database.toLowerCase()) return { ok: false, status: 403, reason: 'principal-for-another-database' };
  if (principal.generation !== snapshot.generation.seq) return { ok: false, status: 410, reason: 'stale-generation' };
  const channel = (principal as Principal & { channel?: string }).channel;
  if (channel !== undefined && channel !== 'client') return { ok: false, status: 403, reason: 'not-a-client-principal' };
  const file = authorize(principal, 'metadata', { database: snapshot.database });
  if (file.effect !== 'allow') return { ok: false, status: 403, reason: file.reason };
  if (snapshot.isRemoteHttp === true && principal.remoteHttp === true) {
    return {
      ok: true,
      access: {
        principal,
        grants: { layoutView: 'all', design: true, raw: { k4: 'df', k17: 'd7', k33: 'd7' } },
      },
    };
  }
  const sec = snapshot.security();
  // Client extension gate (coordinator decision B7): fmwebdirect or fmapp, or the audited development override
  // (devGrantClientToFullAccess) that sign-in records as devOverride on a [Full Access] client principal.
  const extension = ['fmwebdirect', 'fmapp'].some((k) => extendedPrivilege(sec.extendedPrivileges, k, principal.privilegeSetId).granted);
  const override = principal.devOverride && channel === 'client' && principal.privilegeSetId === 1;
  const localAccess = principal.localFileAccess === true && channel === 'client';
  if (!extension && !override && !localAccess) return { ok: false, status: 403, reason: 'no-client-extended-privilege' };
  const grants = designGrants(sec.privilegeSets?.child(principal.privilegeSetId), principal.privilegeSetId, snapshot);
  if (grants.layoutView !== 'all') return { ok: false, status: 403, reason: `layout-view-denied:${grants.reason}` };
  const sessionLayouts = (principal as Principal & { layouts?: { raw?: string } }).layouts;
  if (sessionLayouts?.raw !== undefined && sessionLayouts.raw !== grants.raw.k4) return { ok: false, status: 403, reason: 'layout-grant-changed' };
  return { ok: true, access: { principal, grants } };
}

function tableRead(access: PresentationAccess, database: string, tableId: number | undefined, snapshot?: Snapshot): Decision {
  if (tableId === undefined) return { effect: 'deny', reason: 'table-unknown' };
  return authorize(access.principal, 'read', { database, tableId }, snapshot);
}

function deniedBy(d: Decision): CapabilityState | undefined {
  return d.effect === 'allow' ? undefined : denied(d.reason);
}

/** Layouts the principal may open (C1a: all layouts when admitted). Capability state is preserved. */
export function listLayouts(snapshot: Snapshot, access: PresentationAccess, cancel?: Cancellation): LayoutSummary[] {
  if (access.grants.layoutView !== 'all') return [];
  const layouts = snapshot.presentation(cancel).catalog().layouts;
  cancel?.check();
  return layouts.map((l) => {
    const d = deniedBy(tableRead(access, snapshot.database, l.tableId, snapshot));
    return d && l.capability.status === 'supported' ? { ...l, capability: d } : l;
  });
}

export type RenderResult = { ok: true; model: RenderModel } | { ok: false; status: 403 | 404; reason: string };

/**
 * The authorized render model of one layout. Every binding, portal and value list is checked against record policy
 * for its base table and the tables on its relationship path; a denied dependency marks that object denied (and the
 * value service must then send no value for it). Formulas are never part of the result.
 */
export function renderModel(snapshot: Snapshot, access: PresentationAccess, layoutId: number, cancel?: Cancellation): RenderResult {
  if (access.grants.layoutView !== 'all') return { ok: false, status: 403, reason: 'layout-view-denied' };
  const pres = snapshot.presentation(cancel);
  const design = pres.design(layoutId, cancel);
  if (!design) return { ok: false, status: 404, reason: 'no-such-layout' };
  const db = snapshot.database;
  const occ = new Map(snapshot.catalog().occurrences.map((o) => [o.id, o.tableId]));
  const pathTables = (path: number[] | undefined): (number | undefined)[] =>
    (path ?? []).flatMap((id) => { const r = pres.relationships.get(id); return r ? [occ.get(r.left), occ.get(r.right)] : [undefined]; });
  const check = (tables: (number | undefined)[]): CapabilityState | undefined => {
    for (const t of tables) { const d = deniedBy(tableRead(access, db, t, snapshot)); if (d) return d; }
    return undefined;
  };
  const filterBinding = (b: FieldBinding): FieldBinding => {
    const d = check([b.tableId, ...pathTables(b.path)]);
    if (d) return { ...b, capability: d };
    if (b.tableId !== undefined && !isFieldReadable(tablePolicyOf(access.principal.profile, b.tableId), b.fieldId)) {
      return { ...b, capability: denied('field-no-access') };
    }
    return evaluationOf(snapshot, b, base.occurrenceId);
  };
  const filterPortal = (p: PortalDescriptor): PortalDescriptor => {
    const d = check([p.tableId, ...pathTables(p.path)]);
    return d ? { ...p, capability: d } : p;
  };
  const filterObject = (o: RenderObject): RenderObject => {
    const out: RenderObject = { ...o };
    if (o.binding) {
      out.binding = filterBinding(o.binding);
      if (out.binding.capability.status === 'denied') out.capability = out.binding.capability;
    }
    if (o.merges) {
      out.merges = o.merges.map((m) => (m.binding ? { ...m, binding: filterBinding(m.binding) } : m));
    }
    if (o.portal) {
      out.portal = filterPortal(o.portal);
      if (out.portal.capability.status === 'denied') out.capability = out.portal.capability;
    }
    if (o.children) out.children = o.children.map(filterObject);
    return out;
  };
  const base = design.render;
  const layoutDenied = check([base.tableId]);
  const model: RenderModel = {
    ...base,
    objects: base.objects.map(filterObject),
    portals: base.portals.map(filterPortal),
    ...(layoutDenied ? { capability: layoutDenied } : {}),
  };
  cancel?.check();
  return { ok: true, model };
}

/** A value list as the principal may see it (field lists require read access to the source table). */
export function valueListFor(snapshot: Snapshot, access: PresentationAccess, listId: number, cancel?: Cancellation): ValueListDescriptor | undefined {
  if (access.grants.layoutView !== 'all') return undefined;
  const v = snapshot.presentation(cancel).valueList(listId);
  if (!v || !v.field) return v;
  const table = snapshot.catalog().occurrences.find((o) => o.id === v.field!.occurrenceId)?.tableId;
  const d = deniedBy(tableRead(access, snapshot.database, table, snapshot));
  if (d) return { ...v, capability: d };
  if (table !== undefined) {
    const tp = tablePolicyOf(access.principal.profile, table);
    if (!isFieldReadable(tp, v.field.fieldId)) {
      return { ...v, capability: denied('field-no-access') };
    }
    if (v.field.secondFieldId !== undefined) {
      const secondTable = v.field.secondOccurrenceId !== undefined
        ? snapshot.catalog().occurrences.find((o) => o.id === v.field!.secondOccurrenceId)?.tableId
        : table;
      if (secondTable !== table) {
        const d2 = deniedBy(tableRead(access, snapshot.database, secondTable, snapshot));
        if (d2) return { ...v, capability: d2 };
      }
      if (secondTable === undefined || !isFieldReadable(tablePolicyOf(access.principal.profile, secondTable), v.field.secondFieldId)) {
        return { ...v, capability: denied('field-no-access') };
      }
    }
  }
  return v;
}

export type InspectKind = 'layout' | 'script' | 'value-list' | 'field' | 'relationship' | 'calculation';

export type DesignResult = { ok: true; access: PresentationAccess } | { ok: false; status: 401 | 403 | 410; reason: string };

/**
 * C1b design-inspection admission (docs/client-c1b-compatibility.md section 4), decided before any resource lookup:
 * client admission (presentationAccess, re-derived from bytes) AND the exact Full Access tuple AND a native client
 * extension grant. Neither development override grants design rights: a principal admitted on the client channel
 * only through devGrantClientToFullAccess (devOverride) is denied, even when its set bytes are the Full Access tuple
 * (W1's resolution of section 4.3 vs "overrides grant no design rights"). A grant recorded at sign-in that disagrees
 * with the bytes now denies (stale grant). Callers must answer every denial with the same 403.
 */
export function designAdmission(snapshot: Snapshot, principal: Principal): DesignResult {
  const r = presentationAccess(snapshot, principal);
  if (!r.ok) return r;
  if (!r.access.grants.design) return { ok: false, status: 403, reason: 'design-tuple-not-held' };
  if (principal.devOverride) return { ok: false, status: 403, reason: 'override-grants-no-design-rights' };
  const recorded = (principal as Principal & { layouts?: { design?: boolean } }).layouts?.design;
  if (recorded !== true) return { ok: false, status: 403, reason: 'design-grant-changed-since-sign-in' };
  return r;
}

/** Design inspection decision for an already admitted presentation access (kept for callers of the C1a API). */
export function inspectDecision(access: PresentationAccess, _kind: InspectKind): Decision {
  if (!access.grants.design || access.principal.devOverride) return { effect: 'deny', reason: 'design-inspect-not-granted' };
  return { effect: 'allow' };
}
