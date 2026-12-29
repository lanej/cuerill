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
      if (atom.kind !== "scalar" || atom.type === "bytes" || atom.literal === undefined || isExtendedNumber(atom.literal)) return undefined;

      // Compare JavaScript values because validation has no access to CUE number spelling.
      const prior = tags.get(atom.literal);
      if (prior !== undefined && prior !== index) return undefined;

      tags.set(atom.literal, index);
    }
  }
  return tags;
}

interface GuardNode {
  readonly branches: Map<unknown, GuardNode>;
  index?: number;
}

export interface GuardDiscriminator {
  readonly keys: readonly string[];
  readonly root: GuardNode;
  readonly maxTagLengths: readonly number[];
}

/** A finite guard product can identify arms by a tuple of literal fields. */
export function guardDiscriminator(
  values: readonly Atom[],
  spend: (units?: number) => void,
): GuardDiscriminator | undefined {
  const first = values[0];
  if (first?.kind !== "struct" || first.conditionalGuards === undefined || first.conditionalGuards.size < 2) {
    return undefined;
  }

  const keys = [...first.conditionalGuards.keys()];
  const root: GuardNode = { branches: new Map() };
  const maxTagLengths = keys.map(() => 0);
  for (const [index, value] of values.entries()) {
    if (value.kind !== "struct") return undefined;

    let node = root;
    for (const [position, key] of keys.entries()) {
      spend();
      const field = value.fields.get(key);
      const tag = field?.value.branches[0];
      if (
        field === undefined ||
        field.presence === "optional" ||
        field.value.branches.length !== 1 ||
        tag?.kind !== "scalar" ||
        tag.type === "bytes" ||
        tag.literal === undefined ||
        isExtendedNumber(tag.literal)
      ) {
        return undefined;
      }

      if (typeof tag.literal === "string") {
        spend(Math.ceil(tag.literal.length / 32));
        maxTagLengths[position] = Math.max(maxTagLengths[position] ?? 0, tag.literal.length);
      }

      let next = node.branches.get(tag.literal);
      if (next === undefined) {
        next = { branches: new Map() };
        node.branches.set(tag.literal, next);
      }

      node = next;
    }

    if (node.index !== undefined) return undefined;

    node.index = index;
  }

  return { keys, root, maxTagLengths };
}
