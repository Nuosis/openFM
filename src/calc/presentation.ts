// C1b B3: per-record evaluated presentation of layout objects (ObjectPresentation). Owner W3; calls W5's evaluator
// only through its exports (evaluateText, truthy, CalcRefusal) via the `evaluate` callback the read service supplies.
//
// Order (hide before style, nothing hidden is styled or serialized):
//   1. visibility: the inherited hide result for the object ('hidden'), or 'suppressed' when a hide condition cannot
//      be decided (unknown form, refused formula). Hidden/suppressed objects get no style and no rule evaluation.
//   2. conditional rules, server-side, in native order. Precedence over B1: the static resolvedStyle (theme +
//      local) is the base; every true rule's overlay is merged on top, and when several true rules set the same
//      property the rule EARLIER in FileMaker's list wins. This is our declared contract; FileMaker's own resolution
//      order for conflicting true rules is not established by evidence here (NOT ASSESSED, blocker C1B-0-2).
//   3. any rule that cannot be evaluated ('unsupported' formula or an undecoded stored rule) or fails at run time
//      ('error') makes the whole object fall back to its static style, with that explicit status; a rule is never
//      silently treated as false.
import type { ConditionRule, ObjectPresentation, RenderObject, ResolvedStyle, TypedStyle, StylePart } from '../native/presentation-types.ts';
import { merge } from '../native/styles.ts';

export type RuleOutcome = { kind: 'value'; truthy: boolean } | { kind: 'unsupported'; reason: string } | { kind: 'error'; reason: string };

export function objectPresentation(
  obj: RenderObject,
  visibility: ObjectPresentation['visibility'],
  conditions: { rules: ConditionRule[]; complete: boolean } | undefined,
  evaluate: (formula: string) => RuleOutcome,
): ObjectPresentation {
  const base = { objectId: obj.id } as const;
  if (visibility !== 'visible') return { ...base, visibility, formattingStatus: { status: conditions ? 'unsupported' : 'static', ...(conditions ? { reason: 'object-not-visible' } : {}) } };
  if (!conditions) return { ...base, visibility, formattingStatus: { status: 'static' } };
  if (!conditions.complete) return { ...base, visibility, formattingStatus: { status: 'unsupported', reason: 'conditional-rule-not-decoded' } };
  const outcomes = conditions.rules.map((r) => ({ rule: r, out: evaluate(r.formula) }));
  const failed = outcomes.find((x) => x.out.kind !== 'value');
  if (failed) return { ...base, visibility, formattingStatus: { status: failed.out.kind as 'unsupported' | 'error', reason: `rule-${failed.rule.index}:${(failed.out as { reason: string }).reason}` } };
  const truthyRules = outcomes.filter((x) => (x.out as { truthy: boolean }).truthy).map((x) => x.rule);
  if (!truthyRules.length) return { ...base, visibility, formattingStatus: { status: 'applied', reason: 'no-rule-true' } };
  const staticStyle = obj.resolvedStyle;
  const parts: Partial<Record<StylePart, TypedStyle>> = {};
  for (const [k, v] of Object.entries(staticStyle?.parts ?? {})) parts[k as StylePart] = structuredClone(v);
  // Apply later rules first so earlier rules win on conflicting properties.
  for (const r of [...truthyRules].reverse()) for (const [k, v] of Object.entries(r.overlay.parts)) merge((parts[k as StylePart] ??= {}), v!);
  const unsupported = [...(staticStyle?.unsupported ?? []), ...truthyRules.flatMap((r) => r.overlay.unsupported)];
  const style: ResolvedStyle = {
    ...(staticStyle?.themeId !== undefined ? { themeId: staticStyle.themeId } : {}), ...(staticStyle?.element !== undefined ? { element: staticStyle.element } : {}),
    parts, layers: [...(staticStyle?.layers ?? []), ...truthyRules.map(() => ({ kind: 'conditional' as const }))],
    unsupported, ...(staticStyle?.ignored ? { ignored: staticStyle.ignored } : {}), fidelity: unsupported.length ? 'partial' : 'complete',
  };
  return { ...base, visibility, style, formattingStatus: { status: 'applied', reason: `rules-true:${truthyRules.map((r) => r.index).join(',')}` } };
}
