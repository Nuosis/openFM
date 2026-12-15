// Design change control (schema, relationships, scripts, layouts, value lists, security) is MCP-only.
// The browser panel is a read-only notice with no write inputs or mutation handlers.
import { h } from './dom.ts';
import type { FileState } from './state.ts';

export interface DesignPanelHost {
  onCommitted: (message: string) => Promise<void>;
  onClose: () => void;
}

export function renderDesignPanel(_file: FileState, host: DesignPanelHost): HTMLElement {
  return h(
    'div',
    { class: 'panel design-panel', role: 'region', 'aria-label': 'Design' },
    h(
      'div',
      { class: 'panel-head' },
      h('strong', { text: 'Design' }),
      h('button', { type: 'button', text: 'Close', onclick: () => host.onClose() }),
    ),
    h('p', { text: 'Schema, relationship, script, layout and security changes are made through the openFM MCP endpoint.' }),
  );
}
