import type { Atom, Choice, List } from "./value.js";

export interface ListLength {
  readonly minimum: number;
  readonly maximum: number;
  /** A validator can constrain a list before any conjunct supplies its shape. */
  readonly withoutShape?: true;
}

export function intersectListLength(
  left: ListLength | undefined,
  right: ListLength | undefined,
): ListLength | undefined {
  if (!left && !right) return undefined;

  const minimum = Math.max(left?.minimum ?? 0, right?.minimum ?? 0);
  const maximum = Math.min(left?.maximum ?? Infinity, right?.maximum ?? Infinity);

  return {
    minimum,
    maximum,
    ...(left?.withoutShape && right?.withoutShape ? { withoutShape: true } : {}),
  };
}

export function sameListLength(left: ListLength | undefined, right: ListLength | undefined): boolean {
  return (
    left === right ||
    (left !== undefined &&
      right !== undefined &&
      left.minimum === right.minimum &&
      left.maximum === right.maximum &&
      left.withoutShape === right.withoutShape)
  );
}

/** Length range accepted by a concrete external list. */
export function listLengthRange(list: List): readonly [minimum: number, maximum: number] {
  const declared = list.prefix.length;

  return [
    Math.max(declared, list.lengthBounds?.minimum ?? 0),
    Math.min(list.rest === undefined ? declared : Infinity, list.lengthBounds?.maximum ?? Infinity),
  ];
}

export function violatesPresentListLength(list: List): boolean {
  const length = list.lengthBounds;

  return (
    length !== undefined &&
    length.withoutShape !== true &&
    (list.prefix.length < length.minimum || list.prefix.length > length.maximum)
  );
}

/** At an output boundary, CUE can discard an alternative with an invalid present list or direct child. */
export function conflictsAtPresentLength(atom: Atom, spend: () => void): boolean {
  spend();
  const conflicts = (child: Choice) => {
    spend();

    return (
      child.branches.length > 0 &&
      child.branches.every((item) => {
        spend();
        return item.kind === "list" && violatesPresentListLength(item);
      })
    );
  };

  if (atom.kind === "list") return violatesPresentListLength(atom) || atom.prefix.some(conflicts);

  if (atom.kind === "struct") {
    for (const field of atom.fields.values()) {
      spend();
      if (field.presence !== "optional" && conflicts(field.value)) return true;
    }
  }

  return false;
}
