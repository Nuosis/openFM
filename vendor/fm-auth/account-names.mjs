// Same-length per-UTF-16-code-unit case-insensitive comparison using standard Unicode
// single-unit lowercasing (avoids context-sensitive Greek final sigma and maps U+0130 -> U+0069).
export function accountNamesEqual(left, right) {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (left[i].toLowerCase().charCodeAt(0) !== right[i].toLowerCase().charCodeAt(0)) return false;
  }
  return true;
}
