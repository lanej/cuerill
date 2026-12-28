import type { Atom } from "./value.js";

export function dispatchKey(values: readonly Atom[], spend?: () => void): string | undefined {
  const first = values[0];
  if (first?.kind !== "struct") {
    return undefined;
  }

  for (const [key, field] of first.fields) {
    spend?.();
    if (field.presence === "optional") {
      continue;
    }

    const seen = new Set<string>();
    for (const value of values) {
      spend?.();
      const candidate = value.kind === "struct" ? value.fields.get(key) : undefined;
      const options = candidate?.value.branches;
      const atom = options?.[0];
      if (
        candidate?.presence === "optional" ||
        options?.length !== 1 ||
        atom?.kind !== "scalar" ||
        typeof atom.literal !== "string" ||
        seen.has(atom.literal)
      ) {
        break;
      }

      seen.add(atom.literal);
    }
    if (seen.size === values.length) {
      return key;
    }
  }
  return undefined;
}
