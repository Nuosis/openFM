// App shell: file sign-in, layout choice, browse/find/sort over an ephemeral server view, sign-out.
import * as api from './api.ts';
import { ApiError, type FindRequest, type SortKey } from './api.ts';
import { clear, h } from './dom.ts';
import { findPanel, type FieldChoice, type MultiFindSpec } from './find.ts';
import { capabilityGaps, fieldLabel, reasonText, renderLayout, walk, type RenderEnv } from './layout.ts';
import { show } from './format.ts';
import { sortPanel } from './sort.ts';
import { Inspector } from './inspect.ts';
import { renderChoiceControl } from './record-controls.ts';
import { renderScriptsWorkspace, type ScriptsWorkspaceHandle } from './scripts-view.ts';
import { renderRelationshipGraph, type RelationshipGraphHandle } from './graph-view.ts';
import { renderDatabaseWorkspace, type DatabaseSubTab, type DatabaseViewHandle } from './database-view.ts';
import { renderSecurityWorkspace } from './security-view.ts';
import { createQuickNav, type ViewAsMode } from './quick-nav.ts';
import { clearDraft, hasDraft, labelKey, newView, readHash, state, writeHash, type FileState, type ViewState } from './state.ts';
import { applyShellTheme, setShellTheme, shellTheme, styleGaps } from './theme.ts';

const PAGE_SIZE = 50;

/**
 * The server pages portals with the view's page size. On a layout with portals, use the smallest portal's visible
 * row count so a portal shows one screenful per page and longer related sets continue with "More rows".
 */
function pageSizeFor(model: any): number {
  const rows = (model.portals ?? []).filter((p: any) => p.capability?.status === 'supported').map((p: any) => Number(p.rows) || 0).filter((n: number) => n > 0);
  return rows.length ? Math.min(PAGE_SIZE, ...rows) : PAGE_SIZE;
}
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const ui = {
  bar: $('workbar'),
  modeLayouts: $<HTMLButtonElement>('mode-layouts'),
  modeScripts: $<HTMLButtonElement>('mode-scripts'),
  modeGraph: $<HTMLButtonElement>('mode-graph'),
  modeSecurity: $<HTMLButtonElement>('mode-security'),
  layoutNav: $('layout-nav'),
  recordBar: $('record-bar'),
  quicknavHost: $('quicknav-host'),
  layout: $<HTMLSelectElement>('layout'),
  first: $<HTMLButtonElement>('first'),
  prev: $<HTMLButtonElement>('prev'),
  posJump: $<HTMLInputElement>('pos-jump'),
  pos: $('pos'),
  next: $<HTMLButtonElement>('next'),
  last: $<HTMLButtonElement>('last'),
  setInfo: $('set-info'),
  findBtn: $<HTMLButtonElement>('find-btn'),
  sortBtn: $<HTMLButtonElement>('sort-btn'),
  exportBtn: $<HTMLButtonElement>('export-btn'),
  newRecBtn: $<HTMLButtonElement>('new-rec-btn'),
  dupRecBtn: $<HTMLButtonElement>('dup-rec-btn'),
  saveRecBtn: $<HTMLButtonElement>('save-rec-btn'),
  revertRecBtn: $<HTMLButtonElement>('revert-rec-btn'),
  delRecBtn: $<HTMLButtonElement>('del-rec-btn'),
  inspectBtn: $<HTMLButtonElement>('inspect-btn'),
  refreshBtn: $<HTMLButtonElement>('refresh-btn'),
  inspector: $('inspector'),
  themeBtn: $<HTMLButtonElement>('theme-btn'),
  signOut: $<HTMLButtonElement>('signout'),
  signin: $('signin'),
  signinForm: $<HTMLFormElement>('signin-form'),
  signinError: $('signin-error'),
  signinStatus: $('signin-status'),
  signinCancel: $<HTMLButtonElement>('signin-cancel'),
  signinContinue: $<HTMLButtonElement>('signin-continue'),
  serverChips: $('server-chips'),
  serverAddress: $<HTMLInputElement>('server-address'),
  signinAccount: $<HTMLInputElement>('signin-account'),
  signinCred: $<HTMLInputElement>('signin-cred'),
  fmsTlsWrap: $('fms-tls-wrap'),
  fmsUntrusted: $<HTMLInputElement>('fms-untrusted'),
  filePicker: $('file-picker'),
  filesServerTitle: $('files-server-title'),
  filesSummary: $('files-summary'),
  filesChange: $<HTMLButtonElement>('files-change'),
  filesFilter: $<HTMLInputElement>('files-filter'),
  filesList: $('files-list'),
  filesError: $('files-error'),
  filesCancel: $<HTMLButtonElement>('files-cancel'),
  filesOpen: $<HTMLButtonElement>('files-open'),
  work: $('work'),
  panel: $('panel'),
  status: $('status'),
  stage: $('stage'),
  toast: $('toast'),
};

// ---------- notices ----------

let toastTimer: number | undefined;
function notice(message: string): void {
  ui.toast.textContent = message;
  ui.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (ui.toast.hidden = true), 5000);
}

// ---------- theme ----------

function syncThemeButton(): void {
  const t = shellTheme();
  ui.themeBtn.textContent = t === 'dark' ? 'Light' : 'Dark';
  ui.themeBtn.setAttribute('aria-label', t === 'dark' ? 'Switch to light theme' : 'Switch to dark theme');
}
ui.themeBtn.addEventListener('click', () => {
  setShellTheme(shellTheme() === 'dark' ? 'light' : 'dark');
  syncThemeButton();
});

// ---------- sign-in ----------

interface PendingSignIn {
  mode: 'local' | 'fms-http' | 'saved-host';
  serverLabel: string;
  serverDetail: string;
  connectionId?: string;
  hostId?: string;
  host?: string;
  allowUntrustedTls?: boolean;
  account: string;
  given: string;
  files: string[];
  selectedFile: string;
}

let pendingSignIn: PendingSignIn | null = null;
let pendingSavedHostId: string | null = null;
let remoteHostOptions: api.RemoteHostOption[] = [];
let localDatabaseCount = 0;

function isLocalServerAddress(raw: string): boolean {
  const v = raw.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (!v || v === 'openfm' || v === 'local' || v === 'this server') return true;
  const host = window.location.host.toLowerCase();
  const hostname = window.location.hostname.toLowerCase();
  return v === host || v === hostname;
}

function clearPendingSignIn(): void {
  if (pendingSignIn?.connectionId) {
    const id = pendingSignIn.connectionId;
    void api.deleteFmsConnection(id).catch(() => undefined);
  }
  pendingSignIn = null;
  ui.filesList.innerHTML = '';
  ui.filesFilter.value = '';
  ui.filesFilter.hidden = true;
  ui.filesError.hidden = true;
  ui.filesError.textContent = '';
  ui.filesOpen.disabled = true;
  ui.filePicker.hidden = true;
  ui.signinForm.hidden = false;
  ui.signinStatus.hidden = true;
  ui.signinStatus.textContent = '';
}

const SAVED_HOSTS_KEY = 'openfm.savedHosts.v1';
const DISMISSED_HOSTS_KEY = 'openfm.dismissedHosts.v1';

interface SavedHost {
  address: string;
  label: string;
  allowUntrustedTls?: boolean;
}

function formatHostPort(host: string, port = 5003): string {
  const h = host.trim().toLowerCase();
  if (!h) return '';
  if (h.includes(':') && !h.startsWith('[')) return `[${h}]:${port}`;
  return `${h}:${port}`;
}

function normalizeRemoteAddress(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return '';
  if (trimmed.startsWith('[')) {
    const close = trimmed.indexOf(']');
    if (close < 0) return trimmed;
    const rest = trimmed.slice(close + 1);
    return rest ? trimmed : `${trimmed}:5003`;
  }
  const colons = trimmed.split(':').length - 1;
  if (colons === 0) return `${trimmed}:5003`;
  if (colons > 1) return `[${trimmed}]:5003`;
  return trimmed;
}

function defaultHostLabel(normalizedAddress: string): string {
  const base = normalizedAddress.endsWith(':5003') ? normalizedAddress.slice(0, -5) : normalizedAddress;
  return base.startsWith('[') && base.endsWith(']') ? base.slice(1, -1) : base;
}

function loadSavedHosts(): SavedHost[] {
  try {
    const raw = window.localStorage.getItem(SAVED_HOSTS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: SavedHost[] = [];
    const seen = new Set<string>();
    for (const item of parsed) {
      if (!item || typeof item.address !== 'string') continue;
      const address = normalizeRemoteAddress(item.address);
      if (!address || seen.has(address)) continue;
      seen.add(address);
      const label = typeof item.label === 'string' && item.label.trim() ? item.label.trim() : defaultHostLabel(address);
      out.push({
        address,
        label,
        ...(item.allowUntrustedTls === true ? { allowUntrustedTls: true } : {}),
      });
    }
    return out;
  } catch {
    return [];
  }
}

function saveSavedHosts(hosts: SavedHost[]): void {
  try {
    window.localStorage.setItem(SAVED_HOSTS_KEY, JSON.stringify(hosts));
  } catch {
    // ignore storage quota/privacy mode failures
  }
}

function loadDismissedHosts(): Set<string> {
  try {
    const raw = window.localStorage.getItem(DISMISSED_HOSTS_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((v): v is string => typeof v === 'string').map(normalizeRemoteAddress).filter(Boolean));
  } catch {
    return new Set();
  }
}

function saveDismissedHosts(set: Set<string>): void {
  try {
    window.localStorage.setItem(DISMISSED_HOSTS_KEY, JSON.stringify([...set]));
  } catch {
    // ignore storage quota/privacy mode failures
  }
}

function findMatchingPreset(raw: string): api.RemoteHostOption | undefined {
  const norm = normalizeRemoteAddress(raw);
  if (!norm) return undefined;
  return remoteHostOptions.find((h) => formatHostPort(h.host, h.port) === norm);
}

function rememberConnectedHost(address: string, allowUntrustedTls: boolean): void {
  const norm = normalizeRemoteAddress(address);
  if (!norm) return;
  const dismissed = loadDismissedHosts();
  if (dismissed.delete(norm)) saveDismissedHosts(dismissed);
  const preset = findMatchingPreset(norm);
  const label = preset?.label || defaultHostLabel(norm);
  const saved = loadSavedHosts();
  const idx = saved.findIndex((h) => h.address === norm);
  const next: SavedHost = {
    address: norm,
    label,
    ...(allowUntrustedTls ? { allowUntrustedTls: true } : {}),
  };
  if (idx >= 0) saved[idx] = next;
  else saved.push(next);
  saveSavedHosts(saved);
  renderServerChips();
}

function removeHostChip(address: string): void {
  const norm = normalizeRemoteAddress(address);
  if (!norm) return;
  const saved = loadSavedHosts().filter((h) => h.address !== norm);
  saveSavedHosts(saved);
  if (findMatchingPreset(norm)) {
    const dismissed = loadDismissedHosts();
    dismissed.add(norm);
    saveDismissedHosts(dismissed);
  }
  if (normalizeRemoteAddress(ui.serverAddress.value) === norm) {
    ui.serverAddress.value = '';
  }
  renderServerChips();
}

function syncTlsOptInVisibility(): void {
  const raw = ui.serverAddress.value.trim();
  if (!raw || isLocalServerAddress(raw)) {
    ui.fmsTlsWrap.hidden = true;
    ui.fmsTlsWrap.classList.remove('highlight');
    ui.fmsUntrusted.checked = false;
  } else {
    const matched = findMatchingPreset(raw);
    const allowed = matched ? matched.allowInsecureTlsOptIn !== false : true;
    ui.fmsTlsWrap.hidden = !allowed;
    if (ui.fmsTlsWrap.hidden) {
      ui.fmsTlsWrap.classList.remove('highlight');
      ui.fmsUntrusted.checked = false;
    }
  }
  syncServerChipSelection();
}

function syncServerChipSelection(): void {
  const raw = ui.serverAddress.value.trim();
  const currentNorm = raw && !isLocalServerAddress(raw) ? normalizeRemoteAddress(raw) : '';
  for (const chip of ui.serverChips.querySelectorAll<HTMLElement>('.fms-chip')) {
    const target = (chip.dataset.address ?? '').toLowerCase();
    const active = target === 'openfm' ? Boolean(raw) && isLocalServerAddress(raw) : Boolean(currentNorm) && currentNorm === target;
    chip.classList.toggle('active', active);
  }
}

function renderServerChips(setDefaultIfEmpty = false): void {
  ui.serverChips.innerHTML = '';
  const dismissed = loadDismissedHosts();
  const saved = loadSavedHosts();
  const savedByAddr = new Map(saved.map((h) => [h.address, h]));
  const chips: Array<{ label: string; address: string; removable: boolean; allowUntrustedTls?: boolean }> = [];
  const seen = new Set<string>();

  for (const h of remoteHostOptions) {
    const addr = formatHostPort(h.host, h.port);
    if (!addr || dismissed.has(addr) || seen.has(addr)) continue;
    seen.add(addr);
    const savedMatch = savedByAddr.get(addr);
    chips.push({
      label: h.label,
      address: addr,
      removable: true,
      allowUntrustedTls: savedMatch?.allowUntrustedTls,
    });
  }

  for (const h of saved) {
    if (seen.has(h.address)) continue;
    seen.add(h.address);
    chips.push({
      label: h.label,
      address: h.address,
      removable: true,
      allowUntrustedTls: h.allowUntrustedTls,
    });
  }

  if (localDatabaseCount > 0) {
    chips.push({ label: 'openFM (local)', address: 'openFM', removable: false });
  }

  if (chips.length > 0) {
    for (const c of chips) {
      const chip = document.createElement('div');
      chip.className = 'fms-chip';
      chip.dataset.address = c.address;

      const selectBtn = document.createElement('button');
      selectBtn.type = 'button';
      selectBtn.className = 'fms-chip-select';
      selectBtn.textContent = c.label;
      selectBtn.addEventListener('click', () => {
        ui.serverAddress.value = c.address;
        ui.fmsTlsWrap.classList.remove('highlight');
        ui.signinError.hidden = true;
        ui.fmsUntrusted.checked = c.allowUntrustedTls === true;
        syncTlsOptInVisibility();
        ui.signinAccount.focus();
      });
      chip.appendChild(selectBtn);

      if (c.removable) {
        const removeBtn = document.createElement('button');
        removeBtn.type = 'button';
        removeBtn.className = 'fms-chip-remove';
        removeBtn.setAttribute('aria-label', `Remove ${c.label}`);
        removeBtn.title = `Remove ${c.label}`;
        removeBtn.textContent = '×';
        removeBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          removeHostChip(c.address);
        });
        chip.appendChild(removeBtn);
      }

      ui.serverChips.appendChild(chip);
    }
    ui.serverChips.hidden = false;
    if (setDefaultIfEmpty && !ui.serverAddress.value.trim()) {
      const firstRemote = chips.find((c) => c.address !== 'openFM');
      if (firstRemote && localDatabaseCount === 0) {
        ui.serverAddress.value = firstRemote.address;
        ui.fmsUntrusted.checked = firstRemote.allowUntrustedTls === true;
      } else if (localDatabaseCount > 0) {
        ui.serverAddress.value = 'openFM';
      } else if (firstRemote) {
        ui.serverAddress.value = firstRemote.address;
        ui.fmsUntrusted.checked = firstRemote.allowUntrustedTls === true;
      }
    }
  } else {
    ui.serverChips.hidden = true;
  }
  syncTlsOptInVisibility();
}

async function refreshSources(): Promise<void> {
  try {
    const r = await api.sources();
    remoteHostOptions = r.data.remoteHosts ?? [];
    localDatabaseCount = r.data.local?.length ?? 0;
    renderServerChips(true);
  } catch {
    renderServerChips(true);
  }
}

ui.serverAddress.addEventListener('input', () => {
  pendingSavedHostId = null;
  ui.fmsTlsWrap.classList.remove('highlight');
  syncTlsOptInVisibility();
});
ui.signinAccount.addEventListener('input', () => {
  pendingSavedHostId = null;
});
ui.signinCred.addEventListener('input', () => {
  pendingSavedHostId = null;
});

function syncFileSelection(): void {
  const selected = pendingSignIn?.selectedFile ?? '';
  for (const el of ui.filesList.querySelectorAll<HTMLButtonElement>('.file-option')) {
    el.setAttribute('aria-selected', String(el.dataset.file === selected));
  }
  ui.filesOpen.disabled = !selected;
}

function renderFileList(): void {
  const p = pendingSignIn;
  ui.filesList.innerHTML = '';
  if (!p) {
    ui.filesOpen.disabled = true;
    return;
  }
  const needle = ui.filesFilter.value.trim().toLowerCase();
  const visible = needle ? p.files.filter((f) => f.toLowerCase().includes(needle)) : p.files;
  if (visible.length > 0 && !visible.includes(p.selectedFile)) {
    p.selectedFile = visible[0];
  } else if (visible.length === 0) {
    p.selectedFile = '';
  }
  for (const name of visible) {
    const selected = name === p.selectedFile;
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'file-option';
    item.setAttribute('role', 'option');
    item.setAttribute('aria-selected', String(selected));
    item.dataset.file = name;
    const dot = name.lastIndexOf('.');
    const base = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : '';
    const titleSpan = document.createElement('span');
    titleSpan.className = 'file-option-name';
    titleSpan.textContent = base;
    item.appendChild(titleSpan);
    if (ext) {
      const extSpan = document.createElement('span');
      extSpan.className = 'file-option-ext';
      extSpan.textContent = ext;
      item.appendChild(extSpan);
    }
    item.addEventListener('click', () => {
      if (!pendingSignIn) return;
      pendingSignIn.selectedFile = name;
      syncFileSelection();
    });
    item.addEventListener('dblclick', () => {
      if (!pendingSignIn) return;
      pendingSignIn.selectedFile = name;
      syncFileSelection();
      void openSelectedFile();
    });
    ui.filesList.appendChild(item);
  }
  ui.filesOpen.disabled = !p.selectedFile;
}

ui.filesFilter.addEventListener('input', renderFileList);

ui.filesList.addEventListener('keydown', (e) => {
  if (!pendingSignIn) return;
  const items = [...ui.filesList.querySelectorAll<HTMLButtonElement>('.file-option')];
  if (!items.length) return;
  const idx = items.findIndex((el) => el.dataset.file === pendingSignIn!.selectedFile);
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    const next = items[Math.min(items.length - 1, idx < 0 ? 0 : idx + 1)];
    pendingSignIn.selectedFile = next.dataset.file ?? '';
    syncFileSelection();
    next.scrollIntoView({ block: 'nearest' });
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    const prev = items[Math.max(0, idx <= 0 ? 0 : idx - 1)];
    pendingSignIn.selectedFile = prev.dataset.file ?? '';
    syncFileSelection();
    prev.scrollIntoView({ block: 'nearest' });
  } else if (e.key === 'Enter' && pendingSignIn.selectedFile) {
    e.preventDefault();
    void openSelectedFile();
  }
});

function showFilePicker(p: PendingSignIn): void {
  pendingSignIn = p;
  ui.signinForm.hidden = true;
  ui.filePicker.hidden = false;
  ui.filesCancel.hidden = state.files.size === 0;
  ui.filesServerTitle.textContent = p.serverLabel;
  ui.filesSummary.textContent = p.serverDetail;
  ui.filesChange.textContent = p.mode === 'saved-host' ? 'Change user' : 'Change';
  ui.filesChange.disabled = false;
  ui.filesFilter.value = '';
  ui.filesFilter.hidden = p.files.length <= 6;
  ui.filesError.hidden = true;
  ui.filesError.textContent = '';
  renderFileList();
  ui.filesList.focus();
}

async function openSelectedFile(): Promise<void> {
  const p = pendingSignIn;
  if (!p || !p.selectedFile) return;
  ui.filesOpen.disabled = true;
  ui.filesOpen.textContent = 'Opening…';
  ui.filesChange.disabled = true;
  ui.filesError.hidden = true;
  try {
    let r: api.Result<api.Signed>;
    if (p.mode === 'saved-host') {
      if (!p.connectionId || !p.hostId) throw new ApiError(400, 'invalid', 'Server connection expired; reconnect and try again');
      r = await api.signInSavedHost(p.connectionId, p.hostId, p.selectedFile);
    } else if (p.mode === 'fms-http') {
      if (!p.connectionId) throw new ApiError(400, 'invalid', 'Server connection expired; reconnect and try again');
      r = await api.signInRemote(p.connectionId, p.selectedFile, p.account, p.given);
    } else {
      r = await api.signIn(p.selectedFile, p.account, p.given);
    }
    pendingSavedHostId = null;
    clearPendingSignIn();
    if (window.location.search) {
      try {
        window.history.replaceState(null, '', window.location.pathname + window.location.hash);
      } catch {
        // ignore history errors
      }
    }
    const d = r.data.database;
    const displayName = d.sourceKind === 'fms-http' && d.sourceLabel ? `${d.name} (${d.sourceLabel})` : d.name;
    await addFile({ id: d.id, name: displayName, generation: r.generation ?? 0, sourceKind: d.sourceKind, sourceLabel: d.sourceLabel, readOnly: d.readOnly });
    await selectFile(d.id);
  } catch (err) {
    ui.filesError.textContent = err instanceof ApiError ? err.message : 'Could not open file';
    ui.filesError.hidden = false;
  } finally {
    ui.filesOpen.textContent = 'Open file';
    ui.filesChange.disabled = false;
    ui.filesOpen.disabled = !pendingSignIn?.selectedFile;
  }
}

ui.filesOpen.addEventListener('click', () => void openSelectedFile());
ui.filesChange.addEventListener('click', () => {
  const prev = pendingSignIn;
  pendingSavedHostId = null;
  clearPendingSignIn();
  if (prev?.mode === 'saved-host') {
    if (prev.host) ui.serverAddress.value = prev.host;
    ui.fmsUntrusted.checked = prev.allowUntrustedTls === true;
    ui.signinAccount.value = '';
    syncTlsOptInVisibility();
  }
  ui.signinCred.value = '';
  ui.signinAccount.focus();
});

async function connectSavedHost(hostId: string, acceptUntrustedTls = false, hostHint?: string): Promise<void> {
  pendingSavedHostId = hostId;
  clearPendingSignIn();
  ui.signinError.hidden = true;
  ui.fmsTlsWrap.classList.remove('highlight');
  ui.signinContinue.disabled = true;
  ui.signinContinue.textContent = 'Checking files…';
  ui.signinForm.hidden = true;
  ui.filePicker.hidden = false;
  ui.filesCancel.hidden = state.files.size === 0;
  ui.filesServerTitle.textContent = hostHint || ui.serverAddress.value.trim() || 'Connecting…';
  ui.filesSummary.textContent = 'Loading accessible files…';
  ui.filesChange.textContent = 'Change user';
  ui.filesChange.disabled = true;
  ui.filesOpen.disabled = true;
  ui.filesList.innerHTML = '';
  ui.filesError.hidden = true;
  try {
    const res = await api.listSavedHostFiles(hostId, acceptUntrustedTls);
    const d = res.data;
    if (d.host) ui.serverAddress.value = d.host;
    if (d.account) ui.signinAccount.value = d.account;
    ui.fmsUntrusted.checked = Boolean(d.allowUntrustedTls || acceptUntrustedTls);
    syncTlsOptInVisibility();
    ui.signinStatus.hidden = true;

    if (!d.hasCredentials) {
      pendingSavedHostId = null;
      ui.filePicker.hidden = true;
      ui.signinForm.hidden = false;
      if (!ui.signinAccount.value.trim()) ui.signinAccount.focus();
      else ui.signinCred.focus();
      return;
    }

    const files = (d.files ?? []).map((f) => f.name);
    if (files.length === 0 || !d.connectionId) {
      pendingSavedHostId = null;
      ui.filePicker.hidden = true;
      ui.signinForm.hidden = false;
      ui.signinError.textContent =
        (d.totalHosted ?? 0) === 0
          ? 'No hosted files returned by FileMaker Server.'
          : 'No files on this server could be opened with the saved account and password.';
      ui.signinError.hidden = false;
      return;
    }

    const allowUntrusted = Boolean(d.allowUntrustedTls || acceptUntrustedTls);
    rememberConnectedHost(d.host, allowUntrusted);
    const tlsNote = d.tlsAuthorized ? '' : ' · Unverified TLS';
    const detail = `${d.serverVersion || 'FileMaker Server'}${tlsNote} · ${d.account || ''} · ${files.length} file${files.length === 1 ? '' : 's'} available`;
    showFilePicker({
      mode: 'saved-host',
      hostId: d.hostId,
      host: d.host,
      allowUntrustedTls: allowUntrusted,
      serverLabel: d.serverHost || d.host,
      serverDetail: detail,
      connectionId: d.connectionId,
      account: d.account || '',
      given: '',
      files,
      selectedFile: files[0],
    });
  } catch (err) {
    ui.signinStatus.hidden = true;
    ui.filePicker.hidden = true;
    ui.signinForm.hidden = false;
    if (err instanceof ApiError && err.code === 'tls-untrusted') {
      ui.fmsTlsWrap.hidden = false;
      ui.fmsTlsWrap.classList.add('highlight');
    } else {
      pendingSavedHostId = null;
    }
    ui.signinError.textContent = err instanceof ApiError ? err.message : 'Could not connect to saved host';
    ui.signinError.hidden = false;
  } finally {
    ui.signinContinue.disabled = false;
    ui.signinContinue.textContent = 'Continue';
    ui.filesChange.disabled = false;
  }
}

function showSignIn(file?: string, message?: string): void {
  closePanel();
  clearPendingSignIn();
  ui.work.hidden = true;
  ui.bar.hidden = state.files.size === 0;
  ui.recordBar.hidden = true;
  ui.signin.hidden = false;
  ui.signinCancel.hidden = state.files.size === 0;
  ui.signinError.textContent = message ?? '';
  ui.signinError.hidden = !message;
  ui.signinCred.value = '';
  const urlParams = new URLSearchParams(window.location.search);
  const queryHostId = urlParams.get('hostId')?.trim();
  const queryHost = urlParams.get('host')?.trim();
  if (queryHost && !ui.serverAddress.value.trim()) {
    ui.serverAddress.value = queryHost;
  } else if (file && !ui.serverAddress.value.trim()) {
    ui.serverAddress.value = 'openFM';
  }
  if (queryHostId && !message) {
    void refreshSources();
    void connectSavedHost(queryHostId, false, queryHost);
    return;
  }
  void refreshSources().then(() => {
    if (!ui.signin.hidden && !ui.signinForm.hidden) {
      if (!ui.serverAddress.value.trim()) ui.serverAddress.focus();
      else if (!ui.signinAccount.value.trim()) ui.signinAccount.focus();
      else ui.signinCred.focus();
    }
  });
}

function showWork(): void {
  ui.signin.hidden = true;
  ui.bar.hidden = false;
  ui.work.hidden = false;
  ui.recordBar.hidden = workMode !== 'layouts';
}

const cancelSignIn = () => {
  pendingSavedHostId = null;
  clearPendingSignIn();
  ui.signinCred.value = '';
  if (state.files.size) showWork();
};
ui.signinCancel.addEventListener('click', cancelSignIn);
ui.filesCancel.addEventListener('click', cancelSignIn);

ui.signinForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const serverAddress = ui.serverAddress.value.trim();
  const account = ui.signinAccount.value.trim();
  const given = ui.signinCred.value;
  if (pendingSavedHostId && !given) {
    await connectSavedHost(pendingSavedHostId, ui.fmsUntrusted.checked);
    return;
  }
  if (!serverAddress) {
    ui.signinError.textContent = 'Enter a server address';
    ui.signinError.hidden = false;
    return;
  }
  if (!account) {
    ui.signinError.textContent = 'Enter a user name';
    ui.signinError.hidden = false;
    return;
  }
  clearPendingSignIn();
  ui.signinError.hidden = true;
  ui.fmsTlsWrap.classList.remove('highlight');
  ui.signinContinue.disabled = true;
  ui.signinContinue.textContent = 'Checking files…';
  ui.signinStatus.textContent = 'Connecting and checking accessible files…';
  ui.signinStatus.hidden = false;

  let createdConnId: string | undefined;
  try {
    if (isLocalServerAddress(serverAddress)) {
      const listed = await api.listLocalFiles(account, given);
      const files = (listed.data.files ?? []).map((f) => f.name);
      ui.signinCred.value = '';
      ui.signinStatus.hidden = true;
      if (files.length === 0) {
        ui.signinError.textContent =
          (listed.data.totalHosted ?? 0) === 0
            ? 'No local files are hosted on this openFM server.'
            : 'No files on this server could be opened with that user name and password.';
        ui.signinError.hidden = false;
        return;
      }
      showFilePicker({
        mode: 'local',
        serverLabel: 'openFM (local)',
        serverDetail: `${account} · ${files.length} file${files.length === 1 ? '' : 's'} available`,
        account,
        given,
        files,
        selectedFile: files[0],
      });
    } else {
      const conn = await api.createFmsConnection(serverAddress, ui.fmsUntrusted.checked);
      createdConnId = conn.data.connectionId;
      const listed = await api.listFmsFiles(createdConnId, account, given);
      const files = (listed.data.files ?? []).map((f) => f.name);
      ui.signinCred.value = '';
      ui.signinStatus.hidden = true;
      if (files.length === 0) {
        const id = createdConnId;
        createdConnId = undefined;
        void api.deleteFmsConnection(id).catch(() => undefined);
        ui.signinError.textContent =
          (listed.data.totalHosted ?? 0) === 0
            ? 'No hosted files returned by FileMaker Server.'
            : 'No files on this server could be opened with that user name and password.';
        ui.signinError.hidden = false;
        return;
      }
      rememberConnectedHost(formatHostPort(conn.data.host, conn.data.port), ui.fmsUntrusted.checked);
      const tlsNote = conn.data.tlsAuthorized ? '' : ' · Unverified TLS';
      const detail = `${conn.data.serverVersion}${tlsNote} · ${account} · ${files.length} file${files.length === 1 ? '' : 's'} available`;
      const connId = createdConnId;
      createdConnId = undefined;
      showFilePicker({
        mode: 'fms-http',
        serverLabel: conn.data.serverHost || `${conn.data.host}:${conn.data.port}`,
        serverDetail: detail,
        connectionId: connId,
        account,
        given,
        files,
        selectedFile: files[0],
      });
    }
  } catch (err) {
    if (createdConnId) {
      void api.deleteFmsConnection(createdConnId).catch(() => undefined);
    }
    ui.signinStatus.hidden = true;
    if (err instanceof ApiError && err.code === 'tls-untrusted') {
      const matched = findMatchingPreset(serverAddress);
      if (!matched || matched.allowInsecureTlsOptIn !== false) {
        ui.fmsTlsWrap.hidden = false;
        ui.fmsTlsWrap.classList.add('highlight');
      }
    }
    ui.signinError.textContent = err instanceof ApiError ? err.message : 'Could not connect to server';
    ui.signinError.hidden = false;
  } finally {
    ui.signinContinue.disabled = false;
    ui.signinContinue.textContent = 'Continue';
  }
});

// ---------- files ----------

async function addFile(info: api.DbInfo, opts?: { clearThemes?: boolean; preserveSessionState?: boolean }): Promise<void> {
  const [ls, cat] = await Promise.all([api.layouts(info.id), api.catalog(info.id)]);
  const labels = new Map<string, any>();
  const occurrences = new Map<number, string>();
  const occurrenceTables = new Map<number, number>();
  const tables = new Map<number, any>();
  for (const t of cat.data?.tables ?? []) tables.set(t.id, t);
  for (const o of cat.data?.occurrences ?? []) {
    occurrences.set(o.id, o.name);
    occurrenceTables.set(o.id, o.tableId);
    for (const f of tables.get(o.tableId)?.fields ?? []) labels.set(labelKey(o.id, f.id), { occurrenceId: o.id, fieldId: f.id, label: f.name, type: f.type, kind: f.kind });
  }
  const prior = opts?.preserveSessionState ? state.files.get(info.id) : undefined;
  const file: FileState = {
    id: info.id, name: info.name, generation: ls.generation ?? info.generation, layouts: ls.data ?? [], labels, occurrences, occurrenceTables,
    tables: cat.data?.tables ?? [], relationships: cat.data?.relationships ?? [], inspect: cat.data?.operations?.inspect === true, writable: cat.data?.operations?.write === true, designWrite: cat.data?.operations?.designWrite === true,
    fileOptions: cat.data?.fileOptions,
    globalVariables: prior?.globalVariables ?? {},
    openedOnce: prior?.openedOnce,
    lastDialog: prior?.lastDialog ?? null,
    lastExitResult: prior?.lastExitResult ?? null,
    themes: opts?.clearThemes ? new Map() : (prior?.themes ?? new Map()),
  };
  state.files.set(info.id, file);
  syncFileSelect();
}

function syncFileSelect(): void {
  // File switcher removed from header; sign out to switch files.
}

type WorkMode = 'layouts' | 'scripts' | 'graph' | 'security';
let workMode: WorkMode = 'layouts';
let activeViewer: { destroy(): void } | undefined;
let activeGraphHandle: RelationshipGraphHandle | undefined;
let activeScriptsHandle: ScriptsWorkspaceHandle | undefined;

function destroyViewer(): void {
  activeViewer?.destroy();
  activeViewer = undefined;
  activeGraphHandle = undefined;
  activeScriptsHandle = undefined;
}

function syncModeTabs(): void {
  const file = state.fileId ? state.files.get(state.fileId) : undefined;
  ui.modeScripts.hidden = !file?.inspect;
  ui.modeSecurity.hidden = !file?.designWrite;
  const modes: Array<[WorkMode, HTMLButtonElement]> = [
    ['layouts', ui.modeLayouts],
    ['scripts', ui.modeScripts],
    ['graph', ui.modeGraph],
    ['security', ui.modeSecurity],
  ];
  for (const [m, btn] of modes) {
    const active = workMode === m;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  }
  ui.layoutNav.hidden = workMode !== 'layouts';
  ui.recordBar.hidden = workMode !== 'layouts' || ui.work.hidden;
  ui.status.hidden = workMode !== 'layouts';
  ui.stage.classList.toggle('stage-viewer', workMode !== 'layouts');
}

let lastDbTab: DatabaseSubTab = 'relationships';
let activeDbHandle: DatabaseViewHandle | null = null;

function setWorkMode(mode: WorkMode, opts?: { layoutId?: number; occurrenceId?: number; scriptId?: number; dbTab?: DatabaseSubTab }): void {
  const file = state.fileId ? state.files.get(state.fileId) : undefined;
  if (!file) return;
  if (mode === 'scripts' && !file.inspect) return;
  if (mode === 'security' && !file.designWrite) return;
  if (mode !== 'layouts' && hasDraft(state.view)) {
    notice('Save or revert your edits before switching views');
    return;
  }
  closePanel();
  destroyViewer();
  activeDbHandle = null;
  workMode = mode;
  syncModeTabs();
  scheduleWindowStateSync();
  if (mode === 'layouts') {
    if (opts?.layoutId !== undefined) {
      ui.layout.value = String(opts.layoutId);
      void openLayout(opts.layoutId);
    } else if (state.view) {
      render();
    } else {
      const selectedId = Number(ui.layout.value);
      const target = file.layouts.find((l) => l.id === selectedId) ?? file.layouts[0];
      if (target) {
        ui.layout.value = String(target.id);
        void openLayout(target.id);
      }
    }
    return;
  }
  if (mode === 'scripts') {
    const handle = renderScriptsWorkspace(ui.stage, {
      dbId: file.id,
      initialScriptId: opts?.scriptId,
      onOpenLayout: (layoutId) => setWorkMode('layouts', { layoutId }),
      onOpenOccurrence: (occurrenceId) => setWorkMode('graph', { occurrenceId, dbTab: 'relationships' }),
    });
    activeViewer = handle;
    activeScriptsHandle = handle;
    return;
  }
  if (mode === 'security') {
    const handle = renderSecurityWorkspace(ui.stage, {
      dbId: file.id,
      databaseName: file.name,
      onNotice: notice,
      onChanged: () => {
        state.view = undefined;
      },
    });
    activeViewer = handle;
    return;
  }
  const initialTab: DatabaseSubTab = opts?.dbTab ?? (opts?.occurrenceId !== undefined ? 'relationships' : lastDbTab);
  lastDbTab = initialTab;
  const handle = renderDatabaseWorkspace(ui.stage, {
    databaseName: file.name,
    initialTab,
    loadTables: () => api.databaseTables(file.id),
    loadFields: (tableId) => api.databaseFields(file.id, tableId),
    mountRelationships: (container) => {
      activeGraphHandle?.destroy();
      const gh = renderRelationshipGraph(container, { dbId: file.id });
      activeGraphHandle = gh;
      if (opts?.occurrenceId !== undefined) {
        window.setTimeout(() => gh.focusOccurrence(opts.occurrenceId!), 50);
      }
    },
    onUnmountRelationships: () => {
      activeGraphHandle?.destroy();
      activeGraphHandle = null;
    },
    onNotice: notice,
  });
  activeViewer = handle;
  activeDbHandle = handle;
}

ui.modeLayouts.addEventListener('click', () => setWorkMode('layouts'));
ui.modeScripts.addEventListener('click', () => setWorkMode('scripts'));
ui.modeGraph.addEventListener('click', () => setWorkMode('graph'));
ui.modeSecurity.addEventListener('click', () => setWorkMode('security'));

async function selectFile(id: string, layoutId?: number): Promise<void> {
  const file = state.files.get(id);
  if (!file) return;
  if (agentBridge && agentBridge.dbId !== id) disconnectAgentBridge(true);
  if (inspector.isOpen && state.fileId !== id) inspector.close();
  destroyViewer();
  workMode = 'layouts';
  ui.inspectBtn.hidden = !file.inspect;
  state.fileId = id;
  syncFileSelect();
  syncModeTabs();
  clear(ui.layout);
  for (const l of file.layouts) ui.layout.append(h('option', { value: String(l.id), text: l.name }));
  showWork();
  if (!agentBridge || agentBridge.dbId !== id) connectAgentBridge();
  const initialLayoutId = layoutId ?? file.fileOptions?.openLayoutId;
  const target = file.layouts.find((l) => l.id === initialLayoutId) ?? file.layouts[0];
  if (!target) {
    state.view = undefined;
    writeHash(id);
    clear(ui.stage);
    setStatus([h('p', { class: 'note', text: 'This account has no layouts in this file.' })]);
    syncControls();
    return;
  }
  ui.layout.value = String(target.id);
  const firstOpen = !file.openedOnce;
  file.openedOnce = true;
  await openLayout(target.id);
  if (firstOpen && layoutId === undefined && file.fileOptions?.hasOnFirstWindowOpen && state.fileId === id) {
    await fireTrigger('OnFirstWindowOpen', target.id, state.view?.records[state.view.index]?.recordId);
  }
}

ui.layout.addEventListener('change', () => {
  if (hasDraft(state.view)) {
    ui.layout.value = String(state.view!.layoutId);
    notice('Save or revert your edits before switching layouts');
    return;
  }
  void openLayout(Number(ui.layout.value));
});

/** Drop a file whose binding the server no longer accepts, and ask for sign-in again. */
function lostFile(id: string, message: string): void {
  if (agentBridge && agentBridge.dbId === id) disconnectAgentBridge(true);
  diagnosticView = undefined;
  const name = state.files.get(id)?.name;
  if (inspector.isOpen && state.fileId === id) inspector.close();
  state.files.delete(id);
  if (state.fileId === id) {
    destroyViewer();
    workMode = 'layouts';
    state.fileId = undefined;
    state.view = undefined;
    state.latest.cancelAll();
    clear(ui.stage);
    writeHash();
  }
  syncFileSelect();
  showSignIn(name ?? '', message);
}

function handle(err: unknown, fileId: string | undefined): boolean {
  if ((err as Error)?.name === 'AbortError') return true;
  if (!(err instanceof ApiError) || !fileId) return false;
  const name = state.files.get(fileId)?.name ?? 'this file';
  if (err.status === 401) return lostFile(fileId, `Signed out of ${name}. Sign in again.`), true;
  if (err.status === 410 && err.code === 'stale-generation') return lostFile(fileId, `${name} changed on the server. Sign in again.`), true;
  return false;
}

// ---------- layouts and views ----------

function env(): RenderEnv | undefined {
  const file = state.fileId ? state.files.get(state.fileId) : undefined;
  const view = state.view;
  if (!file || !view) return undefined;
  const inspectField = file.inspect ? (b: any) => {
    const ref = inspector.fieldRef(file, b.occurrenceId, b.fieldId);
    if (ref) void inspector.open(ref);
  } : undefined;
  const editField = file.writable ? (recordId: number, fieldId: number, value: string, el: HTMLElement) => {
    if (hasDraft(view) && view.draftRecordId !== recordId) {
      notice('Save or revert your edits before editing another record');
      render();
      return;
    }
    const idx = view.records.findIndex((r) => r.recordId === recordId);
    if (idx < 0) return;
    if (openPanel) closePanel();
    view.draftRecordId = recordId;
    if (view.index !== idx) {
      view.index = idx;
      for (const row of ui.stage.querySelectorAll<HTMLElement>('.fm-list-row')) {
        row.classList.toggle('fm-current', row.dataset.recordId === String(recordId));
      }
    }
    view.draft.set(String(fieldId), value === '' ? null : value);
    el.classList.add('fm-dirty');
    syncControls();
  } : undefined;
  const runButton = (obj: any, recordId?: number) => {
    void executeButtonScript(obj, recordId);
  };
  const navigateLayout = (layoutId: number) => {
    if (hasDraft(view)) {
      notice('Save or revert your edits before switching layouts');
      return;
    }
    ui.layout.value = String(layoutId);
    void openLayout(layoutId);
  };
  const openRelated = (obj: any, recordId?: number) => {
    const nav = obj?.action?.navigation;
    if (nav?.kind !== 'related' || typeof nav.occurrenceId !== 'number') return;
    void openRelatedTarget(nav.occurrenceId, nav.layoutId, recordId);
  };
  const editGlobal = (tableId: number, fieldId: number, value: string, repetition = 1) => {
    void saveSessionGlobal(file, tableId, fieldId, value, repetition);
  };
  const editPortalRow = file.writable ? (portalObj: any, _parentRecordId: number, rowRecordId: number, fieldId: number, value: string) => {
    const tableId = portalObj?.portal?.tableId ?? portalObj?.tableId;
    if (tableId === undefined) return;
    void savePortalRowEdit(file, tableId, rowRecordId, fieldId, value);
  } : undefined;
  const createPortalRow = file.writable ? (portalObj: any, parentRecordId: number, values: Record<string, string | null>) => {
    void saveNewPortalRow(file, portalObj.id, parentRecordId, values);
  } : undefined;
  const deletePortalRow = file.writable ? (portalObj: any, _parentRecordId: number, rowRecordId: number) => {
    const tableId = portalObj?.portal?.tableId ?? portalObj?.tableId;
    if (tableId === undefined) return;
    confirmDeletePortalRow(file, tableId, rowRecordId);
  } : undefined;
  const editRepeatingField = file.writable ? (recordId: number, fieldId: number, repetition: number, value: string, el: HTMLElement) => {
    if (hasDraft(view) && view.draftRecordId !== recordId) {
      notice('Save or revert your edits before editing another record');
      render();
      return;
    }
    const idx = view.records.findIndex((r) => r.recordId === recordId);
    if (idx < 0) return;
    if (openPanel) closePanel();
    view.draftRecordId = recordId;
    if (view.index !== idx) {
      view.index = idx;
      for (const row of ui.stage.querySelectorAll<HTMLElement>('.fm-list-row')) {
        row.classList.toggle('fm-current', row.dataset.recordId === String(recordId));
      }
    }
    const key = repetition <= 1 ? String(fieldId) : `${fieldId}[${repetition}]`;
    view.draft.set(key, value === '' ? null : value);
    el.classList.add('fm-dirty');
    syncControls();
  } : undefined;
  const uploadContainer = file.writable ? (tableId: number, recordId: number, fieldId: number, repetition: number, f: File) => {
    void uploadContainerFile(file, tableId, recordId, fieldId, repetition, f);
  } : undefined;
  const clearContainer = file.writable ? (tableId: number, recordId: number, fieldId: number, repetition: number) => {
    void clearContainerFile(file, tableId, recordId, fieldId, repetition);
  } : undefined;
  return {
    dbId: file.id,
    file,
    view,
    notice,
    rerender: render,
    select,
    loadMore: () => void loadMore(),
    inspectField,
    editField,
    editRepeatingField,
    editGlobal,
    saveRecord: (recordId?: number) => void saveCurrentRecord(recordId),
    runButton,
    fireObjectTrigger: (event: string, objectId: number, recordId?: number) => {
      const v = state.view;
      if (!v) return Promise.resolve(true);
      return fireTrigger(event as api.TriggerName, v.layoutId, recordId, objectId);
    },
    navigateLayout,
    openRelated,
    renderChoiceControl,
    editPortalRow,
    createPortalRow,
    deletePortalRow,
    imageUrl: (imageId: number) => api.imageAssetUrl(file.id, imageId, file.generation),
    containerUrl: (ref: { tableId: number; recordId: number; fieldId: number; repetition?: number }) =>
      api.containerFieldUrl(file.id, ref.tableId, ref.recordId, ref.fieldId, ref.repetition, file.generation, false),
    containerDownloadUrl: (ref: { tableId: number; recordId: number; fieldId: number; repetition?: number }) =>
      api.containerFieldUrl(file.id, ref.tableId, ref.recordId, ref.fieldId, ref.repetition, file.generation, true),
    uploadContainer,
    clearContainer,
    loadChart: (obj: any, recordId?: number) => void fetchChartData(file, view, obj, recordId),
    sortByField: (fieldId: number) => {
      if (view.model.occurrenceId === undefined) return;
      const cur = view.sort?.[0];
      const nextDir: 'ascending' | 'descending' =
        cur?.fieldId === fieldId && cur.direction === 'ascending' ? 'descending' : 'ascending';
      void runView(view, view.find, [{ occurrenceId: view.model.occurrenceId, fieldId, direction: nextDir }], { sortOnly: true });
    },
    runNavAction: (nav: any) => {
      switch (nav?.kind) {
        case 'new-record':
          if (file.writable && view.model.tableId !== undefined) ui.newRecBtn?.click();
          else notice('This file is read-only.');
          break;
        case 'duplicate-record':
          if (file.writable) ui.dupRecBtn?.click();
          else notice('This file is read-only.');
          break;
        case 'delete-record':
          if (file.writable) ui.delRecBtn?.click();
          else notice('This file is read-only.');
          break;
        case 'go-to-record':
          if (nav.location === 'first') select(0);
          else if (nav.location === 'previous') select(Math.max(0, view.index - 1));
          else if (nav.location === 'next') select(Math.min(view.records.length - 1, view.index + 1));
          else if (nav.location === 'last') void jumpToRecord('last');
          break;
        case 'enter-find':
          togglePanel('find');
          break;
        case 'show-all':
          void runView(view, null, view.sort, { showAll: true });
          break;
        case 'omit-record':
          ui.omitRecBtn?.click();
          break;
        case 'show-omitted':
          ui.showOmittedBtn?.click();
          break;
        case 'view-as': {
          const order: ViewAsMode[] = ['form', 'list', 'table'];
          const cur: ViewAsMode = view.viewAs ?? view.model.view ?? 'form';
          const next: ViewAsMode = nav.view === 'cycle' ? order[(order.indexOf(cur) + 1) % order.length] : nav.view;
          view.viewAs = next;
          render();
          break;
        }
        case 'commit-record':
          void saveCurrentRecord();
          break;
        case 'revert-record':
          view.draft.clear();
          view.draftRecordId = undefined;
          render();
          break;
      }
    },
  };
}

// ---------- inspector (shown only when the server reports design admission for this file) ----------

const inspector = new Inspector({
  panel: ui.inspector,
  file: () => (state.fileId ? state.files.get(state.fileId) : undefined),
  layoutId: () => state.view?.layoutId,
  location: (ref) => writeHash(state.fileId, state.view?.layoutId ?? (Number(ui.layout.value) || undefined), ref),
  closed: () => ui.inspectBtn.setAttribute('aria-expanded', 'false'),
  currentRecord: () => {
    const v = state.view;
    const rec = v?.records[v.index];
    return rec && v?.model.tableId !== undefined ? { recordId: rec.recordId, tableId: v.model.tableId } : undefined;
  },
  storedValue,
});

/**
 * Persisted value of a field as an ordinary record read displays it. Uses a separate ephemeral view on the open
 * layout (page size 1, moved to the record), so the layout's own view, record and cells are untouched.
 */
let diagnosticView: { key: string; viewId: string } | undefined;

async function storedValue(tableId: number, fieldId: number, recordId: number, repetition: number, signal: AbortSignal): Promise<{ text: string } | { reason: string }> {
  const view = state.view;
  const file = state.fileId ? state.files.get(state.fileId) : undefined;
  if (!view || !file) return { reason: 'No layout is open.' };
  const obj = walk(view.model.objects).find((o) => o.binding && o.binding.occurrenceId === view.model.occurrenceId && o.binding.fieldId === fieldId && file.occurrenceTables.get(o.binding.occurrenceId) === tableId && !o.portal);
  if (!obj) return { reason: 'Not shown on the open layout.' };
  try {
    const key = `${file.id}|${file.generation}|${view.layoutId}`;
    const fresh = async () => {
      const opened = await api.openView(file.id, { layoutId: view.layoutId, find: null, sort: [], pageSize: 1 }, signal);
      if (signal.aborted) throw new DOMException('superseded', 'AbortError');
      diagnosticView = { key, viewId: opened.viewId! };
      return diagnosticView.viewId;
    };
    const reused = diagnosticView?.key === key ? diagnosticView.viewId : undefined;
    const viewId = reused ?? (await fresh());
    let page: api.Page;
    try {
      page = await api.updateView(file.id, viewId, { currentRecordId: recordId }, signal);
    } catch (e) {
      // A reused diagnostic view that expired or was evicted (404/410) is recreated once; a fresh view's 404 means
      // the record is not in this layout's table.
      const gone = e instanceof ApiError && (e.status === 404 || (e.status === 410 && e.code !== 'stale-generation'));
      if (!gone) throw e;
      if (!reused) return { reason: 'Record not in this layout’s table.' };
      diagnosticView = undefined;
      try {
        page = await api.updateView(file.id, await fresh(), { currentRecordId: recordId }, signal);
      } catch (e2) {
        if (e2 instanceof ApiError && e2.status === 404) return { reason: 'Record not in this layout’s table.' };
        throw e2;
      }
    }
    if (signal.aborted) throw new DOMException('superseded', 'AbortError');
    const rec = page.records.find((r) => r.recordId === recordId);
    if (!rec) return { reason: 'Record not in this layout’s table.' };
    let cell: any = rec.cells[String(obj.id)];
    if (repetition > 1) cell = cell?.repetitions?.[repetition - (obj.binding.repetition ?? 1)];
    const s = show(cell, obj.format?.number);
    return s.ok ? { text: s.text } : { reason: reasonText(s.reason) };
  } catch (e) {
    if ((e as Error).name === 'AbortError') throw e;
    return { reason: e instanceof ApiError ? `Unavailable: ${e.message}` : 'Unavailable.' };
  }
}

ui.inspectBtn.addEventListener('click', () => {
  if (inspector.isOpen) return inspector.close();
  ui.inspectBtn.setAttribute('aria-expanded', 'true');
  const layoutId = state.view?.layoutId;
  void inspector.open(layoutId !== undefined ? { kind: 'layout', id: layoutId } : undefined);
});

function fieldChoices(view: ViewState, file: FileState): FieldChoice[] {
  const seen = new Map<string, FieldChoice>();
  for (const o of walk(view.model.objects)) {
    const b = o.binding;
    if (!b || b.capability?.status !== 'supported') continue;
    const k = labelKey(b.occurrenceId, b.fieldId);
    if (!seen.has(k)) seen.set(k, { occurrenceId: b.occurrenceId, fieldId: b.fieldId, label: fieldLabel(file, b, b.occurrenceId !== view.model.occurrenceId), type: file.labels.get(k)?.type });
  }
  return [...seen.values()].sort((a, b) => a.label.localeCompare(b.label));
}

async function openLayout(layoutId: number, opts?: { initialViewAs?: ViewAsMode; preloadedPage?: api.Page; restricted?: boolean; skipTriggers?: boolean }): Promise<void> {
  const fileId = state.fileId;
  const file = fileId ? state.files.get(fileId) : undefined;
  if (!file || !fileId) return;
  if (!opts?.skipTriggers && state.view && state.view.layoutId !== layoutId) {
    const prevTriggers: any[] = state.view.model?.layoutTriggers ?? [];
    if (prevTriggers.some((t) => t.event === 'OnLayoutExit')) {
      const ok = await fireTrigger('OnLayoutExit', state.view.layoutId, state.view.records[state.view.index]?.recordId);
      if (!ok) return;
    }
  }
  closePanel();
  state.latest.cancelAll();
  const { ticket } = state.latest.begin('layout');
  writeHash(fileId, layoutId);
  setStatus([h('p', { class: 'note', text: 'Loading…' })]);
  let model: any;
  try {
    model = (await api.layout(fileId, layoutId)).data;
    if (model.themeId !== undefined && !file.themes.has(model.themeId)) {
      try {
        file.themes.set(model.themeId, (await api.theme(fileId, model.themeId)).data);
      } catch (e) {
        if (handle(e, fileId)) return;
        file.themes.set(model.themeId, { id: model.themeId, styles: { status: 'unsupported' } });
      }
    }
  } catch (e) {
    if (!state.latest.current('layout', ticket) || handle(e, fileId)) return;
    state.view = undefined;
    clear(ui.stage);
    setStatus([h('p', { class: 'error', role: 'alert', text: e instanceof ApiError ? e.message : 'The layout could not be loaded' })]);
    syncControls();
    return;
  }
  if (!state.latest.current('layout', ticket)) return;
  const view = newView(layoutId, model);
  if (opts?.initialViewAs) view.viewAs = opts.initialViewAs;
  if (opts?.restricted) view.restricted = true;
  state.view = view;
  if (opts?.preloadedPage) {
    const page = opts.preloadedPage;
    view.viewId = page.viewId;
    view.revision = page.revision;
    view.records = page.records;
    view.next = page.next;
    view.offset = page.offset ?? 0;
    view.foundCount = page.foundCount ?? page.records.length;
    view.totalCount = page.totalCount;
    view.grandSummaries = page.grandSummaries;
    view.index = 0;
    view.loading = false;
    render();
  } else {
    render();
    await runView(view, null, []);
  }
  if (state.view !== view) return;
  void loadLists(view);
  if (!opts?.skipTriggers) {
    const triggers: any[] = view.model.layoutTriggers ?? [];
    const recId = view.records[view.index]?.recordId;
    if (triggers.some((t) => t.event === 'OnLayoutEnter')) {
      await fireTrigger('OnLayoutEnter', layoutId, recId);
    }
    if (state.view === view && recId !== undefined && triggers.some((t) => t.event === 'OnRecordLoad')) {
      await fireTrigger('OnRecordLoad', layoutId, view.records[view.index]?.recordId);
    }
  }
}

/** Open (or revise) the server view with a find and sort; the first page replaces what is shown. */
async function runView(view: ViewState, find: FindRequest | null, sort: SortKey[], opts?: { quickFind?: string | null; showAll?: boolean; sortOnly?: boolean; rethrow?: boolean }): Promise<void> {
  const fileId = state.fileId!;
  const { ticket, signal } = state.latest.begin('view');
  view.loading = true;
  syncControls();
  renderStatus();
  try {
    let page: api.Page;
    const nextQuickFind = opts?.showAll ? undefined : (opts && 'quickFind' in opts ? (opts.quickFind || undefined) : view.quickFind);
    const req = { layoutId: view.layoutId, find: opts?.showAll ? null : find, ...(nextQuickFind ? { quickFind: nextQuickFind } : {}), sort, pageSize: pageSizeFor(view.model) };
    if (view.viewId) {
      const patch = opts?.showAll
        ? { showAll: true, sort }
        : opts?.sortOnly
          ? { sort }
          : { find, ...(opts && 'quickFind' in opts ? { quickFind: opts.quickFind } : {}), sort };
      try {
        page = await api.updateView(fileId, view.viewId, patch, signal);
      } catch (e) {
        // An expired view is reopened; any other refusal stands.
        if (!(e instanceof ApiError) || !(e.status === 404 || (e.status === 410 && e.code !== 'stale-generation'))) throw e;
        page = await api.openView(fileId, req, signal);
      }
    } else page = await api.openView(fileId, req, signal);
    if (!state.latest.current('view', ticket) || state.view !== view) return;
    view.viewId = page.viewId ?? view.viewId;
    view.revision = page.revision;
    if (!opts?.sortOnly) {
      view.find = opts?.showAll ? null : find;
      view.quickFind = page.quickFind ?? nextQuickFind;
      if (opts?.showAll) view.restricted = false;
    }
    view.sort = sort;
    view.offset = page.offset ?? 0;
    view.records = page.records;
    view.next = page.next;
    view.foundCount = page.foundCount ?? page.records.length;
    view.totalCount = page.totalCount;
    view.grandSummaries = page.grandSummaries;
    view.index = 0;
    view.unavailable = undefined;
    view.portals.clear();
    view.charts.clear();
    clearDraft(view);
  } catch (e) {
    if (!state.latest.current('view', ticket) || state.view !== view) return;
    if (handle(e, fileId)) {
      if (opts?.rethrow) throw e;
      return;
    }
    if (e instanceof ApiError && e.status === 501) view.unavailable = e.message;
    else if (e instanceof ApiError && !view.viewId) view.unavailable = `${e.message} (${e.status})`;
    else notice(e instanceof ApiError ? e.message : 'The request failed');
    if (opts?.rethrow) throw e;
  } finally {
    if (state.view === view && state.latest.current('view', ticket)) {
      view.loading = false;
      render();
    }
  }
}

async function loadLists(view: ViewState): Promise<void> {
  const fileId = state.fileId!;
  for (const id of view.model.valueListIds ?? []) {
    if (!view.viewId) {
      view.lists.set(id, { status: 'unavailable', reason: view.unavailable ?? 'no view' });
      continue;
    }
    view.lists.set(id, { status: 'loading' });
    try {
      const entries: api.ListEntry[] = [];
      let cursor: string | undefined;
      for (let i = 0; i < 20; i++) {
        const page = await api.valueList(fileId, view.viewId, id, cursor);
        entries.push(...page.entries);
        if (!page.next) break;
        cursor = page.next;
      }
      view.lists.set(id, { status: 'ready', entries });
    } catch (e) {
      if (handle(e, fileId)) return;
      view.lists.set(id, { status: 'unavailable', reason: e instanceof ApiError ? e.message : 'request failed' });
    }
    if (state.view !== view) return;
  }
  if (state.view === view && view.model.valueListIds?.length) render();
}

async function loadMore(): Promise<boolean> {
  const view = state.view;
  const fileId = state.fileId;
  if (!view?.viewId || !view.next || !fileId) return false;
  const { ticket, signal } = state.latest.begin('records');
  try {
    const page = await api.records(fileId, view.viewId, view.next, signal);
    if (!state.latest.current('records', ticket) || state.view !== view) return false;
    view.records = [...view.records, ...page.records];
    view.next = page.next;
    if (page.foundCount !== undefined) view.foundCount = page.foundCount;
    render();
    return true;
  } catch (e) {
    if (handle(e, fileId)) return false;
    if (e instanceof ApiError && e.status === 410) {
      // The server dropped this view (expired): reopen it with the same find and sort.
      notice('The view expired and was reopened from the first record.');
      view.viewId = undefined;
      await runView(view, view.find, view.sort);
      return false;
    }
    notice(e instanceof ApiError ? e.message : 'More records could not be loaded');
    return false;
  }
}

async function jumpToRecord(target: 'last' | number, rethrow = false): Promise<void> {
  const view = state.view;
  const fileId = state.fileId;
  if (!view?.viewId || !fileId) return;
  if (hasDraft(view)) {
    notice('Save or revert your edits before changing records');
    return;
  }
  const { ticket, signal } = state.latest.begin('records');
  try {
    const page = await api.jumpRecords(fileId, view.viewId, target, signal);
    if (!state.latest.current('records', ticket) || state.view !== view) return;
    const offset = page.offset ?? 0;
    view.offset = offset;
    view.records = page.records;
    view.next = page.next;
    if (page.foundCount !== undefined) view.foundCount = page.foundCount;
    if (page.totalCount !== undefined) view.totalCount = page.totalCount;
    view.grandSummaries = page.grandSummaries;
    view.index = target === 'last'
      ? Math.max(0, page.records.length - 1)
      : Math.max(0, Math.min(page.records.length - 1, target - 1 - offset));
    view.portals.clear();
    view.charts.clear();
    render();
    const recId = view.records[view.index]?.recordId;
    if (recId !== undefined && (view.model.layoutTriggers ?? []).some((t: any) => t.event === 'OnRecordLoad')) {
      void fireTrigger('OnRecordLoad', view.layoutId, recId);
    }
  } catch (e) {
    if (rethrow) throw e;
    if (handle(e, fileId)) return;
    notice(e instanceof ApiError ? e.message : 'Could not jump to record');
  }
}

async function openRelatedTarget(occurrenceId: number, targetLayoutId?: number, recordId?: number, rethrow = false): Promise<void> {
  const view = state.view;
  const fileId = state.fileId;
  if (!view?.viewId || !fileId) return;
  if (hasDraft(view)) {
    notice('Save or revert your edits before navigating to related records');
    return;
  }
  const recId = recordId ?? view.records[view.index]?.recordId;
  if (recId === undefined) {
    notice('No current record to follow relationship from');
    return;
  }
  try {
    const page = await api.openRelatedView(fileId, view.viewId, {
      recordId: recId,
      occurrenceId,
      ...(targetLayoutId !== undefined ? { targetLayoutId } : {}),
    });
    const destLayout = page.layoutId ?? targetLayoutId;
    if (destLayout === undefined) {
      notice('No target layout available for related records');
      return;
    }
    ui.layout.value = String(destLayout);
    await openLayout(destLayout, { preloadedPage: page, restricted: true });
  } catch (e) {
    if (rethrow) throw e;
    if (!handle(e, fileId)) notice(e instanceof ApiError ? e.message : 'Could not open related records');
  }
}

async function saveSessionGlobal(file: FileState, tableId: number, fieldId: number, value: string, repetition = 1, rethrow = false): Promise<void> {
  const currentView = state.view;
  if (hasDraft(currentView)) {
    notice('Save or revert your record edits before changing a global field');
    render();
    return;
  }
  try {
    await api.setSessionGlobal(file.id, tableId, fieldId, value === '' ? null : value, repetition);
    const view = state.view;
    if (state.fileId === file.id && view) {
      const keepRecId = view.records[view.index]?.recordId;
      view.viewId = undefined;
      await runView(view, view.find, view.sort);
      if (state.view === view && keepRecId !== undefined) {
        const idx = view.records.findIndex((r) => r.recordId === keepRecId);
        if (idx >= 0) {
          view.index = idx;
          render();
        }
      }
    }
  } catch (e) {
    if (rethrow) throw e;
    if (!handle(e, file.id)) notice(e instanceof ApiError ? e.message : 'Could not update global field');
  }
}

const quickNav = createQuickNav({
  onViewAs: (mode) => {
    const view = state.view;
    if (!view) return;
    const prev = view.viewAs;
    view.viewAs = mode;
    render();
    if (prev !== mode && (view.model.layoutTriggers ?? []).some((t: any) => t.event === 'OnViewChange')) {
      void fireTrigger('OnViewChange', view.layoutId, view.records[view.index]?.recordId);
    }
  },
  onJumpRecord: (oneBasedIndex) => {
    const view = state.view;
    if (!view) return;
    const localIdx = oneBasedIndex - 1 - view.offset;
    if (localIdx >= 0 && localIdx < view.records.length) {
      select(localIdx);
    } else {
      void jumpToRecord(oneBasedIndex);
    }
  },
  onLastRecord: () => void jumpToRecord('last'),
  onQuickFind: (query) => {
    const view = state.view;
    if (!view) return;
    if (hasDraft(view)) {
      notice('Save or revert your edits before searching');
      return;
    }
    void runView(view, view.find, view.sort, { quickFind: query || null });
  },
  onShowAll: () => {
    const view = state.view;
    if (!view) return;
    if (hasDraft(view)) {
      notice('Save or revert your edits before showing all records');
      return;
    }
    void runView(view, null, view.sort, { showAll: true });
  },
});
ui.quicknavHost.appendChild(quickNav.el);

const commitPosJump = () => {
  const view = state.view;
  if (!view || view.unavailable || !view.viewId || view.loading || writeBusy) return;
  const raw = ui.posJump.value.trim();
  const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
  const found = view.foundCount;
  const cur = view.records.length ? view.offset + view.index + 1 : 0;
  if (!Number.isSafeInteger(n) || cur <= 0 || found === 0) {
    ui.posJump.value = cur > 0 ? String(cur) : '';
    return;
  }
  const target = Math.max(1, Math.min(found, n));
  ui.posJump.value = String(target);
  if (target === cur) return;
  const localIdx = target - 1 - view.offset;
  if (localIdx >= 0 && localIdx < view.records.length) select(localIdx);
  else void jumpToRecord(target);
};
ui.posJump.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); commitPosJump(); }
  else if (e.key === 'Escape') {
    const view = state.view;
    const cur = view && view.records.length ? view.offset + view.index + 1 : 0;
    ui.posJump.value = cur > 0 ? String(cur) : '';
  }
});
ui.posJump.addEventListener('change', commitPosJump);
ui.last.addEventListener('click', () => void jumpToRecord('last'));

function select(index: number): void {
  const view = state.view;
  if (!view || index < 0 || index >= view.records.length) return;
  if (hasDraft(view) && view.records[index]?.recordId !== view.draftRecordId) {
    notice('Save or revert your edits before changing records');
    return;
  }
  const prevRecId = view.records[view.index]?.recordId;
  view.index = index;
  render();
  const nextRecId = view.records[index]?.recordId;
  if (nextRecId !== undefined && nextRecId !== prevRecId && (view.model.layoutTriggers ?? []).some((t: any) => t.event === 'OnRecordLoad')) {
    void fireTrigger('OnRecordLoad', view.layoutId, nextRecId);
  }
}

ui.first.addEventListener('click', () => {
  const view = state.view;
  if (!view) return;
  if (view.offset > 0) void jumpToRecord(1);
  else select(0);
});
ui.prev.addEventListener('click', () => {
  const view = state.view;
  if (!view) return;
  if (view.index > 0) select(view.index - 1);
  else if (view.offset > 0) void jumpToRecord(view.offset);
});
ui.next.addEventListener('click', async () => {
  const view = state.view;
  if (!view) return;
  if (hasDraft(view)) {
    notice('Save or revert your edits before changing records');
    return;
  }
  if (view.index + 1 < view.records.length) return select(view.index + 1);
  if (view.next && (await loadMore()) && state.view === view) select(view.index + 1);
});

// ---------- charts & multi-find / omit / export ----------

async function fetchChartData(file: FileState, view: ViewState, obj: any, recordId?: number): Promise<void> {
  if (!view.viewId) return;
  const rev = view.revision ?? '0';
  const key = obj.chart?.dataSource === 'found-set' ? `${rev}:${obj.id}` : `${rev}:${obj.id}:${recordId ?? 0}`;
  if (view.charts.has(key)) return;
  view.charts.set(key, { status: 'loading' });
  try {
    const data = await api.chartData(file.id, view.viewId, obj.id, recordId);
    if (state.view !== view || state.fileId !== file.id || (view.revision ?? '0') !== rev) return;
    view.charts.set(key, { status: 'ready', data });
    render();
  } catch (e) {
    if (handle(e, file.id)) return;
    if (state.view !== view || state.fileId !== file.id || (view.revision ?? '0') !== rev) return;
    view.charts.set(key, { status: 'unavailable', reason: e instanceof ApiError ? e.message : 'Chart unavailable' });
    render();
  }
}

async function runViewChange(
  view: ViewState,
  change: { multiFind?: MultiFindSpec; omitRecordId?: number; showOmitted?: boolean },
  opts?: { markRestricted?: boolean; rethrow?: boolean },
): Promise<void> {
  const fileId = state.fileId!;
  if (!view.viewId) return;
  const { ticket, signal } = state.latest.begin('view');
  view.loading = true;
  syncControls();
  renderStatus();
  try {
    const page = await api.updateView(fileId, view.viewId, change, signal);
    if (!state.latest.current('view', ticket) || state.view !== view) return;
    view.viewId = page.viewId ?? view.viewId;
    view.revision = page.revision;
    if (opts?.markRestricted) view.restricted = true;
    view.offset = page.offset ?? 0;
    view.records = page.records;
    view.next = page.next;
    view.foundCount = page.foundCount ?? page.records.length;
    view.totalCount = page.totalCount;
    view.grandSummaries = page.grandSummaries;
    view.index = 0;
    view.unavailable = undefined;
    view.portals.clear();
    view.charts.clear();
    clearDraft(view);
  } catch (e) {
    if (!state.latest.current('view', ticket) || state.view !== view) return;
    if (handle(e, fileId)) {
      if (opts?.rethrow) throw e;
      return;
    }
    notice(e instanceof ApiError ? e.message : 'The request failed');
    if (opts?.rethrow) throw e;
  } finally {
    if (state.view === view && state.latest.current('view', ticket)) {
      view.loading = false;
      render();
    }
  }
}

// ---------- find / sort / export panels ----------

let openPanel: 'find' | 'sort' | 'new' | 'delete' | 'export' | undefined;
function closePanel(): void {
  openPanel = undefined;
  clear(ui.panel);
  ui.panel.hidden = true;
  ui.findBtn.setAttribute('aria-expanded', 'false');
  ui.sortBtn.setAttribute('aria-expanded', 'false');
  ui.exportBtn.setAttribute('aria-expanded', 'false');
  ui.newRecBtn.setAttribute('aria-expanded', 'false');
  ui.delRecBtn.setAttribute('aria-expanded', 'false');
}

function togglePanel(kind: 'find' | 'sort'): void {
  const view = state.view;
  const file = state.fileId ? state.files.get(state.fileId) : undefined;
  if (openPanel === kind || !view || !file) return closePanel();
  if (hasDraft(view)) {
    notice('Save or revert your edits before changing find or sort');
    return;
  }
  closePanel();
  openPanel = kind;
  const fields = fieldChoices(view, file);
  const done = (f: FindRequest | null, s: SortKey[], opts?: { showAll?: boolean; sortOnly?: boolean }) => {
    if (hasDraft(view)) {
      notice('Save or revert your edits before changing find or sort');
      return;
    }
    const back = kind === 'find' ? ui.findBtn : ui.sortBtn;
    closePanel();
    back.focus();
    void runView(view, f, s, opts);
  };
  const el = kind === 'find'
    ? findPanel(fields, view.find, (f) => done(f, view.sort, f === null ? { showAll: true } : undefined), () => { closePanel(); ui.findBtn.focus(); }, {
        onMultiFind: (spec) => {
          if (hasDraft(view)) {
            notice('Save or revert your edits before changing find');
            return;
          }
          closePanel();
          ui.findBtn.focus();
          void runViewChange(view, { multiFind: spec }, { markRestricted: true });
        },
        onOmitRecord: () => {
          const rec = view.records[view.index];
          if (!rec) return;
          if (hasDraft(view)) {
            notice('Save or revert your edits before omitting a record');
            return;
          }
          closePanel();
          ui.findBtn.focus();
          void runViewChange(view, { omitRecordId: rec.recordId }, { markRestricted: true });
        },
        onShowOmitted: () => {
          if (hasDraft(view)) {
            notice('Save or revert your edits before showing omitted records');
            return;
          }
          closePanel();
          ui.findBtn.focus();
          void runViewChange(view, { showOmitted: true }, { markRestricted: true });
        },
        hasCurrentRecord: !!view.records[view.index],
      })
    : sortPanel(fields, view.sort, (s) => done(view.find, s, { sortOnly: true }), () => { closePanel(); ui.sortBtn.focus(); });
  ui.panel.append(el);
  ui.panel.hidden = false;
  (kind === 'find' ? ui.findBtn : ui.sortBtn).setAttribute('aria-expanded', 'true');
  (el.querySelector('select, input') as HTMLElement | null)?.focus();
}
ui.findBtn.addEventListener('click', () => togglePanel('find'));
ui.sortBtn.addEventListener('click', () => togglePanel('sort'));

ui.exportBtn.addEventListener('click', () => {
  const file = state.fileId ? state.files.get(state.fileId) : undefined;
  const view = state.view;
  if (!file || !view?.viewId || view.unavailable) return;
  if (openPanel === 'export') return closePanel();
  closePanel();
  openPanel = 'export';
  const count = view.foundCount;
  const csvLink = h('a', {
    class: 'primary fm-export-link',
    href: api.exportViewUrl(file.id, view.viewId, 'csv'),
    download: '',
    text: 'Download CSV (.csv)',
  });
  const tsvLink = h('a', {
    class: 'fm-export-link',
    href: api.exportViewUrl(file.id, view.viewId, 'tsv'),
    download: '',
    text: 'Download Excel TSV (.tsv)',
  });
  const cancelBtn = h('button', { type: 'button', text: 'Close' }) as HTMLButtonElement;
  cancelBtn.addEventListener('click', () => { closePanel(); ui.exportBtn.focus(); });
  const box = h('div', { class: 'panel export-panel', role: 'region', 'aria-label': 'Export records' },
    h('h2', { text: 'Export records' }),
    h('p', { class: 'note', text: `${count} record${count === 1 ? '' : 's'} in current found set.` }),
    h('div', { class: 'panel-actions' }, csvLink, tsvLink, cancelBtn));
  ui.panel.append(box);
  ui.panel.hidden = false;
  ui.exportBtn.setAttribute('aria-expanded', 'true');
  csvLink.focus();
});

// ---------- C1c record create / edit / delete ----------

let writeBusy = false;

function writableTableFields(file: FileState, tableId: number | undefined): any[] {
  if (tableId === undefined) return [];
  const table = file.tables.find((t) => t.id === tableId);
  return (table?.fields ?? []).filter((f: any) => f.kind === 'normal' && !f.global && (f.repetitions ?? 1) === 1 && f.type !== 'container');
}

let triggerDepth = 0;

async function applyScriptOutcome(file: FileState, d: api.RunButtonResult, fallbackRecordId?: number, quiet = false, preserveDraft = false): Promise<void> {
  file.lastDialog = d.dialog ?? null;
  file.lastExitResult = d.exitResult ?? null;
  if (d.globalVariables) file.globalVariables = { ...d.globalVariables };
  const directLayoutSwitch = !d.relatedTarget && d.navigateLayoutId !== undefined && d.navigateLayoutId !== state.view?.layoutId;
  const mutated = d.generation > file.generation || d.mode === 'remote-fms' || d.values !== undefined || d.modId !== undefined;
  if (d.generation > file.generation) file.generation = d.generation;
  if (mutated && !directLayoutSwitch) {
    await reloadViewAfterWrite(d.generation, d.recordId ?? fallbackRecordId, preserveDraft);
  }
  if (d.relatedTarget) {
    await openRelatedTarget(d.relatedTarget.occurrenceId, d.relatedTarget.layoutId, d.recordId ?? fallbackRecordId);
  } else if (d.navigateLayoutId !== undefined && d.navigateLayoutId !== state.view?.layoutId) {
    ui.layout.value = String(d.navigateLayoutId);
    await openLayout(d.navigateLayoutId, { initialViewAs: d.viewAs, skipTriggers: triggerDepth >= 3 });
  } else if (d.viewAs && state.view) {
    state.view.viewAs = d.viewAs;
    render();
  }
  if (d.showAllRecords && state.view) {
    await runView(state.view, null, state.view.sort, { showAll: true });
  }
  if (d.navigateRecord !== undefined && state.view) {
    const v = state.view;
    if (d.navigateRecord === 'first') {
      if (v.offset > 0) await jumpToRecord(1);
      else select(0);
    } else if (d.navigateRecord === 'last') {
      await jumpToRecord('last');
    } else if (d.navigateRecord === 'prev') {
      if (v.index > 0) select(v.index - 1);
      else if (v.offset > 0) await jumpToRecord(v.offset);
    } else if (d.navigateRecord === 'next') {
      if (v.index + 1 < v.records.length) select(v.index + 1);
      else if (v.next && (await loadMore()) && state.view === v) select(v.index + 1);
    } else if (typeof d.navigateRecord === 'number' && d.navigateRecord >= 1) {
      await jumpToRecord(d.navigateRecord);
    }
  }
  if (d.dialog) {
    notice(`${d.dialog.title}: ${d.dialog.message}`);
  } else if (d.exitResult !== undefined && d.exitResult !== null && d.exitResult !== '') {
    notice(`${d.scriptName}: ${d.exitResult}`);
  } else if (!quiet) {
    notice(`Script "${d.scriptName}" completed`);
  }
}

async function fireTrigger(trigger: api.TriggerName, layoutId: number, recordId?: number, objectId?: number): Promise<boolean> {
  const file = state.fileId ? state.files.get(state.fileId) : undefined;
  if (!file || triggerDepth >= 3) return true;
  triggerDepth++;
  try {
    const activeViewId = state.view?.layoutId === layoutId ? state.view.viewId : undefined;
    const res = await api.runTriggerScript(file.id, {
      trigger,
      layoutId,
      ...(objectId !== undefined ? { objectId } : {}),
      ...(activeViewId ? { viewId: activeViewId } : {}),
      ...(recordId !== undefined ? { recordId } : {}),
      globalVariables: file.globalVariables,
    });
    if (state.fileId !== file.id) return true;
    if (res.data.executed) {
      const preserveDraft = trigger === 'OnRecordCommit' || trigger.startsWith('OnObject');
      await applyScriptOutcome(file, res.data, recordId, true, preserveDraft);
      const exitVal = res.data.exitResult;
      if (exitVal !== undefined && exitVal !== null) {
        const norm = String(exitVal).trim().toLowerCase();
        if (norm === '0' || norm === 'false') return false;
      }
    }
    return true;
  } catch (e) {
    if (!handle(e, file.id)) {
      if (e instanceof ApiError && e.status !== 403 && e.code !== 'script-step-unsupported') {
        notice(`${trigger}: ${e.message}`);
      }
    }
    return true;
  } finally {
    triggerDepth--;
  }
}

async function executeButtonScript(obj: any, recordId?: number, rethrow = false): Promise<api.RunButtonResult | undefined> {
  const file = state.fileId ? state.files.get(state.fileId) : undefined;
  const view = state.view;
  if (!file || !view || writeBusy) return undefined;
  if (hasDraft(view)) {
    notice('Save or revert your edits before running a script button');
    if (rethrow) throw new ApiError(409, 'unsaved-draft', 'User has unsaved record edits in this window');
    return undefined;
  }
  const rec = recordId !== undefined
    ? view.records.find((r) => r.recordId === recordId)
    : view.records[view.index];
  writeBusy = true;
  syncControls();
  try {
    const res = await api.runButtonScript(file.id, {
      layoutId: view.layoutId,
      objectId: obj.id,
      ...(view.viewId ? { viewId: view.viewId } : {}),
      ...(rec ? { recordId: rec.recordId, expectedModId: rec.modId } : {}),
      globalVariables: file.globalVariables,
    });
    await applyScriptOutcome(file, res.data, rec?.recordId, false);
    return res.data;
  } catch (e) {
    if (rethrow) throw e;
    if (!handle(e, file.id)) {
      notice(e instanceof ApiError ? e.message : 'Script execution failed');
    }
    return undefined;
  } finally {
    writeBusy = false;
    syncControls();
  }
}

async function reloadViewAfterWrite(newGeneration: number, focusRecordId?: number, preserveDraft = false): Promise<void> {
  const file = state.fileId ? state.files.get(state.fileId) : undefined;
  const view = state.view;
  if (!file || !view) return;
  const savedDraft = preserveDraft && view.draft.size > 0
    ? { recordId: view.draftRecordId, entries: new Map(view.draft) }
    : undefined;
  const targetRecordId = focusRecordId ?? savedDraft?.recordId;
  file.generation = newGeneration;
  view.viewId = undefined;
  clearDraft(view);
  await runView(view, view.find, view.sort);
  if (state.view !== view) return;
  let focused = false;
  if (targetRecordId !== undefined) {
    let idx = view.records.findIndex((r) => r.recordId === targetRecordId);
    while (idx < 0 && view.next && (await loadMore())) {
      if (state.view !== view) return;
      idx = view.records.findIndex((r) => r.recordId === targetRecordId);
    }
    if (idx >= 0) {
      view.index = idx;
      focused = true;
    }
  }
  if (savedDraft && savedDraft.recordId !== undefined && view.records.some((r) => r.recordId === savedDraft.recordId)) {
    view.draftRecordId = savedDraft.recordId;
    for (const [k, v] of savedDraft.entries) view.draft.set(k, v);
  }
  if (focused || savedDraft) {
    render();
  }
}

async function saveCurrentRecord(expectedRecordId?: number): Promise<void> {
  const file = state.fileId ? state.files.get(state.fileId) : undefined;
  const view = state.view;
  if (!file || !file.writable || !view || view.model.tableId === undefined || !hasDraft(view) || writeBusy) return;
  const draftRecordId = view.draftRecordId!;
  if (expectedRecordId !== undefined && expectedRecordId !== draftRecordId) return;
  const rec = view.records.find((r) => r.recordId === draftRecordId);
  if (!rec) {
    clearDraft(view);
    notice('Edited record is no longer in the current view');
    render();
    return;
  }
  if ((view.model.layoutTriggers ?? []).some((t: any) => t.event === 'OnRecordCommit')) {
    const ok = await fireTrigger('OnRecordCommit', view.layoutId, rec.recordId);
    if (!ok) {
      notice('Record commit cancelled by OnRecordCommit trigger');
      return;
    }
  }
  const latestRec = view.records.find((r) => r.recordId === draftRecordId);
  if (!latestRec || !hasDraft(view)) {
    clearDraft(view);
    render();
    return;
  }
  writeBusy = true;
  syncControls();
  try {
    const values: Record<string, string | null> = {};
    for (const [key, val] of view.draft) values[key] = val;
    const r = await api.updateRecord(file.id, latestRec.recordId, view.model.tableId, latestRec.modId, values, undefined, view.layoutId);
    notice('Record saved');
    await reloadViewAfterWrite(r.data.generation, latestRec.recordId);
  } catch (e) {
    if (!handle(e, file.id)) notice(e instanceof ApiError ? e.message : 'Save failed');
  } finally {
    writeBusy = false;
    syncControls();
  }
}

function portalRowModId(rowRecordId: number): number | undefined {
  const portals = state.view?.portals;
  if (!portals) return undefined;
  for (const ps of portals.values()) {
    const found = ps.rows.find((r) => r.recordId === rowRecordId);
    if (found) return found.modId;
  }
  return undefined;
}

async function savePortalRowEdit(file: FileState, tableId: number, rowRecordId: number, fieldId: number, value: string): Promise<void> {
  if (writeBusy) return;
  writeBusy = true;
  syncControls();
  try {
    const r = await api.updateRecord(file.id, rowRecordId, tableId, portalRowModId(rowRecordId), { [String(fieldId)]: value === '' ? null : value });
    notice('Portal row saved');
    await reloadViewAfterWrite(r.data.generation, state.view?.records[state.view.index]?.recordId);
  } catch (e) {
    if (!handle(e, file.id)) notice(e instanceof ApiError ? e.message : 'Portal row save failed');
  } finally {
    writeBusy = false;
    syncControls();
  }
}

async function saveNewPortalRow(file: FileState, portalObjectId: number, parentRecordId: number, values: Record<string, string | null>): Promise<void> {
  const view = state.view;
  if (!view?.viewId || writeBusy) return;
  writeBusy = true;
  syncControls();
  try {
    const r = await api.createPortalRow(file.id, view.viewId, parentRecordId, portalObjectId, view.layoutId, values);
    notice(`Related record #${r.data.recordId} added`);
    await reloadViewAfterWrite(r.data.generation, parentRecordId);
  } catch (e) {
    if (!handle(e, file.id)) notice(e instanceof ApiError ? e.message : 'Portal row creation failed');
  } finally {
    writeBusy = false;
    syncControls();
  }
}

async function uploadContainerFile(file: FileState, tableId: number, recordId: number, fieldId: number, repetition: number, uploaded: File): Promise<void> {
  const view = state.view;
  if (!view || writeBusy) return;
  writeBusy = true;
  syncControls();
  try {
    const r = await api.uploadContainer(file.id, tableId, recordId, fieldId, uploaded, { repetition, layoutId: view.layoutId });
    notice(`Uploaded ${uploaded.name}`);
    await reloadViewAfterWrite(r.data.generation, recordId);
  } catch (e) {
    if (!handle(e, file.id)) notice(e instanceof ApiError ? e.message : 'Container upload failed');
  } finally {
    writeBusy = false;
    syncControls();
  }
}

async function clearContainerFile(file: FileState, tableId: number, recordId: number, fieldId: number, repetition: number): Promise<void> {
  const view = state.view;
  if (!view || writeBusy) return;
  writeBusy = true;
  syncControls();
  try {
    const r = await api.clearContainer(file.id, tableId, recordId, fieldId, { repetition, layoutId: view.layoutId });
    notice('Container cleared');
    await reloadViewAfterWrite(r.data.generation, recordId);
  } catch (e) {
    if (!handle(e, file.id)) notice(e instanceof ApiError ? e.message : 'Container clear failed');
  } finally {
    writeBusy = false;
    syncControls();
  }
}

ui.dupRecBtn.addEventListener('click', async () => {
  const file = state.fileId ? state.files.get(state.fileId) : undefined;
  const view = state.view;
  const rec = view?.records[view.index];
  if (!file || !file.writable || !view || !rec || view.model.tableId === undefined || writeBusy) return;
  if (hasDraft(view)) {
    notice('Save or revert your edits before duplicating a record');
    return;
  }
  writeBusy = true;
  syncControls();
  try {
    const r = await api.duplicateRecord(file.id, rec.recordId, view.model.tableId, view.layoutId);
    notice(`Duplicated record #${rec.recordId} -> #${r.data.recordId}`);
    await reloadViewAfterWrite(r.data.generation, r.data.recordId);
  } catch (e) {
    if (!handle(e, file.id)) notice(e instanceof ApiError ? e.message : 'Duplicate failed');
  } finally {
    writeBusy = false;
    syncControls();
  }
});

function confirmDeletePortalRow(file: FileState, tableId: number, rowRecordId: number): void {
  closePanel();
  openPanel = 'delete';
  const errEl = h('p', { class: 'error', role: 'alert', hidden: true });
  const cancelBtn = h('button', { type: 'button', text: 'Cancel' }) as HTMLButtonElement;
  const confirmBtn = h('button', { type: 'button', class: 'danger', text: 'Delete portal row' }) as HTMLButtonElement;
  cancelBtn.addEventListener('click', () => closePanel());
  confirmBtn.addEventListener('click', async () => {
    if (writeBusy) return;
    writeBusy = true;
    confirmBtn.disabled = true;
    errEl.hidden = true;
    try {
      const r = await api.deleteRecord(file.id, rowRecordId, tableId, portalRowModId(rowRecordId));
      closePanel();
      notice(`Related record #${rowRecordId} deleted`);
      await reloadViewAfterWrite(r.data.generation, state.view?.records[state.view.index]?.recordId);
    } catch (e) {
      if (handle(e, file.id)) return;
      errEl.textContent = e instanceof ApiError ? e.message : 'Delete failed';
      errEl.hidden = false;
    } finally {
      writeBusy = false;
      confirmBtn.disabled = false;
      syncControls();
    }
  });
  const box = h('div', { class: 'panel delete-confirm', role: 'region', 'aria-label': 'Confirm delete portal row' },
    h('p', { text: `Delete related record #${rowRecordId} permanently from ${file.name}?` }),
    errEl,
    h('div', { class: 'panel-actions' }, cancelBtn, confirmBtn));
  ui.panel.append(box);
  ui.panel.hidden = false;
  confirmBtn.focus();
}

ui.saveRecBtn.addEventListener('click', () => void saveCurrentRecord());
ui.revertRecBtn.addEventListener('click', () => {
  if (!state.view) return;
  clearDraft(state.view);
  render();
  notice('Edits reverted');
});

ui.newRecBtn.addEventListener('click', () => {
  const file = state.fileId ? state.files.get(state.fileId) : undefined;
  const view = state.view;
  if (!file || !file.writable || !view || view.model.tableId === undefined) return;
  if (hasDraft(view)) {
    notice('Save or revert your edits before creating a new record');
    return;
  }
  if (openPanel === 'new') return closePanel();
  closePanel();
  openPanel = 'new';
  const fields = writableTableFields(file, view.model.tableId);
  const inputs = new Map<number, HTMLInputElement>();
  const form = h('form', { class: 'panel record-form', 'aria-label': 'New record' });
  form.append(h('h2', { text: 'New record' }));
  const errEl = h('p', { class: 'error', role: 'alert', hidden: true });
  for (const f of fields) {
    const inp = h('input', { type: 'text', name: `f_${f.id}`, 'data-field-id': String(f.id), 'aria-label': f.name, placeholder: f.type === 'date' ? 'YYYY-MM-DD' : f.type === 'time' ? 'HH:MM:SS' : '', autocomplete: 'off', spellcheck: 'false' }) as HTMLInputElement;
    inputs.set(f.id, inp);
    form.append(h('label', { class: 'record-field-row' }, h('span', { text: f.name }), inp));
  }
  const cancelBtn = h('button', { type: 'button', text: 'Cancel' }) as HTMLButtonElement;
  const submitBtn = h('button', { type: 'submit', class: 'primary', text: 'Create record' }) as HTMLButtonElement;
  cancelBtn.addEventListener('click', () => { closePanel(); ui.newRecBtn.focus(); });
  form.append(errEl, h('div', { class: 'panel-actions' }, cancelBtn, submitBtn));
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (writeBusy) return;
    writeBusy = true;
    submitBtn.disabled = true;
    errEl.hidden = true;
    try {
      const values: Record<string, string | null> = {};
      for (const [fid, inp] of inputs) {
        if (inp.value !== '') values[String(fid)] = inp.value;
      }
      const r = await api.createRecord(file.id, view.model.tableId, values, undefined, view.layoutId);
      closePanel();
      notice(`Record #${r.data.recordId} created`);
      await reloadViewAfterWrite(r.data.generation, r.data.recordId);
    } catch (e) {
      if (handle(e, file.id)) return;
      errEl.textContent = e instanceof ApiError ? e.message : 'Create failed';
      errEl.hidden = false;
    } finally {
      writeBusy = false;
      submitBtn.disabled = false;
      syncControls();
    }
  });
  ui.panel.append(form);
  ui.panel.hidden = false;
  ui.newRecBtn.setAttribute('aria-expanded', 'true');
  (form.querySelector('input') as HTMLElement | null)?.focus();
});

ui.delRecBtn.addEventListener('click', () => {
  const file = state.fileId ? state.files.get(state.fileId) : undefined;
  const view = state.view;
  const rec = view?.records[view.index];
  if (!file || !file.writable || !view || !rec || view.model.tableId === undefined) return;
  if (hasDraft(view)) {
    notice('Save or revert your edits before deleting a record');
    return;
  }
  if (openPanel === 'delete') return closePanel();
  closePanel();
  openPanel = 'delete';
  const errEl = h('p', { class: 'error', role: 'alert', hidden: true });
  const cancelBtn = h('button', { type: 'button', text: 'Cancel' }) as HTMLButtonElement;
  const confirmBtn = h('button', { type: 'button', class: 'danger', text: 'Confirm delete' }) as HTMLButtonElement;
  cancelBtn.addEventListener('click', () => { closePanel(); ui.delRecBtn.focus(); });
  confirmBtn.addEventListener('click', async () => {
    if (writeBusy) return;
    writeBusy = true;
    confirmBtn.disabled = true;
    errEl.hidden = true;
    try {
      const r = await api.deleteRecord(file.id, rec.recordId, view.model.tableId, rec.modId, undefined, view.layoutId);
      closePanel();
      notice(`Record #${rec.recordId} deleted`);
      await reloadViewAfterWrite(r.data.generation);
    } catch (e) {
      if (handle(e, file.id)) return;
      errEl.textContent = e instanceof ApiError ? e.message : 'Delete failed';
      errEl.hidden = false;
    } finally {
      writeBusy = false;
      confirmBtn.disabled = false;
      syncControls();
    }
  });
  const box = h('div', { class: 'panel delete-confirm', role: 'region', 'aria-label': 'Confirm delete' },
    h('p', { text: `Delete record #${rec.recordId} permanently from ${file.name}?` }),
    errEl,
    h('div', { class: 'panel-actions' }, cancelBtn, confirmBtn));
  ui.panel.append(box);
  ui.panel.hidden = false;
  ui.delRecBtn.setAttribute('aria-expanded', 'true');
  confirmBtn.focus();
});

// ---------- sign out ----------

ui.signOut.addEventListener('click', async () => {
  const id = state.fileId;
  if (!id) return;
  const name = state.files.get(id)?.name ?? '';
  ui.signOut.disabled = true;
  try {
    disconnectAgentBridge(true);
    const scope = await api.signOut(id);
    diagnosticView = undefined;
    destroyViewer();
    workMode = 'layouts';
    if (inspector.isOpen) inspector.close();
    state.latest.cancelAll();
    if (scope === 'all') state.files.clear();
    else state.files.delete(id);
    state.view = undefined;
    state.fileId = undefined;
    clear(ui.stage);
    writeHash();
    if (scope === 'all' || !state.files.size) api.forgetCsrf();
    syncFileSelect();
    const nextFile = state.files.keys().next().value;
    if (nextFile) await selectFile(nextFile);
    else showSignIn(name, scope === 'all' ? 'Signed out of all files.' : `Signed out of ${name}.`);
  } catch (e) {
    if (!handle(e, id)) notice(e instanceof ApiError ? e.message : 'Sign-out failed');
  } finally {
    ui.signOut.disabled = false;
  }
});

// ---------- rendering ----------

function setStatus(nodes: Node[]): void {
  clear(ui.status);
  ui.status.append(...nodes);
}

const STYLE_GAP: Record<string, string> = {
  gradient: 'Gradients', effect: 'Shadows and effects', 'text-inset': 'Text insets', 'line-height': 'Line height',
  'vertical-align': 'Vertical alignment', 'icon-style': 'Icon styles', 'non-normal-state': 'Hover, pressed and other states',
  'unknown-native-property': 'Unrecognized native properties', 'value-out-of-allowlist': 'Values outside the supported range',
  'unresolved-provenance': 'Styles with unresolved inheritance', 'unknown-part': 'Unrecognized object parts',
};

function renderStatus(): void {
  const view = state.view;
  if (!view) return;
  const nodes: Node[] = [];
  if (view.loading) nodes.push(h('p', { class: 'note', text: 'Loading…' }));
  if (view.unavailable) nodes.push(h('p', { class: 'warn', role: 'alert', text: `Records unavailable: ${view.unavailable}` }));
  else if (!view.loading && (view.find || view.quickFind || view.restricted) && view.foundCount === 0) nodes.push(h('p', { class: 'warn', role: 'status', text: 'No records match this find.' }));
  for (const t of view.model.layoutTriggers ?? []) {
    if (t.event === 'OnLayoutEnter' || t.event === 'OnRecordLoad') continue;
    nodes.push(h('p', { class: 'warn', text: `${t.event} script not run: the found set and record may differ from FileMaker.` }));
  }
  const gaps = capabilityGaps(view.model, env());
  if (gaps.length) {
    const list = h('ul');
    for (const g of gaps) list.append(h('li', { 'data-object-id': g.id, text: `${g.kind} ${g.id}: ${g.reason}` }));
    nodes.push(h('details', { class: 'gaps' }, h('summary', { text: `${gaps.length} unavailable on this layout` }), list));
  }
  const styles = styleGaps(view.model, walk);
  if (styles.size) {
    const list = h('ul');
    for (const [reason, n] of styles) list.append(h('li', { text: `${STYLE_GAP[reason] ?? reason} (${n})` }));
    nodes.push(h('details', { class: 'gaps style-gaps' }, h('summary', { text: 'Styling partly supported' }), list));
  }
  setStatus(nodes);
}

function syncControls(): void {
  const file = state.fileId ? state.files.get(state.fileId) : undefined;
  const view = state.view;
  const usable = !!view && !view.unavailable && !!view.viewId;
  const n = view?.foundCount ?? 0;
  const absIndex = usable && view!.records.length ? view!.offset + view!.index : -1;
  ui.first.disabled = !usable || !view!.records.length || absIndex <= 0;
  ui.prev.disabled = ui.first.disabled;
  ui.next.disabled = !usable || (view!.index + 1 >= view!.records.length && !view!.next);
  ui.last.disabled = !usable || !view!.records.length || (n > 0 && absIndex >= n - 1);
  if (document.activeElement !== ui.posJump) {
    ui.posJump.value = usable && n ? String(absIndex + 1) : '';
  }
  ui.posJump.disabled = !usable || n === 0 || view!.loading || writeBusy;
  ui.findBtn.disabled = !view || !!view.unavailable;
  ui.sortBtn.disabled = ui.findBtn.disabled;
  ui.exportBtn.hidden = !usable;
  ui.exportBtn.disabled = !usable || n === 0 || view!.loading || writeBusy;
  const rec = usable ? view!.records[view!.index] : undefined;
  const canWrite = !!file?.writable && !!view && !view.unavailable && view.model.tableId !== undefined;
  const draftRec = hasDraft(view) ? view!.records.find((r) => r.recordId === view!.draftRecordId) : undefined;
  const dirty = !!draftRec;
  ui.newRecBtn.hidden = !canWrite;
  ui.newRecBtn.disabled = !canWrite || writeBusy;
  ui.dupRecBtn.hidden = !canWrite || !rec;
  ui.dupRecBtn.disabled = !canWrite || !rec || writeBusy;
  ui.saveRecBtn.hidden = !canWrite || !dirty;
  ui.saveRecBtn.disabled = !canWrite || !dirty || writeBusy;
  ui.revertRecBtn.hidden = !canWrite || !dirty;
  ui.revertRecBtn.disabled = !canWrite || !dirty || writeBusy;
  ui.delRecBtn.hidden = !canWrite || !rec;
  ui.delRecBtn.disabled = !canWrite || !rec || writeBusy;
  ui.pos.textContent = usable ? `/ ${n}` : '/ –';
  ui.pos.dataset.recordId = rec ? String(rec.recordId) : '';
  const info: string[] = [];
  if (usable) {
    if (view!.find || view!.quickFind || view!.restricted) info.push(view!.totalCount !== undefined ? `found (${view!.totalCount} total)` : 'found');
    else info.push('total');
    info.push(view!.sort.length ? 'sorted' : 'unsorted');
  }
  ui.setInfo.textContent = info.join(' · ');
  ui.findBtn.classList.toggle('active', !!(view?.find || view?.restricted));
  ui.sortBtn.classList.toggle('active', !!view?.sort.length);
  quickNav.update({
    viewAs: view?.viewAs ?? view?.model?.view ?? 'form',
    viewsAllowed: view?.model?.viewsAllowed,
    currentIndex: absIndex,
    foundCount: usable ? n : undefined,
    totalCount: usable ? view?.totalCount : undefined,
    quickFind: view?.quickFind,
    hasFilter: !!(view?.find || view?.quickFind || view?.restricted),
    disabled: !usable || view?.loading || writeBusy,
  });
}

function render(): void {
  const e = env();
  syncControls();
  if (!e || workMode !== 'layouts') return;
  renderStatus();
  const canvas = renderLayout(e);
  canvas.dataset.nativeStyles = e.view.model.resolvedStyle ? (styleGaps(e.view.model, walk).size ? 'partial' : 'complete') : 'unavailable';
  const scroll = [ui.stage.scrollLeft, ui.stage.scrollTop];
  clear(ui.stage);
  ui.stage.append(canvas);
  [ui.stage.scrollLeft, ui.stage.scrollTop] = scroll;
  scheduleWindowStateSync();
}

// ---------- opt-in MCP Agent Control (live browser co-pilot bridge) ----------

let agentBridge: { dbId: string; es: EventSource; windowId?: string } | null = null;
let stateSyncTimer: number | undefined;

function collectWindowState(): Record<string, unknown> {
  const file = state.fileId ? state.files.get(state.fileId) : undefined;
  const view = state.view;
  const rec = view?.records[view.index];
  let currentRecord: Record<string, unknown> | null = null;
  const availableButtons: Array<Record<string, unknown>> = [];
  if (file && view?.model) {
    if (rec) {
      currentRecord = {};
      for (const o of walk(view.model.objects)) {
        if (o.kind !== 'field' || !o.binding || rec.hidden.has(o.id)) continue;
        const cell = rec.cells[String(o.id)];
        const s = show(cell, o.format?.number);
        if (!s.ok) continue;
        const lbl = fieldLabel(file, o.binding, o.binding.occurrenceId !== view.model.occurrenceId);
        if (!(lbl in currentRecord)) currentRecord[lbl] = s.text;
      }
    }
    for (const o of walk(view.model.objects)) {
      if (o.kind !== 'button' && o.kind !== 'popover-button') continue;
      if (o.capability?.status !== 'supported') continue;
      if (o.hide?.kind === 'constant' && o.hide.hidden) continue;
      if (o.hide?.kind === 'undecoded') continue;
      if (rec?.hidden.has(o.id)) continue;
      const extraLabel = rec?.extras?.[String(o.id)]?.buttonLabel;
      const label = String(extraLabel ?? o.text ?? o.name ?? o.action?.scriptName ?? '').trim();
      const actionKind = o.kind === 'popover-button'
        ? 'popover'
        : o.action?.step === 'Perform Script' && o.action.scriptId !== undefined
          ? 'script'
          : o.action?.navigation?.kind === 'layout'
            ? 'layout'
            : o.action?.navigation?.kind === 'related'
              ? 'related'
              : 'none';
      availableButtons.push({
        objectId: o.id,
        label,
        ...(o.name ? { name: o.name } : {}),
        actionKind,
        ...(o.action?.scriptName ? { scriptName: o.action.scriptName } : {}),
        ...(o.action?.navigation?.kind === 'layout' ? { targetLayoutId: o.action.navigation.layoutId } : {}),
      });
    }
  }
  const absIdx = view && view.records.length ? view.offset + view.index + 1 : 0;
  return {
    workspace: workMode,
    ...(view ? {
      layoutId: view.layoutId,
      layoutName: view.model?.name ?? file?.layouts.find((l) => l.id === view.layoutId)?.name,
      viewAs: view.viewAs ?? view.model?.view ?? 'form',
      ...(view.viewId ? { viewId: view.viewId } : {}),
      foundCount: view.foundCount,
      ...(view.totalCount !== undefined ? { totalCount: view.totalCount } : {}),
      currentIndex: absIdx,
      currentRecordId: rec?.recordId ?? null,
    } : {}),
    currentRecord,
    availableButtons,
    ...(file ? { globalVariables: { ...file.globalVariables } } : {}),
    lastDialog: file?.lastDialog ?? null,
    lastExitResult: file?.lastExitResult ?? null,
  };
}

let refreshBusy = false;

/** Clear cached layout/theme/catalog state on both server and browser and re-render in place without signing out. */
async function refreshActiveFile(opts?: { quiet?: boolean }): Promise<void> {
  const file = state.fileId ? state.files.get(state.fileId) : undefined;
  if (!file || refreshBusy) return;
  if (hasDraft(state.view)) {
    notice('Save or revert your edits before refreshing layout');
    return;
  }
  refreshBusy = true;
  ui.refreshBtn.disabled = true;
  const keepLayoutId = state.view?.layoutId;
  const keepViewAs = state.view?.viewAs;
  const keepMode = workMode;
  try {
    const r = await api.refreshDatabase(file.id);
    if (state.fileId !== file.id) return;
    await addFile({ id: file.id, name: file.name, generation: r.data.generation }, { clearThemes: true, preserveSessionState: true });
    const fresh = state.files.get(file.id);
    if (!fresh || state.fileId !== file.id) return;
    clear(ui.layout);
    for (const l of fresh.layouts) ui.layout.append(h('option', { value: String(l.id), text: l.name }));
    const target = fresh.layouts.find((l) => l.id === keepLayoutId) ?? fresh.layouts[0];
    if (target) ui.layout.value = String(target.id);
    if (keepMode === 'layouts') {
      if (target) {
        await openLayout(target.id, { ...(keepViewAs ? { initialViewAs: keepViewAs } : {}), skipTriggers: true });
      } else {
        state.view = undefined;
        clear(ui.stage);
      }
    } else {
      // Clear stale layout model & discarded viewId so returning to Layouts opens a fresh view on the updated model.
      state.view = undefined;
      setWorkMode(keepMode);
    }
    if (!opts?.quiet) notice('Layout & schema reloaded');
  } catch (e) {
    if (!handle(e, file.id)) notice(e instanceof ApiError ? e.message : 'Refresh failed');
  } finally {
    refreshBusy = false;
    ui.refreshBtn.disabled = false;
  }
}

ui.refreshBtn.addEventListener('click', () => void refreshActiveFile({ quiet: false }));

function scheduleWindowStateSync(): void {
  const b = agentBridge;
  if (!b?.windowId || b.dbId !== state.fileId) return;
  clearTimeout(stateSyncTimer);
  stateSyncTimer = window.setTimeout(() => {
    const cur = agentBridge;
    if (!cur?.windowId || cur.dbId !== state.fileId) return;
    void api.syncWindowState(cur.dbId, cur.windowId, collectWindowState()).catch(() => {});
  }, 120);
}

function disconnectAgentBridge(silent = false): void {
  clearTimeout(stateSyncTimer);
  if (agentBridge) {
    try { agentBridge.es.close(); } catch { /* ignore */ }
    agentBridge = null;
  }
  if (!silent) notice('Agent control disabled');
}

async function executeAgentCommand(action: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const file = state.fileId ? state.files.get(state.fileId) : undefined;
  if (!file) throw new ApiError(404, 'not-found', 'No file is open in this window');
  if (action === 'get_state') return {};
  if (hasDraft(state.view)) {
    throw new ApiError(409, 'unsaved-draft', 'User has unsaved record edits in this window');
  }
  if (action === 'open_workspace') {
    const ws = params.workspace as WorkMode;
    if (ws !== 'layouts' && ws !== 'scripts' && ws !== 'graph') throw new ApiError(400, 'invalid-request', 'Invalid workspace');
    if (ws === 'scripts' && !file.inspect) throw new ApiError(403, 'forbidden', 'Scripts workspace is not available for this account');
    setWorkMode(ws, {
      ...(typeof params.scriptId === 'number' ? { scriptId: params.scriptId } : {}),
      ...(typeof params.occurrenceId === 'number' ? { occurrenceId: params.occurrenceId } : {}),
      ...(typeof params.dbTab === 'string' ? { dbTab: params.dbTab as DatabaseSubTab } : {}),
    });
    return { workspace: ws };
  }
  if (action === 'open_layout') {
    const layoutId = Number(params.layoutId);
    if (!Number.isInteger(layoutId) || layoutId <= 0) throw new ApiError(400, 'invalid-request', 'layoutId is required');
    if (workMode !== 'layouts') {
      destroyViewer();
      activeDbHandle = null;
      workMode = 'layouts';
      syncModeTabs();
    }
    ui.layout.value = String(layoutId);
    await openLayout(layoutId, {
      ...(params.viewAs === 'form' || params.viewAs === 'list' || params.viewAs === 'table' ? { initialViewAs: params.viewAs } : {}),
    });
    return { layoutId };
  }
  const view = state.view;
  if (!view || !view.viewId) throw new ApiError(400, 'invalid-request', 'No layout view is active');
  if (workMode !== 'layouts') {
    destroyViewer();
    activeDbHandle = null;
    workMode = 'layouts';
    syncModeTabs();
    render();
  }
  if (action === 'set_view_as') {
    const va = params.viewAs;
    if (va !== 'form' && va !== 'list' && va !== 'table') throw new ApiError(400, 'invalid-request', 'Invalid viewAs');
    if (Array.isArray(view.model?.viewsAllowed) && view.model.viewsAllowed.length && !view.model.viewsAllowed.includes(va)) {
      throw new ApiError(400, 'invalid-request', `Layout does not allow ${va} view`);
    }
    view.viewAs = va;
    render();
    return { viewAs: va };
  }
  if (action === 'find') {
    const sort = Array.isArray(params.sort) ? (params.sort as SortKey[]) : view.sort;
    if (params.showAll === true) {
      await runView(view, null, sort, { showAll: true, rethrow: true });
    } else if (params.omitCurrentRecord === true) {
      const rec = view.records[view.index];
      if (!rec) throw new ApiError(400, 'invalid-request', 'No current record to omit');
      await runViewChange(view, { omitRecordId: rec.recordId }, { markRestricted: true, rethrow: true });
    } else if (params.showOmitted === true) {
      await runViewChange(view, { showOmitted: true }, { markRestricted: true, rethrow: true });
    } else if (params.multiFind !== undefined) {
      await runViewChange(view, { multiFind: params.multiFind as MultiFindSpec }, { markRestricted: true, rethrow: true });
    } else if ('quickFind' in params) {
      await runView(view, 'find' in params ? (params.find as FindRequest | null) : view.find, sort, { quickFind: params.quickFind as string | null, rethrow: true });
    } else if ('find' in params) {
      await runView(view, params.find as FindRequest | null, sort, { rethrow: true });
    } else if ('sort' in params) {
      await runView(view, view.find, sort, { sortOnly: true, rethrow: true });
    } else {
      throw new ApiError(400, 'invalid-request', 'No find or sort operation provided');
    }
    if (view.unavailable) throw new ApiError(501, 'unsupported', view.unavailable);
    return { foundCount: view.foundCount };
  }
  if (action === 'go_to_record') {
    if (typeof params.recordId === 'number') {
      const targetId = params.recordId;
      const localIdx = view.records.findIndex((r) => r.recordId === targetId);
      if (localIdx >= 0) {
        select(localIdx);
      } else {
        const page = await api.updateView(file.id, view.viewId, { currentRecordId: targetId });
        view.revision = page.revision;
        view.offset = page.offset ?? 0;
        view.records = page.records;
        view.next = page.next;
        view.foundCount = page.foundCount ?? page.records.length;
        view.totalCount = page.totalCount;
        view.grandSummaries = page.grandSummaries;
        const idx = page.records.findIndex((r) => r.recordId === targetId);
        view.index = idx >= 0 ? idx : 0;
        view.portals.clear();
        view.charts.clear();
        render();
      }
      return { recordId: view.records[view.index]?.recordId ?? null };
    }
    const target = params.target;
    if (target === 'first') {
      if (view.offset > 0) await jumpToRecord(1, true);
      else select(0);
    } else if (target === 'last') {
      await jumpToRecord('last', true);
    } else if (target === 'prev') {
      if (view.index > 0) select(view.index - 1);
      else if (view.offset > 0) await jumpToRecord(view.offset, true);
    } else if (target === 'next') {
      if (view.index + 1 < view.records.length) select(view.index + 1);
      else if (view.next && (await loadMore()) && state.view === view) select(view.index + 1);
    } else if (typeof target === 'number' && Number.isInteger(target) && target >= 1) {
      const localIdx = target - 1 - view.offset;
      if (localIdx >= 0 && localIdx < view.records.length) select(localIdx);
      else await jumpToRecord(target, true);
    } else {
      throw new ApiError(400, 'invalid-request', 'Invalid record target');
    }
    return { recordId: view.records[view.index]?.recordId ?? null };
  }
  if (action === 'set_global') {
    const tableId = Number(params.tableId);
    const fieldId = Number(params.fieldId);
    const val = params.value === null || params.value === undefined ? '' : String(params.value);
    const rep = typeof params.repetition === 'number' ? params.repetition : 1;
    await saveSessionGlobal(file, tableId, fieldId, val, rep, true);
    return { tableId, fieldId, repetition: rep };
  }
  if (action === 'click_button') {
    const rec = view.records[view.index];
    const candidates: Array<{ obj: any; label: string }> = [];
    for (const o of walk(view.model.objects)) {
      if (o.kind !== 'button' && o.kind !== 'popover-button') continue;
      if (o.capability?.status !== 'supported') continue;
      if (o.hide?.kind === 'constant' && o.hide.hidden) continue;
      if (o.hide?.kind === 'undecoded') continue;
      if (rec?.hidden.has(o.id)) continue;
      const extraLabel = rec?.extras?.[String(o.id)]?.buttonLabel;
      const label = String(extraLabel ?? o.text ?? o.name ?? o.action?.scriptName ?? '').trim();
      if (typeof params.objectId === 'number') {
        if (o.id === params.objectId) candidates.push({ obj: o, label });
      } else if (typeof params.name === 'string' && params.name.trim()) {
        if (String(o.name ?? '').toLowerCase() === params.name.trim().toLowerCase()) candidates.push({ obj: o, label });
      } else if (typeof params.label === 'string' && params.label.trim()) {
        if (label.toLowerCase() === params.label.trim().toLowerCase()) candidates.push({ obj: o, label });
      }
    }
    if (!candidates.length) throw new ApiError(404, 'not-found', 'Matching button not found on active layout');
    if (candidates.length > 1) {
      throw new ApiError(400, 'ambiguous', `Ambiguous button match; specify objectId from: ${candidates.map((c) => `${c.obj.id} (${c.label})`).join(', ')}`);
    }
    const chosen = candidates[0].obj;
    if (chosen.kind === 'popover-button') {
      const btnEl = ui.stage.querySelector(`.fm-popover-button[data-object-id="${chosen.id}"]`) as HTMLButtonElement | null;
      btnEl?.click();
      return { clicked: true, objectId: chosen.id, action: 'popover' };
    }
    if (chosen.action?.step === 'Perform Script' && chosen.action.scriptId !== undefined) {
      const res = await executeButtonScript(chosen, rec?.recordId, true);
      return {
        clicked: true,
        objectId: chosen.id,
        action: 'script',
        ...(res ? { scriptResult: { mode: res.mode, scriptId: res.scriptId, scriptName: res.scriptName, ...(res.dialog ? { dialog: res.dialog } : {}), ...(res.exitResult !== undefined ? { exitResult: res.exitResult } : {}) } } : {}),
      };
    }
    const nav = chosen.action?.navigation;
    if (nav?.kind === 'layout') {
      ui.layout.value = String(nav.layoutId);
      await openLayout(nav.layoutId);
      return { clicked: true, objectId: chosen.id, action: 'layout', targetLayoutId: nav.layoutId };
    }
    if (nav?.kind === 'related') {
      await openRelatedTarget(nav.occurrenceId, nav.layoutId, rec?.recordId, true);
      return { clicked: true, objectId: chosen.id, action: 'related' };
    }
    return { clicked: true, objectId: chosen.id, action: 'none' };
  }
  throw new ApiError(400, 'invalid-request', `Unsupported action: ${action}`);
}

function connectAgentBridge(): void {
  const file = state.fileId ? state.files.get(state.fileId) : undefined;
  if (!file) return;
  disconnectAgentBridge(true);
  const dbId = file.id;
  const es = new EventSource(api.eventsUrl(dbId), { withCredentials: true });
  const entry: { dbId: string; es: EventSource; windowId?: string } = { dbId, es };
  agentBridge = entry;

  es.addEventListener('ready', (ev) => {
    if (agentBridge !== entry) return;
    try {
      const d = JSON.parse((ev as MessageEvent).data);
      entry.windowId = String(d.windowId ?? '');
      scheduleWindowStateSync();
    } catch {
      disconnectAgentBridge(true);
    }
  });

  es.addEventListener('detach', () => {
    if (agentBridge !== entry) return;
    disconnectAgentBridge(true);
  });

  es.addEventListener('design_changed', () => {
    if (agentBridge !== entry || entry.dbId !== state.fileId) return;
    if (hasDraft(state.view)) {
      notice('Layout updated on server — save or revert edits, then click ↻ to reload');
      return;
    }
    void refreshActiveFile({ quiet: true });
  });

  es.addEventListener('command', (ev) => {
    if (agentBridge !== entry || !entry.windowId) return;
    let payload: { cmdId?: string; action?: string; params?: Record<string, unknown> };
    try {
      payload = JSON.parse((ev as MessageEvent).data);
    } catch {
      return;
    }
    const cmdId = payload.cmdId;
    const action = payload.action;
    if (!cmdId || !action) return;
    void (async () => {
      try {
        const result = await executeAgentCommand(action, payload.params ?? {});
        if (agentBridge !== entry || !entry.windowId) return;
        await api.ackWindowCommand(entry.dbId, entry.windowId, { cmdId, ok: true, result, state: collectWindowState() });
      } catch (err) {
        if (agentBridge !== entry || !entry.windowId) return;
        const code = err instanceof ApiError ? err.code : 'command-failed';
        const message = err instanceof Error ? err.message : 'Command failed';
        await api.ackWindowCommand(entry.dbId, entry.windowId, { cmdId, ok: false, state: collectWindowState(), error: { code, message } }).catch(() => {});
      }
    })();
  });

  es.addEventListener('error', () => {
    if (agentBridge !== entry) return;
    if (es.readyState === EventSource.CLOSED) {
      disconnectAgentBridge(true);
    }
  });
}

// Agent UI bridge connects automatically on file open (no manual activation gate).

// ---------- boot ----------

async function boot(): Promise<void> {
  applyShellTheme(shellTheme());
  syncThemeButton();
  const want = readHash();
  try {
    const dbs = await api.session();
    for (const d of dbs) {
      try {
        await addFile(d);
      } catch (e) {
        if (!(e instanceof ApiError)) throw e;
      }
    }
  } catch {
    // not signed in
  }
  const urlParams = new URLSearchParams(window.location.search);
  const queryHostId = urlParams.get('hostId')?.trim();
  const first = want.fileId && state.files.has(want.fileId) ? want.fileId : state.files.keys().next().value;
  if (queryHostId && !want.fileId) {
    showSignIn();
  } else if (first) {
    await selectFile(first, want.fileId === first ? want.layoutId : undefined);
    if (want.fileId === first && want.inspect) void inspector.open(want.inspect);
  } else showSignIn(undefined, want.fileId ? 'Sign in to open this link.' : undefined);
}

// A pasted or edited link: open it if this tab is signed in to that file, otherwise ask for sign-in.
window.addEventListener('hashchange', () => {
  const want = readHash();
  if (!want.fileId) return;
  if (!state.files.has(want.fileId)) return showSignIn('', 'Sign in to open this link.');
  void (async () => {
    if (want.fileId !== state.fileId) await selectFile(want.fileId!, want.layoutId);
    else if (want.layoutId !== undefined && want.layoutId !== state.view?.layoutId) {
      ui.layout.value = String(want.layoutId);
      await openLayout(want.layoutId);
    }
    // Direct link to a definition: the server decides (uniform 403 when not admitted).
    if (want.inspect) void inspector.open(want.inspect);
  })();
});

void boot();
if ('serviceWorker' in navigator) {
  const hadController = !!navigator.serviceWorker.controller;
  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || reloading) return;
    reloading = true;
    window.location.reload();
  });
  navigator.serviceWorker
    .register('./sw.js', { scope: './', updateViaCache: 'none' })
    .then((reg) => { void reg.update().catch(() => {}); })
    .catch(() => {});
}
