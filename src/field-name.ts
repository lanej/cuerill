const longNonStarterRun = /[\p{M}\u1160-\u11ff\u3131-\u318e\uff9e-\uffdc\u{16d67}-\u{16d68}]{10}/u;

export const streamSafeLabelLimit = "CUE field label needs stream-safe Unicode normalization";

export function normalizeFieldName(name: string): string | undefined {
  let index = 0;
  while (index < name.length && name.charCodeAt(index) <= 0x7f) index++;
  if (index === name.length) return name;

  // CUE's normalizer can insert a joiner after 30 decomposed non-starters.
  // A single character can contribute up to three. Bound the run before calling native NFC.
  if (name.length >= 10 && longNonStarterRun.test(name)) return undefined;

  const normalized = name.normalize("NFC");
  if (normalized !== name && normalized.length >= 10 && longNonStarterRun.test(normalized)) return undefined;

  return normalized;
}

export function changesFieldName(name: string): boolean {
  return normalizeFieldName(name) !== name;
}
