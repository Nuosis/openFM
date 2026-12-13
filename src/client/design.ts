// Structured native Schema & Relationships design panel (WO-4 / C2).
// Shown only when the server reports `operations.designWrite === true` (native Full Access).
// Every change commits natively via /api/client/v1/databases/{id}/design/* and refreshes from the committed generation.
import * as api from './api.ts';
import { h } from './dom.ts';
import type { FileState } from './state.ts';

export interface DesignPanelHost {
  onCommitted: (message: string) => Promise<void>;
  onClose: () => void;
}

export function renderDesignPanel(file: FileState, host: DesignPanelHost): HTMLElement {
  const root = h('div', { class: 'panel design-panel' });
  const errBox = h('p', { class: 'error', role: 'alert', hidden: true });
  let busy = false;

  const setErr = (msg?: string) => {
    errBox.textContent = msg ?? '';
    errBox.hidden = !msg;
  };

  const run = async (fn: () => Promise<string>) => {
    if (busy) return;
    busy = true;
    setErr();
    try {
      const msg = await fn();
      await host.onCommitted(msg);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Design update failed');
    } finally {
      busy = false;
    }
  };

  const head = h(
    'div',
    { class: 'panel-head' },
    h('strong', { text: 'Schema & Relationships' }),
    h('button', { type: 'button', text: 'Close', onclick: () => host.onClose() }),
  );
  root.append(head, errBox);

  const grid = h('div', { class: 'design-grid' });

  // 1. Add Table
  const tblName = h('input', { type: 'text', placeholder: 'Table name', maxlength: 64, required: true }) as HTMLInputElement;
  const initField = h('input', { type: 'text', placeholder: 'Initial field (optional)', maxlength: 64 }) as HTMLInputElement;
  const initType = h(
    'select',
    { 'aria-label': 'Initial field type' },
    h('option', { value: 'text', text: 'Text' }),
    h('option', { value: 'number', text: 'Number' }),
  ) as HTMLSelectElement;
  const addTblForm = h(
    'form',
    {
      class: 'design-card',
      onsubmit: (e: Event) => {
        e.preventDefault();
        const name = tblName.value.trim();
        const fName = initField.value.trim();
        const fields = fName ? [{ name: fName, type: initType.value as 'text' | 'number' }] : undefined;
        void run(async () => {
          const r = await api.addTable(file.id, { name, ...(fields ? { fields } : {}), expectedGeneration: file.generation });
          return `Table "${name}" created (gen ${r.data.generation})`;
        });
      },
    },
    h('h3', { text: 'Add table' }),
    h('label', {}, 'Name', tblName),
    h('label', {}, 'First field', initField),
    h('label', {}, 'First field type', initType),
    h('button', { type: 'submit', class: 'primary', text: 'Add table' }),
  );

  // 2. Add Field
  const fieldTbl = h(
    'select',
    { 'aria-label': 'Target table' },
    ...file.tables.map((t) => h('option', { value: String(t.id), text: t.name })),
  ) as HTMLSelectElement;
  const fieldName = h('input', { type: 'text', placeholder: 'Field name', maxlength: 64, required: true }) as HTMLInputElement;
  const fieldType = h(
    'select',
    { 'aria-label': 'Field type' },
    h('option', { value: 'text', text: 'Text' }),
    h('option', { value: 'number', text: 'Number' }),
  ) as HTMLSelectElement;
  const fieldIndex = h(
    'select',
    { 'aria-label': 'Field index' },
    h('option', { value: 'none', text: 'None' }),
    h('option', { value: 'minimal', text: 'Minimal (empty table)' }),
  ) as HTMLSelectElement;
  const addFldForm = h(
    'form',
    {
      class: 'design-card',
      onsubmit: (e: Event) => {
        e.preventDefault();
        const tableId = Number(fieldTbl.value);
        const name = fieldName.value.trim();
        void run(async () => {
          const r = await api.addField(file.id, {
            tableId,
            name,
            type: fieldType.value as 'text' | 'number',
            index: fieldIndex.value as 'none' | 'minimal',
            expectedGeneration: file.generation,
          });
          return `Field "${name}" added (gen ${r.data.generation})`;
        });
      },
    },
    h('h3', { text: 'Add field' }),
    h('label', {}, 'Table', fieldTbl),
    h('label', {}, 'Name', fieldName),
    h('label', {}, 'Type', fieldType),
    h('label', {}, 'Index', fieldIndex),
    h('button', { type: 'submit', class: 'primary', text: 'Add field' }),
  );

  // 3. Field Validation Options
  const optTbl = h(
    'select',
    { 'aria-label': 'Options table' },
    ...file.tables.map((t) => h('option', { value: String(t.id), text: t.name })),
  ) as HTMLSelectElement;
  const optFld = h('select', { 'aria-label': 'Options field' }) as HTMLSelectElement;
  const optReq = h('input', { type: 'checkbox' }) as HTMLInputElement;
  const optUniq = h('input', { type: 'checkbox' }) as HTMLInputElement;
  const optAlways = h('input', { type: 'checkbox' }) as HTMLInputElement;
  const syncOptValues = () => {
    const t = file.tables.find((x) => x.id === Number(optTbl.value));
    const f = t?.fields?.find((x: any) => x.id === Number(optFld.value));
    optReq.checked = f?.validation?.required === true;
    optUniq.checked = f?.validation?.unique === true;
    optAlways.checked = f?.validation?.alwaysValidate === true;
  };
  const syncOptFields = () => {
    const t = file.tables.find((x) => x.id === Number(optTbl.value));
    optFld.replaceChildren(
      ...(t?.fields ?? [])
        .filter((f: any) => f.kind === 'normal' && (f.type === 'text' || f.type === 'number'))
        .map((f: any) => h('option', { value: String(f.id), text: f.name })),
    );
    syncOptValues();
  };
  optTbl.addEventListener('change', syncOptFields);
  optFld.addEventListener('change', syncOptValues);
  syncOptFields();
  const optForm = h(
    'form',
    {
      class: 'design-card',
      onsubmit: (e: Event) => {
        e.preventDefault();
        const tableId = Number(optTbl.value);
        const fieldId = Number(optFld.value);
        void run(async () => {
          const r = await api.updateFieldOptions(file.id, {
            tableId,
            fieldId,
            required: optReq.checked,
            unique: optUniq.checked,
            alwaysValidate: optAlways.checked,
            expectedGeneration: file.generation,
          });
          return `Field options updated (gen ${r.data.generation})`;
        });
      },
    },
    h('h3', { text: 'Field validation' }),
    h('label', {}, 'Table', optTbl),
    h('label', {}, 'Field', optFld),
    h('label', { class: 'check' }, optReq, ' Required (Not empty)'),
    h('label', { class: 'check' }, optUniq, ' Unique'),
    h('label', { class: 'check' }, optAlways, ' Always validate'),
    h('button', { type: 'submit', class: 'primary', text: 'Save options' }),
  );

  // 4. Add Table Occurrence
  const occName = h('input', { type: 'text', placeholder: 'Occurrence name', maxlength: 64, required: true }) as HTMLInputElement;
  const occTbl = h(
    'select',
    { 'aria-label': 'Base table' },
    ...file.tables.map((t) => h('option', { value: String(t.id), text: t.name })),
  ) as HTMLSelectElement;
  const occForm = h(
    'form',
    {
      class: 'design-card',
      onsubmit: (e: Event) => {
        e.preventDefault();
        const name = occName.value.trim();
        const tableId = Number(occTbl.value);
        void run(async () => {
          const r = await api.addTableOccurrence(file.id, { name, tableId, expectedGeneration: file.generation });
          return `Occurrence "${name}" created (gen ${r.data.generation})`;
        });
      },
    },
    h('h3', { text: 'Add table occurrence' }),
    h('label', {}, 'Base table', occTbl),
    h('label', {}, 'Name', occName),
    h('button', { type: 'submit', class: 'primary', text: 'Add occurrence' }),
  );

  // 5. Add Equality Relationship
  const occList = [...file.occurrences.entries()];
  const relLeftOcc = h(
    'select',
    { 'aria-label': 'Left occurrence' },
    ...occList.map(([id, name]) => h('option', { value: String(id), text: name })),
  ) as HTMLSelectElement;
  const relLeftFld = h('select', { 'aria-label': 'Left field' }) as HTMLSelectElement;
  const relRightOcc = h(
    'select',
    { 'aria-label': 'Right occurrence' },
    ...occList.map(([id, name]) => h('option', { value: String(id), text: name })),
  ) as HTMLSelectElement;
  if (occList.length > 1) relRightOcc.selectedIndex = occList.length - 1;
  const relRightFld = h('select', { 'aria-label': 'Right field' }) as HTMLSelectElement;

  const populateOccFields = (occSel: HTMLSelectElement, fldSel: HTMLSelectElement) => {
    const tid = file.occurrenceTables.get(Number(occSel.value));
    const t = file.tables.find((x) => x.id === tid);
    fldSel.replaceChildren(
      ...(t?.fields ?? [])
        .filter((f: any) => f.type === 'text' || f.type === 'number')
        .map((f: any) => h('option', { value: String(f.id), text: f.name })),
    );
  };
  relLeftOcc.addEventListener('change', () => populateOccFields(relLeftOcc, relLeftFld));
  relRightOcc.addEventListener('change', () => populateOccFields(relRightOcc, relRightFld));
  populateOccFields(relLeftOcc, relLeftFld);
  populateOccFields(relRightOcc, relRightFld);

  const relForm = h(
    'form',
    {
      class: 'design-card',
      onsubmit: (e: Event) => {
        e.preventDefault();
        void run(async () => {
          const r = await api.addRelationship(file.id, {
            leftOccurrenceId: Number(relLeftOcc.value),
            leftFieldId: Number(relLeftFld.value),
            rightOccurrenceId: Number(relRightOcc.value),
            rightFieldId: Number(relRightFld.value),
            operator: '=',
            expectedGeneration: file.generation,
          });
          return `Relationship created (gen ${r.data.generation})`;
        });
      },
    },
    h('h3', { text: 'Add relationship (=)' }),
    h('label', {}, 'Left occurrence', relLeftOcc),
    h('label', {}, 'Left field', relLeftFld),
    h('label', {}, 'Right occurrence', relRightOcc),
    h('label', {}, 'Right field', relRightFld),
    h('button', { type: 'submit', class: 'primary', text: 'Add relationship' }),
  );

  // 6. Add Unstored Calculation Field (C3)
  const calcOcc = h(
    'select',
    { 'aria-label': 'Calculation context occurrence' },
    ...occList.map(([id, name]) => h('option', { value: String(id), text: name })),
  ) as HTMLSelectElement;
  const calcName = h('input', { type: 'text', placeholder: 'Calculation field name', maxlength: 64, required: true }) as HTMLInputElement;
  const calcType = h(
    'select',
    { 'aria-label': 'Calculation result type' },
    h('option', { value: 'text', text: 'Text' }),
    h('option', { value: 'number', text: 'Number' }),
  ) as HTMLSelectElement;
  const calcFormula = h('input', { type: 'text', placeholder: 'e.g. Upper(Status)', maxlength: 2000, required: true }) as HTMLInputElement;
  const calcForm = h(
    'form',
    {
      class: 'design-card',
      onsubmit: (e: Event) => {
        e.preventDefault();
        const occId = Number(calcOcc.value);
        const tableId = file.occurrenceTables.get(occId);
        if (!tableId) return;
        const name = calcName.value.trim();
        const formula = calcFormula.value.trim();
        void run(async () => {
          const r = await api.setFieldCalculation(file.id, {
            tableId,
            name,
            resultType: calcType.value as 'text' | 'number',
            contextOccurrenceId: occId,
            formula,
            expectedGeneration: file.generation,
          });
          return `Calculation "${name}" added (gen ${r.data.generation})`;
        });
      },
    },
    h('h3', { text: 'Add calculation' }),
    h('label', {}, 'Context', calcOcc),
    h('label', {}, 'Field name', calcName),
    h('label', {}, 'Result type', calcType),
    h('label', {}, 'Formula', calcFormula),
    h('button', { type: 'submit', class: 'primary', text: 'Add calculation' }),
  );

  // 7. Add Straight-Line Script (C3)
  const scrName = h('input', { type: 'text', placeholder: 'Script name', maxlength: 64, required: true }) as HTMLInputElement;
  const scrOcc = h(
    'select',
    { 'aria-label': 'Script target occurrence' },
    ...occList.map(([id, name]) => h('option', { value: String(id), text: name })),
  ) as HTMLSelectElement;
  const scrFld = h('select', { 'aria-label': 'Script target field' }) as HTMLSelectElement;
  const populateWritableOccFields = (occSel: HTMLSelectElement, fldSel: HTMLSelectElement) => {
    const tid = file.occurrenceTables.get(Number(occSel.value));
    const t = file.tables.find((x) => x.id === tid);
    fldSel.replaceChildren(
      ...(t?.fields ?? [])
        .filter((f: any) => f.kind === 'normal' && !f.global && (f.type === 'text' || f.type === 'number'))
        .map((f: any) => h('option', { value: String(f.id), text: f.name })),
    );
  };
  scrOcc.addEventListener('change', () => populateWritableOccFields(scrOcc, scrFld));
  populateWritableOccFields(scrOcc, scrFld);
  const scrVal = h('input', { type: 'text', placeholder: 'e.g. "APPROVED"', maxlength: 500, required: true }) as HTMLInputElement;
  const scrDlgMsg = h('input', { type: 'text', placeholder: 'Optional dialog message formula', maxlength: 500 }) as HTMLInputElement;
  const scrForm = h(
    'form',
    {
      class: 'design-card',
      onsubmit: (e: Event) => {
        e.preventDefault();
        const name = scrName.value.trim();
        const occId = Number(scrOcc.value);
        const fieldId = Number(scrFld.value);
        const steps: any[] = [
          { type: 'set_field', occurrenceId: occId, fieldId, valueFormula: scrVal.value.trim() },
          { type: 'commit_records', noDialog: true },
        ];
        if (scrDlgMsg.value.trim()) {
          steps.push({ type: 'show_custom_dialog', titleFormula: JSON.stringify(name), messageFormula: scrDlgMsg.value.trim() });
        }
        steps.push({ type: 'exit_script', resultFormula: '"OK"' });
        void run(async () => {
          const r = await api.upsertScript(file.id, { name, steps, expectedGeneration: file.generation });
          return `Script "${name}" created (gen ${r.data.generation})`;
        });
      },
    },
    h('h3', { text: 'Add script' }),
    h('label', {}, 'Name', scrName),
    h('label', {}, 'Occurrence', scrOcc),
    h('label', {}, 'Set field', scrFld),
    h('label', {}, 'Value formula', scrVal),
    h('label', {}, 'Dialog message (optional)', scrDlgMsg),
    h('button', { type: 'submit', class: 'primary', text: 'Add script' }),
  );

  // 8. Add Layout Object (Field or Perform Script Button) (C3)
  const laySel = h(
    'select',
    { 'aria-label': 'Target layout' },
    ...file.layouts.map((l) => h('option', { value: String(l.id), text: l.name })),
  ) as HTMLSelectElement;
  const objKind = h(
    'select',
    { 'aria-label': 'Object kind' },
    h('option', { value: 'field', text: 'Field' }),
    h('option', { value: 'button', text: 'Perform Script button' }),
  ) as HTMLSelectElement;
  const objName = h('input', { type: 'text', placeholder: 'Object name / button label', maxlength: 64 }) as HTMLInputElement;
  const objOcc = h(
    'select',
    { 'aria-label': 'Field occurrence' },
    ...occList.map(([id, name]) => h('option', { value: String(id), text: name })),
  ) as HTMLSelectElement;
  const objFld = h('select', { 'aria-label': 'Layout field' }) as HTMLSelectElement;
  const populateAnyOccFields = (occSel: HTMLSelectElement, fldSel: HTMLSelectElement) => {
    const tid = file.occurrenceTables.get(Number(occSel.value));
    const t = file.tables.find((x) => x.id === tid);
    fldSel.replaceChildren(
      ...(t?.fields ?? []).map((f: any) => h('option', { value: String(f.id), text: f.name })),
    );
  };
  objOcc.addEventListener('change', () => populateAnyOccFields(objOcc, objFld));
  populateAnyOccFields(objOcc, objFld);
  const objScript = h('select', { 'aria-label': 'Button script' }) as HTMLSelectElement;
  void api.listScripts(file.id).then((r) => {
    objScript.replaceChildren(
      ...(r.data.scripts ?? []).map((s) => h('option', { value: String(s.id), text: s.name })),
    );
  }).catch(() => {});
  const objTop = h('input', { type: 'number', value: '112' }) as HTMLInputElement;
  const objLeft = h('input', { type: 'number', value: '20' }) as HTMLInputElement;
  const fldOccWrap = h('label', {}, 'Occurrence', objOcc);
  const fldWrap = h('label', {}, 'Field', objFld);
  const scrWrap = h('label', { hidden: true }, 'Script', objScript);
  objKind.addEventListener('change', () => {
    const isBtn = objKind.value === 'button';
    fldOccWrap.hidden = isBtn;
    fldWrap.hidden = isBtn;
    scrWrap.hidden = !isBtn;
  });
  const objForm = h(
    'form',
    {
      class: 'design-card',
      onsubmit: (e: Event) => {
        e.preventDefault();
        const layoutId = Number(laySel.value);
        const top = Number(objTop.value) || 112;
        const left = Number(objLeft.value) || 20;
        const kind = objKind.value as 'field' | 'button';
        const name = objName.value.trim() || undefined;
        void run(async () => {
          const r = await api.upsertLayoutObject(
            file.id,
            kind === 'field'
              ? {
                  layoutId,
                  kind: 'field',
                  name,
                  occurrenceId: Number(objOcc.value),
                  fieldId: Number(objFld.value),
                  bounds: { top, left, bottom: top + 24, right: left + 160 },
                  expectedGeneration: file.generation,
                }
              : {
                  layoutId,
                  kind: 'button',
                  name,
                  label: name ?? 'Run Script',
                  scriptId: Number(objScript.value),
                  bounds: { top, left, bottom: top + 28, right: left + 120 },
                  expectedGeneration: file.generation,
                },
          );
          return `Layout ${kind} added (gen ${r.data.generation})`;
        });
      },
    },
    h('h3', { text: 'Add layout object' }),
    h('label', {}, 'Layout', laySel),
    h('label', {}, 'Kind', objKind),
    h('label', {}, 'Name / label', objName),
    fldOccWrap,
    fldWrap,
    scrWrap,
    h('label', {}, 'Top (px)', objTop),
    h('label', {}, 'Left (px)', objLeft),
    h('button', { type: 'submit', class: 'primary', text: 'Add to layout' }),
  );

  grid.append(addTblForm, addFldForm, optForm, occForm, relForm, calcForm, scrForm, objForm);
  root.append(grid);
  return root;
}
