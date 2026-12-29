import type { Span } from "./ast.js";
import type { List } from "./value.js";

export type ListLengthOperator = "MinItems" | "MaxItems";

export function isListLengthOperator(name: string): name is ListLengthOperator {
  return name === "MinItems" || name === "MaxItems";
}

export function satisfiesListLength(operator: ListLengthOperator, length: number, count: number): boolean {
  return operator === "MinItems" ? length >= count : length <= count;
}

/** A list constraint has no present items until another operand supplies a list. */
export function listLengthConstraint(
  sources: readonly Span[],
  operator?: ListLengthOperator,
  count = 0,
): List & { readonly lengthBounds: ListLength } {
  return {
    kind: "list",
    prefix: [],
    rest: { branches: [{ kind: "scalar", type: "any", sources }], sources },
    lengthBounds: {
      minimum: operator === "MinItems" ? Math.max(0, count) : 0,
      maximum: operator === "MaxItems" ? count : Infinity,
      withoutShape: true,
    },
    sources,
  };
}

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
