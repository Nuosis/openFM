#!/usr/bin/env node
// C1b B-STYLE backend scenario (B1) against a RUNNING server over HTTPS.
//   node evals/client/styles.mjs --base https://127.0.0.1:7443 --ca runtime/tls/ca.pem --out fixtures/runs/<run-id> \
//     [--xml-dir fixtures/runs/cp0-oracle]
// Independent reference: FileMaker's own theme CSS inside the FMSaveAsXML export (ops/client-cases/run.sh), parsed
// here; the server never reads that XML. Compared: element defaults' normal `.self` allowlisted properties. Native
// pixel parity is NOT ASSESSED (no rendered FileMaker reference).
import { readFileSync } from 'node:fs';
import { data, finish, get, publicSessions, setup } from './lib.mjs';

const S = 'C1b-styles';
const ELEMENTS = { 61: 'edit_box', 70: 'text_box', 80: 'button', 83: 'portal', 32: 'header', 34: 'body', 38: 'footer' };

/** `<element>:normal .self { ... }` declarations of one theme's CSS in the XML export. */
function xmlThemeCss(xml, themeId) {
  const m = new RegExp(`<Theme [^>]*id="${themeId}"[^>]*>([\\s\\S]*?)</Theme>`).exec(xml);
  if (!m) return undefined;
  const blocks = new Map();
  for (const b of m[1].matchAll(/(^|\n)([a-z_]+):normal \.self\s*\{([^}]*)\}/g)) {
    const decl = {};
    for (const d of b[3].split(';')) { const i = d.indexOf(':'); if (i > 0) decl[d.slice(0, i).trim()] = d.slice(i + 1).trim(); }
    blocks.set(b[2], decl);
  }
  return blocks;
}

const pct = (x) => Math.round((Number(x) * 255) / 100);
function xmlColor(v) {
  const m = /^rgba\(([\d.]+)%,([\d.]+)%,([\d.]+)%,([\d.]+)\)$/.exec(v ?? '');
  return m ? { r: pct(m[1]), g: pct(m[2]), b: pct(m[3]), alpha: Number(m[4]) } : undefined;
}
const pt = (v) => { const m = /^([\d.]+)pt(?: ([\d.]+)pt)?$/.exec(v ?? ''); return m && (m[2] === undefined || m[2] === m[1]) ? Number(m[1]) : undefined; };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Compare the API's resolved `.self` style with XML declarations; returns mismatches (only allowlisted, decodable properties). */
function compare(api, decl) {
  const bad = [];
  const want = (name, expected, got) => { if (expected !== undefined && !same(expected, got)) bad.push({ property: name, expected, got }); };
  want('color', xmlColor(decl.color), api.color);
  want('background-color', xmlColor(decl['background-color']), api.backgroundColor);
  for (const s of ['top', 'right', 'bottom', 'left']) {
    want(`border-${s}-color`, xmlColor(decl[`border-${s}-color`]), api.border?.[s]?.color);
    want(`border-${s}-style`, decl[`border-${s}-style`], api.border?.[s]?.style);
    want(`border-${s}-width`, pt(decl[`border-${s}-width`]), api.border?.[s]?.width);
    want(`padding-${s}`, pt(decl[`padding-${s}`]), api.padding?.[s]);
  }
  for (const [c, k] of [['top-left', 'topLeft'], ['top-right', 'topRight'], ['bottom-right', 'bottomRight'], ['bottom-left', 'bottomLeft']]) want(`border-${c}-radius`, pt(decl[`border-${c}-radius`]), api.radius?.[k]);
  want('font-size', pt(decl['font-size']), api.fontSize);
  want('font-weight', decl['font-weight'], api.fontWeight);
  want('font-style', decl['font-style'], api.fontStyle);
  want('text-align', decl['text-align'], api.textAlign);
  return bad;
}

async function main() {
  const { out, report, client, args } = setup();
  const dir = args['xml-dir'] ?? 'fixtures/runs/cp0-oracle';
  const { charts, flicks } = await publicSessions(client);
  if (charts.status !== 201 || flicks.status !== 201) { report.notAssessed(S, 'all style checks', `sign-in failed (${charts.status}/${flicks.status})`); return finish(report, out, 'styles'); }
  for (const [name, s, themes] of [['Charts', charts, [1, 5]], ['Flicks', flicks, [6]]]) {
    const xml = readFileSync(`${dir}/${name}.xml`, 'utf8');
    for (const id of themes) {
      const r = await get(s, `/themes/${id}`);
      const t = data(r);
      const css = xmlThemeCss(xml, id);
      report.check(S, `${name} theme ${id}: served with typed elements and an honest fidelity flag`, r.status === 200 && t?.themeId === id && Array.isArray(t.elements) && t.fidelity === (t.unknownProperties.length || t.elements.some((e) => e.style.fidelity === 'partial') ? 'partial' : 'complete'), { status: r.status, fidelity: t?.fidelity });
      // Only string values can carry CSS: JSON's own braces are structure, not content (B1b eval fix).
      const strings = [];
      const collect = (v) => { if (typeof v === 'string') strings.push(v); else if (v && typeof v === 'object') for (const x of Object.values(v)) collect(x); };
      collect(t ?? {});
      const cssLike = strings.filter((v) => /url\(|linear-gradient|[{};]|@import|expression\(|<\/?[a-z]/i.test(v));
      report.check(S, `${name} theme ${id}: no string value carries CSS text, selectors, URLs, gradients or markup`, cssLike.length === 0, { cssLike: cssLike.slice(0, 5) });
      // B1b: every unknown native property is classified; ignored ones never make a style partial.
      report.check(S, `${name} theme ${id}: every unknown native property id is classified`, (t?.unknownProperties ?? []).every((u) => ['decoded', 'ignored', 'unsupported', 'unknown'].includes(u.classification)), { unknown: (t?.unknownProperties ?? []).filter((u) => !u.classification).map((u) => u.propertyId) });
      const ignoredReasons = new Set(['non-normal-state', 'rendering-model', 'zero-offset', 'no-border-image', 'state-only-switch', 'full-size', 'no-css-counterpart']);
      report.check(S, `${name} theme ${id}: fidelity 'partial' only with a visible unsupported property, never from ignored ones`, (t?.elements ?? []).every((e) => (e.style.fidelity === 'partial') === (e.style.unsupported.length > 0) && e.style.unsupported.every((u) => !ignoredReasons.has(u.reason))), {});
      const tab = t?.elements?.find((e) => e.element === 82);
      const tabCss = css?.get('tab_panel');
      if (tab && tabCss?.['-fm-tab-top-left-radius']) report.check(S, `${name} theme ${id} tab_panel: -fm-tab-top-left/right-radius decoded into the tab part radius`, tab.style.parts.tab?.radius?.topLeft === pt(tabCss['-fm-tab-top-left-radius']) && tab.style.parts.tab?.radius?.topRight === pt(tabCss['-fm-tab-top-right-radius']), { got: tab.style.parts.tab?.radius });
      for (const [el, elName] of Object.entries(ELEMENTS)) {
        const decl = css?.get(elName);
        const e = t?.elements?.find((x) => x.element === Number(el));
        if (!decl || !e) { report.notAssessed(S, `${name} theme ${id} ${elName}: XML vs API`, !decl ? 'no :normal .self block in the XML theme CSS' : 'element not in the decoded theme'); continue; }
        const bad = compare(e.style.parts.self ?? {}, decl);
        report.check(S, `${name} theme ${id} ${elName}: allowlisted normal .self properties equal FileMaker's theme CSS`, bad.length === 0, { mismatches: bad });
        if (decl['background-image']?.startsWith('linear-gradient')) report.check(S, `${name} theme ${id} ${elName}: gradient reported unsupported, not approximated`, e.style.unsupported.some((u) => u.reason === 'gradient'), {});
      }
    }
  }
  // Two differently themed Charts layouts keep their own theme and styles.
  const l31 = data(await get(charts, '/layouts/31')), l45 = data(await get(charts, '/layouts/45'));
  report.check(S, 'Charts layouts 31 (theme 1) and 45 (theme 5) carry their own resolved styles', l31?.themeId === 1 && l45?.themeId === 5 && l31?.resolvedStyle?.themeId === 1 && l45?.resolvedStyle?.themeId === 5 && !same(l31?.resolvedStyle?.parts, l45?.resolvedStyle?.parts), {});
  const o27 = l45?.objects?.find((o) => o.id === 27);
  report.check(S, 'Charts 45 object 27 (edit box) resolves theme 5 edit_box default then local rules, with layer provenance', o27?.resolvedStyle?.layers?.[0]?.kind === 'theme-element-default' && o27.resolvedStyle.layers.at(-1).kind === 'local' && o27.resolvedStyle.element === 61, { layers: o27?.resolvedStyle?.layers });
  const t7 = await get(flicks, '/themes/7');
  report.check(S, 'Flicks theme 7 (referenced by no layout) is not served (404)', t7.status === 404, { status: t7.status });
  report.notAssessed(S, 'Flicks second theme / two differently themed Flicks layouts', 'every Flicks layout uses theme 6 (blocker C1B-0-1)');
  report.notAssessed(S, 'native pixel parity', 'no rendered FileMaker reference');
  return finish(report, out, 'styles');
}

main().catch((e) => { console.error(e?.stack ?? String(e)); process.exitCode = 2; });
