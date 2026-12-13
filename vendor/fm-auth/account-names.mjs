// Matches unistring::CaseInsensitiveEqual's same-length UTF-16 table walk.
// This is not normalization, full case folding, or locale-sensitive comparison.
import lowercase from './account-lowercase.json' with { type: 'json' };

export function accountNamesEqual(left, right) {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    const a = left.charCodeAt(i), b = right.charCodeAt(i);
    if ((lowercase.units[a] ?? a) !== (lowercase.units[b] ?? b)) return false;
  }
  return true;
}
