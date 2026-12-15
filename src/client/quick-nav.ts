// Layout toolbar navigation: View As (Form | List | Table), jump to record / last record, Show All and Quick Find.
// Pure DOM through ./dom.ts; the host owns requests and calls `update` with the resulting view state.
import { h } from './dom.ts';

export type ViewAsMode = 'form' | 'list' | 'table';

export interface QuickNavHost {
  onViewAs(mode: ViewAsMode): void;
  onJumpRecord(oneBasedIndex: number): void;
  onLastRecord(): void;
  onQuickFind(query: string): void;
  onShowAll(): void;
}

export interface QuickNavState {
  viewAs: ViewAsMode;
  viewsAllowed?: { form?: boolean; list?: boolean; table?: boolean };
  /** 0-based, -1 when empty. */
  currentIndex: number;
  foundCount?: number;
  totalCount?: number;
  quickFind?: string;
  hasFilter: boolean;
  disabled?: boolean;
}

export interface QuickNavHandle {
  el: HTMLElement;
  update(state: QuickNavState): void;
  focusQuickFind(): void;
  destroy(): void;
}

const MODES: { mode: ViewAsMode; label: string }[] = [
  { mode: 'form', label: 'Form' },
  { mode: 'list', label: 'List' },
  { mode: 'table', label: 'Table' },
];

const focused = (el: HTMLElement): boolean => typeof document !== 'undefined' && document.activeElement === el;

export function createQuickNav(host: QuickNavHost): QuickNavHandle {
  let state: QuickNavState = { viewAs: 'form', currentIndex: -1, hasFilter: false };
  let dead = false;
  /** Last index sent to the host since the previous update (Enter followed by change/blur must not jump twice). */
  let sent: number | undefined;
  let applied = '';

  const viewButtons = MODES.map(({ mode, label }) =>
    h('button', {
      type: 'button', class: 'fm-qn-viewas-btn', 'data-mode': mode, 'aria-pressed': 'false', text: label,
      onclick: () => {
        if (dead || state.disabled || state.viewAs === mode || state.viewsAllowed?.[mode] === false) return;
        host.onViewAs(mode);
      },
    }));
  const viewAs = h('div', { class: 'fm-qn-viewas', role: 'group', 'aria-label': 'View as' }, ...viewButtons);

  const jump = h('input', { type: 'text', inputmode: 'numeric', class: 'fm-qn-jump', 'aria-label': 'Jump to record', autocomplete: 'off', size: 5 });
  const count = h('span', { class: 'fm-qn-count' });
  const shownIndex = () => (state.currentIndex >= 0 ? String(state.currentIndex + 1) : '');
  const commitJump = () => {
    if (dead || state.disabled) return;
    const raw = jump.value.trim();
    const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
    const found = state.foundCount;
    if (!Number.isSafeInteger(n) || state.currentIndex < 0 || found === 0) { jump.value = shownIndex(); return; }
    const target = Math.max(1, found === undefined ? n : Math.min(found, n));
    jump.value = String(target);
    if (target === state.currentIndex + 1 || target === sent) return;
    sent = target;
    host.onJumpRecord(target);
  };
  jump.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key === 'Enter') { e.preventDefault(); commitJump(); }
    else if (e.key === 'Escape') { jump.value = shownIndex(); }
  });
  jump.addEventListener('change', commitJump);

  const last = h('button', {
    type: 'button', class: 'fm-qn-last', 'aria-label': 'Last record', title: 'Last record', text: '⇥',
    onclick: () => { if (!dead && !last.disabled) host.onLastRecord(); },
  });
  const position = h('div', { class: 'fm-qn-position' }, jump, count, last);

  const showAll = h('button', {
    type: 'button', class: 'fm-qn-showall', text: 'Show All',
    onclick: () => { if (!dead && !state.disabled && state.hasFilter) host.onShowAll(); },
  });

  const search = h('input', { type: 'search', class: 'fm-quickfind', placeholder: 'Quick Find…', 'aria-label': 'Quick Find', autocomplete: 'off', maxlength: 256 });
  const clearBtn = h('button', { type: 'button', class: 'fm-qn-clear', 'aria-label': 'Clear Quick Find', text: '×' });
  const syncClear = () => { clearBtn.hidden = search.value === ''; };
  const submit = (q: string) => {
    if (dead || state.disabled) return;
    applied = q.trim();
    host.onQuickFind(applied);
  };
  search.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key === 'Enter') { e.preventDefault(); submit(search.value); }
    else if (e.key === 'Escape' && search.value !== '') { e.preventDefault(); search.value = ''; syncClear(); if (applied) submit(''); }
  });
  // The native clear (×) of a search input fires `search` with an empty value.
  search.addEventListener('search', () => { syncClear(); if (search.value === '' && applied) submit(''); });
  search.addEventListener('input', syncClear);
  clearBtn.addEventListener('click', () => {
    if (dead || state.disabled) return;
    search.value = '';
    syncClear();
    if (applied) submit('');
    search.focus();
  });
  const quick = h('div', { class: 'fm-qn-search', role: 'search' }, search, clearBtn);

  const el = h('div', { class: 'fm-quicknav' }, viewAs, position, showAll, quick);

  const update = (next: QuickNavState) => {
    if (dead) return;
    state = next;
    sent = undefined;
    const off = !!next.disabled;
    for (const b of viewButtons) {
      const mode = b.getAttribute('data-mode') as ViewAsMode;
      b.setAttribute('aria-pressed', String(mode === next.viewAs));
      b.disabled = off || next.viewsAllowed?.[mode] === false;
    }
    const empty = next.currentIndex < 0 || next.foundCount === 0;
    if (!focused(jump)) jump.value = shownIndex();
    jump.disabled = off || empty;
    const found = next.foundCount;
    count.textContent = found === undefined ? '' : next.totalCount !== undefined && next.totalCount !== found ? `/ ${found} (${next.totalCount})` : `/ ${found}`;
    last.disabled = off || empty || (found !== undefined && next.currentIndex >= found - 1);
    showAll.hidden = !next.hasFilter;
    showAll.disabled = off || !next.hasFilter;
    applied = (next.quickFind ?? '').trim();
    if (!focused(search)) search.value = next.quickFind ?? '';
    search.disabled = off;
    clearBtn.disabled = off;
    syncClear();
  };
  update(state);

  return {
    el,
    update,
    focusQuickFind: () => { if (!dead) { search.focus(); search.select(); } },
    destroy: () => { dead = true; el.remove(); },
  };
}
