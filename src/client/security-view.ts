// Manage Security workspace for openClient (Users / Accounts, Roles / Privilege Sets, Password updates).
import * as api from './api.ts';
import { ApiError } from './api.ts';
import { clear, h } from './dom.ts';

export interface SecurityViewOptions {
  dbId: string;
  databaseName: string;
  readOnly?: boolean;
  onNotice(msg: string): void;
  onChanged?(): void;
}

export interface SecurityViewHandle {
  destroy(): void;
  reload(): Promise<void>;
}

const BUILTIN_ROLE_IDS = new Set([1, 2, 3]);
const COMMON_EXT_PRIVS = ['fmapp', 'fmodata', 'fmrest', 'fmwebdirect'];

function isAllowedFlag(v: unknown): boolean {
  return v === true || v === 'yes';
}

function recordPresetFromSet(p: api.SecurityPrivilegeSet): 'all-view-edit-delete' | 'all-view-edit' | 'all-view' | 'all-none' {
  if (p.records === 'custom') return 'all-view-edit';
  if (isAllowedFlag(p.records.delete)) return 'all-view-edit-delete';
  if (isAllowedFlag(p.records.edit) || isAllowedFlag(p.records.create)) return 'all-view-edit';
  if (isAllowedFlag(p.records.view)) return 'all-view';
  return 'all-none';
}

function recordSummary(p: api.SecurityPrivilegeSet): string {
  if (p.records === 'custom') return 'Custom per-table';
  if (isAllowedFlag(p.records.delete)) return 'View, Create, Edit, Delete';
  if (isAllowedFlag(p.records.edit) || isAllowedFlag(p.records.create)) return 'View, Create, Edit';
  if (isAllowedFlag(p.records.view)) return 'View Only';
  return 'No Access';
}

function normalizeLevel(raw: string): 'modifiable' | 'viewOnly' | 'none' {
  const s = (raw || '').toLowerCase();
  if (s.includes('modif') || s === 'all') return 'modifiable';
  if (s.includes('view') || s.includes('exec')) return 'viewOnly';
  return 'none';
}

export function renderSecurityWorkspace(container: HTMLElement, opts: SecurityViewOptions): SecurityViewHandle {
  let dead = false;
  let activeTab: 'users' | 'roles' = 'users';
  let data: api.SecurityData | null = null;
  let editingUser: api.SecurityAccount | 'new' | null = null;
  let passwordUser: api.SecurityAccount | null = null;
  let editingRole: api.SecurityPrivilegeSet | 'new' | null = null;
  let errorMsg = '';

  const root = h('div', { class: 'sec-wrap' });
  clear(container);
  container.appendChild(root);

  const load = async () => {
    errorMsg = '';
    try {
      const res = await api.security(opts.dbId);
      if (dead) return;
      data = res.data;
    } catch (e) {
      if (dead) return;
      errorMsg = e instanceof ApiError ? e.message : 'Could not load security settings';
    }
    render();
  };

  const renderUserForm = (): HTMLElement => {
    const isNew = editingUser === 'new';
    const acct = isNew ? null : (editingUser as api.SecurityAccount);
    const sets = data?.privilegeSets ?? [];

    const nameInput = h('input', { type: 'text', required: true, value: acct?.name ?? '', placeholder: 'e.g. jane.doe' }) as HTMLInputElement;
    const roleSelect = h('select', {}, ...sets.map((s) =>
      h('option', { value: String(s.id), text: s.name, ...(acct?.privilegeSetId === s.id ? { selected: true } : {}) }),
    )) as HTMLSelectElement;
    if (isNew && sets.length) {
      const nonFull = sets.find((s) => s.id !== 1) ?? sets[0];
      roleSelect.value = String(nonFull.id);
    }
    const activeCheck = h('input', { type: 'checkbox', ...(acct ? (acct.active ? { checked: true } : {}) : { checked: true }) }) as HTMLInputElement;
    const descInput = h('input', { type: 'text', value: acct?.description ?? '', placeholder: 'Optional description' }) as HTMLInputElement;
    const credInput = h('input', { type: 'password', autocomplete: 'new-password', placeholder: isNew ? 'Initial password (optional)' : '' }) as HTMLInputElement;

    const formErr = h('p', { class: 'error', hidden: true });
    const submitBtn = h('button', { type: 'submit', class: 'primary', text: isNew ? 'Create User' : 'Save User' }) as HTMLButtonElement;

    const form = h('form', { class: 'sec-form' },
      h('h3', { text: isNew ? 'Add User' : `Edit User: ${acct?.name}` }),
      h('div', { class: 'sec-grid' },
        h('label', { class: 'sec-field' }, h('span', { text: 'Username' }), nameInput),
        h('label', { class: 'sec-field' }, h('span', { text: 'Role (Privilege Set)' }), roleSelect),
        ...(isNew ? [h('label', { class: 'sec-field' }, h('span', { text: 'Password' }), credInput)] : []),
        h('label', { class: 'sec-field' }, h('span', { text: 'Description' }), descInput),
      ),
      h('label', { class: 'sec-check' }, activeCheck, h('span', { text: 'Account active' })),
      formErr,
      h('div', { class: 'sec-actions' },
        submitBtn,
        h('button', { type: 'button', text: 'Cancel', onclick: () => { editingUser = null; render(); } }),
      ),
    );

    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      formErr.hidden = true;
      const name = nameInput.value.trim();
      if (!name) { formErr.textContent = 'Username is required'; formErr.hidden = false; return; }
      submitBtn.disabled = true;
      try {
        await api.upsertAccount(opts.dbId, {
          ...(acct ? { accountId: acct.id } : { type: 'filemaker' }),
          ...(isNew || name !== acct?.name ? { name } : {}),
          privilegeSetId: Number(roleSelect.value),
          active: activeCheck.checked,
          description: descInput.value.trim(),
          ...(isNew ? { credential: credInput.value } : {}),
        });
        editingUser = null;
        opts.onNotice(isNew ? `User "${name}" created.` : `User "${name}" updated.`);
        opts.onChanged?.();
        await load();
      } catch (e) {
        formErr.textContent = e instanceof ApiError ? e.message : 'Failed to save user';
        formErr.hidden = false;
        submitBtn.disabled = false;
      }
    });
    return form;
  };

  const renderPasswordForm = (acct: api.SecurityAccount): HTMLElement => {
    const credInput = h('input', { type: 'password', autocomplete: 'new-password', placeholder: 'New password (leave blank to clear)' }) as HTMLInputElement;
    const confirmInput = h('input', { type: 'password', autocomplete: 'new-password', placeholder: 'Confirm new password' }) as HTMLInputElement;
    const formErr = h('p', { class: 'error', hidden: true });
    const submitBtn = h('button', { type: 'submit', class: 'primary', text: 'Update Password' }) as HTMLButtonElement;

    const form = h('form', { class: 'sec-form' },
      h('h3', { text: `Update Password: ${acct.name}` }),
      h('div', { class: 'sec-grid' },
        h('label', { class: 'sec-field' }, h('span', { text: 'New Password' }), credInput),
        h('label', { class: 'sec-field' }, h('span', { text: 'Confirm Password' }), confirmInput),
      ),
      formErr,
      h('div', { class: 'sec-actions' },
        submitBtn,
        h('button', { type: 'button', text: 'Cancel', onclick: () => { passwordUser = null; render(); } }),
      ),
    );

    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      formErr.hidden = true;
      if (credInput.value !== confirmInput.value) {
        formErr.textContent = 'Passwords do not match';
        formErr.hidden = false;
        return;
      }
      submitBtn.disabled = true;
      try {
        await api.upsertAccount(opts.dbId, {
          accountId: acct.id,
          credential: credInput.value,
        });
        passwordUser = null;
        opts.onNotice(`Password updated for "${acct.name}".`);
        opts.onChanged?.();
        await load();
      } catch (e) {
        formErr.textContent = e instanceof ApiError ? e.message : 'Failed to update password';
        formErr.hidden = false;
        submitBtn.disabled = false;
      }
    });
    return form;
  };

  const renderRoleForm = (): HTMLElement => {
    const isNew = editingRole === 'new';
    const role = isNew ? null : (editingRole as api.SecurityPrivilegeSet);

    const nameInput = h('input', { type: 'text', required: true, value: role?.name ?? '', placeholder: 'e.g. Sales Team' }) as HTMLInputElement;
    const commentInput = h('input', { type: 'text', value: role?.comment ?? '', placeholder: 'Optional description' }) as HTMLInputElement;

    const recSelect = h('select', {},
      ...(role && role.records === 'custom' ? [h('option', { value: '__preserve__', text: 'Keep Custom Per-Table Access' })] : []),
      h('option', { value: 'all-view-edit-delete', text: 'View, Create, Edit & Delete All' }),
      h('option', { value: 'all-view-edit', text: 'View, Create & Edit All' }),
      h('option', { value: 'all-view', text: 'View Only All' }),
      h('option', { value: 'all-none', text: 'No Record Access' }),
    ) as HTMLSelectElement;
    recSelect.value = role ? (role.records === 'custom' ? '__preserve__' : recordPresetFromSet(role)) : 'all-view-edit';

    const makeLevelSelect = (val: string) => {
      const sel = h('select', {},
        h('option', { value: 'modifiable', text: 'Modifiable' }),
        h('option', { value: 'viewOnly', text: 'View / Execute Only' }),
        h('option', { value: 'none', text: 'No Access' }),
      ) as HTMLSelectElement;
      sel.value = normalizeLevel(val);
      return sel;
    };
    const layoutsSel = makeLevelSelect(role?.layouts ?? 'viewOnly');
    const scriptsSel = makeLevelSelect(role?.scripts ?? 'viewOnly');
    const vlSel = makeLevelSelect(role?.valueLists ?? 'viewOnly');

    const existingExt = new Set(role?.extendedPrivileges ?? ['fmapp']);
    const extChecks = new Map<string, HTMLInputElement>();
    const extWrap = h('div', { class: 'sec-ext-list' },
      ...COMMON_EXT_PRIVS.map((kw) => {
        const cb = h('input', { type: 'checkbox', ...(existingExt.has(kw) ? { checked: true } : {}) }) as HTMLInputElement;
        extChecks.set(kw, cb);
        return h('label', { class: 'sec-check' }, cb, h('span', { text: kw }));
      }),
    );

    const formErr = h('p', { class: 'error', hidden: true });
    const submitBtn = h('button', { type: 'submit', class: 'primary', text: isNew ? 'Create Role' : 'Save Role' }) as HTMLButtonElement;

    const form = h('form', { class: 'sec-form' },
      h('h3', { text: isNew ? 'Add Role (Privilege Set)' : `Edit Role: ${role?.name}` }),
      h('div', { class: 'sec-grid' },
        h('label', { class: 'sec-field' }, h('span', { text: 'Role Name' }), nameInput),
        h('label', { class: 'sec-field' }, h('span', { text: 'Records' }), recSelect),
        h('label', { class: 'sec-field' }, h('span', { text: 'Layouts' }), layoutsSel),
        h('label', { class: 'sec-field' }, h('span', { text: 'Scripts' }), scriptsSel),
        h('label', { class: 'sec-field' }, h('span', { text: 'Value Lists' }), vlSel),
        h('label', { class: 'sec-field' }, h('span', { text: 'Comment' }), commentInput),
      ),
      h('div', { class: 'sec-field' }, h('span', { text: 'Extended Privileges' }), extWrap),
      formErr,
      h('div', { class: 'sec-actions' },
        submitBtn,
        h('button', { type: 'button', text: 'Cancel', onclick: () => { editingRole = null; render(); } }),
      ),
    );

    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      formErr.hidden = true;
      const name = nameInput.value.trim();
      if (!name) { formErr.textContent = 'Role name is required'; formErr.hidden = false; return; }
      submitBtn.disabled = true;
      try {
        const res = await api.upsertPrivilegeSet(opts.dbId, {
          ...(role ? { privilegeSetId: role.id } : {}),
          name,
          comment: commentInput.value.trim(),
          ...(recSelect.value !== '__preserve__'
            ? { records: recSelect.value as 'all-view-edit-delete' | 'all-view-edit' | 'all-view' | 'all-none' }
            : {}),
          layouts: layoutsSel.value as 'modifiable' | 'viewOnly' | 'none',
          scripts: scriptsSel.value as 'modifiable' | 'viewOnly' | 'none',
          valueLists: vlSel.value as 'modifiable' | 'viewOnly' | 'none',
        });
        const newId: number | undefined = role?.id ?? res.data?.results?.[0]?.id;
        if (newId !== undefined && data) {
          for (const [kw, cb] of extChecks) {
            const ep = data.extendedPrivileges.find((e) => e.keyword.toLowerCase() === kw);
            const had = ep ? ep.privilegeSetIds.includes(newId) : false;
            if (cb.checked !== had) {
              const nextIds = ep
                ? (cb.checked ? [...new Set([...ep.privilegeSetIds, newId])] : ep.privilegeSetIds.filter((x) => x !== newId))
                : (cb.checked ? [newId] : []);
              await api.upsertExtendedPrivilege(opts.dbId, {
                ...(ep ? { extendedPrivilegeId: ep.id } : { keyword: kw }),
                privilegeSetIds: nextIds,
              });
            }
          }
        }
        editingRole = null;
        opts.onNotice(isNew ? `Role "${name}" created.` : `Role "${name}" updated.`);
        opts.onChanged?.();
        await load();
      } catch (e) {
        formErr.textContent = e instanceof ApiError ? e.message : 'Failed to save role';
        formErr.hidden = false;
        submitBtn.disabled = false;
      }
    });
    return form;
  };

  const render = () => {
    clear(root);

    const header = h('div', { class: 'sec-head' },
      h('div', { class: 'sec-tabs', role: 'tablist' },
        h('button', {
          type: 'button', role: 'tab', 'aria-selected': String(activeTab === 'users'),
          class: activeTab === 'users' ? 'active' : '', text: `Users (${data?.accounts.length ?? 0})`,
          onclick: () => { activeTab = 'users'; editingRole = null; render(); },
        }),
        h('button', {
          type: 'button', role: 'tab', 'aria-selected': String(activeTab === 'roles'),
          class: activeTab === 'roles' ? 'active' : '', text: `Roles (${data?.privilegeSets.length ?? 0})`,
          onclick: () => { activeTab = 'roles'; editingUser = null; passwordUser = null; render(); },
        }),
      ),
      h('div', { class: 'sec-actions' },
        ...(!opts.readOnly && activeTab === 'users' ? [
          h('button', {
            type: 'button', class: 'primary', text: '+ Add User',
            onclick: () => { passwordUser = null; editingUser = 'new'; render(); },
          }),
        ] : []),
        ...(!opts.readOnly && activeTab === 'roles' ? [
          h('button', {
            type: 'button', class: 'primary', text: '+ Add Role',
            onclick: () => { editingRole = 'new'; render(); },
          }),
        ] : []),
      ),
    );
    root.appendChild(header);

    if (errorMsg) {
      root.appendChild(h('p', { class: 'error', text: errorMsg }));
      return;
    }
    if (!data) {
      root.appendChild(h('p', { class: 'muted', text: 'Loading security settings…' }));
      return;
    }

    if (activeTab === 'users') {
      if (editingUser) root.appendChild(renderUserForm());
      if (passwordUser) root.appendChild(renderPasswordForm(passwordUser));

      const tbl = h('table', { class: 'sec-table' },
        h('thead', {}, h('tr', {},
          h('th', { text: 'User' }),
          h('th', { text: 'Role' }),
          h('th', { text: 'Status' }),
          h('th', { text: 'Type' }),
          h('th', { text: 'Actions' }),
        )),
        h('tbody', {}, ...data.accounts.map((a) => {
          const isGuest = a.name === '[Guest]' || a.name === '[\uE002]';
          const actions = h('div', { class: 'sec-actions' });
          if (!opts.readOnly) {
            actions.appendChild(h('button', {
              type: 'button', text: 'Edit',
              onclick: () => { passwordUser = null; editingUser = a; render(); },
            }));
            if (a.type === 'filemaker' && !isGuest) {
              actions.appendChild(h('button', {
                type: 'button', text: 'Password',
                onclick: () => { editingUser = null; passwordUser = a; render(); },
              }));
            }
            if (!isGuest) {
              actions.appendChild(h('button', {
                type: 'button', class: 'danger', text: 'Delete',
                onclick: async () => {
                  try {
                    await api.deleteAccount(opts.dbId, a.id);
                    opts.onNotice(`User "${a.name}" deleted.`);
                    opts.onChanged?.();
                    await load();
                  } catch (e) {
                    opts.onNotice(e instanceof ApiError ? e.message : 'Could not delete user');
                  }
                },
              }));
            }
          }
          return h('tr', {},
            h('td', {},
              h('strong', { text: isGuest ? '[Guest]' : a.name }),
              ...(a.description ? [h('div', { class: 'sec-sub', text: a.description })] : []),
            ),
            h('td', { text: a.privilegeSet ?? '—' }),
            h('td', {}, h('span', { class: a.active ? 'sec-pill ok' : 'sec-pill', text: a.active ? 'Active' : 'Inactive' })),
            h('td', { text: a.type === 'external' ? 'External' : 'FileMaker' }),
            h('td', {}, actions),
          );
        })),
      );
      root.appendChild(h('div', { class: 'sec-table-wrap' }, tbl));
      return;
    }

    // Roles tab
    if (editingRole) root.appendChild(renderRoleForm());

    const tbl = h('table', { class: 'sec-table' },
      h('thead', {}, h('tr', {},
        h('th', { text: 'Role (Privilege Set)' }),
        h('th', { text: 'Records' }),
        h('th', { text: 'Extended Privileges' }),
        h('th', { text: 'Users' }),
        h('th', { text: 'Actions' }),
      )),
      h('tbody', {}, ...data.privilegeSets.map((p) => {
        const isBuiltin = BUILTIN_ROLE_IDS.has(p.id);
        const actions = h('div', { class: 'sec-actions' });
        if (!opts.readOnly && p.id !== 1) {
          actions.appendChild(h('button', {
            type: 'button', text: 'Edit',
            onclick: () => { editingRole = p; render(); },
          }));
          if (!isBuiltin) {
            actions.appendChild(h('button', {
              type: 'button', class: 'danger', text: 'Delete',
              onclick: async () => {
                try {
                  await api.deletePrivilegeSet(opts.dbId, p.id);
                  opts.onNotice(`Role "${p.name}" deleted.`);
                  opts.onChanged?.();
                  await load();
                } catch (e) {
                  opts.onNotice(e instanceof ApiError ? e.message : 'Could not delete role');
                }
              },
            }));
          }
        }
        return h('tr', {},
          h('td', {},
            h('strong', { text: p.name }),
            ...(p.comment ? [h('div', { class: 'sec-sub', text: p.comment })] : []),
          ),
          h('td', { text: recordSummary(p) }),
          h('td', { class: 'sec-mono', text: p.extendedPrivileges.join(', ') || '—' }),
          h('td', { text: String(p.accountCount) }),
          h('td', {}, actions),
        );
      })),
    );
    root.appendChild(h('div', { class: 'sec-table-wrap' }, tbl));
  };

  void load();

  return {
    destroy() {
      dead = true;
      clear(container);
    },
    reload: load,
  };
}
