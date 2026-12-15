// Read-only Script Workspace: folder tree with filter, and the selected script's steps as the script workspace shows
// them (indented control structures, disabled steps dimmed, comments styled). Steps that perform a script jump to it;
// steps that go to a layout hand the layout to the host (onOpenLayout, else an 'openfm:open-layout' event).
// Data: buildScriptsWorkspaceData / buildScriptDetail (src/read/graph-layout.ts).
import { ROOT } from './api.ts';
import { clear, h } from './dom.ts';

export interface WorkspaceEntry {
  id: number;
  name: string;
  kind: 'script' | 'folder';
  depth: number;
  folderPath: string[];
  parentId: number | null;
  stepCount: number;
  fullAccess: boolean;
  lineCount: number;
  exceeds500Lines: boolean;
}

export interface ScriptsWorkspaceData {
  entries: WorkspaceEntry[];
  scriptCount: number;
  folderCount: number;
}

export interface WorkspaceStep {
  index: number;
  stepId: number;
  name: string;
  line: string;
  enabled: boolean;
  indent: number;
  isComment: boolean;
  targetScriptId: number | null;
  targetLayoutId: number | null;
  targetOccurrenceId: number | null;
}

export interface ScriptDetail {
  id: number;
  name: string;
  folderPath: string[];
  fullAccess: boolean;
  stepCount: number;
  lineCount: number;
  exceeds500Lines: boolean;
  steps: WorkspaceStep[];
}

export interface ScriptsWorkspaceOptions {
  /** Database id for the default loaders (GET <ROOT>/databases/:dbId/scripts-workspace[/:scriptId]). */
  dbId?: string;
  loadWorkspace?: () => Promise<ScriptsWorkspaceData>;
  loadScript?: (scriptId: number) => Promise<ScriptDetail>;
  onOpenLayout?: (layoutId: number) => void;
  onOpenOccurrence?: (occurrenceId: number) => void;
  initialScriptId?: number;
}

export interface ScriptsWorkspaceHandle {
  openScript(scriptId: number): void;
  destroy(): void;
}

async function getJson<T>(path: string, signal: AbortSignal): Promise<T> {
  const res = await fetch(ROOT + path, { headers: { Accept: 'application/json' }, credentials: 'same-origin', cache: 'no-store', signal });
  let json: any;
  try {
    json = await res.json();
  } catch {
    throw new Error(`Unexpected response (${res.status})`);
  }
  if (!res.ok || json?.error) throw new Error(String(json?.error?.message ?? `Request failed (${res.status})`));
  return json.data as T;
}

export function renderScriptsWorkspace(host: HTMLElement, opts: ScriptsWorkspaceOptions = {}): ScriptsWorkspaceHandle {
  const abort = new AbortController();
  const base = opts.dbId !== undefined ? `/databases/${encodeURIComponent(opts.dbId)}/scripts-workspace` : undefined;
  const loadWorkspace = opts.loadWorkspace ?? (() => {
    if (!base) return Promise.reject(new Error('No database selected'));
    return getJson<ScriptsWorkspaceData>(base, abort.signal);
  });
  const loadScript = opts.loadScript ?? ((id: number) => {
    if (!base) return Promise.reject(new Error('No database selected'));
    return getJson<ScriptDetail>(`${base}/${id}`, abort.signal);
  });

  const filter = h('input', { type: 'search', class: 'sw-filter', placeholder: 'Filter scripts', 'aria-label': 'Filter scripts', spellcheck: 'false' });
  const tree = h('ul', { class: 'sw-tree', role: 'tree', 'aria-label': 'Scripts' });
  const side = h('aside', { class: 'sw-side' }, filter, tree);
  const back = h('button', { type: 'button', class: 'sw-back', 'aria-label': 'Back', title: 'Back', text: '←' });
  back.hidden = true;
  const title = h('h2', { class: 'sw-title' });
  const path = h('span', { class: 'sw-path' });
  const badges = h('span', { class: 'sw-badges' });
  const head = h('header', { class: 'sw-head' }, back, h('div', { class: 'sw-titles' }, path, title), badges);
  const steps = h('ol', { class: 'sw-steps' });
  const body = h('div', { class: 'sw-body' }, steps);
  const error = h('p', { class: 'error sw-error', role: 'alert' });
  error.hidden = true;
  const main = h('section', { class: 'sw-main', 'aria-live': 'polite' }, head, error, body);
  head.hidden = true;
  const root = h('div', { class: 'viewer sw' }, side, main);
  clear(host);
  host.append(root);

  let data: ScriptsWorkspaceData | undefined;
  const collapsed = new Set<number>();
  let selected: number | undefined;
  const history: number[] = [];
  let loadSeq = 0;

  const showError = (e: unknown) => {
    if ((e as Error)?.name === 'AbortError') return;
    error.textContent = (e as Error)?.message ?? String(e);
    error.hidden = false;
  };

  const badge = (cls: string, text: string, label?: string) => h('span', { class: `sw-badge ${cls}`, text, title: label, 'aria-label': label });

  function renderTree(): void {
    clear(tree);
    if (!data) return;
    const q = filter.value.trim().toLowerCase();
    const entries = data.entries;
    const folders = new Map(entries.filter((e) => e.kind === 'folder').map((e) => [e.id, e]));
    // With a filter: matching scripts plus their folders, all expanded.
    let show: Set<WorkspaceEntry>;
    if (q) {
      show = new Set();
      for (const e of entries) {
        if (e.kind !== 'script' || !e.name.toLowerCase().includes(q)) continue;
        show.add(e);
        for (let p = e.parentId; p !== null; p = folders.get(p)?.parentId ?? null) {
          const f = folders.get(p);
          if (!f || show.has(f)) break;
          show.add(f);
        }
      }
    } else show = new Set(entries);
    const hiddenUnder = (e: WorkspaceEntry): boolean => {
      if (q) return false;
      for (let p = e.parentId; p !== null; p = folders.get(p)?.parentId ?? null) if (collapsed.has(p)) return true;
      return false;
    };
    for (const e of entries) {
      if (!show.has(e) || hiddenUnder(e)) continue;
      const indent = (row: HTMLElement) => {
        row.style.paddingLeft = `${6 + e.depth * 14}px`;
        return row;
      };
      if (e.kind === 'folder') {
        const expanded = q !== '' || !collapsed.has(e.id);
        const row = indent(h('button', {
          type: 'button', class: 'sw-row sw-folder', 'aria-expanded': String(expanded),
          onclick: () => {
            if (q) return;
            if (collapsed.has(e.id)) collapsed.delete(e.id);
            else collapsed.add(e.id);
            renderTree();
          },
        }, h('span', { class: 'sw-caret', 'aria-hidden': 'true', text: expanded ? '▾' : '▸' }), h('span', { class: 'sw-name', text: e.name })));
        tree.append(h('li', { role: 'treeitem', 'aria-expanded': String(expanded) }, row));
      } else {
        const row = indent(h('button', {
          type: 'button', class: `sw-row sw-script${e.id === selected ? ' selected' : ''}`, 'aria-current': e.id === selected ? 'true' : undefined,
          onclick: () => open(e.id, true),
        }, h('span', { class: 'sw-name', text: e.name }),
        e.fullAccess ? badge('full', 'FA', 'Runs with full access privileges') : null,
        e.exceeds500Lines ? badge('long', '>500', `${e.lineCount} lines`) : null));
        tree.append(h('li', { role: 'treeitem', 'aria-selected': String(e.id === selected) }, row));
      }
    }
    if (q && !tree.firstChild) tree.append(h('li', { class: 'sw-none', text: 'No matching scripts' }));
  }

  function stepRow(s: WorkspaceStep): HTMLElement {
    const text = s.enabled ? s.line : `// ${s.line}`;
    let content: HTMLElement;
    const go = (fn: () => void) => (ev: Event) => {
      ev.preventDefault();
      fn();
    };
    if (s.targetScriptId !== null) {
      const target = s.targetScriptId;
      content = h('a', { href: '#', class: 'sw-line sw-link', text, onclick: go(() => open(target, true)) });
    } else if (s.targetLayoutId !== null) {
      const target = s.targetLayoutId;
      content = h('a', { href: '#', class: 'sw-line sw-link', text, onclick: go(() => {
        if (opts.onOpenLayout) opts.onOpenLayout(target);
        else host.dispatchEvent(new CustomEvent('openfm:open-layout', { bubbles: true, detail: { layoutId: target } }));
      }) });
    } else if (s.targetOccurrenceId !== null && opts.onOpenOccurrence) {
      const target = s.targetOccurrenceId;
      const cb = opts.onOpenOccurrence;
      content = h('a', { href: '#', class: 'sw-line sw-link', text, onclick: go(() => cb(target)) });
    } else content = h('span', { class: 'sw-line', text });
    content.style.paddingLeft = `${s.indent * 2}ch`;
    const cls = ['sw-step'];
    if (!s.enabled) cls.push('off');
    if (s.isComment) cls.push('comment');
    return h('li', { class: cls.join(' ') }, h('span', { class: 'sw-num', 'aria-hidden': 'true', text: String(s.index + 1) }), content);
  }

  function renderDetail(d: ScriptDetail): void {
    head.hidden = false;
    error.hidden = true;
    title.textContent = d.name;
    path.textContent = d.folderPath.join(' / ');
    path.hidden = d.folderPath.length === 0;
    clear(badges);
    badges.append(h('span', { class: 'sw-count', text: `${d.stepCount} ${d.stepCount === 1 ? 'step' : 'steps'}` }));
    if (d.fullAccess) badges.append(badge('full', 'Full access'));
    if (d.exceeds500Lines) badges.append(badge('long', `${d.lineCount} lines`));
    back.hidden = history.length === 0;
    clear(steps);
    const frag = document.createDocumentFragment();
    for (const s of d.steps) frag.append(stepRow(s));
    steps.append(frag);
    body.scrollTop = 0;
  }

  function open(id: number, push: boolean): void {
    if (push && selected !== undefined && selected !== id) history.push(selected);
    selected = id;
    renderTree();
    tree.querySelector('.selected')?.scrollIntoView({ block: 'nearest' });
    const seq = ++loadSeq;
    loadScript(id).then((d) => {
      if (seq === loadSeq) renderDetail(d);
    }, (e) => {
      if (seq === loadSeq) showError(e);
    });
  }

  back.addEventListener('click', () => {
    const prev = history.pop();
    if (prev !== undefined) open(prev, false);
  });
  filter.addEventListener('input', renderTree);
  filter.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && filter.value) {
      filter.value = '';
      renderTree();
    } else if (e.key === 'Enter') {
      (tree.querySelector('.sw-script') as HTMLButtonElement | null)?.click();
    }
  });

  loadWorkspace().then((d) => {
    data = d;
    renderTree();
    const first = opts.initialScriptId ?? d.entries.find((e) => e.kind === 'script')?.id;
    if (first !== undefined) open(first, false);
  }, showError);

  return {
    openScript: (id) => open(id, true),
    destroy: () => {
      abort.abort();
      root.remove();
    },
  };
}
