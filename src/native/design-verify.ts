// Pure design-integrity audit and dry-run design transaction preview.
//
// Both entry points work on local `.fmp12` sources (FmpDatabase / raw Buffer) and on remote FMS
// `FmsWireSnapshot` trees (`snapshot.rootNode()` + `snapshot.designSchema()`). Neither touches disk,
// sockets, or the source bytes: previews mutate an in-memory copy only.
import {
  FmpDatabase,
  Node,
  bufferSource,
  metadataTree,
  readLayoutDesignsFromTree,
  readSchemaFromTree,
  segmentOf,
  type Header,
  type LayoutDesign,
  type LayoutObject,
  type Schema,
  type ScriptTrigger,
} from '../../vendor/fmp12-reader/src/index.ts';
import { MAX_LOCKED_UPLOAD_KEY_BYTES } from '../fms-wire/transactions.ts';
import { compileSafeWirePlan } from '../fms-wire/hbam.ts';
import { mutateCatalog, type CatalogEdit } from './catalog-chunks.ts';
import {
  planDesignEdits,
  type DesignOperation,
  type DesignOperationResult,
  type DesignTreeSource,
  type RemoteTableRecordSample,
} from './design-write.ts';
import type { ReadSnapshot } from './read-snapshot.ts';
// Register every design extension handler so previews plan the same operation set as committed writes.
import './design-calc.ts';
import './design-script.ts';
import './design-layout.ts';
import './design-layout-ext.ts';
import './design-schema-ext.ts';
import './design-schema-calc.ts';
import './design-valuelist.ts';
import './design-meta.ts';
import './design-menus.ts';
import './design-security.ts';

// ---------------------------------------------------------------------------------------------
// verifyDesignState
// ---------------------------------------------------------------------------------------------

export type DesignVerifyDomain =
  | 'fields'
  | 'table-occurrences'
  | 'relationships'
  | 'scripts'
  | 'layouts'
  | 'value-lists'
  | 'custom-functions'
  | 'file-options'
  | 'custom-menus'
  | 'security';

export interface DesignVerifyIssue {
  readonly severity: 'error' | 'warning';
  readonly domain: DesignVerifyDomain;
  readonly code: string;
  readonly message: string;
  /** Stable identifiers locating the issue (table/field/script/step/layout/object/... ids). */
  readonly ref: Readonly<Record<string, number | string>>;
  /** The broken-reference marker found in decoded text, when the issue came from a formula. */
  readonly marker?: string;
}

export interface DesignVerifyReport {
  readonly ok: boolean;
  readonly issueCount: number;
  readonly issues: DesignVerifyIssue[];
  /** Issue counts per code, plus `error` / `warning` totals and `domain:<name>` totals. */
  readonly summary: Record<string, number>;
}

const MISSING_MARKERS = ['<Field Missing>', '<Table Missing>', '<Function Missing>', '<Script Missing>', '<Layout Missing>'] as const;
const MISSING_REF_RE = /<missing [^>]*>/;

function missingMarkers(text: string | undefined): string[] {
  if (!text) return [];
  const out: string[] = [];
  for (const m of MISSING_MARKERS) if (text.includes(m)) out.push(m);
  const generic = MISSING_REF_RE.exec(text);
  if (generic) out.push(generic[0]);
  return out;
}

function markerCode(marker: string): string {
  switch (marker) {
    case '<Field Missing>':
      return 'field-missing';
    case '<Table Missing>':
      return 'table-missing';
    case '<Function Missing>':
      return 'function-missing';
    case '<Script Missing>':
      return 'script-missing';
    case '<Layout Missing>':
      return 'layout-missing';
    default:
      return 'reference-missing';
  }
}

/**
 * Audit every design domain for dangling references and structural anomalies.
 * Pure: reads `root` and `schema` only.
 */
export function verifyDesignState(root: Node, schema: Schema): DesignVerifyReport {
  const issues: DesignVerifyIssue[] = [];
  const add = (issue: DesignVerifyIssue) => issues.push(issue);
  const formula = (
    domain: DesignVerifyDomain,
    what: string,
    text: string | undefined,
    ref: Record<string, number | string>,
    severity: 'error' | 'warning' = 'error',
  ) => {
    for (const marker of missingMarkers(text)) {
      add({
        severity,
        domain,
        code: `${what}:${markerCode(marker)}`,
        message: `${what} contains ${marker}`,
        ref,
        marker,
      });
    }
  };

  const tablesById = new Map(schema.tables.map((t) => [t.id, t]));
  const occById = new Map(schema.tableOccurrences.map((o) => [o.id, o]));
  const scriptIds = new Set(schema.scripts.map((s) => s.id));
  const layoutIds = new Set(schema.layouts.map((l) => l.id));
  const valueListIds = new Set(schema.valueLists.map((v) => v.id));
  const dataSourceIds = new Set((schema.dataSources ?? []).map((d) => d.id));
  const menuIds = new Set((schema.customMenus ?? []).map((m) => m.id));
  const menuSetIds = new Set((schema.customMenuSets ?? []).map((m) => m.id));
  const privSetIds = new Set((schema.privilegeSets ?? []).map((p) => p.id));

  /** Base table of a local TO, or undefined for external / unresolved occurrences. */
  const localBase = (occId: number) => {
    const occ = occById.get(occId);
    if (!occ || occ.dataSourceId !== undefined || occ.baseTableId === undefined) return undefined;
    return tablesById.get(occ.baseTableId);
  };
  const isExternalOcc = (occId: number) => occById.get(occId)?.dataSourceId !== undefined;
  /** Check a (TO, field) pair; returns an issue code or undefined. */
  const checkOccField = (occId: number, fieldId: number | undefined): string | undefined => {
    if (!occById.has(occId)) return 'occurrence-missing';
    if (fieldId === undefined || isExternalOcc(occId)) return undefined;
    const base = localBase(occId);
    if (!base) return undefined; // base-table problem is reported once on the TO itself
    return base.fields.some((f) => f.id === fieldId) ? undefined : 'field-missing';
  };

  // ---- Fields & calculations -------------------------------------------------------------
  for (const t of schema.tables) {
    const fieldIds = new Set(t.fields.map((f) => f.id));
    for (const f of t.fields) {
      const ref = { tableId: t.id, table: t.name, fieldId: f.id, field: f.name };
      const o = f.options;
      if (f.kind === 'calculation') {
        formula('fields', 'calculation', f.calculation, ref);
      } else if (o?.autoEnter?.calculation) {
        formula('fields', 'auto-enter-calculation', f.calculation, ref);
      } else if (f.calculation) {
        formula('fields', 'calculation', f.calculation, ref);
      }
      if (f.calculationContextId !== undefined && !occById.has(f.calculationContextId)) {
        add({ severity: 'error', domain: 'fields', code: 'calculation-context-missing', message: `calculation context TO ${f.calculationContextId} is missing`, ref });
      }
      if (o?.validation?.calculation) formula('fields', 'validation-calculation', o.validation.calculation, ref);
      if (o?.validation?.messageCalculation && o.validation.message) formula('fields', 'validation-message-calculation', o.validation.message, ref);
      if (o?.validation?.valueList !== undefined && !valueListIds.has(o.validation.valueList)) {
        add({ severity: 'error', domain: 'fields', code: 'validation-value-list-missing', message: `memberOfValueList ${o.validation.valueList} is missing`, ref: { ...ref, valueListId: o.validation.valueList } });
      }
      if (o?.externalStorage?.path) formula('fields', 'external-storage-path', o.externalStorage.path, ref);
      if (f.kind === 'summary' && f.summary) {
        if (!fieldIds.has(f.summary.fieldId)) {
          add({ severity: 'error', domain: 'fields', code: 'summary-target-missing', message: `summary target field ${f.summary.fieldId} is missing`, ref: { ...ref, targetFieldId: f.summary.fieldId } });
        }
        if (f.summary.restartFieldId !== undefined && !fieldIds.has(f.summary.restartFieldId)) {
          add({ severity: 'error', domain: 'fields', code: 'summary-restart-field-missing', message: `summary restart field ${f.summary.restartFieldId} is missing`, ref: { ...ref, restartFieldId: f.summary.restartFieldId } });
        }
      }
      const lookup = o?.autoEnter?.lookup;
      if (lookup) {
        if (lookup.fromId !== undefined && !occById.has(lookup.fromId)) {
          add({ severity: 'error', domain: 'fields', code: 'lookup-from-occurrence-missing', message: `lookup start TO ${lookup.fromId} is missing`, ref: { ...ref, occurrenceId: lookup.fromId } });
        }
        const bad = checkOccField(lookup.occurrenceId, lookup.fieldId);
        if (bad) {
          add({ severity: 'error', domain: 'fields', code: `lookup-source-${bad}`, message: `lookup source ${lookup.occurrenceId}::${lookup.fieldId} is broken (${bad})`, ref: { ...ref, occurrenceId: lookup.occurrenceId, sourceFieldId: lookup.fieldId } });
        }
      }
    }
  }

  // ---- Table occurrences & relationships ---------------------------------------------------
  for (const occ of schema.tableOccurrences) {
    const ref = { occurrenceId: occ.id, occurrence: occ.name };
    if (occ.dataSourceId !== undefined) {
      if (!dataSourceIds.has(occ.dataSourceId)) {
        add({ severity: 'error', domain: 'table-occurrences', code: 'occurrence-data-source-missing', message: `TO data source ${occ.dataSourceId} is missing`, ref: { ...ref, dataSourceId: occ.dataSourceId } });
      }
    } else if (occ.baseTableId !== undefined && !tablesById.has(occ.baseTableId)) {
      add({ severity: 'error', domain: 'table-occurrences', code: 'occurrence-base-table-missing', message: `TO base table ${occ.baseTableId} is missing`, ref: { ...ref, tableId: occ.baseTableId } });
    }
  }
  for (const rel of schema.relationships) {
    const ref = { relationshipId: rel.id };
    for (const [side, occId] of [['left', rel.leftTableOccurrenceId], ['right', rel.rightTableOccurrenceId]] as const) {
      if (!occById.has(occId)) {
        add({ severity: 'error', domain: 'relationships', code: `relationship-${side}-occurrence-missing`, message: `relationship ${side} TO ${occId} is missing`, ref: { ...ref, occurrenceId: occId } });
      }
    }
    rel.predicates.forEach((p, idx) => {
      for (const [side, occId, fieldId] of [
        ['left', rel.leftTableOccurrenceId, p.leftFieldId],
        ['right', rel.rightTableOccurrenceId, p.rightFieldId],
      ] as const) {
        if (!occById.has(occId)) continue;
        if (checkOccField(occId, fieldId) === 'field-missing') {
          add({ severity: 'error', domain: 'relationships', code: `relationship-${side}-field-missing`, message: `relationship predicate ${idx + 1} ${side} field ${fieldId} is missing on TO ${occId}`, ref: { ...ref, predicate: idx + 1, occurrenceId: occId, fieldId } });
        }
      }
    });
  }

  // ---- Scripts ---------------------------------------------------------------------------
  for (const s of schema.scripts) {
    const blocks: Array<{ kind: 'If' | 'Loop'; stepIndex: number }> = [];
    s.steps.forEach((step, idx) => {
      const ref = { scriptId: s.id, script: s.name, step: idx + 1, stepName: step.name };
      const texts = [step.line, step.text, ...(step.calculations ?? []), step.params?.calculation, step.params?.parameter];
      const seen = new Set<string>();
      for (const text of texts) {
        for (const marker of missingMarkers(text)) {
          if (seen.has(marker)) continue;
          seen.add(marker);
          add({ severity: 'error', domain: 'scripts', code: `script-step:${markerCode(marker)}`, message: `step ${idx + 1} (${step.name}) contains ${marker}`, ref, marker });
        }
      }
      const p = step.params;
      if (p?.layout && (step.name === 'Go to Layout' || step.name === 'Go to Related Record') && p.layout.id > 0 && !layoutIds.has(p.layout.id)) {
        add({ severity: 'error', domain: 'scripts', code: 'script-step:layout-missing', message: `step ${idx + 1} (${step.name}) targets missing layout ${p.layout.id}`, ref: { ...ref, layoutId: p.layout.id } });
      }
      if (p?.script && !p.script.file && p.script.id > 0 && !scriptIds.has(p.script.id)) {
        add({ severity: 'error', domain: 'scripts', code: 'script-step:script-missing', message: `step ${idx + 1} (${step.name}) performs missing script ${p.script.id}`, ref: { ...ref, targetScriptId: p.script.id } });
      }
      const gtrrTo = (p as { tableOccurrence?: { id: number } } | undefined)?.tableOccurrence;
      if (step.name === 'Go to Related Record' && gtrrTo && gtrrTo.id > 0 && !occById.has(gtrrTo.id)) {
        add({ severity: 'error', domain: 'scripts', code: 'script-step:occurrence-missing', message: `step ${idx + 1} (Go to Related Record) targets missing TO ${gtrrTo.id}`, ref: { ...ref, occurrenceId: gtrrTo.id } });
      }
      if (p?.field && p.field.tableOccurrence.id > 0) {
        const bad = checkOccField(p.field.tableOccurrence.id, p.field.field.id);
        if (bad) {
          add({ severity: 'error', domain: 'scripts', code: `script-step:target-${bad}`, message: `step ${idx + 1} (${step.name}) target ${p.field.tableOccurrence.id}::${p.field.field.id} is broken (${bad})`, ref: { ...ref, occurrenceId: p.field.tableOccurrence.id, fieldId: p.field.field.id } });
        }
      }
      // Block balance
      if (step.name === 'If') blocks.push({ kind: 'If', stepIndex: idx });
      else if (step.name === 'Loop') blocks.push({ kind: 'Loop', stepIndex: idx });
      else if (step.name === 'Else' || step.name === 'Else If') {
        if (blocks[blocks.length - 1]?.kind !== 'If') {
          add({ severity: 'warning', domain: 'scripts', code: 'script-block:orphan-else', message: `step ${idx + 1} (${step.name}) has no open If`, ref });
        }
      } else if (step.name === 'End If' || step.name === 'End Loop') {
        const want = step.name === 'End If' ? 'If' : 'Loop';
        const top = blocks[blocks.length - 1];
        if (top?.kind === want) blocks.pop();
        else {
          add({ severity: 'warning', domain: 'scripts', code: `script-block:unbalanced-${want.toLowerCase()}`, message: `step ${idx + 1} (${step.name}) closes ${top ? `an open ${top.kind}` : 'nothing'}`, ref });
        }
      } else if (step.name === 'Exit Loop If' && !blocks.some((b) => b.kind === 'Loop')) {
        add({ severity: 'warning', domain: 'scripts', code: 'script-block:exit-loop-outside-loop', message: `step ${idx + 1} (Exit Loop If) is outside any Loop`, ref });
      }
    });
    for (const open of blocks) {
      add({ severity: 'warning', domain: 'scripts', code: `script-block:unbalanced-${open.kind.toLowerCase()}`, message: `${open.kind} at step ${open.stepIndex + 1} is never closed`, ref: { scriptId: s.id, script: s.name, step: open.stepIndex + 1 } });
    }
  }

  // ---- Layouts ---------------------------------------------------------------------------
  for (const l of schema.layouts) {
    if (l.tableOccurrenceId !== undefined && l.tableOccurrenceId > 0 && !occById.has(l.tableOccurrenceId)) {
      add({ severity: 'error', domain: 'layouts', code: 'layout-occurrence-missing', message: `layout base TO ${l.tableOccurrenceId} is missing`, ref: { layoutId: l.id, layout: l.name, occurrenceId: l.tableOccurrenceId } });
    }
  }
  let designs: LayoutDesign[] = [];
  try {
    designs = readLayoutDesignsFromTree(root, schema).layouts;
  } catch (err) {
    add({ severity: 'warning', domain: 'layouts', code: 'layout-decode-failed', message: `layout designs could not be decoded: ${err instanceof Error ? err.message : String(err)}`, ref: {} });
  }
  const checkTriggers = (triggers: readonly ScriptTrigger[] | undefined, ref: Record<string, number | string>) => {
    for (const tr of triggers ?? []) {
      if (!scriptIds.has(tr.scriptId)) {
        add({ severity: 'error', domain: 'layouts', code: 'trigger-script-missing', message: `${tr.event} trigger runs missing script ${tr.scriptId}`, ref: { ...ref, event: tr.event, scriptId: tr.scriptId } });
      }
      formula('layouts', 'trigger-parameter', tr.parameter, { ...ref, event: tr.event });
    }
  };
  const walkObject = (layout: LayoutDesign, o: LayoutObject) => {
    const ref = { layoutId: layout.id, layout: layout.name, objectId: o.id, kind: o.kind };
    if (o.field) {
      const bad = checkOccField(o.field.tableOccurrenceId, o.field.fieldId);
      if (bad) {
        add({ severity: 'error', domain: 'layouts', code: `layout-field-${bad}`, message: `field object ${o.field.tableOccurrenceId}::${o.field.fieldId} is broken (${bad})`, ref: { ...ref, occurrenceId: o.field.tableOccurrenceId, fieldId: o.field.fieldId } });
      }
      if (o.field.valueListId !== undefined && o.field.valueListId > 0 && !valueListIds.has(o.field.valueListId)) {
        add({ severity: 'error', domain: 'layouts', code: 'layout-value-list-missing', message: `field object uses missing value list ${o.field.valueListId}`, ref: { ...ref, valueListId: o.field.valueListId } });
      }
    }
    if (o.portal) {
      if (!occById.has(o.portal.tableOccurrenceId)) {
        add({ severity: 'error', domain: 'layouts', code: 'portal-occurrence-missing', message: `portal TO ${o.portal.tableOccurrenceId} is missing`, ref: { ...ref, occurrenceId: o.portal.tableOccurrenceId } });
      }
      formula('layouts', 'portal-filter', o.portal.filter, ref);
      for (const s of o.portal.sort ?? []) {
        const bad = checkOccField(s.field.tableOccurrenceId, s.field.fieldId);
        if (bad) {
          add({ severity: 'error', domain: 'layouts', code: `portal-sort-${bad}`, message: `portal sort field ${s.field.tableOccurrenceId}::${s.field.fieldId} is broken (${bad})`, ref: { ...ref, occurrenceId: s.field.tableOccurrenceId, fieldId: s.field.fieldId } });
        }
      }
    }
    if (o.action) {
      if (o.action.scriptId !== undefined && o.action.scriptId > 0 && !o.action.file && !scriptIds.has(o.action.scriptId)) {
        add({ severity: 'error', domain: 'layouts', code: 'button-script-missing', message: `button runs missing script ${o.action.scriptId}`, ref: { ...ref, scriptId: o.action.scriptId } });
      }
      if (o.action.layoutId !== undefined && o.action.layoutId > 0 && !layoutIds.has(o.action.layoutId)) {
        add({ severity: 'error', domain: 'layouts', code: 'button-layout-missing', message: `button goes to missing layout ${o.action.layoutId}`, ref: { ...ref, targetLayoutId: o.action.layoutId } });
      }
      formula('layouts', 'button-parameter', o.action.parameter, ref);
      formula('layouts', 'button-step', o.action.line, ref);
    }
    checkTriggers(o.triggers, ref);
    formula('layouts', 'hide-when', o.hide?.formula, ref);
    formula('layouts', 'tooltip', o.tooltip, ref);
    formula('layouts', 'placeholder', o.placeholder, ref);
    formula('layouts', 'web-viewer-url', o.webUrl, ref);
    formula('layouts', 'active-segment', o.activeSegmentFormula, ref);
    for (const c of o.conditions ?? []) formula('layouts', 'conditional-format', c.formula, ref);
    for (const child of o.children ?? []) walkObject(layout, child);
  };
  for (const d of designs) {
    const ref = { layoutId: d.id, layout: d.name };
    checkTriggers(d.triggers, ref);
    if (d.menuSetId !== undefined && d.menuSetId > 1 && !menuSetIds.has(d.menuSetId)) {
      add({ severity: 'error', domain: 'layouts', code: 'layout-menu-set-missing', message: `layout uses missing menu set ${d.menuSetId}`, ref: { ...ref, menuSetId: d.menuSetId } });
    }
    for (const o of d.objects) walkObject(d, o);
  }

  // ---- Value lists ------------------------------------------------------------------------
  for (const vl of schema.valueLists) {
    const ref = { valueListId: vl.id, valueList: vl.name };
    if (vl.field) {
      const bad = checkOccField(vl.field.occurrenceId, vl.field.fieldId);
      if (bad) {
        add({ severity: 'error', domain: 'value-lists', code: `value-list-primary-${bad}`, message: `value list primary ${vl.field.occurrenceId}::${vl.field.fieldId} is broken (${bad})`, ref: { ...ref, occurrenceId: vl.field.occurrenceId, fieldId: vl.field.fieldId } });
      }
      if (vl.field.secondFieldId !== undefined && vl.field.secondFieldId > 0) {
        const bad2 = checkOccField(vl.field.occurrenceId, vl.field.secondFieldId);
        if (bad2 === 'field-missing') {
          add({ severity: 'error', domain: 'value-lists', code: 'value-list-secondary-field-missing', message: `value list secondary field ${vl.field.secondFieldId} is missing`, ref: { ...ref, occurrenceId: vl.field.occurrenceId, fieldId: vl.field.secondFieldId } });
        }
      }
      if (vl.field.relatedFromId !== undefined && vl.field.relatedFromId > 0 && !occById.has(vl.field.relatedFromId)) {
        add({ severity: 'error', domain: 'value-lists', code: 'value-list-related-occurrence-missing', message: `value list related-from TO ${vl.field.relatedFromId} is missing`, ref: { ...ref, occurrenceId: vl.field.relatedFromId } });
      }
    }
    if (vl.external && !dataSourceIds.has(vl.external.dataSourceId)) {
      add({ severity: 'error', domain: 'value-lists', code: 'value-list-data-source-missing', message: `external value list data source ${vl.external.dataSourceId} is missing`, ref: { ...ref, dataSourceId: vl.external.dataSourceId } });
    }
  }

  // ---- Custom functions ----------------------------------------------------------------------
  for (const cf of schema.customFunctions ?? []) {
    if (cf.language === 'javascript') continue;
    formula('custom-functions', 'custom-function', cf.formula, { customFunctionId: cf.id, customFunction: cf.name });
  }

  // ---- File options ---------------------------------------------------------------------------
  const fo = schema.fileOptions;
  if (fo) {
    for (const key of ['onFirstWindowOpen', 'onLastWindowClose', 'onWindowOpen', 'onWindowClose'] as const) {
      const t = fo[key];
      if (t && t.scriptId > 0 && !scriptIds.has(t.scriptId)) {
        add({ severity: 'error', domain: 'file-options', code: 'file-option-script-missing', message: `${key} runs missing script ${t.scriptId}`, ref: { option: key, scriptId: t.scriptId } });
      }
    }
    if (fo.openLayoutId !== undefined && fo.openLayoutId > 0 && !layoutIds.has(fo.openLayoutId)) {
      add({ severity: 'error', domain: 'file-options', code: 'file-option-layout-missing', message: `open layout ${fo.openLayoutId} is missing`, ref: { option: 'openLayoutId', layoutId: fo.openLayoutId } });
    }
  }

  // ---- Custom menus & sets ---------------------------------------------------------------------
  for (const m of schema.customMenus ?? []) {
    m.items.forEach((item, idx) => {
      const ref = { menuId: m.id, menu: m.name, item: idx + 1 };
      if (item.scriptId !== undefined && item.scriptId > 0 && !scriptIds.has(item.scriptId)) {
        add({ severity: 'error', domain: 'custom-menus', code: 'menu-item-script-missing', message: `menu item ${idx + 1} runs missing script ${item.scriptId}`, ref: { ...ref, scriptId: item.scriptId } });
      }
      if (item.kind === 'submenu' && item.submenuId !== undefined && !menuIds.has(item.submenuId)) {
        add({ severity: 'error', domain: 'custom-menus', code: 'menu-item-submenu-missing', message: `menu item ${idx + 1} opens missing submenu ${item.submenuId}`, ref: { ...ref, submenuId: item.submenuId } });
      }
      formula('custom-menus', 'menu-item-title', item.title, ref);
      formula('custom-menus', 'menu-item-install-when', item.installWhen, ref);
      formula('custom-menus', 'menu-item-parameter', item.parameter, ref);
    });
    formula('custom-menus', 'menu-install-when', m.installWhen, { menuId: m.id, menu: m.name });
  }
  for (const set of schema.customMenuSets ?? []) {
    for (const mid of set.menuIds) {
      if (!menuIds.has(mid)) {
        add({ severity: 'error', domain: 'custom-menus', code: 'menu-set-menu-missing', message: `menu set ${set.name} includes missing menu ${mid}`, ref: { menuSetId: set.id, menuSet: set.name, menuId: mid } });
      }
    }
  }
  if (schema.defaultMenuSetId !== undefined && schema.defaultMenuSetId !== 1 && !menuSetIds.has(schema.defaultMenuSetId)) {
    add({ severity: 'error', domain: 'custom-menus', code: 'default-menu-set-missing', message: `default menu set ${schema.defaultMenuSetId} is missing`, ref: { menuSetId: schema.defaultMenuSetId } });
  }

  // ---- Security ---------------------------------------------------------------------------
  let activeFullAccess = 0;
  for (const a of schema.accounts ?? []) {
    if (a.privilegeSetId !== undefined && !privSetIds.has(a.privilegeSetId)) {
      add({ severity: 'error', domain: 'security', code: 'account-privilege-set-missing', message: `account ${a.name} uses missing privilege set ${a.privilegeSetId}`, ref: { accountId: a.id, account: a.name, privilegeSetId: a.privilegeSetId } });
    }
    if (a.privilegeSetId === 1 && !a.inactive) activeFullAccess++;
  }
  if (activeFullAccess === 0) {
    add({ severity: 'warning', domain: 'security', code: 'no-active-full-access-account', message: 'no active account holds [Full Access]', ref: {} });
  }

  const summary: Record<string, number> = { error: 0, warning: 0 };
  for (const i of issues) {
    summary[i.severity]++;
    summary[i.code] = (summary[i.code] ?? 0) + 1;
    summary[`domain:${i.domain}`] = (summary[`domain:${i.domain}`] ?? 0) + 1;
  }
  return { ok: summary.error === 0, issueCount: issues.length, issues, summary };
}

/** Stable identity of an issue so before/after reports can be diffed. */
export function designIssueKey(issue: DesignVerifyIssue): string {
  const ref = Object.keys(issue.ref)
    .sort()
    .filter((k) => typeof issue.ref[k] === 'number' || k === 'event' || k === 'option' || k === 'kind')
    .map((k) => `${k}=${issue.ref[k]}`)
    .join(',');
  return `${issue.code}|${ref}|${issue.marker ?? ''}`;
}

/** Issues present in `after` but not in `before`. */
export function diffDesignIssues(before: DesignVerifyReport, after: DesignVerifyReport): DesignVerifyIssue[] {
  const prior = new Map<string, number>();
  for (const i of before.issues) prior.set(designIssueKey(i), (prior.get(designIssueKey(i)) ?? 0) + 1);
  const out: DesignVerifyIssue[] = [];
  for (const i of after.issues) {
    const k = designIssueKey(i);
    const left = prior.get(k) ?? 0;
    if (left > 0) prior.set(k, left - 1);
    else out.push(i);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// In-memory tree overlay (pure; used for previews of FmpDatabase / remote Node sources)
// ---------------------------------------------------------------------------------------------

/** Deep copy of a design tree so edits can be previewed without touching the caller's tree. */
export function cloneDesignTree(src: Node): Node {
  const out = new Node();
  for (const [k, v] of src.kv) out.kv.set(k, v);
  for (const e of src.kvLong) out.kvLong.push({ key: e.key, data: e.data });
  for (const d of src.data) out.data.push(d);
  for (const [k, v] of src.segments) out.segments.set(k, v);
  for (const [k, child] of src.children) out.children.set(k, cloneDesignTree(child));
  return out;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && Buffer.from(a.buffer, a.byteOffset, a.length).equals(Buffer.from(b.buffer, b.byteOffset, b.length));
}

/** Apply catalog edits to a Node tree in place (callers pass a clone). */
export function applyCatalogEditsToTree(root: Node, edits: readonly CatalogEdit[]): void {
  for (const edit of edits) {
    const segs = edit.path.map((p) => segmentOf(p));
    if (edit.op === 'delete') {
      if (edit.key.kind === 'subtree') {
        if (segs.length === 0) continue;
        const parent = root.child(...segs.slice(0, -1));
        parent?.children.delete(segs[segs.length - 1]);
        continue;
      }
      const node = root.child(...segs);
      if (!node) continue;
      const k = edit.key;
      if (k.kind === 'kv') node.kv.delete(k.key);
      else if (k.kind === 'segment') node.segments.delete(k.index);
      else if (k.kind === 'kvlong') {
        const idx = node.kvLong.findIndex((e) => sameBytes(e.key, k.key));
        if (idx >= 0) node.kvLong.splice(idx, 1);
      } else if (k.kind === 'data') {
        if (k.matchData) {
          const idx = node.data.findIndex((d) => sameBytes(d, k.matchData!));
          if (idx >= 0) node.data.splice(idx, 1);
        } else node.data.length = 0;
      }
      continue;
    }
    let node = root;
    for (const s of segs) {
      let next = node.children.get(s);
      if (!next) {
        next = new Node();
        node.children.set(s, next);
      }
      node = next;
    }
    const data = edit.data ?? Buffer.alloc(0);
    const k = edit.key;
    if (k.kind === 'kv') node.kv.set(k.key, data);
    else if (k.kind === 'segment') node.segments.set(k.index, data);
    else if (k.kind === 'kvlong') {
      const idx = node.kvLong.findIndex((e) => sameBytes(e.key, k.key));
      if (idx >= 0) node.kvLong[idx] = { key: k.key, data };
      else node.kvLong.push({ key: k.key, data });
    } else if (k.kind === 'data') {
      if (k.matchData) {
        const idx = node.data.findIndex((d) => sameBytes(d, k.matchData!));
        if (idx >= 0) node.data.splice(idx, 1);
      }
      if (!node.data.some((d) => sameBytes(d, data))) node.data.push(data);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// previewDesignTransaction
// ---------------------------------------------------------------------------------------------

export interface DesignWirePlanSummary {
  readonly leafPutCount: number;
  readonly deleteCount: number;
  readonly maxKeyBytes: number;
  /** True when at least one key exceeds the 31-byte DBLockPathObj limit and must go through RCUploadToHost (0x0d). */
  readonly usesUnLockedHostUpload: boolean;
  /** Set when the edits cannot compile to a crash-safe FMS wire plan (local commits may still be possible). */
  readonly error?: string;
}

export type DesignPreviewResult =
  | {
      readonly ok: true;
      readonly dryRun: true;
      readonly results: readonly DesignOperationResult[];
      readonly handles: Readonly<Record<string, number>>;
      readonly touchedTableIds: readonly number[];
      readonly editCount: number;
      readonly wirePlanSummary: DesignWirePlanSummary;
      /** How the post-transaction state was derived for the integrity diff. */
      readonly verification: 'mutate-catalog' | 'tree-overlay' | 'unavailable';
      readonly verificationError?: string;
      readonly before?: DesignVerifyReport;
      readonly after?: DesignVerifyReport;
      /** Broken references that the transaction would newly introduce. */
      readonly newBrokenReferences: readonly DesignVerifyIssue[];
    }
  | {
      readonly ok: false;
      readonly dryRun: true;
      readonly category: 'validation-error' | 'conflict' | 'unsupported' | 'internal-error';
      readonly code: string;
      readonly message: string;
    };

export function summarizeWirePlan(edits: readonly CatalogEdit[], existingRoot: Node): DesignWirePlanSummary {
  try {
    const plan = compileSafeWirePlan(edits, existingRoot);
    let maxKeyBytes = 0;
    for (const l of plan.leafPuts) maxKeyBytes = Math.max(maxKeyBytes, l.targetKey.length);
    for (const d of plan.deletes) maxKeyBytes = Math.max(maxKeyBytes, d.targetKey.length);
    return {
      leafPutCount: plan.leafPuts.length,
      deleteCount: plan.deletes.length,
      maxKeyBytes,
      usesUnLockedHostUpload: maxKeyBytes > MAX_LOCKED_UPLOAD_KEY_BYTES,
    };
  } catch (err) {
    return { leafPutCount: 0, deleteCount: 0, maxKeyBytes: 0, usesUnLockedHostUpload: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Dry-run a design transaction: plan it, compile the FMS wire plan, and (when the post-state can be
 * derived in memory) report broken references the transaction would newly introduce.
 * Never writes to disk or to FileMaker Server and never mutates `source`.
 *
 * `source` may be a local FmpDatabase, a raw `.fmp12` Buffer (post-state via in-memory `mutateCatalog`),
 * or a remote `FmsWireSnapshot.rootNode()` tree (post-state via an in-memory tree overlay).
 */
export function previewDesignTransaction(
  source: DesignTreeSource | Buffer,
  snapshot: ReadSnapshot,
  operations: readonly DesignOperation[],
  accountName: string,
  remoteTableRecords?: ReadonlyMap<number, readonly RemoteTableRecordSample[]>,
): DesignPreviewResult {
  let db: DesignTreeSource;
  let raw: Buffer | undefined;
  try {
    if (Buffer.isBuffer(source)) {
      raw = source;
      db = new FmpDatabase(bufferSource(source));
    } else {
      db = source;
    }
  } catch (err) {
    return { ok: false, dryRun: true, category: 'internal-error', code: 'source-open-failed', message: err instanceof Error ? err.message : String(err) };
  }

  const planned = planDesignEdits(db, snapshot, operations, accountName, raw ?? Buffer.alloc(0), remoteTableRecords);
  if (!planned.ok) {
    return { ok: false, dryRun: true, category: planned.category, code: planned.code, message: planned.message };
  }

  let existingRoot: Node;
  let header: Header | undefined;
  try {
    if (db instanceof Node) {
      existingRoot = db;
      header = snapshot.designSchema().header;
    } else {
      existingRoot = metadataTree(db.file);
      header = db.file.header;
    }
  } catch (err) {
    return { ok: false, dryRun: true, category: 'internal-error', code: 'design-tree-read-failed', message: err instanceof Error ? err.message : String(err) };
  }

  const wirePlanSummary = summarizeWirePlan(planned.edits, existingRoot);
  const base = {
    ok: true as const,
    dryRun: true as const,
    results: planned.results,
    handles: planned.handles,
    touchedTableIds: planned.touchedTableIds,
    editCount: planned.edits.length,
    wirePlanSummary,
  };

  let before: DesignVerifyReport;
  try {
    const beforeSchema = db instanceof Node ? snapshot.designSchema() : db.schema;
    before = verifyDesignState(existingRoot, beforeSchema);
  } catch (err) {
    return { ...base, verification: 'unavailable', verificationError: `pre-state audit failed: ${err instanceof Error ? err.message : String(err)}`, newBrokenReferences: [] };
  }

  try {
    if (raw) {
      const mutated = mutateCatalog(raw, planned.edits);
      const afterDb = new FmpDatabase(bufferSource(mutated.file));
      const after = verifyDesignState(metadataTree(afterDb.file), afterDb.schema);
      return { ...base, verification: 'mutate-catalog', before, after, newBrokenReferences: diffDesignIssues(before, after).filter((i) => i.severity === 'error') };
    }
    const overlay = cloneDesignTree(existingRoot);
    applyCatalogEditsToTree(overlay, planned.edits);
    const afterSchema = readSchemaFromTree(overlay, header);
    const after = verifyDesignState(overlay, afterSchema);
    return { ...base, verification: 'tree-overlay', before, after, newBrokenReferences: diffDesignIssues(before, after).filter((i) => i.severity === 'error') };
  } catch (err) {
    return { ...base, verification: 'unavailable', verificationError: `post-state audit failed: ${err instanceof Error ? err.message : String(err)}`, before, newBrokenReferences: [] };
  }
}
