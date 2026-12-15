// MCP tools (CLIENT-PLAN section 6). Every tool calls the same ReadOperations as the browser JSON API with the same
// ReadRequestContext, so one principal gets the same outcomes over both channels. C1a advertises read tools only:
// no mutation tools exist; design-inspection tools (inspect_calculation, inspect_script) are not advertised and
// refuse if called. Tool results carry the same envelope (apiVersion, generation, requestId, data/error).
import type { ReadOperations, ReadRequestContext } from '../client-api/read-adapter.ts';
import { invalid } from '../client-api/errors.ts';

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean; capability: 'read' | 'inspect' | 'execute' | 'mutate' };
}

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false, capability: 'read' as const };
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });
const id = { type: 'integer', minimum: 0, maximum: 999_999_999 };
const cursor = { type: 'string', maxLength: 2000 };

export const TOOLS: ToolDef[] = [
  { name: 'get_capabilities', description: 'What this server can do for the signed-in account on this file (read/inspect/execute/mutate).', inputSchema: obj({}), annotations: READ },
  { name: 'list_databases', description: 'The file this agent token is bound to.', inputSchema: obj({}), annotations: READ },
  { name: 'inspect_schema', description: 'Authorized tables, fields, occurrences and relationships with native ids (no formulas, accounts or security data).', inputSchema: obj({}), annotations: READ },
  { name: 'list_layouts', description: 'Native layouts this account may view.', inputSchema: obj({}), annotations: READ },
  { name: 'describe_layout', description: 'Render model of one native layout.', inputSchema: obj({ layoutId: id }, ['layoutId']), annotations: READ },
  { name: 'query_records', description: 'Open an ephemeral read-only view on a layout with find/sort, or page an existing view.', inputSchema: obj({ layoutId: id, find: { type: 'object' }, sort: { type: 'array' }, pageSize: { type: 'integer', minimum: 1, maximum: 1000 }, viewId: { type: 'string', maxLength: 100 }, cursor }), annotations: READ },
  { name: 'read_portal', description: 'Related rows of one portal for one parent record of a view.', inputSchema: obj({ viewId: { type: 'string', maxLength: 100 }, recordId: id, objectId: id, cursor }, ['viewId', 'recordId', 'objectId']), annotations: READ },
  { name: 'read_value_list', description: 'Entries of one value list in the context of a view.', inputSchema: obj({ viewId: { type: 'string', maxLength: 100 }, listId: id, cursor }, ['viewId', 'listId']), annotations: READ },
];

const INSPECT = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false, capability: 'inspect' as const };

/**
 * Design-inspection tools (C1b B4): advertised only to principals holding design admission; calling them always runs
 * the same admission (non-admitted principals get the uniform 403 whether or not the resource exists).
 */
export const INSPECT_TOOL_DEFS: ToolDef[] = [
  { name: 'inspect_definition', description: 'Decoded design definition and dependencies of one native object (field and calculation need tableId). Inspection only; nothing is executed.', inputSchema: obj({ kind: { type: 'string', enum: ['field', 'calculation', 'relationship', 'script', 'layout', 'value-list'] }, nativeId: id, tableId: id }, ['kind', 'nativeId']), annotations: INSPECT },
  { name: 'inspect_calculation', description: 'Formula and dependencies of one calculation field (table-qualified). Inspection only.', inputSchema: obj({ tableId: id, fieldId: id }, ['tableId', 'fieldId']), annotations: INSPECT },
  { name: 'inspect_script', description: 'Decoded steps of one script. Inspection only; scripts are never run.', inputSchema: obj({ scriptId: id }, ['scriptId']), annotations: INSPECT },
  { name: 'list_scripts', description: "The file's scripts (id, name, folder) in script order, paged by cursor. Inspection only; scripts are never run.", inputSchema: obj({ cursor: { type: 'string', maxLength: 40 } }), annotations: INSPECT },
  { name: 'evaluate_stored_calculation', description: "Evaluate an existing calculation field for one record with the field's own persisted value withheld (fidelity diagnosis). Read-only; accepts no formula text or values.", inputSchema: obj({ tableId: id, fieldId: id, recordId: id, occurrenceId: id, repetition: { type: 'integer', minimum: 1, maximum: 1000 } }, ['tableId', 'fieldId', 'recordId']), annotations: INSPECT },
];
const INSPECT_NAMES = new Set(INSPECT_TOOL_DEFS.map((t) => t.name));

const MUTATE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false, capability: 'mutate' as const };
const DESTRUCTIVE_MUTATE = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false, capability: 'mutate' as const };

/**
 * Record mutation tools (C1c / WO-2): advertised only when the signed-in principal holds native write permission
 * on a writable file. Calling them always enforces server-side write authorization via executeClientWrite.
 */
export const MUTATE_TOOL_DEFS: ToolDef[] = [
  { name: 'create_record', description: 'Create a new record natively in a base table and return the committed recordId, modId and field values.', inputSchema: obj({ tableId: id, values: { type: 'object' }, transactionId: { type: 'string', maxLength: 128 } }, ['tableId', 'values']), annotations: MUTATE },
  { name: 'update_record', description: 'Update scalar fields of an existing record natively with optimistic concurrency (expectedModId).', inputSchema: obj({ tableId: id, recordId: id, expectedModId: id, values: { type: 'object' }, transactionId: { type: 'string', maxLength: 128 } }, ['tableId', 'recordId', 'values']), annotations: MUTATE },
  { name: 'delete_record', description: 'Delete an existing record natively from a base table with optimistic concurrency (expectedModId).', inputSchema: obj({ tableId: id, recordId: id, expectedModId: id, transactionId: { type: 'string', maxLength: 128 } }, ['tableId', 'recordId']), annotations: DESTRUCTIVE_MUTATE },
];
export const MUTATE_NAMES = new Set(MUTATE_TOOL_DEFS.map((t) => t.name));

const idOrHandle = { oneOf: [id, { type: 'string', maxLength: 65 }] };

/**
 * Native design write tools (C2–C4 / WO-4): advertised ONLY to principals holding native Full Access design admission
 * on a writable database. All calls enforce server-side `designAdmission()` inside `transactDesign()` before any candidate build.
 */
export const DESIGN_WRITE_TOOL_DEFS: ToolDef[] = [
  {
    name: 'add_table',
    description: 'Create a new empty local base table (with optional initial text/number fields) natively in the .fmp12 catalog.',
    inputSchema: obj(
      {
        name: { type: 'string', maxLength: 64 },
        fields: { type: 'array' },
        handle: { type: 'string', maxLength: 64 },
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      ['name'],
    ),
    annotations: MUTATE,
  },
  {
    name: 'add_field',
    description: 'Add a new local text or number field natively to an existing base table.',
    inputSchema: obj(
      {
        tableId: idOrHandle,
        name: { type: 'string', maxLength: 64 },
        type: { type: 'string', enum: ['text', 'number'] },
        index: { type: 'string', enum: ['none', 'minimal', 'all'] },
        required: { type: 'boolean' },
        unique: { type: 'boolean' },
        alwaysValidate: { type: 'boolean' },
        strict: { type: 'boolean' },
        global: { type: 'boolean' },
        summary: { type: 'boolean' },
        repetitions: { type: 'integer' },
        autoEnter: {},
        handle: { type: 'string', maxLength: 64 },
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      ['tableId', 'name', 'type'],
    ),
    annotations: MUTATE,
  },
  {
    name: 'update_field_options',
    description: 'Update bounded validation options (required, unique, alwaysValidate) on an existing scalar field after preflighting existing rows.',
    inputSchema: obj(
      {
        tableId: idOrHandle,
        fieldId: idOrHandle,
        required: { type: 'boolean' },
        unique: { type: 'boolean' },
        alwaysValidate: { type: 'boolean' },
        strict: { type: 'boolean' },
        type: {},
        global: {},
        summary: {},
        repetitions: {},
        index: {},
        autoEnter: {},
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      ['tableId', 'fieldId'],
    ),
    annotations: MUTATE,
  },
  {
    name: 'add_table_occurrence',
    description: 'Add a local table occurrence to the native relationship graph.',
    inputSchema: obj(
      {
        name: { type: 'string', maxLength: 64 },
        tableId: idOrHandle,
        bounds: { type: 'object' },
        handle: { type: 'string', maxLength: 64 },
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      ['name', 'tableId'],
    ),
    annotations: MUTATE,
  },
  {
    name: 'add_relationship',
    description: 'Add an equality (=) relationship between two local table occurrences natively in the relationship graph.',
    inputSchema: obj(
      {
        leftOccurrenceId: idOrHandle,
        leftFieldId: idOrHandle,
        rightOccurrenceId: idOrHandle,
        rightFieldId: idOrHandle,
        operator: { type: 'string' },
        allowCreateLeft: { type: 'boolean' },
        allowCreateRight: { type: 'boolean' },
        deleteLeft: { type: 'boolean' },
        deleteRight: { type: 'boolean' },
        sortLeft: { type: 'boolean' },
        sortRight: { type: 'boolean' },
        handle: { type: 'string', maxLength: 64 },
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      ['leftOccurrenceId', 'leftFieldId', 'rightOccurrenceId', 'rightFieldId'],
    ),
    annotations: MUTATE,
  },
  {
    name: 'update_relationship',
    description: 'Update join fields and/or comparison operator of an existing relationship predicate natively.',
    inputSchema: obj(
      {
        relationshipId: idOrHandle,
        leftFieldId: idOrHandle,
        rightFieldId: idOrHandle,
        operator: { type: 'string', enum: ['=', '≠', '!=', '<', '≤', '<=', '>', '≥', '>=', '×', 'x'] },
        predicateIndex: { type: 'integer', minimum: 1, maximum: 255 },
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      ['relationshipId'],
    ),
    annotations: MUTATE,
  },
  {
    name: 'update_value_list',
    description: 'Replace the entries of an existing custom value list natively (single-line strings, inline storage).',
    inputSchema: obj(
      {
        valueListId: idOrHandle,
        values: { type: 'array', items: { type: 'string' }, minItems: 1 },
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      ['valueListId', 'values'],
    ),
    annotations: MUTATE,
  },
  {
    name: 'set_field_calculation',
    description: 'Create or update a native calculation field (all 6 result types, full FileMaker calculation compiler to k4/k5/k6, stored or unstored).',
    inputSchema: obj(
      {
        tableId: idOrHandle,
        fieldId: idOrHandle,
        name: { type: 'string', maxLength: 64 },
        resultType: { type: 'string', enum: ['text', 'number', 'date', 'time', 'timestamp', 'container'] },
        contextOccurrenceId: idOrHandle,
        formula: { type: 'string', maxLength: 30000 },
        stored: { type: 'boolean' },
        handle: { type: 'string', maxLength: 64 },
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      ['tableId', 'contextOccurrenceId', 'formula'],
    ),
    annotations: MUTATE,
  },
  {
    name: 'create_field',
    description: 'Create a native normal or summary field of any FileMaker type (text, number, date, time, timestamp, container) with optional global storage, repetitions, indexing, comment, auto-enter, validation, or summary definition.',
    inputSchema: obj(
      {
        tableId: idOrHandle,
        name: { type: 'string', maxLength: 64 },
        type: { type: 'string', enum: ['text', 'number', 'date', 'time', 'timestamp', 'container'] },
        kind: { type: 'string', enum: ['normal', 'summary'] },
        global: { type: 'boolean' },
        repetitions: { type: 'integer', minimum: 1, maximum: 32767 },
        index: { type: 'string', enum: ['none', 'minimal', 'all'] },
        comment: { type: 'string', maxLength: 255 },
        autoEnter: { type: 'object' },
        validation: { type: 'object' },
        summary: { type: 'object' },
        handle: { type: 'string', maxLength: 64 },
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      ['tableId', 'name', 'type'],
    ),
    annotations: MUTATE,
  },
  {
    name: 'update_field',
    description: 'Update an existing field natively (rename, comment, type on empty table, global, repetitions, index, auto-enter, validation, or summary options).',
    inputSchema: obj(
      {
        tableId: idOrHandle,
        fieldId: idOrHandle,
        name: { type: 'string', maxLength: 64 },
        comment: { type: 'string', maxLength: 255 },
        type: { type: 'string', enum: ['text', 'number', 'date', 'time', 'timestamp', 'container'] },
        global: { type: 'boolean' },
        repetitions: { type: 'integer', minimum: 1, maximum: 32767 },
        index: { type: 'string', enum: ['none', 'minimal', 'all'] },
        autoEnter: {},
        validation: {},
        summary: { type: 'object' },
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      ['tableId', 'fieldId'],
    ),
    annotations: MUTATE,
  },
  {
    name: 'delete_field',
    description: 'Delete a field from a base table natively (refuses if referenced unless force=true).',
    inputSchema: obj(
      {
        tableId: idOrHandle,
        fieldId: idOrHandle,
        force: { type: 'boolean' },
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      ['tableId', 'fieldId'],
    ),
    annotations: DESTRUCTIVE_MUTATE,
  },
  {
    name: 'rename_table',
    description: 'Rename an existing base table natively.',
    inputSchema: obj(
      {
        tableId: idOrHandle,
        name: { type: 'string', maxLength: 64 },
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      ['tableId', 'name'],
    ),
    annotations: MUTATE,
  },
  {
    name: 'delete_table',
    description: 'Delete a base table natively (refuses if table occurrences reference it unless force=true).',
    inputSchema: obj(
      {
        tableId: idOrHandle,
        force: { type: 'boolean' },
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      ['tableId'],
    ),
    annotations: DESTRUCTIVE_MUTATE,
  },
  {
    name: 'update_table_occurrence',
    description: 'Rename a table occurrence and/or update its relationship graph geometry and color.',
    inputSchema: obj(
      {
        occurrenceId: idOrHandle,
        name: { type: 'string', maxLength: 64 },
        x: { type: 'number' },
        y: { type: 'number' },
        width: { type: 'number' },
        height: { type: 'number' },
        color: { type: 'string', maxLength: 16 },
        collapsed: { type: 'boolean' },
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      ['occurrenceId'],
    ),
    annotations: MUTATE,
  },
  {
    name: 'delete_table_occurrence',
    description: 'Delete a table occurrence from the relationship graph natively (refuses if referenced unless force=true).',
    inputSchema: obj(
      {
        occurrenceId: idOrHandle,
        force: { type: 'boolean' },
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      ['occurrenceId'],
    ),
    annotations: DESTRUCTIVE_MUTATE,
  },
  {
    name: 'update_relationship_options',
    description: 'Update allow-create and cascade-delete relationship flags natively.',
    inputSchema: obj(
      {
        relationshipId: idOrHandle,
        leftAllowCreate: { type: 'boolean' },
        rightAllowCreate: { type: 'boolean' },
        leftCascadeDelete: { type: 'boolean' },
        rightCascadeDelete: { type: 'boolean' },
        leftSort: { type: 'array' },
        rightSort: { type: 'array' },
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      ['relationshipId'],
    ),
    annotations: MUTATE,
  },
  {
    name: 'delete_relationship',
    description: 'Delete a relationship natively and update table occurrence adjacency and reachability.',
    inputSchema: obj(
      {
        relationshipId: idOrHandle,
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      ['relationshipId'],
    ),
    annotations: DESTRUCTIVE_MUTATE,
  },
  {
    name: 'upsert_value_list',
    description: 'Create or update a custom (inline or long >228B), field-based, or external value list natively.',
    inputSchema: obj(
      {
        valueListId: idOrHandle,
        handle: { type: 'string', maxLength: 64 },
        name: { type: 'string', maxLength: 64 },
        kind: { type: 'string', enum: ['custom', 'field', 'external'] },
        values: { type: 'array', items: { type: 'string' } },
        primaryOccurrenceId: idOrHandle,
        primaryFieldId: idOrHandle,
        secondaryOccurrenceId: idOrHandle,
        secondaryFieldId: idOrHandle,
        showOnlySecond: { type: 'boolean' },
        sortBy: { type: 'string', enum: ['first', 'second'] },
        relatedOnlyFromOccurrenceId: idOrHandle,
        includeAllValues: { type: 'boolean' },
        dataSourceId: idOrHandle,
        externalValueListId: { type: 'integer', minimum: 1 },
        externalValueListName: { type: 'string', maxLength: 255 },
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      [],
    ),
    annotations: MUTATE,
  },
  {
    name: 'delete_value_list',
    description: 'Delete a value list natively.',
    inputSchema: obj(
      {
        valueListId: idOrHandle,
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      ['valueListId'],
    ),
    annotations: DESTRUCTIVE_MUTATE,
  },
  {
    name: 'upsert_script',
    description: 'Create a native FileMaker script using supported straight-line steps (set_field, commit_records, go_to_layout, show_custom_dialog, exit_script; 1..9 steps).',
    inputSchema: obj(
      {
        scriptId: idOrHandle,
        name: { type: 'string', maxLength: 64 },
        steps: { type: 'array' },
        handle: { type: 'string', maxLength: 64 },
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      ['name', 'steps'],
    ),
    annotations: MUTATE,
  },
  {
    name: 'upsert_layout_object',
    description: 'Append a field object (local or related occurrence) or a Perform Script button object to an existing native layout blob 7 (inline or chunked) while preserving all existing objects, styles, and parts.',
    inputSchema: obj(
      {
        layoutId: idOrHandle,
        kind: { type: 'string', enum: ['field', 'button'] },
        name: { type: 'string', maxLength: 64 },
        bounds: obj(
          {
            top: { type: 'number' },
            left: { type: 'number' },
            bottom: { type: 'number' },
            right: { type: 'number' },
          },
          ['top', 'left', 'bottom', 'right'],
        ),
        occurrenceId: idOrHandle,
        fieldId: idOrHandle,
        label: { type: 'string', maxLength: 128 },
        scriptId: idOrHandle,
        scriptParameterFormula: { type: 'string', maxLength: 2000 },
        handle: { type: 'string', maxLength: 64 },
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      ['layoutId', 'kind', 'bounds'],
    ),
    annotations: MUTATE,
  },
  {
    name: 'update_layout_object',
    description: 'Update an existing layout object natively (bounds, name, label, Perform Script scriptId and/or scriptParameterFormula) while preserving all untouched layout bytes.',
    inputSchema: obj(
      {
        layoutId: idOrHandle,
        objectId: idOrHandle,
        name: { type: 'string', maxLength: 64 },
        bounds: obj(
          {
            top: { type: 'number' },
            left: { type: 'number' },
            bottom: { type: 'number' },
            right: { type: 'number' },
          },
          ['top', 'left', 'bottom', 'right'],
        ),
        label: { type: 'string', maxLength: 200 },
        scriptId: idOrHandle,
        scriptParameterFormula: { type: 'string', maxLength: 2000 },
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      ['layoutId', 'objectId'],
    ),
    annotations: MUTATE,
  },
  {
    name: 'delete_layout_object',
    description: 'Remove a top-level non-container layout object (z-order, protobuf definition, name/field-ref indexes, and companion subtree) from an existing native layout.',
    inputSchema: obj(
      {
        layoutId: idOrHandle,
        objectId: idOrHandle,
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      ['layoutId', 'objectId'],
    ),
    annotations: DESTRUCTIVE_MUTATE,
  },
  {
    name: 'apply_design_transaction',
    description: 'Apply multiple native design operations atomically in a single generation with transaction-local $handle references.',
    inputSchema: obj(
      {
        operations: { type: 'array' },
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      ['operations'],
    ),
    annotations: MUTATE,
  },
];
export const DESIGN_WRITE_NAMES = new Set(DESIGN_WRITE_TOOL_DEFS.map((t) => t.name));

const int = (v: unknown, what: string) => {
  if (!Number.isInteger(v) || (v as number) < 0) throw invalid(`${what} must be a native numeric id`);
  return v as number;
};
const str = (v: unknown, what: string, optional = false) => {
  if (v === undefined && optional) return undefined;
  if (typeof v !== 'string' || !v || v.length > 2000) throw invalid(`${what} must be a string`);
  return v;
};

export async function callTool(ops: ReadOperations, ctx: ReadRequestContext, binding: { dbId: string; database: string; generation: number }, name: string, args: Record<string, unknown>): Promise<unknown> {
  if (name === 'evaluate_stored_calculation') return ops.evaluateWithheld(ctx, args);
  if (name === 'list_scripts') {
    const extra = Object.keys(args).filter((k) => k !== 'cursor');
    if (extra.length) return ops.listScripts(ctx, '\u0000invalid');
    return ops.listScripts(ctx, args.cursor === undefined ? undefined : String(args.cursor));
  }
  if (INSPECT_NAMES.has(name)) {
    const def = INSPECT_TOOL_DEFS.find((t) => t.name === name)!;
    const allowedArgs = Object.keys((def.inputSchema.properties as Record<string, unknown>) ?? {});
    // Admission first (inside ops.inspect); argument shape problems surface only after it.
    const ref = name === 'inspect_calculation' ? { kind: 'calculation', nativeId: args.fieldId, tableId: args.tableId }
      : name === 'inspect_script' ? { kind: 'script', nativeId: args.scriptId }
      : { kind: String(args.kind ?? ''), nativeId: args.nativeId, ...(args.tableId !== undefined ? { tableId: args.tableId } : {}) };
    if (Object.keys(args).some((k) => !allowedArgs.includes(k))) return ops.inspect(ctx, { kind: '', nativeId: undefined });
    return ops.inspect(ctx, ref);
  }
  const known = TOOLS.find((t) => t.name === name);
  if (!known) throw invalid(`unknown tool ${name}`);
  const allowed = Object.keys((known.inputSchema.properties as Record<string, unknown>) ?? {});
  for (const k of Object.keys(args)) if (!allowed.includes(k)) throw invalid(`unexpected argument ${k}`);
  switch (name) {
    case 'get_capabilities': return ops.capabilities(ctx);
    case 'list_databases': return [{ id: binding.dbId, name: binding.database, generation: binding.generation }];
    case 'inspect_schema': return ops.catalog(ctx);
    case 'list_layouts': return ops.layouts(ctx);
    case 'describe_layout': return ops.describeLayout(ctx, int(args.layoutId, 'layoutId'));
    case 'query_records': {
      const viewId = str(args.viewId, 'viewId', true);
      if (viewId) return ops.records(ctx, viewId, str(args.cursor, 'cursor', true));
      return ops.openView(ctx, { layoutId: int(args.layoutId, 'layoutId'), find: args.find, sort: args.sort, pageSize: args.pageSize });
    }
    case 'read_portal': return ops.portal(ctx, str(args.viewId, 'viewId')!, int(args.recordId, 'recordId'), int(args.objectId, 'objectId'), str(args.cursor, 'cursor', true));
    case 'read_value_list': return ops.valueList(ctx, str(args.viewId, 'viewId')!, int(args.listId, 'listId'), str(args.cursor, 'cursor', true));
  }
  throw invalid(`unknown tool ${name}`);
}
