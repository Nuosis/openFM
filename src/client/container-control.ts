// Container field control: image preview, PDF card, generic file card or empty drop area, with Download and
// (when writable) Upload / Replace and Clear actions. Pure DOM; the caller owns URLs and the upload / clear requests.
import { clear, h } from './dom.ts';

export interface ContainerControlOptions {
  label: string;
  tableId: number;
  recordId: number;
  fieldId: number;
  repetition?: number;
  hasValue: boolean;
  filename?: string;
  mime?: string;
  kind?: 'image' | 'pdf' | 'file';
  crop?: boolean;
  /** Inline preview URL (GET .../container) */
  viewUrl?: string;
  /** Download URL (GET .../container?download=1) */
  downloadUrl?: string;
  writable?: boolean;
  onUpload?: (file: File) => void;
  onClear?: () => void;
}

function kindOf(opts: ContainerControlOptions): 'image' | 'pdf' | 'file' {
  if (opts.kind) return opts.kind;
  if (opts.mime === 'application/pdf' || /\.pdf$/i.test(opts.filename ?? '')) return 'pdf';
  if (!opts.mime || opts.mime.startsWith('image/')) return 'image';
  return 'file';
}

function downloadLink(opts: ContainerControlOptions): HTMLAnchorElement | null {
  if (!opts.downloadUrl) return null;
  return h('a', {
    class: 'fm-container-action fm-container-download',
    href: opts.downloadUrl,
    download: opts.filename || true,
    rel: 'noopener',
    'aria-label': `Download ${opts.filename || opts.label}`,
    text: 'Download',
  });
}

function actions(opts: ContainerControlOptions): HTMLElement | null {
  const items: HTMLElement[] = [];
  if (opts.hasValue) {
    const dl = downloadLink(opts);
    if (dl) items.push(dl);
  }
  if (opts.writable && opts.onUpload) {
    const input = h('input', {
      type: 'file',
      class: 'fm-container-file-input',
      tabindex: -1,
      'aria-hidden': 'true',
      hidden: true,
      onchange: (e: Event) => {
        const file = (e.target as HTMLInputElement).files?.[0];
        if (file) opts.onUpload!(file);
        (e.target as HTMLInputElement).value = '';
      },
    });
    const button = h('button', {
      type: 'button',
      class: 'fm-container-action fm-container-upload',
      'aria-label': `${opts.hasValue ? 'Replace' : 'Upload'} ${opts.label}`,
      text: opts.hasValue ? 'Replace' : 'Upload',
      onclick: (e: Event) => {
        e.stopPropagation?.();
        input.click();
      },
    });
    items.push(button, input);
  }
  if (opts.writable && opts.hasValue && opts.onClear) {
    items.push(
      h('button', {
        type: 'button',
        class: 'fm-container-action fm-container-clear',
        'aria-label': `Clear ${opts.label}`,
        text: 'Clear',
        onclick: (e: Event) => {
          e.stopPropagation?.();
          opts.onClear!();
        },
      }),
    );
  }
  return items.length ? h('div', { class: 'fm-container-actions' }, ...items) : null;
}

function fileCard(opts: ContainerControlOptions, kind: 'pdf' | 'file'): HTMLElement {
  const name = opts.filename || (kind === 'pdf' ? 'PDF' : 'File');
  const open =
    kind === 'pdf' && opts.viewUrl
      ? h('a', { class: 'fm-container-action fm-container-open', href: opts.viewUrl, target: '_blank', rel: 'noopener noreferrer', 'aria-label': `Open ${name}`, text: 'Open' })
      : null;
  return h(
    'div',
    { class: `fm-container-card fm-container-${kind}` },
    h('span', { class: `fm-container-badge fm-container-badge-${kind}`, 'aria-hidden': 'true', text: kind === 'pdf' ? 'PDF' : fileExt(name) }),
    h('span', { class: 'fm-container-filename', title: name, text: name }),
    open,
  );
}

function fileExt(name: string): string {
  const m = /\.([A-Za-z0-9]{1,5})$/.exec(name);
  return m ? m[1].toUpperCase() : 'FILE';
}

function attachDrop(box: HTMLElement, opts: ContainerControlOptions): void {
  if (!opts.writable || !opts.onUpload) return;
  box.addEventListener('dragover', (e: DragEvent) => {
    e.preventDefault();
    box.classList?.add('fm-container-dragover');
  });
  box.addEventListener('dragleave', () => box.classList?.remove('fm-container-dragover'));
  box.addEventListener('drop', (e: DragEvent) => {
    e.preventDefault();
    box.classList?.remove('fm-container-dragover');
    const file = e.dataTransfer?.files?.[0];
    if (file) opts.onUpload!(file);
  });
}

/** Render one container field value. */
export function renderContainerControl(opts: ContainerControlOptions): HTMLElement {
  const kind = kindOf(opts);
  const box = h('div', {
    class: `fm-field fm-container fm-container-control${opts.hasValue ? '' : ' fm-container-empty'}`,
    role: 'group',
    'aria-label': opts.label,
    tabindex: 0,
    'data-table-id': opts.tableId,
    'data-record-id': opts.recordId,
    'data-field-id': opts.fieldId,
    'data-repetition': opts.repetition ?? 1,
  });
  const body = h('div', { class: 'fm-container-body' });
  box.append(body);

  if (opts.hasValue) {
    if (kind === 'image' && opts.viewUrl) {
      const img = h('img', {
        class: `fm-container-img${opts.crop ? ' fm-container-crop' : ''}`,
        src: opts.viewUrl,
        alt: opts.label,
        draggable: 'false',
        onerror: () => {
          clear(body);
          body.append(fileCard(opts, 'file'));
        },
      });
      body.append(img);
    } else {
      body.append(fileCard(opts, kind === 'pdf' ? 'pdf' : 'file'));
    }
  }

  const bar = actions(opts);
  if (bar) box.append(bar);
  attachDrop(box, opts);
  return box;
}
