import { present } from "./ast.js";
import type { Bound } from "./ast.js";

export interface StringLimit {
  readonly value: string;
  readonly inclusive: boolean;
}

export function stringOrder(left: string, right: string): number {
  // Well-formed strings have the same ordering in UTF-8 and by Unicode code point.
  for (let index = 0; index < Math.min(left.length, right.length); ) {
    const a = present(left.codePointAt(index));
    const b = present(right.codePointAt(index));
    if (a !== b) {
      return a - b;
    }

    index += a > 0xffff ? 2 : 1;
  }

  return left.length - right.length;
}

export function stringOrderWork(left: string, right: string): number {
  return 1 + Math.ceil(Math.min(left.length, right.length) / 32);
}

export function sameStringLimit(
  left: StringLimit | undefined,
  right: StringLimit | undefined,
  spend: (units: number) => void,
): boolean {
  if (left === right) return true;

  if (!left || !right || left.inclusive !== right.inclusive) return false;

  spend(stringOrderWork(left.value, right.value));
  return left.value === right.value;
}

export function satisfiesOrder(op: Bound, order: number): boolean {
  switch (op) {
    case "<":
      return order < 0;
    case "<=":
      return order <= 0;
    case ">":
      return order > 0;
    case ">=":
      return order >= 0;
  }
}
