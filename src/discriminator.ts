import type { Scalar } from "./ast.js";
import { isExtendedNumber } from "./numeric.js";
import type { Atom } from "./value.js";

interface Discriminator {
  readonly key: string;
  readonly tags: ReadonlyMap<Scalar, number>;
}

export function discriminator(values: readonly Atom[], spend: () => void): Discriminator | undefined {
  const first = values[0];
  if (first?.kind !== "struct") {
    return undefined;
  }

  for (const [key, field] of first.fields) {
    spend();
    if (field.presence === "optional") continue;

    const tags = discriminatorTags(values, key, spend);
    if (tags !== undefined) return { key, tags };
  }
  return undefined;
}

function discriminatorTags(
  values: readonly Atom[],
  key: string,
  spend: () => void,
): ReadonlyMap<Scalar, number> | undefined {
  const tags = new Map<Scalar, number>();
  for (const [index, value] of values.entries()) {
    spend();
    const field = value.kind === "struct" ? value.fields.get(key) : undefined;
    if (field === undefined || field.presence === "optional" || field.value.branches.length === 0) return undefined;

    for (const atom of field.value.branches) {
      spend();
      if (atom.kind !== "scalar" || atom.literal === undefined || isExtendedNumber(atom.literal)) return undefined;

      // Compare JavaScript values because validation has no access to CUE number spelling.
      const prior = tags.get(atom.literal);
      if (prior !== undefined && prior !== index) return undefined;

      tags.set(atom.literal, index);
    }
  }
  return tags;
}
