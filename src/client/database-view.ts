// Read-only Manage Database workspace: Tables | Fields | Relationships.
// Data: buildDatabaseTablesData / buildDatabaseFieldsData (src/read/database-schema.ts). The Relationships tab hosts
// the graph viewer the caller mounts. No schema mutation controls: design changes go through the openFM MCP.
import { clear, h } from './dom.ts';

export interface DatabaseTableEntry {
  id: number;
  name: string;
  customOrder: number;
  source: string;
  fieldCount: number;
  recordCount: number | null;
  occurrences: string[];
  comment: string | null;
}

export interface DatabaseTablesData {
  database: string;
  tables: DatabaseTableEntry[];
  designVisible: boolean;
}

export interface DatabaseFieldEntry {
  id: number;
  name: string;
  creationOrder: number;
  typeLabel: string;
  type: string;
  kind: 'normal' | 'calculation' | 'summary' | 'unknown';
  optionsSummary: string;
  comment: string | null;
}

export interface DatabaseFieldsData {
  database: string;
  tableId: number;
  tableName: string;
  fields: DatabaseFieldEntry[];
  designVisible: boolean;
}

export type DatabaseSubTab = 'tables' | 'fields' | 'relationships';

export interface DatabaseViewOptions {
  databaseName: string;
  initialTab?: DatabaseSubTab;
  loadTables: () => Promise<DatabaseTablesData>;
  loadFields: (tableId: number) => Promise<DatabaseFieldsData>;
  mountRelationships: (container: HTMLElement) => Promise<void> | void;
  onUnmountRelationships?: () => void;
  onNotice?: (msg: string) => void;
}

export interface DatabaseViewHandle {
  setTab(tab: DatabaseSubTab): void;
  destroy(): void;
}

const TABS: { id: DatabaseSubTab; label: string }[] = [
  { id: 'tables', label: 'Tables' },
  { id: 'fields', label: 'Fields' },
  { id: 'relationships', label: 'Relationships' },
];

const PILLS = new Set(['Global', 'Indexed', 'Unstored']);

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function tableDetails(t: DatabaseTableEntry): string {
  const fields = plural(t.fieldCount, 'field');
  return t.recordCount === null ? fields : `${fields}, ${plural(t.recordCount, 'record')}`;
}

function idBadge(id: number): HTMLElement {
  return h('span', { class: 'dbv-id', text: String(id) });
}

/** Options text with Global/Indexed/Unstored as pills and the formula part in a code span. */
function optionsCell(summary: string): HTMLElement {
  const cell = h('div', { class: 'dbv-options' });
  if (!summary) return cell;
  // The builder puts the formula last as "= …"; the formula itself may contain ", ".
  const at = summary.startsWith('= ') ? 0 : summary.indexOf(', = ');
  const head = at < 0 ? summary : summary.slice(0, at);
  const formula = at < 0 ? '' : summary.slice(at === 0 ? 0 : at + 2);
  const parts = head ? head.split(', ') : [];
  parts.forEach((p, i) => {
    if (PILLS.has(p)) cell.append(h('span', { class: 'dbv-pill', text: p }));
    else cell.append(h('span', { class: 'dbv-opt', text: p }));
    if (i < parts.length - 1 || formula) cell.append(h('span', { class: 'dbv-sep', text: ', ' }));
  });
  if (formula) cell.append(h('code', { class: 'dbv-formula', text: formula }));
  return cell;
}

export function renderDatabaseWorkspace(host: HTMLElement, opts: DatabaseViewOptions): DatabaseViewHandle {
  let destroyed = false;
  let tab: DatabaseSubTab = opts.initialTab ?? 'tables';
  let tablesData: DatabaseTablesData | null = null;
  let tablesPromise: Promise<DatabaseTablesData> | null = null;
  let selectedTableId: number | null = null;
  let fieldsData: DatabaseFieldsData | null = null;
  let fieldsToken = 0;
  let relationshipsMounted = false;

  const ts = { filter: '', showIds: false, viewBy: 'custom' as 'custom' | 'name', column: 'details' as 'details' | 'comments' };
  const fs = { filter: '', showIds: false, viewBy: 'creation' as 'creation' | 'name' | 'type', column: 'options' as 'options' | 'comments' };

  const root = h('div', { class: 'dbv' });
  const tabButtons = new Map<DatabaseSubTab, HTMLButtonElement>();
  const tablist = h('div', { class: 'dbv-tabs', role: 'tablist', 'aria-label': `Manage Database: ${opts.databaseName}` });
  for (const t of TABS) {
    const b = h('button', {
      type: 'button', role: 'tab', id: `dbv-tab-${t.id}`, 'aria-controls': `dbv-panel-${t.id}`, class: 'dbv-tab', text: t.label,
      onclick: () => setTab(t.id),
      onkeydown: (e: KeyboardEvent) => {
        if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
        e.preventDefault();
        const i = TABS.findIndex((x) => x.id === tab);
        const next = TABS[(i + (e.key === 'ArrowRight' ? 1 : TABS.length - 1)) % TABS.length].id;
        setTab(next);
        tabButtons.get(next)?.focus();
      },
    });
    tabButtons.set(t.id, b);
    tablist.append(b);
  }
  const header = h('div', { class: 'dbv-header' },
    h('div', { class: 'dbv-title', text: opts.databaseName }),
    tablist,
    h('span', { class: 'dbv-badge', text: 'Read-only · Schema changes via openFM MCP' }),
  );

  const panels = new Map<DatabaseSubTab, HTMLElement>();
  for (const t of TABS) {
    const p = h('div', { class: `dbv-panel dbv-panel-${t.id}`, role: 'tabpanel', id: `dbv-panel-${t.id}`, 'aria-labelledby': `dbv-tab-${t.id}` });
    panels.set(t.id, p);
  }
  root.append(header, ...panels.values());
  clear(host);
  host.append(root);

  // ---------- Tables ----------
  const tablesCount = h('span', { class: 'dbv-count' });
  const tablesFilter = h('input', {
    type: 'search', class: 'dbv-search', placeholder: 'Filter tables…', 'aria-label': 'Filter tables',
    oninput: (e: Event) => { ts.filter = (e.target as HTMLInputElement).value; renderTablesGrid(); },
  });
  const tablesShowIds = h('input', { type: 'checkbox', onchange: (e: Event) => { ts.showIds = (e.target as HTMLInputElement).checked; renderTablesGrid(); } });
  const tablesViewBy = h('select', {
    'aria-label': 'View tables by',
    onchange: (e: Event) => { ts.viewBy = (e.target as HTMLSelectElement).value as typeof ts.viewBy; renderTablesGrid(); },
  }, h('option', { value: 'custom', text: 'custom order' }), h('option', { value: 'name', text: 'table name' }));
  const tablesGridHost = h('div', { class: 'dbv-grid-host' });
  panels.get('tables')!.append(
    h('div', { class: 'dbv-toolbar' },
      tablesCount,
      h('span', { class: 'dbv-spacer' }),
      tablesFilter,
      h('label', { class: 'dbv-check' }, tablesShowIds, 'Show IDs'),
      h('label', { class: 'dbv-viewby' }, 'View by:', tablesViewBy),
    ),
    tablesGridHost,
  );

  function sortedHeader(label: string, toggle?: () => void, title?: string): HTMLElement {
    if (!toggle) return h('th', { scope: 'col', text: label });
    return h('th', { scope: 'col' },
      h('button', { type: 'button', class: 'dbv-col-toggle', title, onclick: toggle, text: label }));
  }

  function openTableFields(id: number): void {
    selectedTableId = id;
    fieldsData = null;
    setTab('fields');
  }

  function renderTablesGrid(): void {
    clear(tablesGridHost);
    if (!tablesData) return;
    const all = tablesData.tables;
    tablesCount.textContent = `${plural(all.length, 'table')} defined in this file`;
    const q = ts.filter.trim().toLowerCase();
    let rows = q ? all.filter((t) => t.name.toLowerCase().includes(q)) : [...all];
    rows = ts.viewBy === 'name' ? rows.sort((a, b) => a.name.localeCompare(b.name)) : rows.sort((a, b) => a.customOrder - b.customOrder);
    const colLabel = ts.column === 'details' ? 'Details' : 'Comments';
    const table = h('table', { class: 'dbv-grid', 'aria-label': 'Tables' },
      h('thead', {}, h('tr', {},
        sortedHeader('Table Name'),
        sortedHeader('Source'),
        sortedHeader(colLabel, () => { ts.column = ts.column === 'details' ? 'comments' : 'details'; renderTablesGrid(); },
          ts.column === 'details' ? 'Show comments' : 'Show details'),
        sortedHeader('Occurrences in Graph'),
      )),
    );
    const body = h('tbody');
    for (const t of rows) {
      const name = h('td', { class: 'dbv-name' }, t.name);
      if (ts.showIds) name.prepend(idBadge(t.id));
      const detail = ts.column === 'details'
        ? h('td', { class: 'dbv-muted', text: tableDetails(t) })
        : h('td', { class: 'dbv-comment', text: t.comment ?? '' });
      const tr = h('tr', {
        class: 'dbv-row', tabindex: 0, 'aria-label': `${t.name}: open fields`,
        onclick: () => openTableFields(t.id),
        onkeydown: (e: KeyboardEvent) => { if (e.key === 'Enter') { e.preventDefault(); openTableFields(t.id); } },
      }, name, h('td', { text: t.source }), detail, h('td', { class: 'dbv-occ', text: t.occurrences.join(', ') }));
      body.append(tr);
    }
    if (!rows.length) body.append(h('tr', {}, h('td', { colspan: 4, class: 'dbv-empty', text: q ? 'No tables match.' : 'No tables.' })));
    table.append(body);
    tablesGridHost.append(table);
  }

  function ensureTables(): Promise<DatabaseTablesData> {
    if (tablesData) return Promise.resolve(tablesData);
    tablesPromise ??= opts.loadTables().then((d) => {
      tablesData = d;
      return d;
    });
    tablesPromise.catch(() => { tablesPromise = null; });
    return tablesPromise;
  }

  function showError(panel: HTMLElement, err: unknown, retry: () => void): void {
    const msg = err instanceof Error ? err.message : String(err);
    opts.onNotice?.(msg);
    panel.append(h('div', { class: 'dbv-error', role: 'alert' }, h('span', { text: msg }),
      h('button', { type: 'button', text: 'Retry', onclick: (e: Event) => { (e.target as HTMLElement).parentElement?.remove(); retry(); } })));
  }

  function loadTablesTab(): void {
    if (tablesData) { renderTablesGrid(); return; }
    clear(tablesGridHost);
    tablesGridHost.append(h('div', { class: 'dbv-loading', text: 'Loading tables…' }));
    ensureTables().then(() => { if (!destroyed) renderTablesGrid(); }, (err) => {
      if (destroyed) return;
      clear(tablesGridHost);
      showError(tablesGridHost, err, loadTablesTab);
    });
  }

  // ---------- Fields ----------
  const fieldsTableSelect = h('select', {
    'aria-label': 'Table',
    onchange: (e: Event) => { selectedTableId = Number((e.target as HTMLSelectElement).value); fieldsData = null; loadFieldsTab(); },
  });
  const fieldsCount = h('span', { class: 'dbv-count' });
  const fieldsFilter = h('input', {
    type: 'search', class: 'dbv-search', placeholder: 'Filter fields…', 'aria-label': 'Filter fields',
    oninput: (e: Event) => { fs.filter = (e.target as HTMLInputElement).value; renderFieldsGrid(); },
  });
  const fieldsShowIds = h('input', { type: 'checkbox', onchange: (e: Event) => { fs.showIds = (e.target as HTMLInputElement).checked; renderFieldsGrid(); } });
  const fieldsViewBy = h('select', {
    'aria-label': 'View fields by',
    onchange: (e: Event) => { fs.viewBy = (e.target as HTMLSelectElement).value as typeof fs.viewBy; renderFieldsGrid(); },
  }, h('option', { value: 'creation', text: 'creation order' }), h('option', { value: 'name', text: 'field name' }), h('option', { value: 'type', text: 'field type' }));
  const fieldsGridHost = h('div', { class: 'dbv-grid-host' });
  panels.get('fields')!.append(
    h('div', { class: 'dbv-toolbar' },
      h('label', { class: 'dbv-viewby' }, 'Table:', fieldsTableSelect),
      fieldsCount,
      h('span', { class: 'dbv-spacer' }),
      fieldsFilter,
      h('label', { class: 'dbv-check' }, fieldsShowIds, 'Show IDs'),
      h('label', { class: 'dbv-viewby' }, 'View by:', fieldsViewBy),
    ),
    fieldsGridHost,
  );

  function fillTableSelect(d: DatabaseTablesData): void {
    clear(fieldsTableSelect);
    for (const t of [...d.tables].sort((a, b) => a.customOrder - b.customOrder)) {
      fieldsTableSelect.append(h('option', { value: t.id, text: t.name }));
    }
    if (selectedTableId !== null) fieldsTableSelect.value = String(selectedTableId);
  }

  function renderFieldsGrid(): void {
    clear(fieldsGridHost);
    if (!fieldsData) return;
    const all = fieldsData.fields;
    fieldsCount.textContent = plural(all.length, 'field');
    const q = fs.filter.trim().toLowerCase();
    let rows = q ? all.filter((f) => f.name.toLowerCase().includes(q)) : [...all];
    if (fs.viewBy === 'name') rows.sort((a, b) => a.name.localeCompare(b.name));
    else if (fs.viewBy === 'type') rows.sort((a, b) => a.typeLabel.localeCompare(b.typeLabel) || a.creationOrder - b.creationOrder);
    else rows.sort((a, b) => a.creationOrder - b.creationOrder);
    const colLabel = fs.column === 'options' ? 'Options' : 'Comments';
    const table = h('table', { class: 'dbv-grid dbv-fields', 'aria-label': `Fields in ${fieldsData.tableName}` },
      h('thead', {}, h('tr', {},
        sortedHeader('Field Name'),
        sortedHeader('Type'),
        sortedHeader(colLabel, () => { fs.column = fs.column === 'options' ? 'comments' : 'options'; renderFieldsGrid(); },
          fs.column === 'options' ? 'Show comments' : 'Show options'),
      )),
    );
    const body = h('tbody');
    for (const f of rows) {
      const name = h('td', { class: 'dbv-name' }, f.name);
      if (fs.showIds) name.prepend(idBadge(f.id));
      const detail = fs.column === 'options'
        ? h('td', {}, optionsCell(f.optionsSummary))
        : h('td', { class: 'dbv-comment', text: f.comment ?? '' });
      body.append(h('tr', { class: `dbv-frow dbv-kind-${f.kind}` }, name, h('td', { class: 'dbv-type', text: f.typeLabel }), detail));
    }
    if (!rows.length) body.append(h('tr', {}, h('td', { colspan: 3, class: 'dbv-empty', text: q ? 'No fields match.' : 'No fields.' })));
    table.append(body);
    fieldsGridHost.append(table);
  }

  function loadFieldsTab(): void {
    const token = ++fieldsToken;
    clear(fieldsGridHost);
    fieldsGridHost.append(h('div', { class: 'dbv-loading', text: 'Loading fields…' }));
    ensureTables().then((d) => {
      if (destroyed || token !== fieldsToken) return;
      if (selectedTableId === null || !d.tables.some((t) => t.id === selectedTableId)) {
        const ordered = [...d.tables].sort((a, b) => a.customOrder - b.customOrder);
        selectedTableId = (ordered.find((t) => t.fieldCount > 0) ?? ordered[0])?.id ?? null;
      }
      fillTableSelect(d);
      if (selectedTableId === null) {
        clear(fieldsGridHost);
        fieldsCount.textContent = '';
        fieldsGridHost.append(h('div', { class: 'dbv-empty', text: 'No tables.' }));
        return;
      }
      if (fieldsData && fieldsData.tableId === selectedTableId) { renderFieldsGrid(); return; }
      return opts.loadFields(selectedTableId).then((fd) => {
        if (destroyed || token !== fieldsToken) return;
        fieldsData = fd;
        renderFieldsGrid();
      });
    }).catch((err) => {
      if (destroyed || token !== fieldsToken) return;
      clear(fieldsGridHost);
      showError(fieldsGridHost, err, loadFieldsTab);
    });
  }

  // ---------- Relationships ----------
  const relHost = h('div', { class: 'dbv-rel-host' });
  panels.get('relationships')!.append(relHost);

  function enterRelationships(): void {
    if (relationshipsMounted) return;
    relationshipsMounted = true;
    try {
      const r = opts.mountRelationships(relHost);
      if (r && typeof (r as Promise<void>).then === 'function') {
        (r as Promise<void>).catch((err) => {
          if (destroyed) return;
          relationshipsMounted = false;
          showError(relHost, err, enterRelationships);
        });
      }
    } catch (err) {
      relationshipsMounted = false;
      showError(relHost, err, enterRelationships);
    }
  }

  // ---------- Tabs ----------
  function setTab(next: DatabaseSubTab): void {
    if (destroyed) return;
    tab = next;
    for (const [id, b] of tabButtons) {
      const on = id === next;
      b.setAttribute('aria-selected', String(on));
      b.tabIndex = on ? 0 : -1;
      b.classList.toggle('active', on);
    }
    for (const [id, p] of panels) p.hidden = id !== next;
    if (next === 'tables') loadTablesTab();
    else if (next === 'fields') loadFieldsTab();
    else enterRelationships();
  }

  setTab(tab);

  return {
    setTab,
    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      if (relationshipsMounted) opts.onUnmountRelationships?.();
      relationshipsMounted = false;
      root.remove();
    },
  };
}
