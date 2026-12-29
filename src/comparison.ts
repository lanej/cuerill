import { present } from "./ast.js";
import type { ComparisonOperator, Span } from "./ast.js";
import type { Concrete } from "./concrete.js";
import { compileRegex, regexWork } from "./regex.js";
import type { Budget } from "./value.js";

export function equal(left: Concrete, right: Concrete, budget: Budget, span: Span, strictKind = false): boolean {
  budget.consume(span);
  if (left.kind === "scalar" && right.kind === "scalar") {
    // CUE v0.17 compares numeric kinds at corresponding list elements and struct fields.
    if (typeof left.literal === "string" && typeof right.literal === "string") {
      budget.consume(span, Math.ceil(Math.min(left.literal.length, right.literal.length) / 32));
    }

    return left.literal === right.literal && (!strictKind || left.type === right.type);
  }

  if (left.kind === "list" && right.kind === "list") {
    return (
      left.items.length === right.items.length &&
      left.items.every((item, index) => equal(item, present(right.items[index]), budget, span, true))
    );
  }

  if (left.kind !== "struct" || right.kind !== "struct" || left.fields.size !== right.fields.size) {
    return false;
  }

  for (const [key, item] of left.fields) {
    const other = right.fields.get(key);
    if (other === undefined || !equal(item, other, budget, span, true)) {
      return false;
    }
  }

  return true;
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

export function compare(
  op: ComparisonOperator,
  left: Concrete | undefined,
  right: Concrete | undefined,
  comparesBottom: boolean,
  budget: Budget,
  span: Span,
): boolean | undefined {
  budget.consume(span);
  if (op === "==" || op === "!=") {
    if (comparesBottom) {
      return (left === undefined && right === undefined) === (op === "==");
    }

    return left && right ? equal(left, right, budget, span) === (op === "==") : undefined;
  }

  if (left?.kind !== "scalar" || right?.kind !== "scalar") {
    return undefined;
  }

  const a = left.literal;
  const b = right.literal;
  if (op === "=~" || op === "!~") {
    if (typeof a !== "string" || typeof b !== "string") {
      return undefined;
    }

    const regex = compileRegex(b, span, (units) => {
      budget.consume(span, units);
    });
    budget.consume(span, 1 + Math.ceil(a.length / 32) * Math.max(1, b.length) + regexWork(regex.expression, a));

    return regex.expression.test(a) === (op === "=~");
  }

  let order: number;
  if (typeof a === "number" && typeof b === "number") {
    order = a - b;
  } else if (typeof a === "string" && typeof b === "string") {
    order = stringOrder(a, b);
  } else {
    return undefined;
  }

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
