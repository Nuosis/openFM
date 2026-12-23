// MCP tools (CLIENT-PLAN section 6). Every tool calls the same ReadOperations as the browser JSON API with the same
// ReadRequestContext, so one principal gets the same outcomes over both channels. C1a advertises read tools only:
// no mutation tools exist; design-inspection tools (inspect_calculation, inspect_script) are not advertised and
// refuse if called. Tool results carry the same envelope (apiVersion, generation, requestId, data/error).
import type { ReadOperations, ReadRequestContext } from '../client-api/read-adapter.ts';
import { invalid } from '../client-api/errors.ts';
import {
  BEST_PRACTICES_TOOL_DEF,
  BEST_PRACTICES_TOOL_NAME,
  getBestPracticesTopic,
  UnknownBestPracticesTopicError,
} from './best-practices.ts';
import {
  DEVELOPMENT_PROCESS_TOOL_DEF,
  DEVELOPMENT_PROCESS_TOOL_NAME,
  getDevelopmentProcessTopic,
  UnknownDevelopmentProcessTopicError,
} from './development-process.ts';
import { SOLUTION_DDR_DOMAINS } from '../read/solution-ddr.ts';
import { ANALYSIS_SCOPES } from '../read/solution-analysis.ts';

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
  { name: 'read_container', description: 'Read binary content (as base64 + filename/mime/size) of a container field cell natively from a local or remote FMS file.', inputSchema: obj({ tableId: id, recordId: id, fieldId: id, repetition: { type: 'integer', minimum: 1, maximum: 1000 } }, ['tableId', 'recordId', 'fieldId']), annotations: READ },
  BEST_PRACTICES_TOOL_DEF,
  DEVELOPMENT_PROCESS_TOOL_DEF,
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
  { name: 'upload_container', description: 'Upload, replace (via base64 + filename + mime), or clear (clear=true) a container field cell natively on a local or remote FMS file.', inputSchema: obj({ tableId: id, recordId: id, fieldId: id, repetition: { type: 'integer', minimum: 1, maximum: 1000 }, layoutId: id, filename: { type: 'string', maxLength: 255 }, mime: { type: 'string', maxLength: 128 }, base64: { type: 'string', maxLength: 12_000_000 }, clear: { type: 'boolean' } }, ['tableId', 'recordId', 'fieldId']), annotations: MUTATE },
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
    description: 'Create or replace a native FileMaker script covering all 216 official FileMaker Pro script steps (Tier-A + Tier-B including control flow with jump-linking, transactions, sorting, import/export, PDF/Excel/JSONL/file I/O, Data API/SQL/URL/Web Viewer JS, UI/menus, accounts, AVPlayer/NFC/mobile, AI/RAG/ML steps, and raw_step; up to 10,000 steps; full calc compiler + >228B formulas + Unicode).',
    inputSchema: obj(
      {
        scriptId: idOrHandle,
        name: { type: 'string', maxLength: 100 },
        contextOccurrenceId: idOrHandle,
        grantFullAccess: { type: 'boolean' },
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
    name: 'patch_script_steps',
    description: 'Losslessly patch an existing script (insert, replace, delete, or enable/disable individual steps) while preserving all untouched step instance IDs and raw step bytes.',
    inputSchema: obj(
      {
        scriptId: idOrHandle,
        contextOccurrenceId: idOrHandle,
        patches: { type: 'array' },
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      ['scriptId', 'patches'],
    ),
    annotations: MUTATE,
  },
  {
    name: 'delete_script',
    description: 'Delete an existing native script and recompute the script catalog integrity digest.',
    inputSchema: obj(
      {
        scriptId: idOrHandle,
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      ['scriptId'],
    ),
    annotations: DESTRUCTIVE_MUTATE,
  },
  {
    name: 'organize_scripts',
    description: 'Rename scripts, toggle grantFullAccess, create script folders, and/or reorder the script display list natively.',
    inputSchema: obj(
      {
        rename: { type: 'object' },
        setGrantFullAccess: { type: 'object' },
        createFolder: { type: 'object' },
        reorder: { type: 'array' },
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      [],
    ),
    annotations: MUTATE,
  },
  {
    name: 'upsert_layout_object',
    description: 'Add a layout object (field, button, text, graphic, group, shape, web-viewer, chart, portal, tab/slide control, popover-button, button-bar) with full control styles, value lists, nesting, behaviors, hide-when, hide-when-printing, locking, sliding, conditional formatting, triggers, anchoring, and CSS.',
    inputSchema: obj(
      {
        layoutId: idOrHandle,
        kind: {
          type: 'string',
          enum: [
            'field',
            'button',
            'text',
            'graphic',
            'group',
            'rectangle',
            'rounded-rectangle',
            'oval',
            'line',
            'web-viewer',
            'chart',
            'portal',
            'tab-control',
            'slide-control',
            'popover-button',
            'button-bar',
          ],
        },
        name: { type: 'string', maxLength: 128 },
        bounds: obj(
          {
            top: { type: 'number' },
            left: { type: 'number' },
            bottom: { type: 'number' },
            right: { type: 'number' },
          },
          ['top', 'left', 'bottom', 'right'],
        ),
        parentObjectId: idOrHandle,
        panelIndex: { type: 'integer', minimum: 0 },
        occurrenceId: idOrHandle,
        fieldId: idOrHandle,
        imageId: { type: 'integer', minimum: 1 },
        label: { type: 'string', maxLength: 30000 },
        text: { type: 'string', maxLength: 30000 },
        scriptId: idOrHandle,
        scriptParameterFormula: { type: 'string', maxLength: 30000 },
        urlFormula: { type: 'string', maxLength: 30000 },
        allowInteraction: { type: 'boolean' },
        showProgress: { type: 'boolean' },
        showStatus: { type: 'boolean' },
        autoEncode: { type: 'boolean' },
        chartType: { type: 'string', enum: ['column', 'stacked-column', 'bar', 'stacked-bar', 'line', 'area', 'pie', 'scatter', 'bubble'] },
        dataSource: { type: 'string', enum: ['found-set', 'delimited', 'record', 'related'] },
        relatedOccurrenceId: idOrHandle,
        summarized: { type: 'boolean' },
        titleFormula: { type: 'string', maxLength: 30000 },
        xAxisTitleFormula: { type: 'string', maxLength: 30000 },
        yAxisTitleFormula: { type: 'string', maxLength: 30000 },
        xFormula: { type: 'string', maxLength: 30000 },
        series: { type: 'array' },
        rows: { type: 'integer', minimum: 1 },
        scrollBar: { type: 'string', enum: ['always', 'whenScrolling', 'never'] },
        allowDelete: { type: 'boolean' },
        alternateRowState: { type: 'boolean' },
        activeRowState: { type: 'boolean' },
        filterFormula: { type: 'string', maxLength: 30000 },
        sort: { type: 'array' },
        children: { type: 'array' },
        panels: { type: 'array' },
        tabHeight: { type: 'number' },
        popoverTitle: { type: 'string', maxLength: 255 },
        popoverBounds: { type: 'object' },
        popoverChildren: { type: 'array' },
        segments: { type: 'array' },
        display: { type: 'string', enum: ['edit', 'dropdown', 'popup', 'checkbox', 'radio', 'calendar'] },
        valueListId: {},
        behavior: { type: 'object' },
        placeholderFormula: {},
        tooltipFormula: {},
        hideWhenFormula: {},
        hideInFindMode: { type: 'boolean' },
        hideWhenPrinting: { type: 'boolean' },
        locked: { type: 'boolean' },
        sliding: { type: 'object' },
        conditionalFormatting: {},
        scriptTriggers: { type: 'object' },
        anchors: { type: 'object' },
        styleName: {},
        localCss: { type: 'object' },
        zOrder: {},
        tabOrder: {},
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
    description: 'Update an existing layout object natively (bounds, name, label/text, imageId, script/param, web-viewer URL/options, portal rows/scroll/filter/sort, popover title, display/value list/behavior, placeholder/tooltip, hide-when, hide-when-printing, locked, sliding, conditional formatting, triggers, anchors, style/CSS, zOrder, tabOrder).',
    inputSchema: obj(
      {
        layoutId: idOrHandle,
        objectId: idOrHandle,
        name: { type: 'string', maxLength: 128 },
        bounds: obj(
          {
            top: { type: 'number' },
            left: { type: 'number' },
            bottom: { type: 'number' },
            right: { type: 'number' },
          },
          ['top', 'left', 'bottom', 'right'],
        ),
        label: { type: 'string', maxLength: 30000 },
        text: { type: 'string', maxLength: 30000 },
        imageId: { type: 'integer', minimum: 1 },
        scriptId: idOrHandle,
        scriptParameterFormula: { type: 'string', maxLength: 30000 },
        urlFormula: { type: 'string', maxLength: 30000 },
        allowInteraction: { type: 'boolean' },
        showProgress: { type: 'boolean' },
        showStatus: { type: 'boolean' },
        autoEncode: { type: 'boolean' },
        chartType: { type: 'string', enum: ['column', 'stacked-column', 'bar', 'stacked-bar', 'line', 'area', 'pie', 'scatter', 'bubble'] },
        dataSource: { type: 'string', enum: ['found-set', 'delimited', 'record', 'related'] },
        relatedOccurrenceId: idOrHandle,
        summarized: { type: 'boolean' },
        titleFormula: { type: 'string', maxLength: 30000 },
        xAxisTitleFormula: { type: 'string', maxLength: 30000 },
        yAxisTitleFormula: { type: 'string', maxLength: 30000 },
        xFormula: { type: 'string', maxLength: 30000 },
        series: { type: 'array' },
        rows: { type: 'integer', minimum: 1 },
        scrollBar: { type: 'string', enum: ['always', 'whenScrolling', 'never'] },
        allowDelete: { type: 'boolean' },
        alternateRowState: { type: 'boolean' },
        activeRowState: { type: 'boolean' },
        filterFormula: {},
        sort: {},
        popoverTitle: {},
        display: { type: 'string', enum: ['edit', 'dropdown', 'popup', 'checkbox', 'radio', 'calendar'] },
        valueListId: {},
        behavior: { type: 'object' },
        placeholderFormula: {},
        tooltipFormula: {},
        hideWhenFormula: {},
        hideInFindMode: { type: 'boolean' },
        hideWhenPrinting: { type: 'boolean' },
        locked: { type: 'boolean' },
        sliding: { type: 'object' },
        conditionalFormatting: {},
        scriptTriggers: { type: 'object' },
        anchors: { type: 'object' },
        styleName: {},
        localCss: { type: 'object' },
        zOrder: {},
        tabOrder: {},
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      ['layoutId', 'objectId'],
    ),
    annotations: MUTATE,
  },
  {
    name: 'delete_layout_object',
    description: 'Remove a layout object (top-level or nested; pass recursive=true to delete containers and all descendants) from an existing native layout.',
    inputSchema: obj(
      {
        layoutId: idOrHandle,
        objectId: idOrHandle,
        recursive: { type: 'boolean' },
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      ['layoutId', 'objectId'],
    ),
    annotations: DESTRUCTIVE_MUTATE,
  },
  {
    name: 'upsert_layout',
    description: 'Create, duplicate, or update a native layout (name, base table occurrence, theme, width, views, parts, layout script triggers).',
    inputSchema: obj(
      {
        layoutId: idOrHandle,
        sourceLayoutId: idOrHandle,
        name: { type: 'string', maxLength: 100 },
        occurrenceId: idOrHandle,
        themeId: idOrHandle,
        width: { type: 'integer', minimum: 1, maximum: 32000 },
        views: { type: 'object' },
        parts: { type: 'array' },
        scriptTriggers: { type: 'object' },
        handle: { type: 'string', maxLength: 64 },
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      [],
    ),
    annotations: MUTATE,
  },
  {
    name: 'delete_layout',
    description: 'Delete a native layout (refuses deleting the last remaining regular layout).',
    inputSchema: obj(
      {
        layoutId: idOrHandle,
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      ['layoutId'],
    ),
    annotations: DESTRUCTIVE_MUTATE,
  },
  {
    name: 'reorder_layouts',
    description: 'Reorder the layout display list and/or create layout folders natively.',
    inputSchema: obj(
      {
        order: { type: 'array' },
        createFolder: { type: 'object' },
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      ['order'],
    ),
    annotations: MUTATE,
  },
  {
    name: 'update_layout_parts',
    description: 'Replace the layout parts (header, body, sub-summary, footer, navigation, grand summary) and recompute part object lists natively.',
    inputSchema: obj(
      {
        layoutId: idOrHandle,
        parts: { type: 'array' },
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      ['layoutId', 'parts'],
    ),
    annotations: MUTATE,
  },
  {
    name: 'update_theme_style',
    description: 'Add or update a named CSS style rule inside a native FileMaker theme.',
    inputSchema: obj(
      {
        themeId: idOrHandle,
        styleName: { type: 'string', maxLength: 128 },
        element: {},
        css: { type: 'object' },
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      ['themeId', 'styleName', 'element', 'css'],
    ),
    annotations: MUTATE,
  },
  {
    name: 'set_field_auto_enter_calc',
    description: 'Set or clear a field auto-enter calculation natively (supports full calc compiler, doNotReplaceExisting, prohibitModification).',
    inputSchema: obj(
      {
        tableId: idOrHandle,
        fieldId: idOrHandle,
        contextOccurrenceId: idOrHandle,
        formula: {},
        doNotReplaceExisting: { type: 'boolean' },
        prohibitModification: { type: 'boolean' },
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      ['tableId', 'fieldId', 'formula'],
    ),
    annotations: MUTATE,
  },
  {
    name: 'set_field_lookup',
    description: 'Set or clear a field lookup definition natively.',
    inputSchema: obj(
      {
        tableId: idOrHandle,
        fieldId: idOrHandle,
        lookup: {},
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      ['tableId', 'fieldId', 'lookup'],
    ),
    annotations: MUTATE,
  },
  {
    name: 'set_field_validation_calc',
    description: 'Set or clear validation-by-calculation and/or calculated custom validation message on a field natively.',
    inputSchema: obj(
      {
        tableId: idOrHandle,
        fieldId: idOrHandle,
        contextOccurrenceId: idOrHandle,
        formula: {},
        messageFormula: {},
        alwaysValidate: { type: 'boolean' },
        allowOverride: { type: 'boolean' },
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      ['tableId', 'fieldId'],
    ),
    annotations: MUTATE,
  },
  {
    name: 'set_relationship_sort',
    description: 'Configure or clear sort fields on one side of a relationship natively.',
    inputSchema: obj(
      {
        relationshipId: idOrHandle,
        side: { type: 'string', enum: ['left', 'right'] },
        sort: { type: 'array' },
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      ['relationshipId', 'side', 'sort'],
    ),
    annotations: MUTATE,
  },
  {
    name: 'upsert_custom_function',
    description: 'Create or update a native custom function (parameters, recursive self-calls, full calc compiler).',
    inputSchema: obj(
      {
        customFunctionId: idOrHandle,
        name: { type: 'string', maxLength: 100 },
        parameters: { type: 'array', items: { type: 'string' } },
        formula: { type: 'string', maxLength: 30000 },
        availableToAllAccounts: { type: 'boolean' },
        handle: { type: 'string', maxLength: 64 },
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      [],
    ),
    annotations: MUTATE,
  },
  {
    name: 'delete_custom_function',
    description: 'Delete a native custom function.',
    inputSchema: obj(
      {
        customFunctionId: idOrHandle,
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      ['customFunctionId'],
    ),
    annotations: DESTRUCTIVE_MUTATE,
  },
  {
    name: 'update_file_options',
    description: 'Update File Options natively (onFirstWindowOpenScriptId, onLastWindowCloseScriptId, openLayoutId; pass null to clear).',
    inputSchema: obj(
      {
        onFirstWindowOpenScriptId: {},
        onLastWindowCloseScriptId: {},
        openLayoutId: {},
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      [],
    ),
    annotations: MUTATE,
  },
  {
    name: 'upsert_data_source',
    description: 'Create or update an External Data Source (file/fmnet paths) natively.',
    inputSchema: obj(
      {
        dataSourceId: idOrHandle,
        name: { type: 'string', maxLength: 100 },
        paths: { type: 'array', items: { type: 'string' } },
        handle: { type: 'string', maxLength: 64 },
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      [],
    ),
    annotations: MUTATE,
  },
  {
    name: 'delete_data_source',
    description: 'Delete an External Data Source natively (refuses if referenced by a table occurrence).',
    inputSchema: obj(
      {
        dataSourceId: idOrHandle,
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      ['dataSourceId'],
    ),
    annotations: DESTRUCTIVE_MUTATE,
  },
  {
    name: 'upsert_container_directory',
    description: 'Create or update a managed container base directory natively.',
    inputSchema: obj(
      {
        directoryId: { type: 'integer', minimum: 0 },
        path: { type: 'string', maxLength: 255 },
        handle: { type: 'string', maxLength: 64 },
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      ['path'],
    ),
    annotations: MUTATE,
  },
  {
    name: 'delete_container_directory',
    description: 'Delete a managed container base directory natively.',
    inputSchema: obj(
      {
        directoryId: { type: 'integer', minimum: 0 },
        force: { type: 'boolean' },
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      ['directoryId'],
    ),
    annotations: DESTRUCTIVE_MUTATE,
  },
  {
    name: 'upsert_custom_menu',
    description: 'Create or update a Custom Menu natively (commands, submenus, separators, title/installWhen/parameter formulas, script overrides, shortcuts).',
    inputSchema: obj(
      {
        menuId: idOrHandle,
        name: { type: 'string', maxLength: 100 },
        basedOn: { type: 'integer' },
        comment: { type: 'string', maxLength: 255 },
        installWhenFormula: {},
        items: { type: 'array' },
        handle: { type: 'string', maxLength: 64 },
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      [],
    ),
    annotations: MUTATE,
  },
  {
    name: 'delete_custom_menu',
    description: 'Delete a Custom Menu natively (refuses if referenced by a menu set or submenu unless force=true).',
    inputSchema: obj(
      {
        menuId: idOrHandle,
        force: { type: 'boolean' },
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      ['menuId'],
    ),
    annotations: DESTRUCTIVE_MUTATE,
  },
  {
    name: 'upsert_custom_menu_set',
    description: 'Create or update a Custom Menu Set natively.',
    inputSchema: obj(
      {
        menuSetId: idOrHandle,
        name: { type: 'string', maxLength: 100 },
        comment: { type: 'string', maxLength: 255 },
        menuIds: { type: 'array' },
        handle: { type: 'string', maxLength: 64 },
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      [],
    ),
    annotations: MUTATE,
  },
  {
    name: 'delete_custom_menu_set',
    description: 'Delete a Custom Menu Set natively (refuses deleting standard set 1 or current default set).',
    inputSchema: obj(
      {
        menuSetId: idOrHandle,
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      ['menuSetId'],
    ),
    annotations: DESTRUCTIVE_MUTATE,
  },
  {
    name: 'set_default_menu_set',
    description: 'Set the default Custom Menu Set for the file natively.',
    inputSchema: obj(
      {
        menuSetId: idOrHandle,
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      ['menuSetId'],
    ),
    annotations: MUTATE,
  },
  {
    name: 'upsert_account',
    description: 'Create or update a FileMaker or external security account natively (PBKDF2-HMAC-SHA1 verifier, privilege set assignment, active toggle, description, verified MD5 CRC; refuses locking out the last active Full Access account).',
    inputSchema: obj(
      {
        accountId: idOrHandle,
        handle: { type: 'string', maxLength: 64 },
        name: { type: 'string', maxLength: 100 },
        type: { type: 'string', enum: ['filemaker', 'external'] },
        password: { type: 'string', maxLength: 255 },
        privilegeSetId: idOrHandle,
        active: { type: 'boolean' },
        description: { type: 'string', maxLength: 255 },
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      [],
    ),
    annotations: MUTATE,
  },
  {
    name: 'delete_account',
    description: 'Delete a security account natively (refuses deleting built-in [Guest] or the last active Full Access account).',
    inputSchema: obj(
      {
        accountId: idOrHandle,
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      ['accountId'],
    ),
    annotations: DESTRUCTIVE_MUTATE,
  },
  {
    name: 'upsert_privilege_set',
    description: 'Create or update a security privilege set natively (file-level or custom per-table/RLA/per-field record access, layout/script/value-list design access, printing/export/password/idle flags, verified MD5 CRC & M_DBCrcIndex; refuses modifying built-in [Full Access]).',
    inputSchema: obj(
      {
        privilegeSetId: idOrHandle,
        handle: { type: 'string', maxLength: 64 },
        name: { type: 'string', maxLength: 100 },
        comment: { type: 'string', maxLength: 255 },
        records: {},
        layouts: { type: 'string', enum: ['modifiable', 'viewOnly', 'none'] },
        scripts: { type: 'string', enum: ['modifiable', 'viewOnly', 'none'] },
        valueLists: { type: 'string', enum: ['modifiable', 'viewOnly', 'none'] },
        printing: { type: 'boolean' },
        exporting: { type: 'boolean' },
        allowModifyPassword: { type: 'boolean' },
        idleDisconnect: { type: 'boolean' },
        menus: { type: 'string', enum: ['all', 'editingOnly', 'minimum'] },
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      [],
    ),
    annotations: MUTATE,
  },
  {
    name: 'delete_privilege_set',
    description: 'Delete a security privilege set natively (refuses built-in [Full Access] and in-use sets unless force=true).',
    inputSchema: obj(
      {
        privilegeSetId: idOrHandle,
        force: { type: 'boolean' },
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      ['privilegeSetId'],
    ),
    annotations: DESTRUCTIVE_MUTATE,
  },
  {
    name: 'upsert_extended_privilege',
    description: 'Create or update an extended privilege (e.g. fmapp, fmodata, fmrest, fmwebdirect, custom) and its enabled privilege set list natively with verified MD5 CRC.',
    inputSchema: obj(
      {
        extendedPrivilegeId: idOrHandle,
        handle: { type: 'string', maxLength: 64 },
        keyword: { type: 'string', maxLength: 100 },
        description: { type: 'string', maxLength: 255 },
        privilegeSetIds: { type: 'array' },
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      [],
    ),
    annotations: MUTATE,
  },
  {
    name: 'delete_extended_privilege',
    description: 'Delete an extended privilege natively.',
    inputSchema: obj(
      {
        extendedPrivilegeId: idOrHandle,
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      ['extendedPrivilegeId'],
    ),
    annotations: DESTRUCTIVE_MUTATE,
  },
  {
    name: 'apply_design_transaction',
    description: 'Apply multiple native design operations in a single generation with transaction-local $handle references (pass dryRun=true to preview without mutating; remote FMS writes automatically run compensating rollback on mid-flight failure).',
    inputSchema: obj(
      {
        operations: { type: 'array' },
        dryRun: { type: 'boolean' },
        expectedGeneration: id,
        transactionId: { type: 'string', maxLength: 128 },
      },
      ['operations'],
    ),
    annotations: MUTATE,
  },
];
export const DESIGN_WRITE_NAMES = new Set(DESIGN_WRITE_TOOL_DEFS.map((t) => t.name));

export const DESIGN_VERIFY_TOOL_DEFS: ToolDef[] = [
  {
    name: 'verify_design_state',
    description: 'Audit every domain of the database (fields, calcs, TOs, relationships, scripts, layouts, value lists, custom functions, file options, menus, security) for broken/missing references and integrity warnings without mutating anything.',
    inputSchema: obj({}, []),
    annotations: READ,
  },
  {
    name: 'preview_design_transaction',
    description: 'Dry-run a design transaction without mutating the file or remote FMS, returning resolved handles, wire plan summary, and any newly introduced broken references.',
    inputSchema: obj(
      {
        operations: { type: 'array' },
        expectedGeneration: id,
      },
      ['operations'],
    ),
    annotations: READ,
  },
  {
    name: 'export_solution_ddr',
    description: 'Export a complete, deterministic DDR-equivalent JSON model of the live FileMaker solution (schema, relationship graph, scripts, layouts, value lists, custom functions, file options, data sources, container dirs, custom menus/sets, themes, and credential-redacted security). Filter with domains/flags for large solutions. Full Access only.',
    inputSchema: obj(
      {
        domains: { type: 'array', items: { type: 'string', enum: [...SOLUTION_DDR_DOMAINS] } },
        includeLayoutObjects: { type: 'boolean' },
        includeScriptSteps: { type: 'boolean' },
      },
      [],
    ),
    annotations: INSPECT,
  },
  {
    name: 'analyze_solution',
    description: 'Run fm2web-equivalent 10-pass solution analysis (schema, script call graph, script semantics, script data access, layouts, feature flows, security, workflow candidates, business features, migration risk + Anchor-Buoy audit + verifyDesignState) directly on the live FileMaker file without a DDR XML export. Full Access only.',
    inputSchema: obj(
      {
        scopes: { type: 'array', items: { type: 'string', enum: [...ANALYSIS_SCOPES] } },
      },
      [],
    ),
    annotations: INSPECT,
  },
];
export const DESIGN_VERIFY_NAMES = new Set(DESIGN_VERIFY_TOOL_DEFS.map((t) => t.name));

export const REMOTE_RUNTIME_TOOL_DEFS: ToolDef[] = [
  {
    name: 'run_script',
    description: 'Execute a FileMaker script on a live hosted FileMaker Server file via the Data API (requires fmrest extended privilege).',
    inputSchema: obj(
      {
        layout: { type: 'string', maxLength: 255 },
        script: { type: 'string', maxLength: 255 },
        scriptParam: { type: 'string', maxLength: 30000 },
      },
      ['layout', 'script'],
    ),
    annotations: MUTATE,
  },
  {
    name: 'remote_create_record',
    description: 'Create a record on a live hosted FileMaker Server file via Data API (layout + fieldData) or OData v4 (table + values).',
    inputSchema: obj(
      {
        layout: { type: 'string', maxLength: 255 },
        fieldData: { type: 'object' },
        portalData: { type: 'object' },
        script: { type: 'string', maxLength: 255 },
        scriptParam: { type: 'string', maxLength: 30000 },
        table: { type: 'string', maxLength: 255 },
        values: { type: 'object' },
      },
      [],
    ),
    annotations: MUTATE,
  },
  {
    name: 'remote_update_record',
    description: 'Update a record on a live hosted FileMaker Server file via Data API (layout + recordId + fieldData) or OData v4 (table + key + values).',
    inputSchema: obj(
      {
        layout: { type: 'string', maxLength: 255 },
        recordId: {},
        modId: {},
        fieldData: { type: 'object' },
        portalData: { type: 'object' },
        script: { type: 'string', maxLength: 255 },
        scriptParam: { type: 'string', maxLength: 30000 },
        table: { type: 'string', maxLength: 255 },
        key: {},
        values: { type: 'object' },
      },
      [],
    ),
    annotations: MUTATE,
  },
  {
    name: 'remote_delete_record',
    description: 'Delete a record on a live hosted FileMaker Server file via Data API (layout + recordId) or OData v4 (table + key).',
    inputSchema: obj(
      {
        layout: { type: 'string', maxLength: 255 },
        recordId: {},
        script: { type: 'string', maxLength: 255 },
        scriptParam: { type: 'string', maxLength: 30000 },
        table: { type: 'string', maxLength: 255 },
        key: {},
      },
      [],
    ),
    annotations: DESTRUCTIVE_MUTATE,
  },
];
export const REMOTE_RUNTIME_NAMES = new Set(REMOTE_RUNTIME_TOOL_DEFS.map((t) => t.name));

const winIdProp = { type: 'string', maxLength: 80, description: 'Optional attached browser windowId from ui_list_windows (omit or pass "headless" for server-side headless navigation).' };

export const UI_NAV_TOOL_DEFS: ToolDef[] = [
  {
    name: 'ui_list_windows',
    description: 'List opt-in live browser windows attached for the same account and database, plus this agent’s headless navigation window (if open).',
    inputSchema: obj({}, []),
    annotations: READ,
  },
  {
    name: 'ui_get_state',
    description: 'Get the current UI navigation state (workspace, layout, view mode, found set count, current record summary, visible clickable buttons, global variables, last dialog) of a headless or attached live browser window.',
    inputSchema: obj({ windowId: winIdProp }, []),
    annotations: READ,
  },
  {
    name: 'ui_open_layout',
    description: 'Navigate a headless session or attached live browser window to a FileMaker layout by layoutId or layoutName, optionally setting viewAs (form/list/table).',
    inputSchema: obj(
      {
        layoutId: id,
        layoutName: { type: 'string', maxLength: 255 },
        viewAs: { type: 'string', enum: ['form', 'list', 'table'] },
        windowId: winIdProp,
      },
      [],
    ),
    annotations: READ,
  },
  {
    name: 'ui_find',
    description: 'Run a structured Find, Quick Find, Multi-Request Find (with Omit / Constrain / Extend), Omit Current Record, Show Omitted Only, Show All, and/or Sort on the active layout of a headless or attached browser window.',
    inputSchema: obj(
      {
        find: { type: 'object', description: 'Structured find group ({and:[...]} or {or:[...]}).' },
        quickFind: { type: 'string', maxLength: 256 },
        multiFind: { type: 'object', description: 'Multi-request find spec: { requests: [{ criteria: [...], omit?: boolean }], mode?: "replace"|"constrain"|"extend" }.' },
        omitCurrentRecord: { type: 'boolean' },
        showOmitted: { type: 'boolean' },
        showAll: { type: 'boolean' },
        sort: { type: 'array', items: { type: 'object' } },
        windowId: winIdProp,
      },
      [],
    ),
    annotations: READ,
  },
  {
    name: 'ui_go_to_record',
    description: 'Move the current record cursor to first, prev, next, last, a 1-based record index (target), or a specific native recordId.',
    inputSchema: obj(
      {
        target: { description: '"first", "prev", "next", "last", or a 1-based integer record index.' },
        recordId: id,
        windowId: winIdProp,
      },
      [],
    ),
    annotations: READ,
  },
  {
    name: 'ui_click_button',
    description: 'Click a visible supported button or button-bar segment on the active layout (by objectId, name, or visible label). Executes Perform Script, Go to Layout, or Go to Related Record and returns the updated state and any dialog/exitResult.',
    inputSchema: obj(
      {
        objectId: id,
        label: { type: 'string', maxLength: 255 },
        name: { type: 'string', maxLength: 255 },
        windowId: winIdProp,
      },
      [],
    ),
    annotations: MUTATE,
  },
  {
    name: 'ui_set_view_as',
    description: 'Switch the active layout’s View As mode between form, list, and table.',
    inputSchema: obj(
      {
        viewAs: { type: 'string', enum: ['form', 'list', 'table'] },
        windowId: winIdProp,
      },
      ['viewAs'],
    ),
    annotations: READ,
  },
  {
    name: 'ui_set_global',
    description: 'Set or clear (null) a session-scoped global field (zg_*) by tableId/tableName and fieldId/fieldName, then refresh the active view.',
    inputSchema: obj(
      {
        tableId: id,
        tableName: { type: 'string', maxLength: 255 },
        fieldId: id,
        fieldName: { type: 'string', maxLength: 255 },
        value: { description: 'String, number, or null to clear.' },
        repetition: { type: 'integer', minimum: 1, maximum: 32000 },
        windowId: winIdProp,
      },
      [],
    ),
    annotations: MUTATE,
  },
  {
    name: 'ui_open_workspace',
    description: 'Switch an attached live browser window between Layouts, Scripts, and Database (Tables / Fields / Relationships graph) workspaces.',
    inputSchema: obj(
      {
        workspace: { type: 'string', enum: ['layouts', 'scripts', 'graph'] },
        scriptId: id,
        occurrenceId: id,
        dbTab: { type: 'string', enum: ['tables', 'fields', 'relationships'] },
        windowId: { type: 'string', maxLength: 80 },
      },
      ['workspace', 'windowId'],
    ),
    annotations: READ,
  },
  {
    name: 'ui_close_window',
    description: 'Reset the headless navigation window or detach an attached browser window.',
    inputSchema: obj({ windowId: winIdProp }, []),
    annotations: READ,
  },
];
export const UI_NAV_NAMES = new Set(UI_NAV_TOOL_DEFS.map((t) => t.name));

const FEEDBACK_ANNOT = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true, capability: 'execute' as const };

export const FEEDBACK_TOOL_DEFS: ToolDef[] = [
  {
    name: 'submit_bug_report',
    description: 'Submit a bug report issue directly to the Nuosis/openFM GitHub repository.',
    inputSchema: obj(
      {
        title: { type: 'string', maxLength: 200 },
        description: { type: 'string', maxLength: 16000 },
        stepsToReproduce: { type: 'string', maxLength: 8000 },
        expectedBehavior: { type: 'string', maxLength: 4000 },
        actualBehavior: { type: 'string', maxLength: 4000 },
        labels: { type: 'array', items: { type: 'string', maxLength: 40 } },
      },
      ['title', 'description'],
    ),
    annotations: FEEDBACK_ANNOT,
  },
  {
    name: 'submit_pull_request',
    description: 'Submit a pull request to Nuosis/openFM from an existing branch or by committing supplied file changes to a new branch.',
    inputSchema: obj(
      {
        title: { type: 'string', maxLength: 200 },
        body: { type: 'string', maxLength: 16000 },
        base: { type: 'string', maxLength: 80 },
        head: { type: 'string', maxLength: 120 },
        branchName: { type: 'string', maxLength: 80 },
        commitMessage: { type: 'string', maxLength: 200 },
        files: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string', maxLength: 260 },
              content: { type: 'string', maxLength: 200000 },
            },
            required: ['path', 'content'],
            additionalProperties: false,
          },
        },
      },
      ['title', 'body'],
    ),
    annotations: FEEDBACK_ANNOT,
  },
];
export const FEEDBACK_NAMES = new Set(FEEDBACK_TOOL_DEFS.map((t) => t.name));

export const PORTAL_HOST_TOOL_DEFS: ToolDef[] = [
  {
    name: 'list_saved_hosts',
    description: 'List FileMaker Server hosts and files saved in your openFM developer account (passwords are never returned).',
    inputSchema: obj({}),
    annotations: READ,
  },
  {
    name: 'connect_saved_host',
    description: 'Connect this MCP session to one of your saved FileMaker Server hosts (uses encrypted stored credentials if saved, or optional runtime account/password).',
    inputSchema: obj(
      {
        hostId: { type: 'string', maxLength: 64 },
        host: { type: 'string', maxLength: 255 },
        file: { type: 'string', maxLength: 255 },
        account: { type: 'string', maxLength: 256 },
        password: { type: 'string', maxLength: 512 },
        acceptUntrustedTls: { type: 'boolean' },
      },
      [],
    ),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true, capability: 'execute' as const },
  },
];
export const PORTAL_HOST_NAMES = new Set(PORTAL_HOST_TOOL_DEFS.map((t) => t.name));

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
    case BEST_PRACTICES_TOOL_NAME: {
      if (args.topic !== undefined && typeof args.topic !== 'string') throw invalid('topic must be a string');
      try {
        return getBestPracticesTopic(args.topic as string | undefined);
      } catch (e) {
        if (e instanceof UnknownBestPracticesTopicError) throw invalid(e.message);
        throw e;
      }
    }
    case DEVELOPMENT_PROCESS_TOOL_NAME: {
      if (args.topic !== undefined && typeof args.topic !== 'string') throw invalid('topic must be a string');
      try {
        return getDevelopmentProcessTopic(args.topic as string | undefined);
      } catch (e) {
        if (e instanceof UnknownDevelopmentProcessTopicError) throw invalid(e.message);
        throw e;
      }
    }
  }
  throw invalid(`unknown tool ${name}`);
}
